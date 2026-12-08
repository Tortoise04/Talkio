/**
 * 判定主体（core）。
 *
 * 它只知道三件事：收到一条 Incoming、该不该回、回什么。
 * 不知道 QQ、不知道 NapCat、不碰磁盘（两条 import 禁令由 tools/check-layers.mjs 强制）。
 *
 * M2 的范围：翻译 → 合批 → 判定 → 打日志（+ dry-run 出站验证）。
 * 还没有 LLM、还没有记忆 —— 那些在 M4。
 */

import type { Config } from '../infra/config.ts';
import { log } from '../infra/log.ts';
import { Gate } from './gate.ts';
import { SeenLog } from './dedupe.ts';
import { gapDelay, readDelay, sleep, typingDelay } from './humanize.ts';
import { resolveOwnerPersons } from './identity.ts';
import type { IdentityResolver } from './identity.ts';
import type { ArchiveSink, InboundPort, OutboundPort } from './ports.ts';
import type { ChatRef, Decision, Incoming, MediaRef, Outgoing, PersonId, ReplyTarget } from './types.ts';
import type { Conversation, Conversations } from './conversation.ts';
import type { StoredMsg } from './prompt/types.ts';
import { historyBefore } from './prompt/history.ts';
import type { Curator } from './memory/curator.ts';
import type { MemoryStore } from './memory/store.ts';
import type { PromiseBook } from './memory/promise.ts';
import type { Replier } from './replier.ts';
import { mergeBatch } from './batch.ts';
import { Proactive, inQuietHours } from './proactive.ts';
import { isCommand, runCommand } from './commands.ts';
import { parseStoryRequest } from './story.ts';
import type { StoryRequest } from './story.ts';
import type { BindingPort, ClaimPort } from './commands.ts';
import type { BindCodes } from './binding.ts';
import type { ClaimCodes, Owners } from './owner.ts';
import type { RecallRole } from './memory/types.ts';

export type BindLogEntry = {
  ts: number;
  from: PersonId;
  to: PersonId;
  by: string;
  channels: string[];
  moved: { facts: number; profile: number };
  ownerRenamed: boolean;
};

/** identity 列表 → `qq:xxx` 这种可读串 */
function gone(list: { channel: string; externalId: string }[]): string[] {
  return list.map((i) => `${i.channel}:${i.externalId}`);
}

/** 一轮的合批窗口：短时间连着发几句，当成一次说话 */
const BURST_MS = 900;
/** 用表情代替说话时点的那一个（QQ 表情里的"微笑"，码值固定） */
const REACT_CODE = '128';
/** 打字节奏：读多久、打多久、气泡之间空多久都由 humanize 那组配置决定 */

export type RuntimeOptions = {
  cfg: Config;
  identities: IdentityResolver;
  gate?: Gate;
  /** M2 联通期用来验证出站链路。设成 null 就只判定不发送。 */
  echo?: string | null;
  now?: () => number;
  /** 随机源。测试要可复现就注进来（引用回复的"六成概率"走它） */
  rng?: () => number;
  /** 会话缓冲（落盘靠注入的 KeyValueStore）。不传就只在内存里跑，重启即忘 */
  conversations?: Conversations;
  /** L0 归档。不传就不归档 */
  archive?: ArchiveSink;
  /** 记忆管家。不传就不记长期记忆（M4b 之前就是这样） */
  curator?: Curator;
  /** 回复生成。不传就走固定文本（联通测试用） */
  replier?: Replier;
  /** 记忆的读写口（命令要用：`/记忆` 念它、`/忘 n` 删它） */
  memory?: { store: MemoryStore; promises: PromiseBook };
  /** 绑定口令（`/绑定 AB12CD`）。不接就当作没有这套功能 */
  bindCodes?: BindCodes;
  /**
   * 拥有者的权威名单（tenant.json）。不接就退回读 config.behavior.owner ——
   * 那样绑定之后权限不会跟着人走，只适合临时跑一下。
   */
  owners?: Owners;
  /** 认领码（`/认领 AB12CD`）：全新部署时用来定主 */
  claimCodes?: ClaimCodes;
  /** 绑定审计：谁在什么时候把哪些身份并到了谁。core 不写文件，落盘由外面注入 */
  bindLog?: (entry: BindLogEntry) => void;
  /** 按情绪挑一张表情包，返回库内文件名。不给就发不了表情（core 不碰文件夹） */
  sticker?: (tag: string) => string | null;
  /**
   * 收到带图消息时先把图落一份（"把这个存成表情"要用）。
   * 放在收消息这里、不放在"要回"那里：想存图的时候，那条消息往往压根不用回。
   */
  captureImages?: (refs: MediaRef[], key: string) => void;
  /**
   * 语音：合成一条 mp3 返回绝对路径，合成不出来返回 null。
   * `must` 判"这轮是不是非出声不可"（对方点名要语音），决策和合成都在 infra。
   */
  voice?: {
    speak: (text: string, ctx: { kind: 'private' | 'group' | 'app'; isOwner: boolean }) => Promise<string | null>;
    must: (incoming: string, ctx: { kind: 'private' | 'group' | 'app'; isOwner: boolean }) => boolean;
  };
};

type ChatState = ChatRef & { name: string };

/**
 * 会话名。群聊必须用群名，拿不到就传空串（`Conversations.get()` 只在不空时才改名）——
 * 传说话人的昵称会把群名顶掉，这也是"群名一会儿一个样"的成因。
 */
function chatNameOf(ev: Incoming): string {
  return ev.chatKind === 'group' ? (ev.chatName ?? '') : ev.name;
}

export class Runtime {
  #cfg: Config;
  #identities: IdentityResolver;
  #gate: Gate;
  #echo: string | null;
  #now: () => number;
  #rng: () => number;
  /** 同一条消息的重投递只处理第一次（按 externalId+messageId 记，不按正文） */
  #seen: SeenLog;

