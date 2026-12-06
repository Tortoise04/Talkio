/**
 * B 通道：增量抽取（低频 LLM）。
 *
 * 产出**先进 buffer，不进画像**。这一步只做"多知道了一点"，
 * 收敛是 C 通道（rewrite.ts）的事 —— 两件事混在一起，就会退化成
 * 旧的 `addPersonFacts`：既堆流水又永不收敛。
 *
 * 频率由调用方控制：不是每条消息都跑，是"攒够了几轮、又确实有新内容"才跑。
 */

import type { LlmPort } from '../ports.ts';
import type { Confidence, Fact, FactType, PersonId, ProfileLine } from './types.ts';
import type { MemoryStore } from './store.ts';
import { extractJson } from '../json.ts';
import { extractPrompt } from './prompts.ts';

/** 一次最多收几条 —— 收得越多，噪声越多 */
const MAX_PER_CALL = 2;
/** 模型偶尔会输出超长句子，掐掉 */
const MAX_TEXT = 30;
const MAX_EVIDENCE = 100;
/** 心理动机只能来自对方明确自述，不能由一次行为补出来 */
const MOTIVE_RE = /喜欢|享受|故意|心理|潜意识|暗恋|吃醋|掌控|求饶|慌张|越.{0,6}越|爱.{0,6}(?:被骂|施压|求饶)/;

const TYPES: FactType[] = ['identity', 'relation', 'preference', 'event', 'taboo'];
const CONFS: Confidence[] = ['high', 'mid', 'low'];

export type ExtractOptions = {
  llm: LlmPort;
  store: MemoryStore;
  selfName: string;
  now?: () => number;
};

export type ExtractInput = {
  personId: PersonId;
  personName: string;
  /** 最近一段对话，已经拼成人话 */
  transcript: string;
  group?: string;
};

export class Extractor {
  #llm: LlmPort;
  #store: MemoryStore;
  #selfName: string;
  #now: () => number;
  /** 同一个人别并发抽 */
  #busy = new Set<PersonId>();

  constructor(opts: ExtractOptions) {
    this.#llm = opts.llm;
    this.#store = opts.store;
    this.#selfName = opts.selfName;
    this.#now = opts.now ?? (() => Date.now());
  }

  get busy(): ReadonlySet<PersonId> {
    return this.#busy;
  }

  /** 抽一批事实并写进 L1。返回写进去的（可能为空） */
  async run(input: ExtractInput): Promise<Fact[]> {
    if (this.#busy.has(input.personId)) return [];
    this.#busy.add(input.personId);
    try {
      const profile = this.#store.profile(input.personId).lines;
      const messages = extractPrompt({
        selfName: this.#selfName,
        personName: input.personName,
        profile,
        transcript: input.transcript,
      });
      const res = await this.#llm.chat({ messages, temperature: 0.2, maxTokens: 600 });
      const parsed = extractJson<{
        facts?: { type?: string; text?: string; confidence?: string; evidence?: string }[];
      }>(res.text);
      if (!parsed?.facts?.length) return [];

      const clean: Omit<Fact, 'id' | 'personId'>[] = [];
      for (const raw of parsed.facts.slice(0, MAX_PER_CALL)) {
        const text = String(raw.text ?? '').trim();
        const evidence = String(raw.evidence ?? '').trim();
        const type = raw.type as FactType;
        if (!text || text.length > MAX_TEXT) continue;
        if (!evidence || evidence.length > MAX_EVIDENCE) continue;
        if (!TYPES.includes(type)) continue;
        const fromOther = input.transcript
          .split(/\r?\n/)
          .filter((line) => !line.startsWith('(你)：'))
          .some((line) => line.includes(evidence));
        if (!fromOther) continue;
        if (MOTIVE_RE.test(text) && !MOTIVE_RE.test(evidence)) continue;
        const confidence = CONFS.includes(raw.confidence as Confidence)
          ? (raw.confidence as Confidence)
          : 'mid';
        // 事件会衰减，别永久占位
        const expiresAt = type === 'event' ? this.#now() + 30 * 86400_000 : undefined;
        clean.push({ type, text, evidence, confidence, ts: this.#now(), expiresAt, group: input.group });
      }
      if (!clean.length) return [];
      return this.#store.addFacts(input.personId, clean);
    } finally {
      this.#busy.delete(input.personId);
    }
  }
}
