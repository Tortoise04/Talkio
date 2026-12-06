/**
 * A 通道：每条消息都跑的**规则写入**，零 LLM。
 *
 * 只做四件确定能做的事（不确定的一律不写，交给 B 通道的模型抽）：
 *   1. taboo  —— 拥有者说"别提 / 别说 / 不许问"当场记下
 *   2. promise —— 拥有者说"记得 / 提醒我 / 别忘了"当场建一条 open
 *   3. cancel  —— 拥有者明确说"别喊了 / 不用提醒"时取消当前待办
 *   4. 情形     —— 重算 scene（内存，不落盘）
 *
 * 为什么规则写在这里而不是让模型抽：规则错得可预测，模型抽的错不可预测。
 * 而且这两类恰恰是"错了代价最大"的 —— taboo 记漏会让鱼踩雷，promise 记漏会让鱼失约。
 */

import type { PersonId, Scene } from './types.ts';
import type { MemoryStore } from './store.ts';
import type { PromiseBook } from './promise.ts';
import { SceneTracker } from './scene.ts';
import { parseWhen } from '../when.ts';
import type { StoredMsg } from '../prompt/types.ts';
import type { RecallRole } from './types.ts';

/** 拥有者立的规矩：「别提她」「别说那个」「不许问工作」 */
const TABOO_RE = /(别|不要|不许|不准)(再)?(提|说|问|聊)(?!了|过)([^\s，。！？,.!?]{1,12})/;

/** 答应的事：「记得」「提醒我」「别忘了」 */
const PROMISE_RE = /(记得|提醒我|别忘了|别忘记|到时候)([^\s，。！？,.!?]{2,30})/;

/** 明确取消提醒；不包含“别数了”这类无关指令 */
const CANCEL_RE = /(?:别|不要)(?:再)?(?:喊|提醒|通知|叫|念叨|念)(?:了|啦)?|(?:不用|不需要|取消)(?:再)?(?:喊|提醒|通知|叫)|(?:提醒|通知|闹钟)(?:取消|不用了)/;

export type ObserveInput = {
  key: string;
  personId: PersonId;
  /** 这一轮对方说的话（拼好的） */
  text: string;
  messages: StoredMsg[];
  role: RecallRole;
  /** 有权限的人在说话；只有他能立规矩、下承诺 */
  isOwner: boolean;
  now: number;
  knownNames?: string[];
  isNight?: boolean;
  isWeekend?: boolean;
  pendingTasks?: { text: string; ts: number }[];
};

export type ObserveOptions = {
  store: MemoryStore;
  promises: PromiseBook;
  scene?: SceneTracker;
  now?: () => number;
};

export class Observer {
  #store: MemoryStore;
  #promises: PromiseBook;
  #scene: SceneTracker;
  #now: () => number;

  constructor(opts: ObserveOptions) {
    this.#store = opts.store;
    this.#promises = opts.promises;
    this.#scene = opts.scene ?? new SceneTracker();
    this.#now = opts.now ?? (() => Date.now());
  }

  get scene(): SceneTracker {
    return this.#scene;
  }

  /** 每条消息/每轮都调。返回这一轮新写进去的东西（日志用） */
  observe(input: ObserveInput): { taboo: string[]; promise: string[]; cancelled: string[]; scene: Scene } {
    const taboo: string[] = [];
    const promise: string[] = [];
    const cancelled: string[] = [];

    if (input.isOwner) {
      // 1) 明确取消先于新建，避免“别提醒了”被当成一句新提醒
      if (CANCEL_RE.test(input.text)) {
        cancelled.push(...this.#promises.cancelMatching(input.personId, input.text, input.key).map((f) => f.text));
      }

      // 2) 立规矩
      const m = TABOO_RE.exec(input.text);
      if (m) {
        const about = `${m[3]}${m[4]}`.trim();
        if (about) {
          this.#store.addFacts(input.personId, [
            {
              type: 'taboo',
              text: `别提${about}`,
              confidence: 'high',
              ts: input.now,
            },
          ]);
          taboo.push(about);
        }
      }

      // 3) 答应的事
      const p = PROMISE_RE.exec(input.text);
      if (p) {
        const what = (p[2] ?? '').trim();
        if (what) {
          // 时间从**原话**里算，不从抽出来的那半句算 —— 「提醒我拿快递」抽掉了
          // 「明天八点」，剩下的话里就没有时间了。
          const when = parseWhen(input.text, new Date(input.now));
          this.#promises.open(input.personId, {
            text: what,
            saidAs: input.text.slice(0, 80),
            dueAt: when?.at,
            group: input.key,
            confidence: when ? 'high' : 'mid',
          });
          promise.push(what);
        }
      }
    }

    // 4) 情景：每轮重算，不落盘
    const scene = this.#scene.refresh({
      key: input.key,
      messages: input.messages,
      role: input.role,
      now: input.now,
      knownNames: input.knownNames,
      isNight: input.isNight,
      isWeekend: input.isWeekend,
      pendingTasks: input.pendingTasks,
    });

    return { taboo, promise, cancelled, scene };
  }
}