  #conversations?: Conversations;
  #archive?: ArchiveSink;
  #curator?: Curator;
  #memory?: { store: MemoryStore; promises: PromiseBook };
  #bindCodes?: BindCodes;
  #owners?: Owners;
  #claimCodes?: ClaimCodes;
  #bindLog?: (entry: BindLogEntry) => void;
  #sticker?: (tag: string) => string | null;
  #captureImages?: (refs: MediaRef[], key: string) => void;
  #voice?: RuntimeOptions['voice'];
  #replier?: Replier;
  #proactive: Proactive;
  #startedAt = Date.now();
  /** 拥有者的 personId 集合。绑定/解绑会改身份表，改完要作废重算 */
  #ownerCache?: Set<PersonId>;

  #inbound: InboundPort[] = [];
  #outbound = new Map<string, OutboundPort>();
  /** key → 会话状态。M4 换成 store，现在只在内存里够用 */
  #chats = new Map<string, ChatState>();
  #bursts = new Map<string, { queue: Incoming[]; timer: NodeJS.Timeout | null }>();
  #running = false;
  /** 控制台的「暂停回复」：照收照记照归档，只是不回 */
  #paused = false;

  constructor(opts: RuntimeOptions) {
    this.#cfg = opts.cfg;
    this.#identities = opts.identities;
    this.#gate = opts.gate ?? new Gate();
    this.#echo = opts.echo === undefined ? '（联通测试）' : opts.echo;
    this.#now = opts.now ?? (() => Date.now());
    this.#rng = opts.rng ?? Math.random;
    this.#seen = new SeenLog(() => this.#now());
    this.#conversations = opts.conversations;
    this.#archive = opts.archive;
    this.#curator = opts.curator;
    this.#memory = opts.memory;
    this.#bindCodes = opts.bindCodes;
    this.#owners = opts.owners;
    this.#claimCodes = opts.claimCodes;
    this.#bindLog = opts.bindLog;
    this.#sticker = opts.sticker;
    this.#captureImages = opts.captureImages;
    this.#voice = opts.voice;
    this.#replier = opts.replier;
    this.#proactive = new Proactive(opts.cfg);
  }

  get gate(): Gate {
    return this.#gate;
  }

