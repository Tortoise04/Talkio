/**
 * 记忆管家：把三通道串起来，对外只有一个 `afterTurn`。
 *
 *   A 规则写入 —— 直接互动才写 taboo / promise；scene 每轮更新，零成本
 *   B 增量抽取 —— 直接互动攒够 interactionRounds 轮才跑一次，产出进 L1
 *   C 收敛重写 —— B 之后按条件跑，产出覆盖 L2
 *
 * 旁观和主动开口不产生长期记忆，只更新内存里的短期场景。
 *
 * B 和 C 都是**异步不阻塞回复**：这一段慢，宁可晚一点记住，也别让回复卡住。
 */

import type { LlmPort } from '../ports.ts';
import type { PersonId, RecallRole, Scene } from './types.ts';
import type { StoredMsg } from '../prompt/types.ts';
import type { MemoryStore } from './store.ts';
import type { PromiseBook } from './promise.ts';
import { Observer } from './observe.ts';
import { SceneTracker } from './scene.ts';
import { Extractor } from './extract.ts';
import { Rewriter } from './rewrite.ts';

/** 聊这么多轮才值得跑一次模型 */
const ROUNDS_PER_EXTRACT = 4;
/** 拼给模型看的最近几条 */
const TRANSCRIPT_LIMIT = 12;

export type CuratorOptions = {
  store: MemoryStore;
  promises: PromiseBook;
  llm?: LlmPort;
  selfName: string;
  now?: () => number;
  /** 测试用：直接给桩，不走 llm */
  rewriter?: Rewriter;
  extractor?: Extractor;
};

export type TurnInput = {
  key: string;
  personId: PersonId;
  personName: string;
  text: string;
  messages: StoredMsg[];
  role: RecallRole;
  isOwner: boolean;
  knownNames?: string[];
  isNight?: boolean;
  isWeekend?: boolean;
  group?: string;
};

export class Curator {
  #store: MemoryStore;
  #promises: PromiseBook;
  #observer: Observer;
  #extractor?: Extractor;
  #rewriter?: Rewriter;
  #now: () => number;
  #rounds = new Map<PersonId, number>();

  constructor(opts: CuratorOptions) {
    this.#store = opts.store;
    this.#promises = opts.promises;
    this.#now = opts.now ?? (() => Date.now());
    this.#observer = new Observer({
      store: opts.store,
      promises: opts.promises,
      scene: new SceneTracker(),
      now: this.#now,
    });
    if (opts.extractor) this.#extractor = opts.extractor;
    else if (opts.llm) {
      this.#extractor = new Extractor({
        llm: opts.llm,
        store: opts.store,
        selfName: opts.selfName,
        now: this.#now,
      });
    }
    if (opts.rewriter) this.#rewriter = opts.rewriter;
    else if (opts.llm) {
      this.#rewriter = new Rewriter({
        store: opts.store,
        selfName: opts.selfName,
        llm: opts.llm,
        now: this.#now,
      });
    }
  }

  get scene(): SceneTracker {
    return this.#observer.scene;
  }

  get store(): MemoryStore {
    return this.#store;
  }

  /**
   * 一轮结束。同步部分（A 通道）立刻做完，B/C 异步踢出去。
   * 返回同步部分的结果，方便日志。
   */
  afterTurn(input: TurnInput): { scene: Scene; taboo: string[]; promise: string[]; cancelled: string[] } {
    const now = this.#now();
    const pending = this.#promises
      .dueSoon(input.personId)
      .map((f) => ({ text: f.text, ts: f.dueAt ?? now }));

    const direct = input.role === 'at' || input.role === 'replied' || input.role === 'named';
    const out = this.#observer.observe({
      key: input.key,
      personId: input.personId,
      text: input.text,
      messages: input.messages,
      role: input.role,
      // 非直接互动只更新 scene；屏蔽规则写入，旁观不能立禁忌或提醒。
      isOwner: direct && input.isOwner,
      now,
      knownNames: input.knownNames,
      isNight: input.isNight,
      isWeekend: input.isWeekend,
      pendingTasks: pending,
    });

    if (!direct) return out;

    const rounds = (this.#rounds.get(input.personId) ?? 0) + 1;
    this.#rounds.set(input.personId, rounds);
    if (rounds >= ROUNDS_PER_EXTRACT) {
      this.#rounds.set(input.personId, 0);
      void this.#curate(input).catch((err) => {
        // 记忆抽取失败不影响聊天，只留一行日志
        console.error(`[memory] 整理失败：${(err as Error).message}`);
      });
    }

    return out;
  }

  async #curate(input: TurnInput): Promise<void> {
    const transcript = input.messages
      .slice(-TRANSCRIPT_LIMIT)
      .map((m) => `${m.role === 'me' ? '(你)' : m.name}：${m.text}`)
      .join('\n');
    if (!transcript) return;

    if (this.#extractor) {
      await this.#extractor.run({
        personId: input.personId,
        personName: input.personName,
        transcript,
        group: input.group,
      });
    }
    if (this.#rewriter?.shouldRun(input.personId)) {
      await this.#rewriter.run(input.personId, input.personName);
    }
  }
}
