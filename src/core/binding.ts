/**
 * 账号绑定的一次性口令。
 *
 * 为什么要它：同一个人可能 QQ 一个号、App 一个号、以后微信又一个号，
 * 记忆要认成同一个人。但**不能自动推断**（同设备、同 IP、"我是 XXX" 都不算），
 * 误合并两个人的记忆是不可恢复的灾难。所以只走显式确认：
 *
 *   App 里点"绑定 QQ" → 生成 8 位口令（10 分钟有效、一次性）
 *        ↓ 你在 QQ 里发
 *   /绑定 AB12CD → 校验 → 把这个 QQ 号挂到 App 那个 personId 上
 *
 * 口令只是"我知道你俩是同一个人"的证据，不携带任何身份信息。
 */

import type { KeyValueStore } from './ports.ts';
import type { PersonId } from './types.ts';

const FILE = 'bind_codes';
/** 去掉 0/O/1/I/L 这些手抄容易混的字符 */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LEN = 8;
const TTL_MS = 10 * 60_000;

/** 试用口令的失败容忍：同一个账号 10 分钟内错 5 次就暂时不许再试 */
const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 10 * 60_000;

export type ConsumeResult =
  | { ok: true; personId: PersonId }
  | { ok: false; reason: 'bad' | 'locked'; left?: number };

/** 生成 App 侧身份：`app:k3f9x2`。控制台不许自己指定，免得能挂到别人的 personId 上 */
export function newAppPersonId(): string {
  let out = '';
  for (let i = 0; i < 6; i++) out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)].toLowerCase();
  return `app:${out}`;
}

export type BindCode = {
  code: string;
  personId: PersonId;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
};

type FileShape = { codes: BindCode[] };

export class BindCodes {
  #kv: KeyValueStore;
  #now: () => number;
  #codes: BindCode[];
  /** 谁在乱试：`channel:externalId` → 次数与起点。只在内存里，重启即清（够用） */
  #fails = new Map<string, { count: number; firstAt: number }>();

  constructor(kv: KeyValueStore, opts: { now?: () => number } = {}) {
    this.#kv = kv;
    this.#now = opts.now ?? (() => Date.now());
    this.#codes = kv.read<FileShape>(FILE)?.codes ?? [];
  }

  #save(): void {
    // 只留最近 50 条，别让口令文件长成日志
    this.#codes = this.#codes.slice(-50);
    this.#kv.write<FileShape>(FILE, { codes: this.#codes });
  }

  #random(): string {
    let out = '';
    for (let i = 0; i < CODE_LEN; i++) {
      out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    }
    return out;
  }

  /** 在 App 侧调：给某个 personId 发一个口令 */
  issue(personId: PersonId): BindCode {
    this.sweep();
    const now = this.#now();
    let code = this.#random();
    while (this.#codes.some((c) => c.code === code && !c.usedAt && c.expiresAt > now)) {
      code = this.#random();
    }
    const item: BindCode = { code, personId, createdAt: now, expiresAt: now + TTL_MS };
    this.#codes.push(item);
    this.#save();
    return item;
  }

  /**
   * 在聊天侧调：核销口令。
   *
   * `actor` 是"谁在试"（`qq:10001`）。同一个账号 10 分钟内错 5 次就锁一会儿 ——
   * 8 位口令虽然撞不出来，但没有惩罚的接口早晚被人当靶子练。
   */
  consume(raw: string, actor = ''): ConsumeResult {
    const now = this.#now();

    if (actor) {
      const rec = this.#fails.get(actor);
      if (rec && now - rec.firstAt < FAIL_WINDOW_MS && rec.count >= MAX_FAILS) {
        return { ok: false, reason: 'locked', left: Math.ceil((FAIL_WINDOW_MS - (now - rec.firstAt)) / 60_000) };
      }
      if (rec && now - rec.firstAt >= FAIL_WINDOW_MS) this.#fails.delete(actor);
    }

    const code = raw.trim().toUpperCase().replace(/\s+/g, '');
    const hit = code ? this.#codes.find((c) => c.code === code) : undefined;
    if (!hit || hit.usedAt || hit.expiresAt <= now) {
      if (actor) {
        const rec = this.#fails.get(actor) ?? { count: 0, firstAt: now };
        rec.count++;
        this.#fails.set(actor, rec);
      }
      return { ok: false, reason: 'bad' };
    }

    hit.usedAt = now;
    this.#save();
    if (actor) this.#fails.delete(actor);
    return { ok: true, personId: hit.personId };
  }

  /** 作废一个还没用的口令（发错了、或者不想给了） */
  cancel(code: string): boolean {
    const key = code.trim().toUpperCase();
    const hit = this.#codes.find((c) => c.code === key && !c.usedAt);
    if (!hit) return false;
    hit.usedAt = this.#now();
    this.#save();
    return true;
  }

  /** 有效口令（App 的"我发过一个还没用"用得上） */
  live(): BindCode[] {
    const now = this.#now();
    return this.#codes.filter((c) => !c.usedAt && c.expiresAt > now);
  }

  /** 清掉过期的（口令表不是档案，过了就没意义） */
  sweep(): void {
    const now = this.#now();
    const before = this.#codes.length;
    this.#codes = this.#codes.filter((c) => c.expiresAt > now || c.usedAt);
    if (this.#codes.length !== before) this.#save();
  }
}
