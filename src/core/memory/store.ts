/**
 * 记忆的存与取（L1 事实层 + L2 画像层）。
 *
 * 两层必须分开，这是整个重构的关键：
 *   - L1 事实：原子、带类型/置信度/过期/状态。**在这里丢最旧是错的**
 *   - L2 画像：≤8 行结论，由 C 通道重写。**只有这里做收敛**
 * 现在的老实现（`addPersonFacts` + `slice(-max)`）拿画像层的淘汰策略管事实层，
 * 结果既没有原子可追溯性，也没有收敛 —— 40 条同构转述越堆越多。
 *
 * 冲突消解与去重都在这里，重写通道（rewrite.ts）只管生文本。
 */

import type { KeyValueStore } from '../ports.ts';
import type { Confidence, Fact, FactType, PersonId, Profile, ProfileLine } from './types.ts';

/** 同类型同义判定：字二元组 Jaccard。沿用旧值，别随手调 */
const SIM_THRESHOLD = 0.55;
/** 一个人最多留多少条 L1 事实。超了先扔过期的 event，再扔旧的 low */
const MAX_FACTS = 60;
/** L2 每类行数配额。taboo / event 不进画像 */
export const PROFILE_QUOTA: Record<'identity' | 'relation' | 'preference', number> = {
  identity: 2,
  relation: 2,
  preference: 3,
};

const TYPE_ORDER: FactType[] = ['identity', 'relation', 'preference', 'event', 'promise', 'taboo'];

