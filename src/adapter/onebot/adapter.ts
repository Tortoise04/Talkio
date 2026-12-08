/**
 * OneBot 适配器：把 QQ 协议端包成 core 认识的两个端口。
 *
 * 「自己发过哪些消息」这件事只有适配器知道（它负责发送），
 * 所以 `answeredMe` 也在这里算 —— 这属于传输层知识，不属于判定。
 *
 * 一个进程可以有多个适配器（QQ + App + …），core 只看到 Incoming / Outgoing。
 */

import type { InboundPort, OutboundPort } from '../../core/ports.ts';
import type { ChannelId, Incoming, Outgoing, ReplyTarget } from '../../core/types.ts';
import { log } from '../../infra/log.ts';
import { OneBotClient } from './client.ts';
import { toIncoming } from './inbound.ts';
import { targetToId, toSegments } from './outbound.ts';
import { isMessageEvent } from './types.ts';

/** 群名片缓存有效期：一小时后重查，改名片/退群最多晚一小时反映 */
const MEMBER_TTL_MS = 60 * 60_000;

export type AdapterOptions = {
  wsUrl: string;
  token?: string;
  /** 我的各种名字（QQ 昵称 + config.behavior.names），用于判断"叫到名字" */
  selfNames: () => string[];
  /** 只打日志不真发。M2 联通期默认开，免得对着真实 QQ 号乱说话。
   *  传函数就每次现读（控制台改完立刻生效），传布尔就在构造时定死 */
  dryRun: boolean | (() => boolean);
  /** 表情库文件名 → 绝对路径。不传就发不了 sticker 段（core 不知道贴纸目录在哪） */
  resolveSticker?: (file: string) => string;
};

export class OneBotAdapter implements InboundPort, OutboundPort {
  readonly channel: ChannelId = 'qq';

  #client: OneBotClient;
  #selfNames: () => string[];
  #dryRun: () => boolean;
  #resolveSticker?: (file: string) => string;
  #selfId = 0;
  /** key → 我发过的消息 id（只留最近 200 条，够判断"回我上一条"了） */
  #sentIds = new Map<string, Set<number>>();
  #onMessage: ((ev: Incoming) => void) | null = null;
  #onReady: ((self: { selfId: number; nickname: string }) => void) | null = null;
  /** 群号 → 群名。群消息事件里没有群名，得问 get_group_list */
  #groupNames = new Map<number, string>();
  #groupFetchAt = 0;
  /** `群号:QQ` → 群名片/昵称 + 拉取时间。@ 段只有号，得自己查一次 */
  #memberNames = new Map<string, { name: string; at: number }>();
  #memberFetching = new Set<string>();