  registerInbound(port: InboundPort): void {
    this.#inbound.push(port);
    port.onMessage((ev) => this.#accept(ev));
  }

  registerOutbound(port: OutboundPort): void {
    this.#outbound.set(port.channel, port);
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#seedOwners();
    log.ok(`runtime 启动（${this.#inbound.length} 个入口：${this.#inbound.map((p) => p.channel).join('、') || '无'}）`);
  }

  /**
   * 启动时把主人定下来：tenant.json 不存在就按 config 的引导值种一次；
   * 种完还是空的，就打印认领入口 —— 否则 `#isOwner` 永远是 false，`/绑定` 也不响应，
   * 而 `/绑定` 又只能在 owner 名下走，等于死锁。
   */
  #seedOwners(): void {
    const owners = this.#owners;
    if (!owners) {
      const ids = this.#ownerIds();
      if (!ids.length) log.warn('没有配置拥有者（behavior.owner），也没有 tenant.json：所有指令都不会响应');
      return;
    }
    const bootstrap = [
      ...resolveOwnerPersons(this.#cfg.behavior.owner, this.#identities, this.#cfg.behavior.ownerChannel),
    ];
    const { seeded, owners: list, empty } = owners.ensure(bootstrap);
    this.#ownerCache = undefined;
    if (seeded && list.length) log.ok(`主人名单已从配置种下：${list.join('、')}（之后以 tenant.json 为准）`);
    if (empty) {
      log.warn('还没有主人。开控制台点「认领」，或在 QQ 私聊发 /认领 <码>；纯 QQ 也可以 npm run claim');
      return;
    }
    const configIds = this.#ownerIds();
    if (seeded === false && configIds.length) {
      const known = new Set(list);
      // 走同一条解析路径：config 里写的是 id 还是 `渠道:id`，都能落到 personId 上比
      const extra = configIds.filter((id) => {
        const persons = resolveOwnerPersons(id, this.#identities, this.#cfg.behavior.ownerChannel);
        return ![...persons].some((p) => known.has(p));
      });
      if (extra.length) log.warn(`config 里的 behavior.owner 还有 ${extra.join('、')}，但 tenant.json 里没有 —— 现在以 tenant.json 为准`);
    }
  }

  stop(): void {
    if (!this.#running) return;
    this.#running = false;
    for (const b of this.#bursts.values()) if (b.timer) clearTimeout(b.timer);
    this.#bursts.clear();
    this.#conversations?.flushAll();
    log.info('runtime 停止');
  }

  get running(): boolean {
    return this.#running;
  }

  get paused(): boolean {
    return this.#paused;
  }

  /**
   * 暂停回复。消息照收、照记、照进归档 —— 只是不再进模型、不再开口。
   * 跟「停止」的区别：停止是断开协议端连接，连消息都收不到。
   */
  setPaused(v: boolean): void {
    if (this.#paused === v) return;
    this.#paused = v;
    log.ok(v ? '已暂停回复：消息照记，只是不回' : '已恢复回复');
  }

  /** 会话状态（冷却、静音之类都挂在它上面） */
  chatOf(key: string, kind: ChatRef['kind'], id: string, name: string): ChatState {
    let chat = this.#chats.get(key);
    if (!chat) {
      chat = { key, kind, id, name, lastSpoke: 0 };
      this.#chats.set(key, chat);
    }
    return chat;
  }

  // ─────────────────────────── 入口 ───────────────────────────

  #accept(ev: Incoming): void {
    if (!this.#running) return;
    // 重投递：协议端补发，或客户端并存过第二条连接（client.ts 曾经允许重复 connect()），
    // 同一条消息会被派发两三次。这里按消息 id 拦一道，落到归档/模型之前就停。
    if (ev.messageId && this.#seen.seen(`${ev.externalId}:${ev.messageId}`)) {
      log.think(`重投递，丢掉：${ev.name} ${ev.messageId}`);
      return;
    }
    // 身份解析：渠道 id → 内部的人。没绑定时就是 qq:<uin>
    ev.personId = this.#identities.resolve(ev.channel, ev.externalId);

    // 记录时机：这一 tick 里就落盘（见下面的 #noteThem 调用）—— 进程此刻死也不丢。
    // 「不重复」不靠推迟记录，靠取 history 时按批次起点过滤（#process）。
    // 「照收照记」由三条路径各自保证：暂停期、故事请求、以及下面的正常入队。
    // 会话名：私聊用对方昵称，群聊只能用群名 —— 传说话人的名字会把群名顶掉
    this.#conversations?.get(ev.key, ev.chatKind, ev.chatId, chatNameOf(ev));
    this.#proactive.touched(ev.key);
    this.#archive?.append(ev.key, { ts: ev.ts, externalId: ev.externalId, name: ev.name, text: ev.text });

    // 图先落一份：不一定回这条，但随时可能有人接着说「把这个存成表情」
    if (ev.images?.length) {
      try {
        this.#captureImages?.(ev.images, ev.key);
      } catch {
        /* 落图失败不影响聊天 */
      }
    }

    // 编故事：他点它才演 —— `/编故事 猫` 或「给我根据猫写一个恐怖故事」都算点。
    // 放在命令判断之前：`/编故事` 不只是"一条命令"，它要真去生成。
    if (this.#paused) {
      // 暂停期要「照收照记」（:237）：不进模型，但历史得留着
      this.#noteThem(ev);
      return;
    }
    if (this.#isOwner(ev)) {
      const story = parseStoryRequest(ev.text);
      if (story) {
        // 故事要看窗口（#tellStory 里取 history），所以先记再演
        this.#noteThem(ev);
        void this.#tellStory(ev, story);
        return;
      }
    }

    // 命令不参与合批、不进模型上下文：它是给我的指令，不是聊天内容
    if (isCommand(ev.text)) {
      void this.#handleCommand(ev);
      return;
    }

    // 到这里才是「要进模型的聊天」，立刻落进窗口：崩在合批窗口里也不会丢
    this.#noteThem(ev);

    const burst = this.#bursts.get(ev.key) ?? { queue: [], timer: null };
    burst.queue.push(ev);
    if (burst.timer) clearTimeout(burst.timer);
    burst.timer = setTimeout(() => {
      burst.timer = null;
      void this.#process(ev.key);
    }, BURST_MS);
    this.#bursts.set(ev.key, burst);
  }

  /**
   * 把他说的这句落进会话窗口。
   *
   * 只有「真的要进模型、或者要被历史看见」的路径才调它 —— 命令不调（它是给我的指令，
   * 不是聊天内容），所以窗口里不会有 `/记忆` 这种东西。
   */
  #noteThem(ev: Incoming): void {
    this.#conversations?.record(ev.key, {
      role: 'them',
      name: ev.name,
      text: ev.text,
      ts: ev.ts,
      externalId: ev.externalId,
    });
  }

  // ─────────────────────────── 一轮 ───────────────────────────

  async #process(key: string): Promise<void> {
    const burst = this.#bursts.get(key);
    if (!burst?.queue.length) return;
    const batch = burst.queue.splice(0, burst.queue.length);
    const last = batch[batch.length - 1]!;

    const chat =
      this.#conversations?.get(key, last.chatKind, last.chatId, chatNameOf(last)) ??
      this.chatOf(key, last.chatKind, last.chatId, last.name);

    // 记录已经同步发生在 #accept，所以这里要把本批切掉，否则模型看同一句两遍。
    // 切法在 historyBefore 里：认出本批最后一条、整段切，同毫秒的其他消息不误伤。
    const win = this.#conversations?.window(key) ?? [];
    const history = historyBefore(win, batch);

    const mergedBatch = mergeBatch(batch);
    const { structuredText, multiSpeaker } = mergedBatch;
    const merged = mergedBatch.ev;
    const ownerHere = batch.some((b) => this.#isOwner(b));

    const isNight = this.#isNight();
    const decision = this.#gate.decide({
      cfg: this.#cfg,
      chat,
      msg: merged,
      isNight,
      selfName: this.#selfName(merged),
      ownerSpeaking: ownerHere,
    });

    const who = `${merged.personId ?? '?'}（${merged.name}）`;
    log.chat(`[${chat.kind === 'group' ? '群' : '私聊'}] ${merged.name}`, merged.text);
    log.think(`${who} → ${decision.reply ? '回' : '不回'}：${decision.reason}`);

    this.#conversations?.noteTurn(key, decision.reply);
    this.#remember(merged, chat, decision.reply);

    if (!decision.reply) return;
    if (multiSpeaker && structuredText) log.think(`多人合批：${structuredText.split('\n').length} 条`);
    if (ownerHere) log.think('这一批里有拥有者（有权限的人）在说话');

    // 群聊里偶尔只用表情回应：没点我、也不是回我，就点个表情走人。
    // 私聊不做 —— 一对一光丢个表情，对方会觉得被敷衍。
    if (
      chat.kind === 'group' &&
      !merged.atMe &&
      !merged.answeredMe &&
      this.#rng() < this.#cfg.behavior.humanize.reactInsteadChance
    ) {
      const out = this.#outbound.get(last.channel);
      const ok =
        (await out
          ?.react({ channel: last.channel, chatKey: key }, merged.messageId, REACT_CODE)
          .catch(() => false)) ?? false;
      if (ok) {
        log.think('用表情回应代替说话');
        this.#gate.noteSend(key);
        chat.lastSpoke = this.#now();
        return;
      }
    }

    // 引用回复要引的是"真正 @ 我 / 回我"的那条，不是批次最后一条
    const atMeMsg = batch.findLast((b) => b.atMe || b.answeredMe);
    void this.#say(merged, chat, { structuredText, burst: batch.length, quoteId: atMeMsg?.messageId, history, ownerHere });
  }

