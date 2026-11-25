import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, type Config } from '../config.ts';
import type { OneBotClient } from '../onebot/client.ts';
import { type Chat, type StoredMessage, Store } from '../store/store.ts';
import { readPersona } from '../store/persona.ts';
import { Gate, type Incoming } from './decide.ts';
import { buildMessages, buildPersonSummaryPrompt, type LlmMessage } from './prompt.ts';
import { chat as llmChat, visionChat, loadImage, extractJson, stripThink, LlmError, type ImageLoad } from './llm.ts';
import { availableTags, pickSticker, saveSticker, stickerSegment, type Sticker } from './stickers.ts';
import { getPending, rememberImage } from '../store/pending.ts';
import {
  append as archiveAppend,
  names as archiveNames,
  prune as archivePrune,
  query as archiveQuery,
  type ArchiveLine,
} from '../store/archive.ts';
import { describeRequest, formatMaterial, parseStoryRequest, STYLE_LABEL, styleHint } from './story.ts';
import * as H from './humanize.ts';
import { log } from '../log.ts';
import type { MessageEvent } from '../onebot/types.ts';
import { hasAtMe, imageSources, replyToId, toPlainText, type ImageSource, type MessageSegment, type NoticeEvent } from '../onebot/types.ts';
import { isCommand, runCommand, type CommandResult } from './commands.ts';
import { Reminders, type Reminder } from './reminders.ts';
import { Proactive, inQuietHours } from './proactive.ts';
import { humanWhen, parseWhen } from './when.ts';
import { listStickers } from './stickers.ts';
import { noteVoiceSent, recordSegment, synthesize, voiceGate, type VoiceSituation } from './voice.ts';

