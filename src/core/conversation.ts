/**
 * 会话缓冲：每个会话（私聊 / 群）一条消息环形队列。
 *
 * 为什么在 core 里：它属于"判定要用的状态"，和协议端无关。存哪儿由注入的
 * `KeyValueStore` 决定 —— core 不碰 fs（依赖方向检查会拦）。
 *
 * 两个上限别混：
 *   - `maxStored`（400）落盘保留多少条。只为一件事：重启后 history 还在
 *   - `windowSize`（30）    进 prompt 时取多少条。多一条都是噪声
 *
 * 写盘是**追加一行**，不是整份重写（2026-11-29 改）：
 *   以前每来一条消息把 400 条整个序列化写回去 —— 新增 176 字节，重写 70 KB，
 *   群里热闹时一小时能写掉 170 MB，同步软件还要跟着搬整份文件。
 *   现在一条消息追加一行，行数涨到 2×maxStored 时整理一次。
 *   落盘由注入的 `ConversationLog` 决定 —— core 不碰 fs（依赖方向检查会拦）。
 */

import type { ConversationLog, ConvLoaded, ConvLine } from './ports.ts';
import type { StoredMsg } from './prompt/types.ts';

export type ChatKind = 'private' | 'group' | 'app';

export type Conversation = {
  key: string;
  kind: ChatKind;
  id: string;
  name: string;
  messages: StoredMsg[];
  /** 一共说过多少轮（含不回的那些），给"多久没聊了"这类判断用 */
  turns: number;
  lastActive: number;
  lastSpoke: number;
  /** 对方连着说了几句没人接。主动搭话和"别岔开话题"都用得上 */
  unanswered: number;
};

export type ConversationOptions = {
  log: ConversationLog;
  /** 落盘保留条数 */
  maxStored?: number;
  /** 进 prompt 的窗口 */
  windowSize?: number;
  now?: () => number;
  /** 每次整理（compact）后回调，日志/测试用 */
  onSave?: (key: string, messages: number) => void;
};

const DEFAULTS = { maxStored: 400, windowSize: 30 };

/** 追加多少条才整理一次：留一倍余量，整理频率是"每 400 条一次" */
const COMPACT_FACTOR = 2;