  /**
   * 喂记忆。只有 at/replied/named 写长期记忆；B/C 通道异步跑。
   * 群里别人聊天是 bystander，只更新短期场景，不写事实、提醒或画像。
   */
  #remember(ev: Incoming, chat: ChatState, replied: boolean): void {
    if (!this.#curator) return;
    const role: RecallRole = ev.atMe
      ? 'at'
      : ev.answeredMe
        ? 'replied'
        : ev.mentionedName
          ? 'named'
          : chat.kind === 'group'
            ? 'bystander'
            : 'replied';
    const messages = this.#conversations?.window(ev.key) ?? [];
    const out = this.#curator.afterTurn({
      key: ev.key,
      personId: ev.personId ?? ev.externalId,
      personName: ev.name,
      text: ev.text,
      messages,
      role,
      isOwner: this.#isOwner(ev),
      knownNames: this.#selfNames(),
      isNight: this.#isNight(),
      isWeekend: [0, 6].includes(new Date(this.#now()).getDay()),
      group: chat.kind === 'group' ? chat.id : undefined,
    });
    log.think(
      `记忆：角色=${role}｜话题=${out.scene.topic || '（无）'}｜` +
        `开放事 ${out.scene.openThreads.length} 条` +
        (out.taboo.length ? `｜立规矩：${out.taboo.join('、')}` : '') +
        (out.promise.length ? `｜记下承诺：${out.promise.join('、')}` : '') +
        (out.cancelled.length ? `｜取消提醒：${out.cancelled.join('、')}` : ''),
    );
    void replied;
  }

