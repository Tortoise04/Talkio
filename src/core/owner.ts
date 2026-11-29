/**
 * 拥有者（owner）是谁，以及冷启动时怎么把主人定下来。
 *
 * 为什么从 config 搬出来：
 *   `behavior.owner` 是一串账号（`10001,10002`），但权限要跟着"人"走。
 *   一旦这个人把 App 绑上，内部的 personId 从 `qq:10001` 变成 `app:xxxxxx`，
 *   config 里那个号码就对不上了 —— 而且新部署的人没有号码可填。
 *
 * 所以权威存在 `data/tenants/main/tenant.json` 的 `owners`（personId 数组），
 * `config.behavior.owner` 降级成**引导值**：文件不存在时按它种一次，之后就听文件的。
 *
 * 冷启动的坑：owner 为空 → 谁都没权限 → `/绑定` 也不响应 → 永远绑不成。
 * 出口是认领码（`/认领 AB12CD`）或本地命令 `npm run claim`，**不做"第一个说话的人自动当主人"**
 * —— 机器人被拉进群、或被人抢先私聊一次，主人就换人了，而且不可逆。
 */

import type { KeyValueStore } from './ports.ts';
import type { PersonId } from './types.ts';

export type TenantFile = {
  owners: PersonId[];
  createdAt: number;
  /** 第一次认领的时间；从 config 种下来的不算认领 */
  claimedAt?: number;
};

const TENANT_FILE = 'tenant';
const CLAIM_FILE = 'claim_codes';
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CLAIM_LEN = 6;
const CLAIM_TTL_MS = 10 * 60_000;
const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 10 * 60_000;

export class Owners {
  #kv: KeyValueStore;
  #now: () => number;
  #file: TenantFile | null;

  constructor(kv: KeyValueStore, opts: { now?: () => number } = {}) {
    this.#kv = kv;
    this.#now = opts.now ?? (() => Date.now());
    this.#file = kv.read<TenantFile>(TENANT_FILE) ?? null;
  }

  #save(): void {
    const file = this.#file ?? { owners: [], createdAt: this.#now() };
    this.#kv.write<TenantFile>(TENANT_FILE, file);
  }

  /** 还没种过？返回 true 表示这次种了 */
  #seed(owners: PersonId[]): boolean {
    if (this.#file) return false;
    this.#file = { owners: [...new Set(owners.filter(Boolean))], createdAt: this.#now() };
    this.#save();
    return true;
  }

  /**
   * 启动时调一次：tenant.json 不存在就按 config 的引导值种下来。
   * 返回 `{ seeded, missing }` —— missing 表示种完之后仍然是空的（需要认领）。
   */
  ensure(bootstrap: PersonId[]): { seeded: boolean; owners: PersonId[]; empty: boolean } {
    const seeded = this.#seed(bootstrap);
    const owners = this.list();
    return { seeded, owners, empty: owners.length === 0 };
  }

  list(): PersonId[] {
    return [...(this.#file?.owners ?? [])];
  }

  has(personId: PersonId): boolean {
    return (this.#file?.owners ?? []).includes(personId);
  }

  add(personId: PersonId, opts: { claim?: boolean } = {}): void {
    const file = this.#file ?? { owners: [], createdAt: this.#now() };
    if (!file.owners.includes(personId)) file.owners.push(personId);
    if (opts.claim) file.claimedAt = this.#now();
    this.#file = file;
    this.#save();
  }

  remove(personId: PersonId): boolean {
    const file = this.#file;
    if (!file?.owners.includes(personId)) return false;
    file.owners = file.owners.filter((o) => o !== personId);
    this.#save();
    return true;
  }

  /** 绑定把 A 并进 B 之后，owner 里那个 A 也要跟着改名，否则权限凭空消失 */
  rename(from: PersonId, to: PersonId): boolean {
    const file = this.#file;
    if (!file?.owners.includes(from)) return false;
    file.owners = [...new Set(file.owners.map((o) => (o === from ? to : o)))];
    this.#save();
    return true;
  }

  /** 是不是还没人认领（只有引导值种下来、从没走过认领流程） */
  unclaimed(): boolean {
    return !this.#file?.claimedAt;
  }
}

// ───────────────────────── 认领码 ─────────────────────────

export type ClaimCode = { code: string; createdAt: number; expiresAt: number; usedAt?: number };

type ClaimFile = { codes: ClaimCode[] };

/**
 * 认领码：证明"这台机器的控制台是我的"。
 *
 * 和绑定口令长得像但语义不同：绑定口令携带"要挂到哪个 personId"，
 * 认领码不携带任何身份 —— 谁拿它发 `/认领`，谁就是主人。
 */
export class ClaimCodes {
  #kv: KeyValueStore;
  #now: () => number;
  #codes: ClaimCode[];
  #fails = new Map<string, { count: number; firstAt: number }>();

  constructor(kv: KeyValueStore, opts: { now?: () => number } = {}) {
    this.#kv = kv;
    this.#now = opts.now ?? (() => Date.now());
    this.#codes = kv.read<ClaimFile>(CLAIM_FILE)?.codes ?? [];
  }

  #save(): void {
    this.#codes = this.#codes.slice(-20);
    this.#kv.write<ClaimFile>(CLAIM_FILE, { codes: this.#codes });
  }

  issue(): ClaimCode {
    this.sweep();
    const now = this.#now();
    let code = '';
    for (let i = 0; i < CLAIM_LEN; i++) code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    while (this.#codes.some((c) => c.code === code && c.expiresAt > now)) {
      code = '';
      for (let i = 0; i < CLAIM_LEN; i++) code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    }
    const item: ClaimCode = { code, createdAt: now, expiresAt: now + CLAIM_TTL_MS };
    this.#codes.push(item);
    this.#save();
    return item;
  }

  consume(raw: string, actor = ''): { ok: true } | { ok: false; reason: 'bad' | 'locked'; left?: number } {
    const now = this.#now();
    const rec = actor ? this.#fails.get(actor) : undefined;
    if (rec && now - rec.firstAt < FAIL_WINDOW_MS && rec.count >= MAX_FAILS) {
      return { ok: false, reason: 'locked', left: Math.ceil((FAIL_WINDOW_MS - (now - rec.firstAt)) / 60_000) };
    }
    if (rec && now - rec.firstAt >= FAIL_WINDOW_MS) this.#fails.delete(actor);

    const code = raw.trim().toUpperCase().replace(/\s+/g, '');
    const hit = code ? this.#codes.find((c) => c.code === code && !c.usedAt && c.expiresAt > now) : undefined;
    if (!hit) {
      if (actor) {
        const prev = this.#fails.get(actor) ?? { count: 0, firstAt: now };
        prev.count++;
        this.#fails.set(actor, prev);
      }
      return { ok: false, reason: 'bad' };
    }
    hit.usedAt = now;
    this.#save();
    if (actor) this.#fails.delete(actor);
    return { ok: true };
  }

  live(): ClaimCode[] {
    const now = this.#now();
    return this.#codes.filter((c) => !c.usedAt && c.expiresAt > now);
  }

  cancel(code: string): boolean {
    const hit = this.#codes.find((c) => c.code === code.trim().toUpperCase() && !c.usedAt);
    if (!hit) return false;
    hit.usedAt = this.#now();
    this.#save();
    return true;
  }

  sweep(): void {
    const now = this.#now();
    const before = this.#codes.length;
    this.#codes = this.#codes.filter((c) => c.expiresAt > now || c.usedAt);
    if (this.#codes.length !== before) this.#save();
  }
}