/** 文件名里的安全字符。`p:30001` 的冒号在 Windows 上是非法文件名字符 */
function safeName(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** 内存里的会话 → 落盘用的形状 */
function toLoaded(conv: Conversation): ConvLoaded {
  return {
    kind: conv.kind,
    id: conv.id,
    name: conv.name,
    turns: conv.turns,
    lastActive: conv.lastActive,
    lastSpoke: conv.lastSpoke,
    unanswered: conv.unanswered,
    messages: conv.messages,
  };
}

export class Conversations {
  #log: ConversationLog;
  #max: number;
  #win: number;
  #now: () => number;
  #onSave?: (key: string, messages: number) => void;

  #cache = new Map<string, Conversation>();
  /** 每个会话自上次整理以来追加了多少条消息行 */
  #lines = new Map<string, number>();

  constructor(opts: ConversationOptions) {
    this.#log = opts.log;
    this.#max = opts.maxStored ?? DEFAULTS.maxStored;
    this.#win = opts.windowSize ?? DEFAULTS.windowSize;
    this.#now = opts.now ?? (() => Date.now());
    this.#onSave = opts.onSave;
  }

  get maxStored(): number {
    return this.#max;
  }

  get windowSize(): number {
    return this.#win;
  }

  /** 拿会话（不存在就建一个空的，并记住它的类型和名字） */
  get(key: string, kind: ChatKind, id: string, name: string): Conversation {
    const hit = this.#cache.get(key);
    if (hit) {
      if (name && hit.name !== name) hit.name = name;
      return hit;
    }
    const loaded = this.#log.load(safeName(key));
    const conv: Conversation = loaded
      ? {
          key,
          kind: loaded.kind === 'group' ? 'group' : kind,
          id: loaded.id || id,
          name: name || loaded.name,
          messages: Array.isArray(loaded.messages) ? loaded.messages : [],
          turns: loaded.turns ?? 0,
          lastActive: loaded.lastActive ?? 0,
          lastSpoke: loaded.lastSpoke ?? 0,
          unanswered: loaded.unanswered ?? 0,
        }
      : { key, kind, id, name, messages: [], turns: 0, lastActive: 0, lastSpoke: 0, unanswered: 0 };
    // 追加式落盘里，上次整理之后新加的那些可能让条数超过上限，这里收一次
    if (conv.messages.length > this.#max) conv.messages.splice(0, conv.messages.length - this.#max);
    this.#lines.set(key, conv.messages.length);
    this.#cache.set(key, conv);
    return conv;
  }

  /** `/reset`：清空这段对话的历史（记住的事不动） */
  clear(key: string): void {
    const conv = this.#cache.get(key);
    if (!conv) return;
    conv.messages = [];
    conv.turns = 0;
    conv.unanswered = 0;
    this.#log.compact(safeName(key), toLoaded(conv));
    this.#lines.set(key, 0);
    this.#onSave?.(key, 0);
  }

  /** 追加一条消息。`spoke` 表示这条是"我"发的 */
  record(key: string, msg: StoredMsg): Conversation {
    const conv = this.#cache.get(key);
    if (!conv) throw new Error(`会话 ${key} 还没 get 过`);
    conv.messages.push(msg);
    if (conv.messages.length > this.#max) conv.messages.splice(0, conv.messages.length - this.#max);
    conv.lastActive = msg.ts;
    if (msg.role === 'me') conv.lastSpoke = msg.ts;

    const safe = safeName(key);
    this.#log.append(safe, { t: 'msg', v: msg } satisfies ConvLine);

    const written = (this.#lines.get(key) ?? 0) + 1;
    this.#lines.set(key, written);
    if (written > this.#max * COMPACT_FACTOR) {
      this.#log.compact(safe, toLoaded(conv));
      this.#lines.set(key, conv.messages.length);
      this.#onSave?.(key, conv.messages.length);
    }
    return conv;
  }

  /** 进 prompt 的窗口：最后 n 条 */
  window(key: string): StoredMsg[] {
    const conv = this.#cache.get(key);
    if (!conv) return [];
    return conv.messages.slice(-this.#win);
  }

  /** 一轮结束：对方说话没人接就 +1，接了归零 */
  noteTurn(key: string, replied: boolean): void {
    const conv = this.#cache.get(key);
    if (!conv) return;
    conv.turns += 1;
    conv.unanswered = replied ? 0 : conv.unanswered + 1;
    // 元信息也追加一行，不重写文件：这条只有一百多字节
    this.#log.append(safeName(key), { t: 'meta', v: toLoaded(conv) } satisfies ConvLine);
  }

  /**
   * 磁盘上已有的会话键（含内存里的）。
   *
   * `keys()` 只列进程里已经 `get` 过的 —— 重启之后没人说话就是空的，
   * 控制台据此渲染就会显示"还没有会话"，而磁盘上明明躺着 9 个。
   * 所以读视图用这个；主动搭话仍用 `keys()`（不在重启后凭空开新话题）。
   */
  storedKeys(): string[] {
    const keys = new Set(this.#cache.keys());
    for (const name of this.#log.names()) {
      const key = name.replace(/^([a-z]+)_/, '$1:');
      if (key.startsWith('g:') || key.startsWith('p:') || key.startsWith('a:')) keys.add(key);
    }
    return [...keys];
  }

  /** 进程里已经加载过的会话键（清理用） */
  keys(): string[] {
    return [...this.#cache.keys()];
  }

  /**
   * 已经没有"待写盘"这回事了 —— 每条消息到达时就落地。
   * 这几个方法留着是为了调用方不用改（关进程、测试、控制台）。
   */
  flush(_key: string): void {}

  /** 关进程前调一次。现在没有缓冲，留着只为不打断调用方 */
  flushAll(): void {}

  /** 测试用：立刻整理一次（把追加的行收成干净快照） */
  persistNow(key: string): void {
    const conv = this.#cache.get(key);
    if (!conv) return;
    this.#log.compact(safeName(key), toLoaded(conv));
    this.#lines.set(key, conv.messages.length);
  }
}