  async #handleCommand(ev: Incoming): Promise<void> {
    const out = this.#outbound.get(ev.channel);
    if (!out) return;
    const res = runCommand({
      text: ev.text,
      key: ev.key,
      kind: ev.chatKind,
      personId: ev.personId ?? ev.externalId,
      isOwner: this.#isOwner(ev),
      cfg: this.#cfg,
      store: this.#memory?.store ?? this.#curator?.store ?? (undefined as never),
      promises: this.#memory?.promises ?? (undefined as never),
      conversations: this.#conversations,
      selfName: this.#selfName(ev),
      uptimeMs: Date.now() - this.#startedAt,
      online: this.#inbound.find((p) => p.channel === ev.channel)?.online ?? false,
      binding: this.#bindingFor(ev),
      claim: this.#claimFor(ev),
    });
    if (!res.handled) {
      log.think(`没认出来的命令：${ev.text.slice(0, 20)}`);
      return;
    }
    log.think(`命令：${ev.text.slice(0, 20)}`);
    if (!res.text) return; // 非拥有者：当没看见
    await out.send({ channel: ev.channel, chatKey: ev.key }, [{ type: 'text', text: res.text }]);
    await Promise.resolve();
  }

  /** 主人名单被控制台改过之后，让缓存失效（不失效就要等到重启才认） */
  forgetOwnerCache(): void {
    this.#ownerCache = undefined;
  }

  /** 认领口：把"谁是主人"这一个动作交给命令层，core 不碰存储细节 */
  #claimFor(ev: Incoming): ClaimPort | undefined {
    const codes = this.#claimCodes;
    const owners = this.#owners;
    if (!codes || !owners) return undefined;
    const actor = `${ev.channel}:${ev.externalId}`;
    return {
      consume: (code) => codes.consume(code, actor),
      needed: () => owners.list().length === 0,
      claim: () => {
        const personId = this.#identities.resolve(ev.channel, ev.externalId);
        owners.add(personId, { claim: true });
        this.#ownerCache = undefined;
        log.ok(`认领完成：${personId} 成了主人`);
        return personId;
      },
    };
  }

  /**
   * 把绑定这件事拼出来给命令层用。
   *
   * 绑定 = 这个 QQ 号挂到 App 那个 personId 上，**并把旧名下的记忆搬过去**：
   * 不搬的话绑完记忆"凭空消失"（personId 变了，画像还挂在老 id 上）。
   * 这条路径只在拥有者发 `/绑定` 时才走，所以不需要额外的权限判断。
   */
  #bindingFor(ev: Incoming): BindingPort | undefined {
    const memory = this.#memory;
    if (!memory) return undefined;
    const identities = this.#identities;
    const store = memory.store;
    const channel = ev.channel;
    const externalId = ev.externalId;

    const actor = `${channel}:${externalId}`;
    return {
      consume: (code) => this.#bindCodes?.consume(code, actor) ?? { ok: false, reason: 'bad' },
      bind: (personId) => {
        const { previous } = identities.bind({
          channel,
          externalId,
          personId,
          displayName: ev.name,
        });
        this.#ownerCache = undefined;
        if (previous === personId) return { previous, moved: { facts: 0, profile: 0 } };

        // 整组并过去：from 名下可能还挂着别的渠道（微信…），只改当前这条会让它们变成
        // "人还在、记忆被搬空"的孤儿。
        const together = identities.repoint(previous, personId);
        const moved = store.merge(previous, personId);
        const renamed = this.#owners?.rename(previous, personId) ?? false;
        this.#bindLog?.({
          ts: this.#now(),
          from: previous,
          to: personId,
          by: `${channel}:${externalId}`,
          channels: gone(together),
          moved,
          ownerRenamed: renamed,
        });
        log.ok(
          `绑定：${channel}:${externalId} → ${personId}` +
            `（从 ${previous} 搬来 ${moved.profile} 行 / ${moved.facts} 条` +
            (gone(together).length ? `，同时把 ${gone(together).join('、')} 一起并过来` : '') +
            (renamed ? '，主人身份跟着改名' : '') +
            '）',
        );
        return { previous, moved };
      },
      unbind: () => {
        const before = identities.resolve(channel, externalId);
        this.#ownerCache = undefined;
        const back = identities.unbind(channel, externalId);
        // 解绑不是"净身出户"：记下的事还是那些事，复制一份回原渠道，两边都还看得见。
        const kept = before === back ? { facts: 0, profile: 0 } : store.copy(before, back);
        // 主人身份也留一份：解绑之后 QQ 回到自己名下，权限不该凭空消失
        if (before !== back && (this.#owners?.has(before) ?? false)) this.#owners?.add(back);
        log.info(
          `解绑：${channel}:${externalId} → ${back}` +
            (kept.facts || kept.profile ? `（复制回 ${kept.profile} 行 / ${kept.facts} 条）` : ''),
        );
        return back;
      },
      identitiesOf: (personId) => identities.identitiesOf(personId),
    };
  }

  /**
   * 主动搭话：每隔一会儿被叫一次，挑一个"该开口了"的会话。
   *
   * 一次 tick 最多开一次口 —— 遍历所有会话同时开口，那就成广播了。
   * 免打扰时段、群聊不主动、连追几条没人理，都在 `Proactive.shouldFire` 里挡掉。
   */
  async proactiveTick(): Promise<void> {
    if (!this.#replier) return;
    const cfg = this.#cfg;
    if (!cfg.behavior.proactive.enabled || inQuietHours(cfg)) return;
    const now = this.#now();

    for (const key of this.#conversations?.keys() ?? []) {
      const conv = this.#conversations!.get(
        key,
        key.startsWith('g:') ? 'group' : 'private',
        key.slice(2),
        '',
      );
      const chat = {
        key,
        kind: conv.kind,
        lastActive: conv.lastActive,
        unanswered: conv.unanswered,
      };
      const verdict = this.#proactive.shouldFire(chat, now, false);
      if (!verdict.fire) continue;
      try {
        await this.#proactiveSay(conv);
      } catch (err) {
        log.error(`主动搭话失败：${(err as Error).message}`);
      }
      return;
    }
  }

  /**
   * 承诺到点兑现：每分钟一次，独立于主动搭话。
   *
   * 为什么不能塞进 `proactiveTick`：那条路被 `proactive.enabled` 和免打扰整段挡掉，
   * 而"答应人家的事"比"想不想说话"硬 —— 关掉主动搭话不该连带失约。
   *
   * 判定绑在 dueAt + grace 上，不是 dueAt 那一秒：到点那一刻没人说话，
   * 硬插一句等于自言自语；等一会儿还没提到，才替它把原话发出去。
   * 免打扰期间不发、也不标 missed —— 半夜三点响一声比迟到十小时更糟。
   */
  async promiseTick(): Promise<void> {
    const cfg = this.#cfg;
    const policy = cfg.behavior.promise;
    if (!policy?.enabled) return;
    const store = this.#memory?.store;
    const book = this.#memory?.promises;
    if (!store || !book) return;

    const now = this.#now();
    const graceMs = Math.max(0, policy.graceMinutes) * 60_000;
    const quiet = inQuietHours(cfg);

    for (const personId of store.persons()) {
      for (const f of book.openOnes(personId)) {
        if (!f.dueAt || now < f.dueAt + graceMs) continue;
        if (quiet) continue;
        const key = f.group || this.#keyOfPerson(personId);
        if (!key) continue;
        const channel = [...this.#outbound.keys()][0];
        const out = channel ? this.#outbound.get(channel) : undefined;
        if (!out) continue;

        const text = (f.saidAs || f.text).trim().slice(0, 200);
        const kind = key.startsWith('g:') ? 'group' : 'private';
        // 会话可能还没在这一进程里出现过（重启后第一次到点）：先 get 再 record
        const chat = this.#conversations?.get(key, kind, key.slice(2), '');
        // 标 missed 在前：万一发送抛错，也不能出现"每分钟重发一遍"
        store.markMissedOne(personId, f.id);
        try {
          await out.send({ channel: channel!, chatKey: key }, [{ type: 'text', text }]);
          this.#gate.noteSend(key);
          if (chat) {
            chat.lastSpoke = this.#now();
            this.#conversations?.record(key, { role: 'me', name: chat.name, text, ts: this.#now() });
          }
          log.info(`承诺到点没人提，直接发了：${text.slice(0, 24)}`);
        } catch (err) {
          log.error(`承诺保底直发失败：${(err as Error).message}`);
        }
      }
      book.prune(personId);
    }
  }

  /** `qq:10001` → `p:10001`（没有会话键时的兜底） */
  #keyOfPerson(personId: PersonId): string | null {
    const ext = String(personId).split(':').slice(1).join(':');
    return ext ? `p:${ext}` : null;
  }

  async #proactiveSay(conv: Conversation): Promise<void> {
    const replier = this.#replier!;
    const out = [...this.#outbound.values()][0];
    if (!out) return;
    const idleMinutes = Math.max(1, Math.round((this.#now() - conv.lastActive) / 60_000));
    const channel = out.channel;

    // 没有"某个人在说话"，所以 personId 借会话自己顶上：
    // proactive 的召回只带身份/关系，不带任何旧事，这个兜底不会引出噪声。
    const fake: Incoming = {
      key: conv.key,
      chatKind: conv.kind === 'group' ? 'group' : 'private',
      chatId: conv.id,
      channel,
      externalId: conv.id,
      personId: `${channel}:${conv.id}`,
      messageId: '',
      name: '（没人说话）',
      text: '',
      atMe: false,
      mentionedName: false,
      answeredMe: false,
      ts: this.#now(),
      images: [],
    };

    const res = await replier.compose({
      ev: fake,
      kind: conv.kind,
      chatName: conv.name || conv.id,
      history: this.#conversations?.window(conv.key) ?? [],
      isOwner: false,
      ownerHere: false,
      selfName: this.#selfName(fake),
      isNight: this.#isNight(),
      burst: 0,
      proactive: true,
      idleMinutes,
      forceRole: 'proactive',
    });

    if (!res.text) {
      log.think(`主动开口：模型不想说（注入记忆 ${res.memoryChars} 字符）`);
      this.#proactive.arm(conv.key);
      return;
    }
    log.think(`主动开口（${idleMinutes} 分钟没动静）｜注入记忆 ${res.memoryChars} 字符`);
    await out.send({ channel, chatKey: conv.key }, [{ type: 'text', text: res.text }]);
    this.#conversations?.record(conv.key, {
      role: 'me',
      name: conv.name || conv.id,
      text: res.text,
      ts: this.#now(),
    });
    this.#conversations?.noteTurn(conv.key, true);
    this.#proactive.arm(conv.key);
  }

  /**
   * 出口：有 replier 就走真模型，没有就回固定文本（联通测试）。
   * 模型说 [SKIP] 就当真不说话 —— 判定放行了，它也可能不想说。
   */
  /**
   * 控制台手动发一句。走和正常回复同一条出站链路（含 dryRun 与 noteSend），
   * 区别只是内容不由模型生成 —— 调试时最常用的就是"让它说一句看看"。
   */
  async sendManual(key: string, text: string): Promise<boolean> {
    const body = text.trim();
    if (!body) return false;
    const kind = key.startsWith('g:') ? ('group' as const) : ('private' as const);
    const chat = this.#conversations?.get(key, kind, key.slice(2), '');
    const channel = [...this.#outbound.keys()][0];
    const out = channel ? this.#outbound.get(channel) : undefined;
    if (!out) {
      log.error(`没有 ${channel ?? '(空)'} 的出站端口，发不出去`);
      return false;
    }
    try {
      await out.send({ channel: channel!, chatKey: key }, [{ type: 'text', text: body }]);
      this.#gate.noteSend(key);
      if (chat) {
        chat.lastSpoke = this.#now();
        this.#conversations?.record(key, { role: 'me', name: chat.name, text: body, ts: this.#now() });
      }
      log.info(`控制台手动发出：${body.slice(0, 24)} → ${key}`);
      return true;
    } catch (err) {
      log.error(`控制台发送失败：${(err as Error).message}`);
      return false;
    }
  }

  /**
   * App 渠道：手机 App 里发来的一句话。
   *
   * 和 QQ 的差别只在出口 —— 回复只入库、不出站，App 自己轮询 /api/history 取。
   * 会话键是 `a:<personId>`：同一个人的 QQ 与 App 是两份对话、**一份记忆**
   * （记忆挂在 personId 上，不挂在会话上）。
   */
  async appChat(
    key: string,
    text: string,
  ): Promise<{ ok: boolean; replies: string[]; reason?: string }> {
    if (!key.startsWith('a:')) return { ok: false, replies: [], reason: 'key 要是 a:<personId>' };
    const body = text.trim();
    if (!body) return { ok: false, replies: [], reason: '空消息' };
    const replier = this.#replier;
    if (!replier) return { ok: false, replies: [], reason: '没配模型（llm.apiKey 为空）' };

    const personId = key.slice(2);
    const now = this.#now();
    const conv = this.#conversations?.get(key, 'app', personId, '我');
    // App 里没有"群里谁在说话"，atMe 恒真 —— 这条就是冲我说的
    const ev: Incoming = {
      key,
      chatKind: 'private',
      chatId: personId,
      channel: 'app',
      externalId: personId,
      personId,
      messageId: '',
      name: '我',
      text: body,
      atMe: true,
      mentionedName: false,
      answeredMe: false,
      ts: now,
      images: [],
    };
    // 快照在记录之前：同一句不能既出现在 history 里，又当成本轮那句再说一遍
    const history = this.#conversations?.window(key) ?? [];
    this.#conversations?.record(key, { role: 'them', name: '我', text: body, ts: now });
    this.#archive?.append(key, { ts: now, externalId: '', name: '我', text: body });

    const res = await replier.compose({
      ev,
      kind: 'app',
      chatName: conv?.name || '我',
      history,
      isOwner: this.#isOwner(ev),
      ownerHere: this.#isOwner(ev),
      selfName: this.#selfName(ev),
      isNight: this.#isNight(),
      burst: 1,
      forceRole: 'replied',
    });

    if (!res.text) {
      this.#conversations?.noteTurn(key, false);
      log.think(`App：模型没说话（注入记忆 ${res.memoryChars} 字符）→ ${key}`);
      return { ok: true, replies: [] };
    }
    const bubbles = res.bubbles.length ? res.bubbles : [res.text];
    for (const b of bubbles) {
      this.#conversations?.record(key, {
        role: 'me',
        name: conv?.name || '我',
        text: b,
        ts: this.#now(),
      });
    }
    this.#conversations?.noteTurn(key, true);
    if (conv) this.#remember(ev, conv, true);
    log.info(`App：${bubbles.length} 条｜注入记忆 ${res.memoryChars} 字符 → ${key}`);
    return { ok: true, replies: bubbles };
  }

  /**
   * 发出去了就立刻写进会话，写完当场核对一遍。
   *
   * 之前踩过的坑：第三条气泡发出去、记录还在防抖队列里，进程就崩了 ——
   * 复读的时候鱼自己看不见那半句，用户看到的是"它明明说过"。
   * 现在写一条落一条（AppendLog 直接 appendFileSync），写失败或核对不上就打 warn，
   * 下次再丢能在日志里当场看见，而不是靠人去翻聊天记录。
   */
  #recordSent(key: string, name: string, text: string): void {
    try {
      this.#conversations?.record(key, { role: 'me', name, text, ts: this.#now() });
    } catch (err) {
      log.warn(`发出去了但记录失败：${key}｜${(err as Error).message}`);
      return;
    }
    const win = this.#conversations?.window(key) ?? [];
    const hit = win.some((m) => m.role === 'me' && m.text === text);
    if (!hit) log.warn(`发出去了但没进记录：${key}「${text.slice(0, 24)}」`);
  }

  async #say(
    ev: Incoming,
    chat: ChatState,
    extra: { structuredText?: string; burst: number; quoteId?: string; history?: StoredMsg[]; ownerHere?: boolean },
  ): Promise<void> {
    if (!this.#replier) {
      await this.#echoOut(ev, chat);
      return;
    }
    const out = this.#outbound.get(ev.channel);
    if (!out) {
      log.error(`没有 ${ev.channel} 的出站端口`);
      return;
    }
    let text: string | null = null;
    let bubbles: string[] = [];
    let stickerTag: string | null = null;
    let wantVoice = false;
    let chars = 0;
    // 群聊语音（m01095）：只有主人点名要（voiceGate 的 must 分支）才在这一轮提示 [语音]；
    // 私聊不在这里提示，沿用原来的 must 自动合成路径，行为不变。
    const voiceMust =
      chat.kind === 'group' && this.#voice
        ? this.#voice.must(ev.text, { kind: chat.kind, isOwner: this.#isOwner(ev) })
        : false;
    try {
      const res = await this.#replier.compose({
        ev,
        kind: chat.kind,
        chatName: chat.name,
        // 本轮这批由 #process 传进来（快照在记录之前取）；没有就直接读窗口
        history: extra.history ?? (this.#conversations?.window(ev.key) ?? []),
        isOwner: this.#isOwner(ev),
        ownerHere: extra.ownerHere ?? this.#isOwner(ev),
        selfName: this.#selfName(ev),
        isNight: this.#isNight(),
        structuredText: extra.structuredText,
        burst: extra.burst,
        voiceMust,
      });
      text = res.text;
      bubbles = res.bubbles;
      stickerTag = res.stickerTag;
      wantVoice = res.wantVoice;
      chars = res.memoryChars;
      if (text === null) {
        log.think(`模型选择不说（注入记忆 ${chars} 字符）`);
        return;
      }
      log.think(
        `注入记忆 ${chars} 字符｜回复 ${text.length} 字` +
          (bubbles.length > 1 ? `｜${bubbles.length} 条气泡` : '') +
          (stickerTag ? `｜想发表情：${stickerTag}` : ''),
      );
    } catch (err) {
      log.error(`生成失败：${(err as Error).message}`);
      return;
    }

    const target: ReplyTarget = { channel: ev.channel, chatKey: ev.key };

    // 语音：模型写了 [语音]，或者对方点名要 → 合成一条 mp3，替掉最长的那句
    // （太短的一句听着像被吞了半句，所以挑长的念）
    let voiceFile: string | null = null;
    if (this.#voice && bubbles.length) {
      // 群聊只走「主人点名」这一条（voiceMust 已按 voiceGate 算过，见 #say 开头）；
      // 模型自己在群里写 [语音] 不算触发。私聊保持原逻辑：模型想发，或点名要。
      const requested =
        chat.kind === 'group'
          ? voiceMust
          : wantVoice || this.#voice.must(ev.text, { kind: chat.kind, isOwner: this.#isOwner(ev) });
      if (requested) {
        let pick = 0;
        for (let i = 1; i < bubbles.length; i++) if (bubbles[i]!.length > bubbles[pick]!.length) pick = i;
        if (bubbles[0]!.length >= 6) pick = 0;
        const vctx = { kind: chat.kind, isOwner: this.#isOwner(ev) };
        voiceFile = await this.#voice.speak(bubbles[pick]!, vctx).catch((err: Error) => {
          log.warn(`语音没合成出来，这句改成打字：${err.message}`);
          return null;
        });
        if (voiceFile) bubbles.splice(pick, 1);
      }
    }

    // 群里被 @ 或对方回了我，六成概率引用那条 —— 引用是"接话"的意思，不是每句都挂
    // 只在群聊里做：私聊本来就一对一，带个引用框显得像客服工单
    const quoteId =
      extra.quoteId && chat.kind === 'group' && this.#rng() < this.#cfg.behavior.reply.quoteChance
        ? extra.quoteId
        : undefined;
    if (quoteId) log.think(`引用回复 ${quoteId}`);

    // 先"看完再动手"：这一段是拟人的第一层，缺了它回话像秒回机器人
    await sleep(readDelay(this.#cfg, this.#rng));

    // 一条一条发：每条按下长度算打字时间，发完再空一下
    for (let i = 0; i < bubbles.length; i++) {
      await sleep(typingDelay(bubbles[i]!.length, this.#cfg, this.#isNight(), this.#rng));
      const segs: Outgoing[] = [];
      if (i === 0 && quoteId) segs.push({ type: 'reply', id: quoteId });
      segs.push({ type: 'text', text: bubbles[i]! });
      await out.send(target, segs);
      chat.lastSpoke = this.#now();
      this.#recordSent(ev.key, chat.name, bubbles[i]!);
      if (i < bubbles.length - 1) await sleep(gapDelay(this.#cfg, this.#rng));
    }

    if (voiceFile) {
      await out.send(target, [{ type: 'voice', file: voiceFile }]);
      log.think(`发了条语音：${voiceFile}`);
      this.#recordSent(ev.key, chat.name, '[语音]');
    }

    // 表情单独一条。挑不到就不发 —— 空图会让整条消息发不出去
    if (stickerTag && this.#sticker) {
      const picked = this.#sticker(stickerTag);
      if (picked) {
        await out.send(target, [{ type: 'sticker', file: picked }]);
        log.think(`发了张表情：${picked}（要的是「${stickerTag}」）`);
      }
    }

    this.#gate.noteSend(ev.key);
  }

  /**
   * 演一段。只由人点，不定时开场 —— 定时器那条路留给主动搭话。
   */
  async #tellStory(ev: Incoming, req: StoryRequest): Promise<void> {
    const out = this.#outbound.get(ev.channel);
    if (!out || !this.#replier) return;
    const chat = this.#conversations?.get(ev.key, ev.chatKind, ev.chatId, chatNameOf(ev)) ?? this.chatOf(ev.key, ev.chatKind, ev.chatId, chatNameOf(ev));
    const target: ReplyTarget = { channel: ev.channel, chatKey: ev.key };
    log.think(`他要听故事${req.topic ? `：${req.topic}` : '（题材随意）'}${req.style ? `，要${req.style}的` : ''}`);
    const sendFailure = async () => {
      const text = '故事这次没编出来';
      await out.send(target, [{ type: 'text', text }]);
      chat.lastSpoke = this.#now();
      this.#conversations?.record(ev.key, { role: 'me', name: chat.name, text, ts: this.#now() });
      this.#gate.noteSend(ev.key);
    };

    let res: { text: string | null; bubbles: string[]; memoryChars: number };
    try {
      res = await this.#replier.composeStory({
        ev,
        kind: chat.kind,
        chatName: chat.name,
        history: this.#conversations?.window(ev.key) ?? [],
        selfName: this.#selfName(ev),
        isNight: this.#isNight(),
        topic: req.topic,
        style: req.style,
      });
    } catch (err) {
      log.error(`故事没编出来：${(err as Error).message}`);
      await sendFailure();
      return;
    }
    if (!res.text) {
      log.think('模型没给出故事');
      await sendFailure();
      return;
    }
    log.think(`故事 ${res.text.length} 字｜注入记忆 ${res.memoryChars} 字符`);

    // 故事也要有节奏：一段段发出来，别一次性糊上去
    await sleep(readDelay(this.#cfg, this.#rng));
    for (let i = 0; i < res.bubbles.length; i++) {
      await sleep(typingDelay(res.bubbles[i]!.length, this.#cfg, this.#isNight(), this.#rng));
      await out.send(target, [{ type: 'text', text: res.bubbles[i]! }]);
      chat.lastSpoke = this.#now();
      this.#conversations?.record(ev.key, {
        role: 'me',
        name: chat.name,
        text: res.bubbles[i]!,
        ts: this.#now(),
      });
    }
    this.#gate.noteSend(ev.key);
  }

  /** 没有 replier 时的固定文本出口（联通测试） */
  async #echoOut(ev: Incoming, chat: ChatState): Promise<void> {
    log.think(
      `窗口 ${this.#conversations?.window(ev.key).length ?? 0} 条；没有 replier，回固定文本`,
    );
    if (this.#echo === null) return;
    const out = this.#outbound.get(ev.channel);
    if (!out) {
      log.error(`没有 ${ev.channel} 的出站端口`);
      return;
    }
    const target: ReplyTarget = { channel: ev.channel, chatKey: ev.key };
    await out.send(target, [{ type: 'text', text: this.#echo }]);
    this.#gate.noteSend(ev.key);
    chat.lastSpoke = this.#now();
    this.#conversations?.record(ev.key, {
      role: 'me',
      name: chat.name,
      text: this.#echo,
      ts: this.#now(),
    });
  }

  // ─────────────────────────── 小工具 ───────────────────────────

  #ownerIds(): string[] {
    return String(this.#cfg.behavior.owner ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  /**
   * 拥有者 = 一个人，不是一串 id。
   *
   * `behavior.owner` 里可以写 `10001`（默认走 qq 渠道），也可以写 `qq:10001`、
   * `app:me`。启动时统一解析成 personId —— 一旦他把 QQ 和 App 绑在一起，
   * 两个渠道来的消息落在同一个 personId 上，权限跟着人走，不跟着账号走。
   *
   * 解析结果缓存；绑定/解绑会改身份表，那时必须作废（`#ownerCache = undefined`）。
   */
  #ownerPersons(): Set<PersonId> {
    if (this.#ownerCache) return this.#ownerCache;
    // tenant.json 是权威；没有这套存储时才退回 config 的引导值
    const set = this.#owners
      ? new Set<PersonId>(this.#owners.list())
      : resolveOwnerPersons(this.#cfg.behavior.owner, this.#identities, this.#cfg.behavior.ownerChannel);
    this.#ownerCache = set;
    return set;
  }

  #isOwner(ev: Incoming): boolean {
    // 只剩一条路：适配器给 externalId，core 解析成 personId，主人名单比 personId。
    // 没有"数值 id 兜底"了 —— 那种兜底只对 QQ 成立，正是要清掉的东西。
    return ev.personId ? this.#ownerPersons().has(ev.personId) : false;
  }

  #selfName(ev: Incoming): string {
    return this.#selfNames()[0] ?? ev.name;
  }

  #selfNames(): string[] {
    // M4 接 store 之后换成真实昵称；现在只认 config
    return [''].concat(this.#cfg.behavior.names ?? []).map((s) => s.trim()).filter(Boolean);
  }

  #isNight(): boolean {
    const p = this.#cfg.behavior.presence;
    const parse = (s: string) => {
      const [h, m] = s.split(':').map(Number);
      return (h || 0) * 60 + (m || 0);
    };
    const now = new Date(this.#now());
    const cur = now.getHours() * 60 + now.getMinutes();
    const start = parse(p.sleepStart);
    const end = parse(p.sleepEnd);
    return start <= end ? cur >= start && cur < end : cur >= start || cur < end;
  }
}
