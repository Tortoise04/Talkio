/**
 * C 通道：收敛重写（低频 LLM）。**这是旧系统完全缺失的一环。**
 *
 * 旧实现只有"抽事实"，没有"把事实重写成结论"，所以无论抽多少次，
 * 40 条同构转述只会越堆越多。这里做的是：拿 L1 的一批事实，
 * 重写成人能念出来的 ≤7 行结论，覆盖 L2 画像。
 *
 * 幂等三件事（不做就会写出随机漂移的画像）：
 *   1. 输入定序：事实按 ts、画像行按 type 固定顺序
 *   2. 输出规范化：交给 `normalizeProfile`（trim / 去重 / 按 type 排 / 配额截断）
 *   3. 输入哈希去重：`hash(画像 version + 事实 id)` 没变就不重写
 *
 * LLM 调用可注入（`rewriteFn`），测试传 stub 就能验幂等，不用真调模型。
 */

import type { LlmPort } from '../ports.ts';
import type { Fact, PersonId, ProfileLine } from './types.ts';
import type { MemoryStore } from './store.ts';
import { extractJson } from '../json.ts';
import { rewritePrompt } from './prompts.ts';

/** 至少攒够这么多条新事实才值得重写 */
const MIN_FACTS = 3;
/** 或者：距上次重写超过这么久 + 至少有一条新事实 */
const MAX_AGE_MS = 24 * 3600_000;

export type RewriteFn = (input: {
  selfName: string;
  personName: string;
  profile: ProfileLine[];
  facts: Fact[];
}) => Promise<ProfileLine[]>;

export type RewriteOptions = {
  store: MemoryStore;
  selfName: string;
  llm?: LlmPort;
  /** 测试用桩：给了就不走 llm */
  rewriteFn?: RewriteFn;
  now?: () => number;
};

function hashOf(version: number, ids: string[]): string {
  // 不引加密库：ids 已经是稳定字符串，拼起来足够当"输入变了没有"的指纹
  return `${version}:${ids.join(',')}`;
}

export class Rewriter {
  #store: MemoryStore;
  #selfName: string;
  #llm?: LlmPort;
  #rewriteFn?: RewriteFn;
  #now: () => number;
  #lastKey = new Map<PersonId, string>();
  #busy = new Set<PersonId>();

  constructor(opts: RewriteOptions) {
    this.#store = opts.store;
    this.#selfName = opts.selfName;
    this.#llm = opts.llm;
    this.#rewriteFn = opts.rewriteFn;
    this.#now = opts.now ?? (() => Date.now());
  }

  /** 该不该重写：条数够、或放太久了。幂等判断在 run 里 */
  shouldRun(personId: PersonId): boolean {
    const prof = this.#store.profile(personId);
    const fresh = this.#candidates(personId);
    if (!fresh.length) return false;
    if (fresh.length >= MIN_FACTS) return true;
    return this.#now() - prof.rewrittenAt > MAX_AGE_MS;
  }

  /** 参与重写的事实：活着的、非事件、非承诺 */
  #candidates(personId: PersonId): Fact[] {
    return this.#store
      .alive(personId, this.#now())
      .filter((f) => f.type !== 'event' && f.type !== 'promise')
      .sort((a, b) => a.ts - b.ts);
  }

  /** 跑一次。返回新画像；返回 null 表示"不需要/幂等跳过/失败" */
  async run(personId: PersonId, personName: string): Promise<ProfileLine[] | null> {
    if (this.#busy.has(personId)) return null;
    const facts = this.#candidates(personId);
    if (!facts.length) return null;

    const prev = this.#store.profile(personId);
    const key = hashOf(prev.version, facts.map((f) => f.id));
    if (this.#lastKey.get(personId) === key) return null;

    this.#busy.add(personId);
    try {
      const lines = await this.#generate(personName, prev.lines, facts);
      if (!lines.length) return null;
      const saved = this.#store.saveProfile(personId, lines);
      this.#lastKey.set(personId, hashOf(saved.version, facts.map((f) => f.id)));
      return saved.lines;
    } finally {
      this.#busy.delete(personId);
    }
  }

  async #generate(
    personName: string,
    profile: ProfileLine[],
    facts: Fact[],
  ): Promise<ProfileLine[]> {
    if (this.#rewriteFn) {
      return this.#rewriteFn({ selfName: this.#selfName, personName, profile, facts });
    }
    if (!this.#llm) return [];
    const res = await this.#llm.chat({
      messages: rewritePrompt({ selfName: this.#selfName, personName, profile, facts }),
      temperature: 0.2,
      maxTokens: 700,
    });
    const parsed = extractJson<{ lines?: { type?: string; text?: string }[] }>(res.text);
    if (!parsed?.lines?.length) return [];
    const ok = ['identity', 'relation', 'preference'];
    return parsed.lines
      .filter((l) => typeof l.text === 'string' && l.text.trim() && ok.includes(String(l.type)))
      .map((l) => ({ type: l.type as ProfileLine['type'], text: String(l.text) }));
  }
}
