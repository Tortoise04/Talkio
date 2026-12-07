/**
 * 「同一条消息只处理一次」。
 *
 * 协议端的 message_id 在一条连接里唯一，但它可能重投；客户端也曾经因为重复
 * connect() 并存过三条连接 —— 那种情况下同一条群消息会被派发两三次，
 * 每次都会落一份归档、各回一次。这层只管一件事：见过就丢。
 *
 * 记的是 `externalId:messageId`，不是正文 —— 同一个人连着发两句一模一样的话
 * 是两件事，不能按文本去重。
 */
export type SeenLogOptions = {
  /** 记多久（毫秒）。过了就忘，协议端的 id 有重用的可能 */
  ttlMs?: number;
  /** 最多记多少条，超了先丢最老的 */
  cap?: number;
};

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_CAP = 2000;

export class SeenLog {
  #times = new Map<string, number>();
  #now: () => number;
  #ttl: number;
  #cap: number;

  constructor(now: () => number = () => Date.now(), opts: SeenLogOptions = {}) {
    this.#now = now;
    this.#ttl = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.#cap = opts.cap ?? DEFAULT_CAP;
  }

  /** 第一次见到返回 false（该处理）；重复的返回 true（该丢） */
  seen(key: string): boolean {
    const now = this.#now();
    this.#expire(now);
    if (this.#times.has(key)) return true;
    this.#times.set(key, now);
    if (this.#times.size > this.#cap) this.#trim();
    return false;
  }

  get size(): number {
    return this.#times.size;
  }

  /** 插入顺序就是时间顺序（命中的那条不会重新写），所以遇到还没过期的就能停 */
  #expire(now: number): void {
    for (const [key, ts] of this.#times) {
      if (now - ts < this.#ttl) break;
      this.#times.delete(key);
    }
  }

  #trim(): void {
    const drop = Math.ceil(this.#times.size - this.#cap) || 1;
    let left = drop;
    for (const key of this.#times.keys()) {
      this.#times.delete(key);
      if (--left <= 0) break;
    }
  }
}
