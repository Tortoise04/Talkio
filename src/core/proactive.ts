/**
 * 主动搭话的排班表（从 Dyu `src/agent/proactive.ts` 搬，逻辑未改）。
 *
 * 每个私聊各自有一次随机间隔，到点还没人说话就主动开口；
 * 连着追了几条都没人理就停，别把号刷成复读机。
 *
 * 这里只管"该不该开口、什么时候"。"开口说什么"由 replier 决定，
 * 而 replier 走的是同一张召回表 —— **主动开口 facts 恒为 0**
 * （旧版最凶的毛病就是这会儿把 15 条关系 + 4 条承诺全塞进去）。
 */

import type { Config } from '../infra/config.ts';

/** 只要这几个字段，别把整个会话对象拖进来 */
export type ProactiveChat = {
  key: string;
  kind: 'private' | 'group' | 'app';
  lastActive: number;
  unanswered: number;
};

export class Proactive {
  #next = new Map<string, number>();
  #cfg: Config;
  #rng: () => number;

  constructor(cfg: Config, rng: () => number = Math.random) {
    this.#cfg = cfg;
    this.#rng = rng;
  }

  #gapMs(): number {
    const [a, b] = this.#cfg.behavior.proactive.gapMinutes;
    return (a + this.#rng() * Math.max(0, b - a)) * 60_000;
  }

  /** 给这个会话排下一次（也算"刚主动说过"） */
  arm(key: string): void {
    this.#next.set(key, Date.now() + this.#gapMs());
  }

  nextAt(key: string): number | null {
    return this.#next.get(key) ?? null;
  }

  /** 这个人说话了 —— 重新排班 */
  touched(key: string): void {
    this.#next.set(key, Date.now() + this.#gapMs());
  }

  shouldFire(chat: ProactiveChat, now: number, quiet: boolean): { fire: boolean; why: string } {
    const cfg = this.#cfg.behavior.proactive;
    if (!cfg.enabled) return { fire: false, why: '主动搭话已关' };
    if (quiet) return { fire: false, why: '免打扰时段' };
    if (chat.kind === 'group' && !cfg.groups) return { fire: false, why: '群聊不主动' };
    const gap = now - (chat.lastActive || 0);
    if (gap < cfg.gapMinutes[0] * 60_000) return { fire: false, why: '刚聊过' };
    if ((chat.unanswered ?? 0) >= cfg.maxUnanswered) return { fire: false, why: '追了几条没人理' };
    const due = this.#next.get(chat.key);
    if (!due) {
      this.arm(chat.key);
      return { fire: false, why: '刚排上' };
    }
    if (now < due) return { fire: false, why: `还没到点（${Math.round((due - now) / 60_000)} 分钟）` };
    return { fire: true, why: `隔了 ${Math.round(gap / 60_000)} 分钟没说话` };
  }
}

/** 免打扰时段（本地时间，可跨零点） */
export function inQuietHours(cfg: Config, d = new Date()): boolean {
  const { quietStart, quietEnd } = cfg.behavior.proactive;
  const toMin = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };
  const cur = d.getHours() * 60 + d.getMinutes();
  const start = toMin(quietStart);
  const end = toMin(quietEnd);
  if (start === end) return false;
  return start <= end ? cur >= start && cur < end : cur >= start || cur < end;
}
