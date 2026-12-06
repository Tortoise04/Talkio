/**
 * 承诺：唯一**有生命周期**的记忆。
 *
 *   open ──(到点 +2h 还没兜底)──→ missed（保底直发后不再调度）
 *    │
 *    └──(他说 /提醒 N / 别喊了)──→ dropped
 *
 * 口头提到不等于事情完成，不再自动把承诺标成 spoken/done。
 * 旧数据里的 spoken 仍按待办读取，避免历史提醒永久消失。
 *
 * 价值只在 open 状态。终态就该失效：
 *   done    7 天后物理删掉（原话在 L0 归档里还在）
 *   missed  留 30 天 —— "我失约过"是证据，用来避免反复承诺
 *   dropped 留 30 天
 *
 * 注入时机绑在"到点前后有对话发生的窗口"，不是"到点那一秒"：
 * 到点那一刻没人说话，硬插一句就是自言自语。
 */

import type { Fact, PersonId } from './types.ts';
import type { MemoryStore } from './store.ts';

/** 到点前多久进"待履行"池 */
const LEAD_MS = 2 * 3600_000;
/** 到点后多久还没说就算 missed（交给保底直发） */
const GRACE_MS = 2 * 3600_000;
const DAY = 24 * 3600_000;

export type OpenPromiseInput = {
  text: string;
  dueAt?: number;
  saidAs?: string;
  group?: string;
  confidence?: 'high' | 'mid' | 'low';
};

export class PromiseBook {
  #store: MemoryStore;
  #now: () => number;

  constructor(store: MemoryStore, now: () => number = () => Date.now()) {
    this.#store = store;
    this.#now = now;
  }

  open(personId: PersonId, input: OpenPromiseInput): Fact {
    const text = input.text.trim().slice(0, 40);
    const fact: Omit<Fact, 'id' | 'personId'> = {
      type: 'promise',
      text,
      confidence: input.confidence ?? 'high',
      ts: this.#now(),
      status: 'open',
      dueAt: input.dueAt,
      saidAs: input.saidAs?.slice(0, 80),
      group: input.group,
    };
    const [made] = this.#store.addFacts(personId, [fact]);
    if (!made) throw new Error('承诺没写进去');
    return made;
  }

  /** 所有还没履行的（不管到不到点） */
  openOnes(personId: PersonId): Fact[] {
    return this.#store
      .alive(personId, this.#now())
      .filter((f) => f.type === 'promise' && (f.status === 'open' || f.status === 'spoken'));
  }

  /** 到点在即、可以"顺便提一句"的 */
  dueSoon(personId: PersonId): Fact[] {
    const now = this.#now();
    return this.openOnes(personId).filter(
      (f) => f.dueAt !== undefined && f.dueAt - now <= LEAD_MS && now <= f.dueAt + GRACE_MS,
    );
  }

  /** 正点那一轮：必须注入，别让他错过 */
  dueNow(personId: PersonId): Fact[] {
    const now = this.#now();
    return this.openOnes(personId).filter(
      (f) => f.dueAt !== undefined && Math.abs(now - f.dueAt) <= 10 * 60_000,
    );
  }

  /** 他明确说不用了 → dropped */
  drop(personId: PersonId, id: string): Fact | null {
    return this.#store.closePromise(personId, id, 'dropped');
  }

  /** 自然语言取消：当前会话唯一待办可直接取消；多条时必须能按内容唯一匹配。 */
  cancelMatching(personId: PersonId, text: string, group: string): Fact[] {
    const candidates = this.openOnes(personId).filter((f) => f.group === group);
    if (!candidates.length) return [];
    let targets = candidates.length === 1 ? candidates : [];
    if (!targets.length) {
      const matched = candidates.filter((f) => {
        if (text.includes(f.text)) return true;
        return [...f.text].some((_, i) => {
          const bigram = f.text.slice(i, i + 2);
          return bigram.length === 2 && text.includes(bigram);
        });
      });
      if (matched.length === 1) targets = matched;
    }
    return targets
      .map((f) => this.drop(personId, f.id))
      .filter((f): f is Fact => Boolean(f));
  }

  /** 到点太久没提 → missed（调用方负责保底直发原文） */
  sweepMissed(): Fact[] {
    return this.#store.markMissed(this.#now());
  }

  /** 清理终态：done 留 7 天，missed/dropped 留 30 天 */
  prune(personId: PersonId): number {
    const now = this.#now();
    const list = this.#store.facts(personId);
    const keep = list.filter((f) => {
      if (f.type !== 'promise') return true;
      const age = now - f.ts;
      if (f.status === 'done') return age < 7 * DAY;
      if (f.status === 'missed' || f.status === 'dropped') return age < 30 * DAY;
      return true;
    });
    const removed = list.length - keep.length;
    if (removed > 0) this.#store.replaceFacts(personId, keep);
    return removed;
  }
}
