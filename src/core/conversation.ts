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
 * 写盘用防抖整文件重写（默认 1500ms）。群多的时候这是主要 IO，
 * 不要改成"每条一写"。
 */

import type { KeyValueStore } from './ports.ts';
import type { StoredMsg } from './prompt/types.ts';

export type ChatKind = 'private' | 'group';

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
  store: KeyValueStore;
  /** 落盘保留条数 */
  maxStored?: number;
  /** 进 prompt 的窗口 */
  windowSize?: number;
  debounceMs?: number;
  now?: () => number;
  /** 每次真的写盘后回调（日志/测试用） */
  onSave?: (key: string, messages: number) => void;
};

const DEFAULTS = { maxStored: 400, windowSize: 30, debounceMs: 1500 };

/** 文件名里的安全字符。`p:30001` 的冒号在 Windows 上是非法文件名字符 */
function safeName(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export class Conversations {
  #store: KeyValueStore;
  #max: number;
  #win: number;
  #debounce: number;
  #now: () => number;
  #onSave?: (key: string, messages: number) => void;

  #cache = new Map<string, Conversation>();
  #timers = new Map<string, NodeJS.Timeout>();
  #dirty = new Set<string>();

  constructor(opts: ConversationOptions) {
    this.#store = opts.store;
    this.#max = opts.maxStored ?? DEFAULTS.maxStored;
    this.#win = opts.windowSize ?? DEFAULTS.windowSize;
    this.#debounce = opts.debounceMs ?? DEFAULTS.debounceMs;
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
    const loaded = this.#store.read<Conversation>(safeName(key));
    const conv: Conversation = loaded
      ? { ...loaded, key, kind, id, name: name || loaded.name }
      : { key, kind, id, name, messages: [], turns: 0, lastActive: 0, lastSpoke: 0, unanswered: 0 };
    // 文件可能被手改过，结构兜一下
    if (!Array.isArray(conv.messages)) conv.messages = [];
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
    this.flush(key);
  }

  /** 追加一条消息。`spoke` 表示这条是"我"发的 */
  record(key: string, msg: StoredMsg): Conversation {
    const conv = this.#cache.get(key);
    if (!conv) throw new Error(`会话 ${key} 还没 get 过`);
    conv.messages.push(msg);
    if (conv.messages.length > this.#max) conv.messages.splice(0, conv.messages.length - this.#max);
    conv.lastActive = msg.ts;
    if (msg.role === 'me') conv.lastSpoke = msg.ts;
    this.#touch(key);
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
    this.#touch(key);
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
    for (const name of this.#store.names?.() ?? []) {
      const key = name.replace(/^([a-z]+)_/, '$1:');
      if (key.startsWith('g:') || key.startsWith('p:')) keys.add(key);
    }
    return [...keys];
  }

  /** 进程里已经加载过的会话键（清理用） */
  keys(): string[] {
    return [...this.#cache.keys()];
  }

  #touch(key: string): void {
    this.#dirty.add(key);
    if (this.#timers.has(key)) return;
    const t = setTimeout(() => {
      this.#timers.delete(key);
      this.flush(key);
    }, this.#debounce);
    // 别让一个待写盘把进程钉住
    t.unref?.();
    this.#timers.set(key, t);
  }

  flush(key: string): void {
    if (!this.#dirty.has(key)) return;
    const conv = this.#cache.get(key);
    if (!conv) return;
    this.#store.write(safeName(key), conv);
    this.#dirty.delete(key);
    this.#onSave?.(key, conv.messages.length);
  }

  /** 关进程前调一次，否则最后 1.5 秒的消息会丢 */
  flushAll(): void {
    for (const key of [...this.#dirty]) this.flush(key);
  }

  /** 测试用：立刻写、不等防抖 */
  persistNow(key: string): void {
    this.flush(key);
  }
}