  constructor(opts: AdapterOptions) {
    this.#selfNames = opts.selfNames;
    const dr = opts.dryRun;
    this.#dryRun = typeof dr === 'function' ? dr : () => dr;
    this.#resolveSticker = opts.resolveSticker;
    this.#client = new OneBotClient({
      wsUrl: opts.wsUrl,
      token: opts.token,
      onReady: (info) => {
        this.#selfId = info.user_id;
        this.#onReady?.({ selfId: info.user_id, nickname: info.nickname });
        // 群名只在登录后拉一次全量：群消息事件里没有群名，只能自己问
        void this.refreshGroupNames();
      },
      onEvent: (ev) => {
        if (!isMessageEvent(ev)) return;
        const incoming = toIncoming(ev, {
          channel: this.channel,
          selfId: () => this.selfId,
          selfNames: this.#selfNames,
          isOwnSent: (key, id) => this.#sentIds.get(key)?.has(id) ?? false,
          groupName: (groupId) => {
            const name = this.#groupNames.get(groupId);
            if (!name) this.#maybeRefreshGroups();
            return name;
          },
          memberName: (groupId, qq) => this.memberName(groupId, qq),
          fetchMemberName: (groupId, qq) => this.#fetchMemberName(groupId, qq),
        });
        if (!incoming) return;
        this.#onMessage?.(incoming);
      },
    });
  }

  /** 群号 → 群名。控制台/组装点用它在启动时把旧会话里被昵称顶掉的群名改回来 */
  get groupNames(): ReadonlyMap<number, string> {
    return this.#groupNames;
  }

  /** 拉一次群列表（登录后自动调；遇到没见过的群也会补一次，60 秒内最多一次） */
  async refreshGroupNames(): Promise<void> {
    this.#groupFetchAt = Date.now();
    const list = await this.#client.getGroupList();
    for (const g of list) {
      const id = Number(g.group_id);
      const name = String(g.group_name ?? '').trim();
      if (id && name) this.#groupNames.set(id, name);
    }
  }

  #maybeRefreshGroups(): void {
    if (Date.now() - this.#groupFetchAt < 60_000) return;
    void this.refreshGroupNames();
  }

  /** 群号 + QQ → 群名片/昵称。没查过/过期返回 undefined，由入站先显示 @QQ */
  memberName(groupId: number, qq: string): string | undefined {
    const hit = this.#memberNames.get(`${groupId}:${qq}`);
    if (!hit) return undefined;
    if (Date.now() - hit.at > MEMBER_TTL_MS) {
      this.#memberNames.delete(`${groupId}:${qq}`);
      return undefined;
    }
    return hit.name;
  }

  /** 后台补拉一次群名片；同一个号并发只查一次，失败就等下次消息再补 */
  #fetchMemberName(groupId: number, qq: string): void {
    const key = `${groupId}:${qq}`;
    if (this.#memberNames.has(key) || this.#memberFetching.has(key)) return;
    this.#memberFetching.add(key);
    void this.#client
      .getGroupMemberInfo(groupId, qq)
      .then((info) => {
        const name = String(info?.card ?? '').trim() || String(info?.nickname ?? '').trim();
        if (name) this.#memberNames.set(key, { name, at: Date.now() });
      })
      .catch(() => {
        /* 查不到就退回 @QQ，不影响这条消息 */
      })
      .finally(() => this.#memberFetching.delete(key));
  }

  /** 给控制台/脚本用（登录信息、好友列表等） */
  get client(): OneBotClient {
    return this.#client;
  }

  get selfId(): number {
    return this.#client.selfId || this.#selfId;
  }

  get online(): boolean {
    return this.#client.online;
  }

  onMessage(fn: (ev: Incoming) => void): void {
    this.#onMessage = fn;
  }

  onReady(fn: (self: { selfId: number; nickname: string }) => void): void {
    this.#onReady = fn;
  }

  connect(): void {
    this.#client.connect();
  }

  close(): void {
    this.#client.close();
  }

  #remember(key: string, id: number): void {
    let set = this.#sentIds.get(key);
    if (!set) {
      set = new Set();
      this.#sentIds.set(key, set);
    }
    set.add(id);
    if (set.size > 200) {
      const first = set.values().next().value;
      if (first !== undefined) set.delete(first);
    }
  }

  async send(target: ReplyTarget, out: Outgoing[]): Promise<string | null> {
    const segs = toSegments(out, this.#resolveSticker);
    if (!segs.length) return null;
    if (this.#dryRun()) {
      const text = segs
        .map((s) => (s.type === 'text' ? String((s.data as { text?: string }).text ?? '') : `[${s.type}]`))
        .join('');
      log.info(`[dry-run] 本该发给 ${target.chatKey}：${text}`);
      return null;
    }
    const { kind, id } = targetToId(target);
    const messageId =
      kind === 'group' ? await this.#client.sendGroup(id, segs) : await this.#client.sendPrivate(id, segs);
    if (messageId) this.#remember(target.chatKey, messageId);
    return messageId ? String(messageId) : null;
  }

  /**
   * NapCat 有时只给一串缓存文件名，得让它把图落到本地再读。
   * 返回本地绝对路径；拿不到返回 null（调用方按"看不到图"处理）。
   */
  async getImage(file: string): Promise<string | null> {
    const got = await this.#client.getImage(file).catch(() => null);
    return got?.path ?? null;
  }

  async react(target: ReplyTarget, messageId: string, code = '128'): Promise<boolean> {
    if (this.#dryRun()) {
      log.info(`[dry-run] 本该给 ${target.chatKey} 的消息 ${messageId} 贴表情 ${code}`);
      return true;
    }
    return this.#client.emojiLike(Number(messageId), code);
  }
}
