import type { Config } from '../config.ts';
import type { Chat } from '../store/store.ts';

/**
 * 主动搭话的"排班表"。
 * 每个私聊各自有一次随机间隔（默认 30~600 分钟），到点还没人说话就主动开口；
 * 连着追了几条都没人理就停，别把号刷成复读机。
 */
export class Proactive {
  #next = new Map<string, number>();
  #cfg: Config;

  constructor(cfg: Config) {
    this.#cfg = cfg;
  }

  #gapMs(): number {
    const [a, b] = this.#cfg.behavior.proactive.gapMinutes;
    return (a + Math.random() * Math.max(0, b - a)) * 60_000;
  }

  /** 给这个会话排下一次（也算"刚主动说过"） */
  arm(key: string): void {
    this.#next.set(key, Date.now() + this.#gapMs());
  }

  nextAt(key: string): number | null {
    return this.#next.get(key) ?? null;
  }

  /** 这个人说话了 —— 重新排班，未回复计数清零 */
  touched(key: string): void {
    this.#next.set(key, Date.now() + this.#gapMs());
  }

  /** 现在该不该主动找这个人说话 */
  shouldFire(chat: Chat, now: number, quiet: boolean): { fire: boolean; why: string } {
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