/** "10001, 10002" → ["10001", "10002"] */
export function ownerIds(raw: string): string[] {
  return String(raw || '')
    .split(/[,，;；\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export type ActivityEvent =
  | { type: 'incoming'; key: string; name: string; text: string; ts: number; kind: 'private' | 'group' }
  | { type: 'outgoing'; key: string; text: string; ts: number; kind: 'private' | 'group' }
  | { type: 'skip'; key: string; reason: string; ts?: number }
  | { type: 'error'; key: string; message: string };

type Burst = { queue: Incoming[]; timer: NodeJS.Timeout | null };

/** 这一轮编故事用的素材（已经格式化好，直接进提示词） */
type StoryPlan = {
  material: string;
  count: number;
  targetName?: string;
  askedCount: number;
  hint: string;
  styleLabel?: string;
};

export type RunnerOptions = {
  cfg: Config;
  client: OneBotClient;
  store: Store;
  selfId: number;
  selfName: string;
  groupNames?: Map<string, string>;
  reminders: Reminders;
  onActivity?: (ev: ActivityEvent) => void;
};

/** 括号可能被模型写成全角，AI 在这上面翻过车，所以放宽到 6 种 */
const OPEN = '[\\[［【〔]';
const CLOSE = '[\\]］】〕]';
const SKIP_TOKEN = new RegExp(`${OPEN}\\s*(SKIP|skip|跳过)\\s*${CLOSE}`);
/** [表情] / [表情:开心] / 【表情：委屈】 都认 */
const STICKER_TOKEN = new RegExp(`${OPEN}\\s*表情(?:包)?\\s*(?:[:：])?\\s*([^\\]］】〕]{0,12})\\s*${CLOSE}`, 'g');
const SAVE_STICKER_TOKEN = new RegExp(`${OPEN}\\s*存表情\\s*(?:[:：])?\\s*([^\\]］】〕]{0,12})\\s*${CLOSE}`, 'g');
/** [提醒:2026-10-27 08:00|吃药]（顿号、竖线、冒号都认） */
const REMINDER_TOKEN = new RegExp(
  `${OPEN}\\s*提醒\\s*[:：]\\s*([^|｜\\]］】〕]{4,32})\\s*[|｜]\\s*([^\\]］】〕]{1,80})\\s*${CLOSE}`,
  'g',
);
/** [语音]：模型说"这句我想念出来" */
const VOICE_TOKEN = new RegExp(`${OPEN}\\s*语音\\s*${CLOSE}`, 'g');
/** 编故事时最多分几条发：故事是成段的，别按聊天短句的上限（3 条）砍掉后半截 */
const STORY_MAX_BUBBLES = 6;

/** 把漏网的内部标记全部清掉：模型写错的括号、没处理到的情况都在这里兜底 */
export function stripInternalTokens(text: string): string {
  return text
    .replace(STICKER_TOKEN, '')
    .replace(SAVE_STICKER_TOKEN, '')
    .replace(REMINDER_TOKEN, '')
    .replace(VOICE_TOKEN, '')
    .replace(SKIP_TOKEN, '')
    .replace(/[\[［【〔]\s*表情[^\]］】〕]*[\]］】〕]?/g, '')
    .replace(/[\[［【〔]\s*语音[^\]］】〕]*[\]］】〕]?/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export class Runner {
  /** 刚替主人存下来的表情，主人紧接着说"发出来看看"时优先用它（按会话记，避免多会话互相覆盖） */
  #justSaved = new Map<string, { sticker: Sticker; at: number }>();
  #o: RunnerOptions;
  #cfg: Config;
  #gate = new Gate();
  #bursts = new Map<string, Burst>();
  #chains = new Map<string, Promise<void>>();
  #sentIds = new Map<string, Set<number>>();
  #lastStickerTurn = new Map<string, number>();
  #inflight = 0;
  #maxInflight = 2;
  #summarizing = new Set<string>();
  /** 每个会话里，每个人攒了几次互动（够数就为他跑一次摘要） */
  #personPending = new Map<string, Map<number, number>>();
  #proactive: Proactive;
  #startedAt = Date.now();
  #pokeTimes: number[] = [];
  #selfId: number;
  #selfName: string;

  constructor(o: RunnerOptions) {
    this.#o = o;
    this.#cfg = o.cfg;
    this.#selfId = o.selfId;
    this.#selfName = o.selfName;
    this.#proactive = new Proactive(o.cfg);
    // 归档只留最近几天：启动清一次就够，写的时候不再检查
    if (this.#cfg.behavior.story.enabled) {
      const removed = archivePrune(this.#cfg.behavior.story.archiveDays);
      if (removed) log.info(`清掉 ${removed} 个过期聊天归档`);
    }
  }

  /** 登录完成后同步真实 QQ 号与昵称 */
  updateSelf(selfId: number, selfName: string): void {
    this.#selfId = selfId;
    this.#selfName = selfName;
  }

  /** 这个人是不是主人 */
  isOwnerUser(userId: number): boolean {
    return ownerIds(this.#cfg.behavior.owner).includes(String(userId));
  }

  get gate(): Gate {
    return this.#gate;
  }

  // ───────────────────────────── 入口 ─────────────────────────────

  handle(ev: MessageEvent): void {
    // 事件里带的 self_id 才是权威，登录信息还没回来时也不至于漏判
    if (Number(ev.self_id)) this.#selfId = Number(ev.self_id);
    const selfId = this.#selfId;
    if (!selfId || Number(ev.user_id) === selfId) return;
    if (ev.message_type !== 'private' && ev.message_type !== 'group') return;

    const text = toPlainText(ev);
    const hasImage = Array.isArray(ev.message) && ev.message.some((s) => s.type === 'image');
    if (!text && !hasImage) return;

    const kind = ev.message_type;
    const id = String(kind === 'group' ? ev.group_id : ev.user_id);
    const key = `${kind === 'group' ? 'g' : 'p'}:${id}`;
    const senderName = (ev.sender.card || ev.sender.nickname || String(ev.user_id)).trim();
    const chatName = kind === 'group'
      ? this.#o.groupNames?.get(id) || `群${id}`
      : senderName;

    const chat = this.#o.store.get(key, kind, id, chatName);

    // 主人用 / 开头的指令：直接执行，不进模型
    if (isCommand(text)) {
      if (this.isOwnerUser(Number(ev.user_id))) {
        log.info(`指令：${text}`);
        void this.#command(chat, key, text);
      }
      return;
    }

    // 有人说话了：主动搭话的"没人理"计数清零，排班重来
    chat.unanswered = 0;
    this.#proactive.touched(key);

    const atMe = hasAtMe(ev, selfId);
    const replyId = replyToId(ev);
    const answeredMe = replyId ? (this.#sentIds.get(key)?.has(Number(replyId)) ?? false) : false;
    const selfName = this.#selfName;
    const myNames = [selfName, ...(this.#cfg.behavior.names ?? [])].map((n) => n.trim()).filter(Boolean);
    const mentionedName = myNames.some((n) => text.includes(n));

    const hasStickerImage = imageSources(ev).some((i) => i.isSticker);
    const displayText = text || (hasStickerImage ? '[表情包]' : '[图片]');

    // 这条消息 @ 了谁（不含自己、不含 @全体成员）：编故事时「根据 @谁 写」认的就是他
    const atTargets = Array.isArray(ev.message)
      ? ev.message
          .filter((s) => s.type === 'at')
          .map((s) => Number((s.data as { qq?: string | number } | undefined)?.qq))
          .filter((n) => Number.isFinite(n) && n > 0 && n !== selfId)
      : [];

    const msg: Incoming = {
      key,
      messageId: Number(ev.message_id),
      userId: Number(ev.user_id),
      name: senderName,
      text: displayText,
      atMe,
      mentionedName,
      answeredMe,
      ts: Date.now(),
      images: imageSources(ev),
      hasSticker: imageSources(ev).some((i) => i.subType === 1),
      replyToMessageId: replyId ? Number(replyId) : undefined,
      atTargets: atTargets.length ? atTargets : undefined,
    };

    // 先落盘，控制台能实时看到
    this.#o.store.record(key, {
      role: 'them',
      name: senderName,
      text: displayText,
      ts: msg.ts,
      userId: msg.userId,
    });

    // 再写一份只增不删的归档：内存里只留最近 400 条，编故事要翻更早的只能靠它
    if (this.#cfg.behavior.story.enabled && displayText) {
      archiveAppend(key, { ts: msg.ts, userId: msg.userId, name: senderName, text: displayText });
    }

    log.chat(`${chat.kind === 'group' ? `[${chatName}] ` : ''}${senderName}`, displayText);
    this.#emit({ type: 'incoming', key, name: senderName, text: displayText, ts: msg.ts, kind });

    // 按人记：他露面了、攒够几次就为他跑一次摘要（只记他跟鱼之间的事）
    this.#noteInteraction(key, msg.userId, senderName);

    const burst = this.#bursts.get(key) ?? { queue: [], timer: null };
    burst.queue.push(msg);
    if (burst.timer) clearTimeout(burst.timer);
    burst.timer = setTimeout(() => {
      burst.timer = null;
      this.#enqueue(key, () => this.#process(key));
    }, 900);
    this.#bursts.set(key, burst);
  }

  // ─────────────────────────── 调度 ───────────────────────────

  #enqueue(key: string, task: () => Promise<void>): void {
    const prev = this.#chains.get(key) ?? Promise.resolve();
    const next = prev.then(task).catch((err) => log.error(`会话 ${key} 出错`, err));
    this.#chains.set(key, next);
  }

  async #acquire(): Promise<void> {
    while (this.#inflight >= this.#maxInflight) {
      await H.sleep(200);
    }
    this.#inflight++;
  }

  #release(): void {
    this.#inflight = Math.max(0, this.#inflight - 1);
  }

  // ───────────────────────── 主人指令 ─────────────────────────

  async #command(chat: Chat, key: string, text: string): Promise<void> {
    let out: string | CommandResult = '';
    try {
      out = runCommand({
        text,
        key,
        kind: chat.kind,
        chatId: chat.id,
        isOwner: true,
        store: this.#o.store,
        cfg: this.#cfg,
        reminders: this.#o.reminders,
        selfName: this.#selfName,
        uptimeMs: Date.now() - this.#startedAt,
        stickerCount: listStickers(this.#cfg).length,
        online: this.#o.client.online,
      });
    } catch (err) {
      log.error('指令执行失败', err);
      return;
    }
    const reply = typeof out === 'string' ? out : out.text;
    const voiceSay = typeof out === 'string' ? undefined : out.voice;
    const bubbles = reply ? reply.split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 8) : [];
    if (!bubbles.length && !voiceSay) return;
    await this.#send(chat, key, bubbles, H.nowIsNight(this.#cfg), null, undefined, voiceSay);
  }

  // ─────────────────────── 一轮完整处理 ───────────────────────

  async #process(key: string): Promise<void> {
    const burst = this.#bursts.get(key);
    if (!burst || !burst.queue.length) return;
    const batch = burst.queue.splice(0, burst.queue.length);

    const chat = this.#o.store.chats.get(key);
    if (!chat) return;

    if (this.#o.store.state.paused) {
      this.#emit({ type: 'skip', key, reason: '总开关已暂停' });
      return;
    }
    if (this.#o.store.isMuted(key)) {
      this.#emit({ type: 'skip', key, reason: '该会话已静音' });
      return;
    }

    const last = batch[batch.length - 1]!;

    // 群里短时间好几个人各说各的时，不能把所有话都算到最后一个人头上。
    // 给每条标上说话人、把@你/回复你的那条标出来，模型才分得清谁说了什么。
    const distinctNames = new Set(batch.map((b) => b.name));
    const multiSpeaker = chat.kind === 'group' && batch.length > 1 && distinctNames.size > 1;
    const structuredText = multiSpeaker
      ? batch
          .map((b) => {
            let tag = '';
            if (b.atMe) tag = '（@你）';
            else if (b.answeredMe) tag = '（回复你）';
            return `${b.name}：${b.text}${tag}`;
          })
          .join('\n')
      : undefined;
    // 被@或回复你的那条才是该引用回复的，不一定是 batch 里最后一条
    let atMeMsg: Incoming | null = null;
    for (let i = batch.length - 1; i >= 0; i--) {
      const b = batch[i]!;
      if (b.atMe || b.answeredMe) { atMeMsg = b; break; }
    }
    // 这一批里有没有主人说话：存表情、定闹钟这类"能改东西"的动作只认它
    const ownerHere = batch.some((b) => this.isOwnerUser(b.userId));
    // 合批可能混了好几句，@ 过的人都收进来（编故事时优先用最后一个 @）
    const atTargets = [...new Set(batch.flatMap((b) => b.atTargets ?? []))];

    const merged: Incoming = {
      ...last,
      text: batch.map((b) => b.text).join('\n'),
      atMe: batch.some((b) => b.atMe),
      mentionedName: batch.some((b) => b.mentionedName),
      answeredMe: batch.some((b) => b.answeredMe),
      images: batch.flatMap((b) => b.images),
      hasSticker: batch.some((b) => b.hasSticker),
      atTargets: atTargets.length ? atTargets : undefined,
    };

    const isNight = H.nowIsNight(this.#cfg);
    const decision = this.#gate.decide({ cfg: this.#cfg, chat, msg: merged, isNight, selfName: this.#selfName });

    if (!decision.reply) {
      log.think(`不回（${merged.name}）：${decision.reason}`);
      this.#emit({ type: 'skip', key, reason: decision.reason });
      return;
    }

    // 群聊偶尔只用表情回应，不说话
    if (
      chat.kind === 'group' &&
      !merged.atMe &&
      Math.random() < this.#cfg.behavior.humanize.reactInsteadChance
    ) {
      const ok = await this.#o.client.emojiLike(merged.messageId, '128');
      if (ok) {
        log.think('用表情回应代替说话');
        this.#gate.noteSend(key);
        chat.lastSpoke = Date.now();
        return;
      }
    }

    await this.#acquire();
    try {
      await this.#reply(key, chat, merged, batch.length, isNight, {
        structuredText,
        replyToMessageId: atMeMsg?.messageId,
        ownerHere,
      });
    } finally {
      this.#release();
    }
  }

  async #reply(
    key: string,
    chat: Chat,
    msg: Incoming,
    burstCount: number,
    isNight: boolean,
    ctx?: { structuredText?: string; replyToMessageId?: number; ownerHere?: boolean },
  ): Promise<void> {
    const window = this.#cfg.behavior.memory.window;
    // 存表情/闹钟这类会改东西的动作只认主人。合批窗口里主人在说话就算数（哪怕最后一句是别人说的）
    const ownerHere = ctx?.ownerHere ?? this.isOwnerUser(msg.userId);
    const recent = this.#o.store.recent(key, window + burstCount);
    // batch 已经落进 store，最后 burstCount 条就是这次要回的，正文放到 tail 里给模型
    const history = recent.slice(0, Math.max(0, recent.length - burstCount));

    // 「根据 @薄荷 最近 20 条写个社死篇」这类请求：素材现在去归档里取，
    // 故事本身不写进记忆（下面 #send 会带 remember:false）
    const storyPlan = this.#storyPlan(key, msg);
    const isStory = Boolean(storyPlan);

    const images = await this.#imagesForReply(msg);
    const caption = images.dataUrls.length ? await this.#describeImages(images.dataUrls) : null;

    // 是不是"该出声"的时候：你点了语音 / 深夜 / 对方难受 / 睡前。
    // 不允许时 prompt 里根本不会出现 [语音] 这个选项
    const voice = voiceGate(this.#cfg, {
      incoming: msg.text,
      kind: chat.kind,
      isOwner: this.isOwnerUser(msg.userId),
      isNight,
    });
    if (voice.allow) log.think(`这轮可以用语音（${voice.why}）`);

    const build = (imgs: { dataUrls: string[]; count: number; caption?: string | null }): LlmMessage[] =>
      buildMessages({
        persona: readPersona(),
        chat,
        history,
        selfName: this.#selfName,
        now: new Date(),
        isNight,
        isOwner: this.isOwnerUser(msg.userId),
        ownerHere,
        personFacts: msg.userId
          ? {
              name: msg.name,
              uin: msg.userId,
              facts: this.#o.store
                .personFactCards(msg.userId, this.#cfg.behavior.memory.personFactsMax ?? 12)
                .filter((f) => f.kind !== 'background')
                .map((f) => (f.source ? `据${f.source}说：${f.text}` : f.text)),
              background: this.#o.store
                .personFactCards(msg.userId, this.#cfg.behavior.memory.personFactsMax ?? 12)
                .filter((f) => f.kind === 'background')
                .map((f) => f.text),
            }
          : undefined,
        trigger: {
          name: msg.name,
          userId: msg.userId,
          text: msg.text,
          atMe: msg.atMe,
          mentionedName: msg.mentionedName,
          answeredMe: msg.answeredMe,
          burst: burstCount,
          groupName: chat.name,
          structuredText: ctx?.structuredText,
        },
        images: imgs,
        stickerTags: availableTags(this.#cfg),
        justSavedTag: this.#recentSaved(key)?.tags.find((t) => t !== '主人给的') ?? null,
        voiceAllowed: voice.allow,
        voiceMust: Boolean(voice.must),
        story: storyPlan ?? undefined,
      });

    const withCaption = { dataUrls: [] as string[], count: images.count, caption };

    let messages = build(caption ? withCaption : images);

    // 有图且配了视觉模型 → 走多模态；看图失败就当"没加载出来"，绝不拿文本模型瞎编图里有什么
    // 编故事那一轮单独给大预算；正文被截断（半截话）时让 chat() 自己加预算重试一次
    const replyOpts = {
      maxTokens: isStory ? this.#cfg.llm.storyMaxTokens : undefined,
      retryOnTruncate: true,
    };
    const run = async (msgs: LlmMessage[]): Promise<string> => {
      // 有文字描述就直接走文本模型；只有没法描述（或没配视觉模型）时才把图塞进去
      if (caption || !images.dataUrls.length) return (await llmChat(this.#cfg, msgs, replyOpts)).text;
      try {
        const res = await visionChat(this.#cfg, msgs);
        if (res.truncated) log.warn(`看图回复被截断（${res.text.length} 字），照原样发`);
        return res.text;
      } catch (err) {
        log.warn(`看图失败，当看不见处理：${(err as Error).message}`);
        messages = build({ dataUrls: [], count: images.count });
        return (await llmChat(this.#cfg, messages, replyOpts)).text;
      }
    };

    let text: string;
    try {
      text = await run(messages);
      log.think(`模型 ${text.length} 字${images.count ? (caption ? ' · 看图说' : images.dataUrls.length ? ' · 带图' : ' · 没看图') : ''}`);
      this.#logPrompt(key, messages, text);
    } catch (err) {
      const m = err instanceof LlmError ? err.message : String((err as Error).message ?? err);
      log.error(`生成失败：${m}`);
      this.#emit({ type: 'error', key, message: m });
      return;
    }

    if (SKIP_TOKEN.test(text) && text.replace(SKIP_TOKEN, '').trim().length < 4) {
      log.think('模型选择不说话');
      this.#emit({ type: 'skip', key, reason: '模型判断不说' });
      return;
    }

    // 模型自己定的闹钟：[提醒:2026-10-27 08:00|吃药]
    // 只有主人能定：别人让"提醒我"不算，标记摘掉，免得漏出去一串方括号
    if (text.includes('[提醒:')) {
      if (!ownerHere) {
        text = text.replace(REMINDER_TOKEN, '').trim();
        log.warn('不是主人要定闹钟，[提醒] 已忽略');
      } else {
        REMINDER_TOKEN.lastIndex = 0;
        let hit: RegExpExecArray | null;
        while ((hit = REMINDER_TOKEN.exec(text))) {
          const when = hit[1]!.trim();
          const what = hit[2]!.trim();
          const parsed = parseWhen(when, new Date());
          if (!parsed || parsed.at <= Date.now() + 15_000) {
            log.warn(`闹钟时间没看懂或已经过去：${when}`);
            continue;
          }
          this.#o.reminders.add({ key, kind: chat.kind, chatId: chat.id, text: what, at: parsed.at });
          log.ok(`定了闹钟：${humanWhen(parsed.at)} ${what}`);
        }
        text = text.replace(REMINDER_TOKEN, '').trim();
      }
    }

    // 主人让它把刚发的图存成表情 —— 真存，不能只是嘴上答应。
    // 只有主人能触发：群里别人喊"存这个"一律不存，标记也一起摘掉，别把方括号漏到消息里
    let didSave = false;
    const wantsSave = SAVE_STICKER_TOKEN.test(text);
    SAVE_STICKER_TOKEN.lastIndex = 0;
    if (wantsSave && !ownerHere) {
      text = text.replace(SAVE_STICKER_TOKEN, '').trim();
      log.warn('不是主人要存表情，[存表情] 已忽略');
    } else if (wantsSave) {
      const hit = SAVE_STICKER_TOKEN.exec(text);
      const tag = hit?.[1]?.trim() || undefined;
      text = text.replace(SAVE_STICKER_TOKEN, '').trim();
      // 主人引用回复某条带图消息说"存"时，被引用的才是要存的，不是会话里最新的
      if (msg.replyToMessageId) {
        const refMsg = await this.#o.client.getMsg(msg.replyToMessageId);
        if (refMsg) {
          const refImgs = imageSources(refMsg);
          const refSticker = refImgs.find((i) => i.isSticker) ?? refImgs[0];
          if (refSticker) {
            const loaded = await loadImage(refSticker);
            if (loaded.bytes) {
              const fmt = loaded.dims?.format ?? '';
              const ext = fmt === 'jpeg' || !fmt ? 'jpg' : fmt;
              rememberImage(key, { buf: loaded.bytes, ext, kind: 'sticker' });
              log.think('用被引用消息的图存表情');
            }
          }
        }
      }
      const pending = getPending(key);
      if (!pending) {
        log.warn('它想存表情，但这个会话没有可存的图');
      } else if (this.#alreadySaved(key, pending.path)) {
        // 同一张已经存过了，就别再"存好啦"一遍
        log.think('这张已经存过了，忽略重复的 [存表情]');
      }       else {
        // 模型没给标签时，用视觉模型自动识别情绪，之后 [表情:情绪] 能找到
        let finalTag = tag;
        if (!finalTag) {
          const tagged = await this.#tagStickerFromFile(pending.path);
          if (tagged) { finalTag = tagged; log.think(`视觉识别表情标签：${tagged}`); }
        }
        const saved = saveSticker(this.#cfg, pending.path, finalTag);
        if (saved) {
          didSave = true;
          this.#justSaved.set(key, { sticker: saved, at: Date.now() });
          log.ok(`存了一张表情包：${saved.file}`);
          // 不再 addFact：justSavedTag 机制已防重复存，这条 fact 会堆积成噪音记忆
        } else this.#emit({ type: 'error', key, message: '存表情失败' });
      }
    }

    // 兜底：它嘴上说"存好了"却没加标记，那就替它真存一次，别让它撒谎（同样只认主人）
    if (!didSave && ownerHere && /存(起来|好|下|住)|保存/.test(text)) {
      const pending = getPending(key);
      if (pending) {
        const saved = saveSticker(this.#cfg, pending.path, undefined);
        if (saved) {
          this.#justSaved.set(key, { sticker: saved, at: Date.now() });
          // 不再 addFact：同上，justSavedTag 已处理，避免噪音记忆堆积
          log.ok(`（它没说标记，替它存了）${saved.file}`);
        }
      }
    }

    // 模型可能想扔张表情包
    let stickerTag: string | null = null;
    if (STICKER_TOKEN.test(text)) {
      STICKER_TOKEN.lastIndex = 0;
      const m = STICKER_TOKEN.exec(text);
      stickerTag = m?.[1]?.trim() ?? '';
      text = text.replace(STICKER_TOKEN, '').trim();
    }

    let bubbles = this.#prepare(text, chat, isStory);

    // 模型想用语音说这句：[语音] 只作用于第一条气泡。
    // 不在允许的时候它要是还敢写，就当没看见。
    let wantVoice = false;
    if (!isStory && VOICE_TOKEN.test(text)) {
      VOICE_TOKEN.lastIndex = 0;
      if (voice.allow) wantVoice = true;
      else log.think('不是发语音的时候，[语音] 当没写');
    }

    // 念哪一条：语音太短（就俩字）听着像被吞了半句，QQ 那头的自动转文字也常常只接住最后两个字。
    // 首条够长就用首条，太短就换最长的那条；换出来的那条从文字里摘掉，避免同一句话说两遍。
    let voiceText: string | null = null;
    if ((wantVoice || voice.must) && bubbles.length) {
      let best = 0;
      for (let i = 1; i < bubbles.length; i++) {
        if (bubbles[i]!.length > bubbles[best]!.length) best = i;
      }
      const pick = bubbles[0]!.length >= 6 ? 0 : best;
      voiceText = bubbles[pick]!;
      if (pick > 0) {
        bubbles = [voiceText, ...bubbles.filter((_, i) => i !== pick)];
        log.think(`第一条才 ${bubbles[1]!.length} 字，改念最长的那条（${voiceText.length} 字）`);
      }
      if (!wantVoice) log.think('对方要的是语音，模型没写标记，替它念出来');
    }

    // 主人说"发/发那个/看看"且这个会话刚存过 → 直接发刚存的那张，不靠模型输出 [表情]
    const recentSaved = this.#recentSaved(key);
    const wantRecent =
      !isStory && Boolean(recentSaved) && /发|那个|刚才|看看/.test(msg.text) && msg.text.length < 12;

    const wantsSticker =
      wantRecent ||
      (!isStory &&
        this.#cfg.behavior.stickers.enabled &&
        (stickerTag !== null || (bubbles.length > 0 && this.#stickerAllowed(chat))));

    // 对方扔表情包过来，她也想扔回去
    const backSticker =
      !isStory &&
      msg.hasSticker &&
      this.#cfg.behavior.stickers.enabled &&
      bubbles.length <= 2 &&
      Math.random() < 0.45;

    let sticker: Sticker | null = null;
    if (wantRecent && recentSaved) {
      sticker = recentSaved;
      this.#lastStickerTurn.set(key, chat.turns);
    } else if (wantsSticker || backSticker) {
      sticker = pickSticker(this.#cfg, stickerTag ?? undefined, this.#recentSaved(key));
      if (sticker) this.#lastStickerTurn.set(key, chat.turns);
    }

    if (!bubbles.length && !sticker) return;

    // 防复读：和最近几条太像就重来一次（故事不参与，它本来就是成段的新内容）
    const recentMine = chat.messages.filter((m) => m.role === 'me').slice(-8).map((m) => m.text);
    if (!isStory && H.tooSimilar(text, recentMine)) {
      log.think('和之前说过的太像，重新生成');
      try {
        const again = await run([
          ...messages,
          { role: 'assistant', content: text },
          { role: 'user', content: '（刚那句你之前说过了，换一种说法重新说，短一点，别复述）' },
        ] as LlmMessage[]);
        const alt = this.#prepare(again, chat);
        if (alt.length && !H.tooSimilar(alt.join('，'), recentMine)) bubbles = alt;
      } catch {
        /* 重来失败就用原来的 */
      }
    }

    // 群里被@或对方回复了我，偶尔引用回复那条，像真人接话。
    // 引用的是真正@你/回复你的那条，不一定是 batch 最后一条。
    let replyTo: number | undefined;
    if (chat.kind === 'group' && (msg.atMe || msg.answeredMe) && Math.random() < 0.6) {
      replyTo = ctx?.replyToMessageId ?? msg.messageId;
    }
    await this.#send(chat, key, bubbles, isNight, sticker, replyTo, voiceText, voice.situation, {
      remember: !isStory,
    });
  }

  /** 表情包别刷屏：同一个会话至少隔几条文字才允许再发 */
  /** 这张本地图是不是已经作为表情存过（文件名里带内容哈希） */
  #alreadySaved(key: string, srcPath: string): boolean {
    const saved = this.#recentSaved(key);
    if (!saved) return false;
    try {
      const hash = crypto.createHash('sha1').update(fs.readFileSync(srcPath)).digest('hex').slice(0, 8);
      return saved.file.includes(hash);
    } catch {
      return false;
    }
  }

  #recentSaved(key: string): Sticker | null {
    const hit = this.#justSaved.get(key);
    return hit && Date.now() - hit.at < 30 * 60_000 ? hit.sticker : null;
  }

  /** 用视觉模型给刚存的表情包打情绪标签，之后用 [表情:情绪] 能找到 */
  async #tagStickerFromFile(filePath: string): Promise<string | null> {
    if (!this.#cfg.llm.vision.model) return null;
    try {
      const loaded = await loadImage({ file: filePath });
      if (!loaded.dataUrl) return null;
      const res = await visionChat(
        this.#cfg,
        [
          { role: 'system', content: '你看这张表情包，从这些情绪里选最合适的一个，只回这个词：开心、馋、累、委屈、无语、生气、怕、期待、惊讶。都不像就回"其他"。' },
          { role: 'user', content: [{ type: 'text', text: '这张表情包是什么情绪' }, { type: 'image_url', image_url: { url: loaded.dataUrl } }] },
        ],
        // 10 太紧：模型只要先吐一点思考或引号就把额度吃光，回来是空串（18:31~18:33 三次存图全空）
        { temperature: 0.2, maxTokens: 20 },
      );
      // 顺手把模型爱带的句号/引号剥掉，否则"开心。"对不上那 9 个词
      const t = stripThink(res.text).trim().replace(/[。！!，,、"「」\s]/g, '');
      const valid = ['开心', '馋', '累', '委屈', '无语', '生气', '怕', '期待', '惊讶'];
      return valid.includes(t) ? t : null;
    } catch (err) {
      log.warn(`视觉打标失败：${(err as Error).message}`);
      return null;
    }
  }

  #stickerAllowed(chat: Chat): boolean {
    const last = this.#lastStickerTurn.get(chat.key) ?? -99;
    if (chat.turns - last < this.#cfg.behavior.stickers.minTextBetween) return false;
    return Math.random() < this.#cfg.behavior.stickers.chanceAfter;
  }

  /** 需要看图时把图片下下来；没配视觉模型就只告诉模型"有几张图但看不到" */
  /** 让视觉模型先把图讲清楚，避免它一边聊天一边看图就只看个大概 */
  async #describeImages(dataUrls: string[]): Promise<string | null> {
    try {
      const res = await visionChat(
        this.#cfg,
        [
          {
            role: 'system',
            content:
              '你在帮人读图。用 1-3 句中文说清楚图里具体是什么：什么东西/什么角色或人物（认得出就说名字）、在做什么、有没有文字写了什么、什么氛围。只描述，不评价，不聊天，不要客套。',
          },
          {
            role: 'user',
            content: [
              { type: 'text', text: dataUrls.length > 1 ? '这几张图里都是什么' : '这张图里是什么' },
              ...dataUrls.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
            ],
          },
        ],
        { temperature: 0.2, maxTokens: 220 },
      );
      const text = res.text.trim().replace(/\s*\n+\s*/g, ' ');
      if (!text) return null;
      log.info(`看图：${text.slice(0, 60)}${text.length > 60 ? '…' : ''}`);
      return text;
    } catch (err) {
      log.warn(`看图失败，当看不见处理：${(err as Error).message}`);
      this.#o.onActivity?.({ type: 'error', key: '', message: `看图失败：${(err as Error).message}` });
      return null;
    }
  }

  async #imagesForReply(msg: Incoming): Promise<{ dataUrls: string[]; count: number; photos: number; stickers: number }> {
    const count = msg.images.length;
    if (!count) return { dataUrls: [], count: 0, photos: 0, stickers: 0 };

    const saidText = Boolean(msg.text && msg.text !== '[图片]' && msg.text !== '[表情包]');
    const loaded: { src: ImageSource; r: ImageLoad }[] = [];
    for (const src of msg.images.slice(0, 6)) {
      let r = await loadImage(src);
      // NapCat 有时只给一串 cache 文件名，得让它把图落到本地
      if (!r.dataUrl && src.file) {
        const got = await this.#o.client.getImage(src.file);
        if (got) r = await loadImage({ file: got.path });
      }
      if (!r.dataUrl) log.warn(`图片拿不到：${JSON.stringify(src)} → ${r.reason}`);
      loaded.push({ src, r });
    }

    // QQ 协议里表情包和照片长得一样（sub_type 都是 0、summary 为空），只能靠特征猜：
    // 没配文 + 小文件 + 接近正方 + 边长不像手机照片 → 当表情包，不解说
    const isSticker = (it: { src: ImageSource; r: ImageLoad }): boolean => {
      if (it.src.isSticker || it.r.dims?.format === 'gif') return true;
      if (saidText) return false;
      const d = it.r.dims;
      const bytes = it.r.bytes?.length ?? 0;
      if (!d) return false;
      const maxSide = Math.max(d.w, d.h);
      const ratio = d.w / d.h;
      const kb = bytes / 1024;
      const stickerish = kb > 0 && kb <= 200 && ratio >= 0.72 && ratio <= 1.4 && maxSide <= 1400;
      if (stickerish || maxSide <= 400) {
        log.think(`当作表情包：${d.w}x${d.h} ${Math.round(kb)}KB`);
        return true;
      }
      log.think(`当作照片：${d.w}x${d.h} ${Math.round(kb)}KB`);
      return false;
    };

    const stickers = loaded.filter(isSticker);
    const photos = loaded.filter((it) => !isSticker(it));

    // 留一份最新的，主人说"把这个存成表情"时才有东西可存
    const newest = stickers.at(-1) ?? photos.at(-1);
    if (newest?.r.bytes) {
      const fmt = newest.r.dims?.format ?? '';
      const ext = fmt === 'jpeg' || !fmt ? 'jpg' : fmt;
      rememberImage(msg.key, { buf: newest.r.bytes, ext, kind: isSticker(newest) ? 'sticker' : 'photo' });
    }

    if (!photos.length) {
      if (stickers.length) log.think(`${stickers.length} 个表情包（不解说）`);
      return { dataUrls: [], count, photos: 0, stickers: stickers.length };
    }
    if (!this.#cfg.llm.vision.model) return { dataUrls: [], count, photos: photos.length, stickers: stickers.length };

    const urls = photos.map((it) => it.r.dataUrl).filter((u): u is string => Boolean(u));
    if (!urls.length) {
      const why = photos.map((it) => it.r.reason).join('；');
      log.warn(`图片拿不到（${why}），按"看不到图"处理`);
      this.#o.onActivity?.({ type: 'error', key: msg.key, message: `图片拿不到：${why}` });
    } else if (urls.length < photos.length) {
      log.info(`有 ${photos.length - urls.length} 张图没拿到，剩下的正常看`);
    }
    return { dataUrls: urls, count, photos: photos.length, stickers: stickers.length };
  }

  /** 模型有时会把对话记录里的"我："一起抄进回复，削掉 */
  #stripSpeaker(text: string): string {
    let t = text.trim();
    const self = this.#selfName.replace(/[()（）]/g, '').trim();
    for (let i = 0; i < 3; i++) {
      const m = /^([^\n：:]{1,24})[：:]\s*/.exec(t);
      if (!m) break;
      const head = m[1]!.trim();
      const looksLikeMe =
        head === '我' ||
        head === this.#selfName ||
        (self.length > 1 && head.startsWith(self.slice(0, 3))) ||
        /^(大肥鱼|鱼鱼|小鱼干)/.test(head);
      if (!looksLikeMe) break;
      t = t.slice(m[0].length).trim();
    }
    return t;
  }

  /**
   * 这一轮是不是「编故事」：是就把素材从归档里捞好，不是返回 null。
   * 群里只认"被 @"的时候（私聊不设门槛）——没人叫它，它不该自己凑上来编。
   */
  #storyPlan(key: string, msg: Incoming): StoryPlan | null {
    const s = this.#cfg.behavior.story;
    if (!s || !s.enabled) return null;
    if (msg.key.startsWith('g:') && !msg.atMe) return null;

    const known = archiveNames(key, { days: 3 });
    const req = parseStoryRequest({
      text: msg.text,
      atTargets: msg.atTargets,
      known,
      selfNames: [this.#selfName, ...(this.#cfg.behavior.names ?? [])],
      defaultCount: s.defaultCount,
    });
    if (!req) return null;

    const askedCount = Math.max(1, Math.min(s.maxCount || 50, req.want));
    let lines: ArchiveLine[] = archiveQuery(key, {
      userId: req.targetU,
      sinceTs: req.sinceTs,
      limit: askedCount,
    });
    // 点名的人这些天没说过话：退回全群素材，别空手（提示词里会说"只凑到这么多，别硬凑"）
    if (!lines.length && req.targetU) {
      lines = archiveQuery(key, { sinceTs: req.sinceTs, limit: askedCount });
    }
    if (req.quote) {
      const q = req.quote;
      lines = lines.filter((l) => l.t.includes(q)).slice(-1);
    }

    let targetName = req.targetName;
    if (req.targetU && !targetName) {
      for (const [n, u] of known) {
        if (u === req.targetU) {
          targetName = n;
          break;
        }
      }
      if (!targetName && lines.length) targetName = lines[lines.length - 1]!.n || undefined;
    }

    log.think(`编故事：${describeRequest(req)} · 归档取到 ${lines.length} 条`);
    return {
      material: formatMaterial(lines),
      count: lines.length,
      targetName: req.targetU ? targetName : undefined,
      askedCount,
      hint: styleHint(req.style),
      styleLabel: req.style ? STYLE_LABEL[req.style] : undefined,
    };
  }

  #prepare(rawText: string, chat: Chat, story = false): string[] {
    const text = stripInternalTokens(rawText);
    const cleaned = H.cleanText(this.#stripSpeaker(text), this.#cfg);
    const banned = H.hitBanned(cleaned, this.#cfg.behavior.style.bannedPhrases);
    let body = cleaned;
    if (banned) {
      log.warn(`命中 AI 腔「${banned}」，已清理`);
      body = cleaned.replaceAll(banned, '').trim();
    }
    if (!body) return [];
    // 故事是成段的：切成几段发就完事，别 casualize 成聊天口吻、也别 thinkSplit 把长句劈两半
    if (story) {
      return H.splitBubbles(body, this.#cfg, STORY_MAX_BUBBLES)
        .map((b) => b.trim())
        .filter(Boolean)
        .slice(0, STORY_MAX_BUBBLES);
    }
    const bubbles = H.splitBubbles(body, this.#cfg)
      .map((b) => H.casualize(b))
      .filter((b) => b.length > 0);
    // 偶尔"想一半先发一条"
    if (bubbles.length === 1) {
      return H.thinkSplit(bubbles[0]!, this.#cfg.behavior.humanize.typoChance);
    }
    return bubbles.slice(0, this.#cfg.behavior.humanize.maxBubbles);
  }

  async #send(
    chat: Chat,
    key: string,
    bubbles: string[],
    isNight: boolean,
    sticker: Sticker | null = null,
    replyTo?: number,
    voiceText?: string | null,
    voiceSituation?: VoiceSituation | null,
    opts?: { remember?: boolean },
  ): Promise<void> {
    // 编故事那一轮：消息照发，但不进记忆（不占 400 条缓冲、不算 turns、以后也不会被当成"我说过的话"）
    const remember = opts?.remember !== false;
    await H.sleep(H.readDelay(this.#cfg));

    // 合成比打字慢，跟打字延迟并行跑：那边在"打字"，这边正好在"录语音"
    // 语气跟着情境走：深夜的"晚安"和哄人的"晚安"该是两种声音
    const voiceJob = voiceText ? synthesize(this.#cfg, voiceText, voiceSituation) : null;
    // voices 指令可能只发语音、不带文字，所以气泡为 0 时也要走一轮
    const total = Math.max(bubbles.length, voiceJob ? 1 : 0);

    for (let i = 0; i < total; i++) {
      const bubble = bubbles[i] ?? voiceText ?? '';
      await H.sleep(H.typingDelay(bubble.length, this.#cfg, isNight));
      let asVoice = false;
      try {
        const segs: MessageSegment[] = [];
        if (i === 0 && replyTo) segs.push({ type: 'reply', data: { id: replyTo } });

        if (i === 0 && voiceJob) {
          const r = await voiceJob;
          if (r.file) {
            segs.push(recordSegment(r.file));
            asVoice = true;
            noteVoiceSent();
          } else {
            log.think(`这条语音没合出来（${r.error ?? '未知原因'}），改成打字`);
          }
        }
        if (!asVoice) segs.push({ type: 'text', data: { text: bubble } });

        const id = chat.kind === 'group'
          ? await this.#o.client.sendGroup(chat.id, segs)
          : await this.#o.client.sendPrivate(chat.id, segs);
        if (id) {
          const set = this.#sentIds.get(key) ?? new Set<number>();
          set.add(id);
          if (set.size > 60) set.delete(set.values().next().value as number);
          this.#sentIds.set(key, set);
        }
        const shown = asVoice ? `[语音] ${bubble}` : bubble;
        log.sent(shown);
        // 记原文：下次拼 prompt 时它就是"我说过的一句话"，媒介不用记。故事轮不记
        if (remember) {
          this.#o.store.record(key, { role: 'me', name: this.#selfName, text: bubble, ts: Date.now() });
        }
        this.#emit({ type: 'outgoing', key, text: shown, ts: Date.now(), kind: chat.kind === 'group' ? 'group' : 'private' });
        this.#gate.noteSend(key);
        chat.lastSpoke = Date.now();
        if (remember) chat.turns++;
      } catch (err) {
        log.error(`发送失败：${(err as Error).message}`);
        this.#emit({ type: 'error', key, message: `发送失败：${(err as Error).message}` });
        return;
      }
      if (i < total - 1) await H.sleep(H.gapDelay(this.#cfg));
    }

    if (sticker) {
      await H.sleep(H.rand(300, 900));
      try {
        const segs = [stickerSegment(this.#cfg, sticker)];
        const id = chat.kind === 'group'
          ? await this.#o.client.sendGroup(chat.id, segs)
          : await this.#o.client.sendPrivate(chat.id, segs);
        if (id) {
          const set = this.#sentIds.get(key) ?? new Set<number>();
          set.add(id);
          this.#sentIds.set(key, set);
        }
        log.sent(`[表情包] ${sticker.file}`);
        if (remember) {
          this.#o.store.record(key, { role: 'me', name: this.#selfName, text: '[表情包]', ts: Date.now() });
        }
        this.#emit({ type: 'outgoing', key, text: '[表情包]', ts: Date.now(), kind: chat.kind === 'group' ? 'group' : 'private' });
        chat.lastSpoke = Date.now();
      } catch (err) {
        log.error(`表情包没发出去：${(err as Error).message}`);
        this.#emit({ type: 'error', key, message: `表情包没发出去：${(err as Error).message}` });
      }
    }

  }

  /** 这个人刚才说话了：更新露面时间，攒够次数就为他跑一次摘要 */
  #noteInteraction(key: string, userId: number, name: string): void {
    const uin = Number(userId);
    if (!Number.isFinite(uin) || uin <= 0 || uin === this.#selfId) return;
    this.#o.store.touchPerson(uin, name);
    const m = this.#personPending.get(key) ?? new Map<number, number>();
    m.set(uin, (m.get(uin) ?? 0) + 1);
    this.#personPending.set(key, m);
    const rounds = this.#cfg.behavior.memory.interactionRounds ?? 4;
    if (m.get(uin)! < rounds) return;
    // 没跟他说过话就不总结：他单方面刷屏不算互动
    if (!this.#hadInteractionWith(key, uin)) return;
    const tag = `${key}#${uin}`;
    if (this.#summarizing.has(tag)) return;
    m.set(uin, 0);
    this.#summarizing.add(tag);
    this.#summarizePerson(key, uin, name).finally(() => this.#summarizing.delete(tag));
  }

  #lastSpeaker(key: string): number {
    const chat = this.#o.store.chats.get(key);
    for (let i = chat?.messages.length ?? 0; i > 0; i--) {
      const m = chat!.messages[i - 1];
      if (m.role === 'them' && m.userId) return m.userId;
    }
    return 0;
  }

  // ─────────────────── 闹钟 / 主动搭话 / 戳回去 ───────────────────

  /** 到点的提醒：直接说一句 */
  async sayReminder(r: Reminder): Promise<void> {
    const name = r.kind === 'group' ? (this.#o.groupNames?.get(String(r.chatId)) ?? '群聊') : '';
    const chat = this.#o.store.get(r.key, r.kind, r.chatId, name);
    log.ok(`提醒到点：${r.text}`);
    await this.#send(chat, r.key, [r.text], H.nowIsNight(this.#cfg));
  }

  /** 每分钟问一次：谁该被主动搭话了 */
  async proactiveTick(): Promise<void> {
    const p = this.#cfg.behavior.proactive;
    if (!p.enabled || inQuietHours(this.#cfg)) return;
    for (const chat of this.#o.store.chats.values()) {
      if (chat.kind === 'group' && !p.groups) continue;
      if (this.#o.store.isMuted(chat.key)) continue;
      if (!this.#proactive.shouldFire(chat, Date.now(), false).fire) continue;
      try {
        await this.#proactiveSay(chat);
      } catch (err) {
        log.error(`主动搭话失败：${(err as Error).message}`);
      }
      return;
    }
  }

  async #proactiveSay(chat: Chat): Promise<void> {
    const idleMinutes = Math.max(1, Math.round((Date.now() - chat.lastActive) / 60000));
    const isNight = H.nowIsNight(this.#cfg);
    const messages = buildMessages({
      persona: readPersona(),
      chat,
      history: this.#o.store.recent(chat.key, this.#cfg.behavior.memory.window),
      selfName: this.#selfName,
      now: new Date(),
      isNight,
      isOwner: true,
      trigger: {
        name: '（没人说话）',
        userId: 0,
        text: '',
        atMe: false,
        mentionedName: false,
        answeredMe: false,
        burst: 0,
        groupName: chat.name,
        proactive: true,
        idleMinutes,
      },
      stickerTags: availableTags(this.#cfg),
      justSavedTag: null,
    });

    let raw = '';
    try {
      raw = (await llmChat(this.#cfg, messages)).text.trim();
    } catch (err) {
      log.warn(`主动搭话没生成出来：${(err as Error).message}`);
      this.#proactive.arm(chat.key);
      return;
    }
    this.#logPrompt(chat.key, messages, raw);
    if (!raw || (SKIP_TOKEN.test(raw) && raw.replace(SKIP_TOKEN, '').trim().length < 4)) {
      this.#proactive.arm(chat.key);
      return;
    }

    // 主动开口也会想扔表情：先把 [表情:委屈] 这类标记抠出来，再去挑一张真的发
    let stickerTag: string | null = null;
    if (STICKER_TOKEN.test(raw)) {
      STICKER_TOKEN.lastIndex = 0;
      stickerTag = STICKER_TOKEN.exec(raw)?.[1]?.trim() ?? '';
    }
    const bubbles = this.#prepare(raw, chat);
    const wantSticker =
      this.#cfg.behavior.stickers.enabled &&
      (stickerTag !== null || Math.random() < this.#cfg.behavior.stickers.chanceAfter);
    const sticker = wantSticker ? pickSticker(this.#cfg, stickerTag || undefined, null) : null;
    if (!bubbles.length && !sticker) {
      this.#proactive.arm(chat.key);
      return;
    }
    log.think(`主动开口（${idleMinutes} 分钟没动静）`);
    await this.#send(chat, chat.key, bubbles, isNight, sticker);
    chat.unanswered = (chat.unanswered ?? 0) + 1;
    this.#proactive.arm(chat.key);
  }

  /** 被戳一戳：按概率戳回去 */
  handleNotice(ev: NoticeEvent): void {
    if (String(ev.notice_type) !== 'notify' || String((ev as { sub_type?: unknown }).sub_type ?? '') !== 'poke') return;
    const e = ev as unknown as { target_id?: unknown; user_id?: unknown; group_id?: unknown };
    if (Number(e.target_id ?? 0) !== this.#selfId) return; // 别人被戳，与我无关
    const from = Number(e.user_id ?? 0);
    if (!from || from === this.#selfId) return;
    const gid = Number(e.group_id ?? 0);

    const cfg = this.#cfg.behavior.poke;
    if (!cfg.enabled) return;
    const allow = gid ? this.#cfg.allow.groups : this.#cfg.allow.friends;
    if (allow !== 'all' && !allow.includes(String(gid || from))) return;

    const now = Date.now();
    this.#pokeTimes = this.#pokeTimes.filter((t) => now - t < 3_600_000);
    if (this.#pokeTimes.length >= cfg.maxPerHour) return;
    if (Math.random() > cfg.chance) return;
    this.#pokeTimes.push(now);

    void this.#o.client.sendPoke(from, gid || undefined).then((ok) => {
      log.info(ok ? `戳回去了（${gid ? '群' : '私聊'} ${from}）` : '戳一戳接口不支持，跳过');
    });
  }

  // ─────────────────────────── 长期记忆 ───────────────────────────
  // 按人记：只喂「他跟鱼」的这一段，写完只落他那一份；跟这个人无关的话不进材料。

  /** 事实里提到第三个人：给他也记一条带来源的（只镜像一层，不再往外转述） */
  #mirrorMentions(key: string, subjectUin: number, subjectName: string, facts: string[], max: number): void {
    const chat = this.#o.store.chats.get(key);
    if (!chat || !facts.length) return;
    const people = new Map<string, number>();
    for (const r of chat.relations ?? []) {
      if (r.userId && r.name) people.set(r.name, r.userId);
    }
    for (const m of chat.messages.slice(-120)) {
      if (m.role === 'them' && m.userId && m.name) people.set(m.name, m.userId);
    }
    for (const text of facts) {
      for (const [name, u] of people) {
        if (u === subjectUin || u === this.#selfId) continue;
        if (!name || name.length < 2 || !text.includes(name)) continue;
        const mirror = text;
        this.#o.store.addPersonFacts(u, name, [{ text: mirror, ts: Date.now(), kind: 'interaction', source: subjectName }], max);
        break; // 一条事实只镜像给第一个被提到的人
      }
    }
  }

  /** 最近有没有「他说话、鱼接话」的来回：他一句话之后三条以内鱼开口，才算互动过 */
  #hadInteractionWith(key: string, uin: number): boolean {
    const chat = this.#o.store.chats.get(key);
    if (!chat) return false;
    const msgs = chat.messages.slice(-40);
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i].role !== 'them' || msgs[i].userId !== uin) continue;
      for (let j = i + 1; j <= Math.min(i + 3, msgs.length - 1); j++) {
        if (msgs[j].role === 'me') return true;
      }
    }
    return false;
  }

  async #summarizePerson(key: string, uin: number, name: string): Promise<void> {
    const chat = this.#o.store.chats.get(key);
    if (!chat || !uin) return;
    // 带上第三个人的话当上下文：不然他把话接给谁看不出来（酒鬼「接着喝」是接屿鸢的，不是接鱼）
    const tail = chat.messages.slice(-60);
    if (!tail.some((m) => m.role === 'me')) return; // 鱼没开口，不算互动
    const hers = tail.filter((m) => m.role === 'them' && m.userId === uin);
    if (hers.length < 2) return; // 只说了一两句，不值得单独总结
    const displayName = name || hers[hers.length - 1].name || String(uin);
    const max = this.#cfg.behavior.memory.personFactsMax ?? 12;
    try {
      const res = await llmChat(
        this.#cfg,
        buildPersonSummaryPrompt(
          { uin, name: displayName },
          tail.map((m) => ({ who: m.role === 'me' ? ('我' as const) : m.userId === uin ? ('他' as const) : ('别人' as const), text: m.text, name: m.name })),
          this.#o.store.personFacts(uin, max),
          this.#selfId,
        ),
        { temperature: 0.2, maxTokens: 1200 },
      );
      const parsed = extractJson<{
        facts?: string[];
        alias?: string;
        note?: string;
        commitments?: string[];
      }>(res.text);
      if (!parsed) return;

      const facts = (parsed.facts ?? [])
        .filter((f): f is string => typeof f === 'string')
        .map((f) => f.trim())
        .filter((f) => f.length >= 2 && f.length <= 60)
        .slice(0, 5);
      const alias = (parsed.alias ?? '').trim();
      const note = (parsed.note ?? '').trim();
      const cmts = (parsed.commitments ?? [])
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 && t.length <= 60)
        .slice(0, 2);

      const added = this.#o.store.addPersonFacts(uin, displayName, facts, max);
      // 事实里若提到第三个人，给他也记一条带来源的（只镜像一层，避免转述套转述）
      this.#mirrorMentions(key, uin, displayName, facts, max);
      if (alias || note) {
        this.#o.store.upsertRelation(key, { userId: uin, name: displayName, alias, note });
      }
      for (const t of cmts) this.#o.store.addCommitment(key, t);
      // 关系/承诺挂在会话上，元数据变了要存
      this.#o.store.scheduleSave(key, 200);

      if (added || alias || note || cmts.length) {
        log.ok(`记忆更新（${displayName}）：新增事实 ${added} 条${cmts.length ? ` / 承诺 ${cmts.length}` : ''}`);
      }
    } catch {
      /* 记忆失败不影响聊天 */
    }
  }

  /** 调试用：把发给模型的 prompt 全文 + raw 回复追加到 .tmp/prompts.log */
  #logPrompt(key: string, messages: LlmMessage[], raw: string): void {
    if (!this.#cfg.debug?.logPrompts) return;
    try {
      const dir = path.join(ROOT, '.tmp');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
      const sys = messages.find((m) => m.role === 'system');
      const usr = messages.find((m) => m.role === 'user');
      const fmt = (m: LlmMessage | undefined): string => {
        if (!m) return '(无)';
        const c = m.content;
        if (typeof c === 'string') return c;
        return c.map((p) => (p.type === 'text' ? p.text : '[image]')).join('\n');
      };
      const block = `=== ${stamp}  key=${key} ===\n[system]\n${fmt(sys)}\n\n[user]\n${fmt(usr)}\n\n[raw]\n${raw}\n\n`;
      fs.appendFileSync(path.join(dir, 'prompts.log'), block, 'utf8');
    } catch {
      /* 日志失败不影响聊天 */
    }
  }

  #emit(ev: ActivityEvent): void {
    // 跳过事件原先没带时间，控制台只能拿"渲染那一刻"顶上，
    // 结果一屏跳过的时分秒全一样，看着像记录坏了
    if (!('ts' in ev) || !ev.ts) (ev as { ts?: number }).ts = Date.now();
    this.#o.onActivity?.(ev);
  }
}
