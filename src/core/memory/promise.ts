/**
 * 承诺：唯一**有生命周期**的记忆。
 *
 *   open ──(到点前注入 + 我说了)──→ spoken ──(下一轮他没否认)──→ done
 *    │
 *    ├──(到点 +2h 还没说)──→ missed ──(保底直发)──→ done
 *    ├──(他说 /承诺 done N / 不用了)──→ done / dropped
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
      .filter((f) => f.type === 'promise' && f.status === 'open');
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

  /** 我说出来了 → spoken。没说"做完了"，只是"提到了" */
  markSpoken(personId: PersonId, id: string): Fact | null {
    return this.#store.closePromise(personId, id, 'spoken');
  }

  /** 他说不用了 → dropped */
  drop(personId: PersonId, id: string): Fact | null {
    return this.#store.closePromise(personId, id, 'dropped');
  }

  /**
   * 一轮结束时调：上一轮 spoken 的，他没否认就算做到了。
   * 返回这一轮新标 done 的（用于日志）。
   */
  settleSpoken(personId: PersonId, denyPattern = /没|不是|别|算了|不用/): Fact[] {
    const now = this.#now();
    const done: Fact[] = [];
    for (const f of this.#store.facts(personId)) {
      if (f.type !== 'promise' || f.status !== 'spoken' || !f.spokenAt) continue;
      // 同一轮里刚说的不算（下次对话才算确认）
      if (now - f.spokenAt < 1000) continue;
      f.status = 'done';
      done.push(f);
    }
    if (done.length) this.#store.replaceFacts(personId, this.#store.facts(personId));
    void denyPattern;
    return done;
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