function bigrams(s: string): Set<string> {
  const t = s.replace(/[\s\p{P}]/gu, '');
  const out = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

/** 字二元组 Jaccard。中文没有空格，这个比分词便宜且够用 */
export function bigramSim(a: string, b: string): number {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit++;
  return hit / (A.size + B.size - hit);
}

let seq = 0;
function newId(prefix: string): string {
  seq += 1;
  return `${prefix}${Date.now().toString(36)}${seq.toString(36)}`;
}

export type MemoryStoreOptions = {
  store: KeyValueStore;
  now?: () => number;
  maxFacts?: number;
};

export class MemoryStore {
  #store: KeyValueStore;
  #now: () => number;
  #maxFacts: number;
  #cache = new Map<string, Fact[]>();
  /** 记过事实的人。周期任务要遍历所有人，而 #cache 是懒加载的 ——
   *  光靠它，重启后一个都没加载就等于"没人有承诺"，到点也不会响。 */
  #persons: Set<PersonId> | null = null;

  constructor(opts: MemoryStoreOptions) {
    this.#store = opts.store;
    this.#now = opts.now ?? (() => Date.now());
    this.#maxFacts = opts.maxFacts ?? MAX_FACTS;
  }

  #factsName(personId: PersonId): string {
    return `facts_${personId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  }

  #profileName(personId: PersonId): string {
    return `profile_${personId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  }

  // ───────────────────────── L1 事实 ─────────────────────────

  facts(personId: PersonId): Fact[] {
    const hit = this.#cache.get(personId);
    if (hit) return hit;
    // 文件形状：`{personId, facts:[...]}`。早期写的是裸数组，读的时候两种都认，
    // 免得升级一次就把已经记下的事实丢掉。
    const loaded =
      this.#store.read<Fact[] | { personId?: PersonId; facts?: Fact[] }>(this.#factsName(personId)) ?? [];
    const kept = Array.isArray(loaded)
      ? loaded
      : Array.isArray(loaded.facts)
        ? loaded.facts
        : [];
    this.#cache.set(personId, kept);
    return kept;
  }

  /**
   * 写入一批事实（B 通道的产出）。
   *
   * 三种情况：
   *   - 完全同义（sim ≥ 0.55）→ 合并：新的赢，旧的打 supersededBy
   *   - 矛盾（同类型、否定词相反）→ 新的覆盖旧的，high 赢 low，同级新的赢
   *   - 其余 → 并存
   */
  addFacts(personId: PersonId, incoming: Omit<Fact, 'id' | 'personId'>[]): Fact[] {
    const list = this.facts(personId);
    const added: Fact[] = [];

    for (const raw of incoming) {
      const text = raw.text.trim();
      if (!text) continue;
      const now = raw.ts || this.#now();
      const fact: Fact = {
        ...raw,
        text,
        ts: now,
        id: newId('f'),
        personId,
        confidence: raw.confidence ?? 'mid',
      };

      // 转述式文本在这里就拦掉："X对Y说…"是日志，不是记忆。
      // event 例外（事件本来就常常是"他说了什么"），其余类型一律不收。
      if (fact.type !== 'event' && /对.{1,4}说["“]/.test(fact.text)) continue;

      const same = list.filter(
        (f) => f.type === fact.type && !f.supersededBy && f.group === fact.group,
      );
      const dup = same.find((f) => bigramSim(f.text, fact.text) >= SIM_THRESHOLD);
      if (dup) {
        if (dup.text === fact.text && dup.type === fact.type) continue; // 字面重复，直接丢
        dup.supersededBy = fact.id;
      } else {
        const conflict = same.find((f) => contradicts(f.text, fact.text));
        if (conflict) conflict.supersededBy = fact.id;
      }
      list.push(fact);
      added.push(fact);
    }

    this.#evict(personId);
    this.#saveFacts(personId);
    return added;
  }

  /** 删掉一条事实（`/忘 n` 用） */
  removeFact(personId: PersonId, id: string): boolean {
    const list = this.facts(personId);
    const keep = list.filter((f) => f.id !== id);
    if (keep.length === list.length) return false;
    this.replaceFacts(personId, keep);
    return true;
  }

  /** 直接替换整份事实（清理、迁移用）。写回缓存并落盘 */
  replaceFacts(personId: PersonId, list: Fact[]): void {
    this.#cache.set(personId, list);
    this.#saveFacts(personId);
  }

  /** 关掉一条 promise（spoken/done/dropped 都走这里） */
  closePromise(personId: PersonId, id: string, how: 'spoken' | 'done' | 'dropped'): Fact | null {
    const list = this.facts(personId);
    const f = list.find((x) => x.id === id && x.type === 'promise');
    if (!f) return null;
    f.status = how;
    if (how === 'spoken') f.spokenAt = this.#now();
    this.#saveFacts(personId);
    return f;
  }

  /**
   * 记录了事实的所有人。三条来源合起来：
   *   1. 索引文件 `_persons`（每次落盘顺手记一笔）
   *   2. 底层存储能列目录时直接扫 `facts_*`（最可靠，不依赖索引是否被写过）
   *   3. 已加载进内存的
   * 只有 1 会漏掉"直接拷进来的人"（比如从旧项目搬的档案），所以 2 不能省。
   */
  /**
   * 把 `from` 名下的记忆并进 `to`（绑定账号时用）。
   *
   * 不搬的话会很难解释：绑完之后 personId 变成新的，旧画像还挂在老 id 上，
   * 鱼对他的记忆"凭空消失"。所以绑定 = 搬家，搬完老 id 下不留副本。
   * 搬的是事实与画像；画像走 `addFacts` 重新收敛，不直接拼接两段结论。
   */
  merge(from: PersonId, to: PersonId): { facts: number; profile: number } {
    if (from === to) return { facts: 0, profile: 0 };
    const moving = this.facts(from);
    let facts = 0;
    if (moving.length) {
      const before = this.facts(to).length;
      this.addFacts(
        to,
        moving.map((f) => {
          const { id: _id, personId: _p, ...rest } = f;
          return rest;
        }),
      );
      facts = this.facts(to).length - before;
    }
    const fromProfile = this.profile(from);
    let profile = 0;
    if (fromProfile.lines.length) {
      const current = this.profile(to);
      const merged = [...current.lines];
      for (const line of fromProfile.lines) {
        if (!merged.some((l) => l.text === line.text)) merged.push(line);
      }
      this.saveProfile(to, merged);
      profile = merged.length - current.lines.length;
    }
    this.replaceFacts(from, []);
    this.saveProfile(from, []);
    return { facts, profile };
  }

  /**
   * 复制一份记忆到另一个人名下，**源不动**。
   *
   * 为什么不是 merge：解绑的时候，人还是那个人、记下的事也还是那些事。
   * 把 QQ 从 App 名下摘掉，QQ 这边不该"净身出户"——两边都还看得见，之后各记各的。
   */
  copy(from: PersonId, to: PersonId): { facts: number; profile: number } {
    if (from === to) return { facts: 0, profile: 0 };
    const source = this.facts(from);
    let facts = 0;
    if (source.length) {
      const before = this.facts(to).length;
      this.addFacts(
        to,
        source.map((f) => {
          const { id: _id, personId: _p, ...rest } = f;
          return rest;
        }),
      );
      facts = this.facts(to).length - before;
    }
    const fromProfile = this.profile(from);
    let profile = 0;
    if (fromProfile.lines.length) {
      const current = this.profile(to);
      const merged = [...current.lines];
      for (const line of fromProfile.lines) {
        if (!merged.some((l) => l.text === line.text)) merged.push(line);
      }
      this.saveProfile(to, merged);
      profile = merged.length - current.lines.length;
    }
    return { facts, profile };
  }

  persons(): PersonId[] {
    const all = new Set<PersonId>(this.#loadPersons() ?? []);
    for (const name of this.#store.names?.() ?? []) {
      if (!name.startsWith('facts_')) continue;
      const personId = this.#store.read<{ personId?: PersonId }>(name)?.personId;
      if (personId) all.add(personId);
    }
    for (const key of this.#cache.keys()) all.add(key);
    return [...all];
  }

  #loadPersons(): PersonId[] {
    if (this.#persons) return [...this.#persons];
    const loaded = this.#store.read<PersonId[]>('_persons');
    this.#persons = new Set(Array.isArray(loaded) ? loaded : []);
    return [...this.#persons];
  }

  #remember(personId: PersonId): void {
    this.#loadPersons();
    if (this.#persons!.has(personId)) return;
    this.#persons!.add(personId);
    this.#store.write('_persons', [...this.#persons!]);
  }

  /** 单独标一条 missed（保底直发之后调，避免同一件事发第二遍） */
  markMissedOne(personId: PersonId, id: string): Fact | null {
    const list = this.facts(personId);
    const f = list.find(
      (x) => x.id === id && x.type === 'promise' && (x.status === 'open' || x.status === 'spoken'),
    );
    if (!f) return null;
    f.status = 'missed';
    this.#saveFacts(personId);
    return f;
  }

  /** 到点没说：open → missed。返回被标的那批（调用方负责保底直发） */
  markMissed(now = this.#now()): Fact[] {
    const out: Fact[] = [];
    for (const personId of this.#cache.keys()) {
      for (const f of this.facts(personId)) {
        if (f.type !== 'promise' || (f.status !== 'open' && f.status !== 'spoken') || !f.dueAt) continue;
        if (now > f.dueAt + 2 * 3600_000) {
          f.status = 'missed';
          out.push(f);
        }
      }
      this.#saveFacts(personId);
    }
    return out;
  }

  /** 有效事实：没被取代、没过期 */
  alive(personId: PersonId, now = this.#now()): Fact[] {
    return this.facts(personId).filter(
      (f) => !f.supersededBy && (!f.expiresAt || f.expiresAt > now),
    );
  }

  #evict(personId: PersonId): void {
    const list = this.facts(personId);
    if (list.length <= this.#maxFacts) return;
    const rank = (f: Fact) => {
      // 先保 promise（有生命周期）、taboo（安全相关），再按 confidence、新鲜度
      const typeScore = f.type === 'promise' ? 3 : f.type === 'taboo' ? 2 : 1;
      const confScore = f.confidence === 'high' ? 3 : f.confidence === 'mid' ? 2 : 1;
      return typeScore * 1000 + confScore * 100 + Math.min(99, (f.ts / 1e10) | 0);
    };
    const keep = [...list].sort((a, b) => rank(b) - rank(a)).slice(0, this.#maxFacts);
    const keepIds = new Set(keep.map((f) => f.id));
    this.#cache.set(
      personId,
      list.filter((f) => keepIds.has(f.id)),
    );
  }

  #saveFacts(personId: PersonId): void {
    // 和画像文件保持同一种外壳，别一个裸数组一个对象
    this.#store.write(this.#factsName(personId), { personId, facts: this.facts(personId) });
    this.#remember(personId);
  }

  // ───────────────────────── L2 画像 ─────────────────────────

  profile(personId: PersonId): Profile {
    const loaded = this.#store.read<Profile>(this.#profileName(personId));
    if (loaded && Array.isArray(loaded.lines)) return loaded;
    return { personId, lines: [], rewrittenAt: 0, version: 0 };
  }

  saveProfile(personId: PersonId, lines: ProfileLine[]): Profile {
    const prev = this.profile(personId);
    const next: Profile = {
      personId,
      lines: normalizeProfile(lines),
      rewrittenAt: this.#now(),
      version: prev.version + 1,
    };
    this.#store.write(this.#profileName(personId), next);
    return next;
  }

  /** 迁移/手工播种用：直接写画像，不经 LLM */
  seedProfile(personId: PersonId, lines: ProfileLine[]): Profile {
    return this.saveProfile(personId, lines);
  }
}

/** 规范化：去空、去重、按类型固定顺序、每类不超配额 */
export function normalizeProfile(lines: ProfileLine[]): ProfileLine[] {
  const seen = new Set<string>();
  const byType = new Map<FactType, string[]>();
  for (const l of lines) {
    const text = l.text.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    const arr = byType.get(l.type) ?? [];
    arr.push(text);
    byType.set(l.type, arr);
  }
  const out: ProfileLine[] = [];
  for (const type of TYPE_ORDER) {
    const cap =
      type === 'identity' || type === 'relation' || type === 'preference'
        ? PROFILE_QUOTA[type]
        : 0; // event / promise / taboo 不进画像
    if (!cap) continue;
    for (const text of (byType.get(type) ?? []).slice(0, cap)) out.push({ type, text });
  }
  return out;
}

/**
 * 矛盾检测：同类型、主体一致、否定词相反。
 * 只认这几对最常见的，别做成"语义理解"—— 假阳性会让记忆来回横跳。
 */
const NEG_PAIRS: [RegExp, RegExp][] = [
  [/喜欢|爱|爱吃/, /不喜欢|不爱|讨厌|受不了/],
  [/会|愿意/, /不会|不愿意|不肯/],
  [/常|经常|总是/, /很少|从不|不怎么/],
];

function contradicts(a: string, b: string): boolean {
  return NEG_PAIRS.some(([pos, neg]) => (pos.test(a) && neg.test(b)) || (neg.test(a) && pos.test(b)));
}
