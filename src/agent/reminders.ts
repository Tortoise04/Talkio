import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.ts';
import { log } from '../log.ts';
import { humanWhen } from './when.ts';

export type Reminder = {
  id: string;
  key: string;
  kind: 'private' | 'group';
  chatId: string;
  text: string;
  at: number;
  createdAt: number;
};

const FILE = path.join(DATA_DIR, 'reminders.json');

/**
 * 记着的待办：到点让它主动说一句。
 * 数据落 data/reminders.json，重启不丢；只留最近 200 条，过期的自动清。
 */
export class Reminders {
  #items: Reminder[] = [];
  #timer: NodeJS.Timeout | null = null;
  #onDue: (r: Reminder) => void;
  #seq = 0;

  constructor(onDue: (r: Reminder) => void) {
    this.#onDue = onDue;
    this.#load();
    this.#rearm();
  }

  #load(): void {
    try {
      if (!fs.existsSync(FILE)) return;
      const arr = JSON.parse(fs.readFileSync(FILE, 'utf8')) as Reminder[];
      const now = Date.now();
      const keep = arr.filter((r) => r && r.at > now - 60_000);
      // 错过太多的就别补了，免得一开机连发十条
      this.#items = keep.filter((r) => r.at > now - 30 * 60_000).slice(-200);
      if (keep.length !== arr.length) this.#save();
    } catch {
      this.#items = [];
    }
  }

  #save(): void {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify(this.#items, null, 2), 'utf8');
    } catch (err) {
      log.warn(`提醒写盘失败：${(err as Error).message}`);
    }
  }

  add(input: { key: string; kind: 'private' | 'group'; chatId: string; text: string; at: number }): Reminder {
    const r: Reminder = {
      id: `r${Date.now().toString(36)}${(++this.#seq).toString(36)}`,
      createdAt: Date.now(),
      ...input,
    };
    this.#items.push(r);
    this.#items.sort((a, b) => a.at - b.at);
    if (this.#items.length > 200) this.#items = this.#items.slice(-200);
    this.#save();
    this.#rearm();
    log.ok(`记下提醒：${humanWhen(r.at)} ${r.text}`);
    return r;
  }

  list(key?: string): Reminder[] {
    const now = Date.now();
    return this.#items.filter((r) => r.at > now - 60_000 && (!key || r.key === key));
  }

  remove(byIndexOrId: string, key?: string): Reminder | null {
    const pool = this.list(key);
    const idx = Number(byIndexOrId);
    const target = Number.isInteger(idx)
      ? pool[idx - 1]
      : pool.find((r) => r.id === byIndexOrId);
    if (!target) return null;
    this.#items = this.#items.filter((r) => r.id !== target.id);
    this.#save();
    this.#rearm();
    return target;
  }

  /** 每次增删都重排定时器：只排最近那一条 */
  #rearm(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    const next = this.list().sort((a, b) => a.at - b.at)[0];
    if (!next) return;
    // setTimeout 最多约 24.8 天，长的分段等
    const wait = Math.min(Math.max(next.at - Date.now(), 0), 6 * 3_600_000);
    this.#timer = setTimeout(() => this.#fire(), wait + 50);
  }

  #fire(): void {
    this.#timer = null;
    const now = Date.now();
    const due = this.#items.filter((r) => r.at <= now);
    if (due.length) {
      this.#items = this.#items.filter((r) => r.at > now);
      this.#save();
      for (const r of due) {
        try {
          this.#onDue(r);
        } catch (err) {
          log.warn(`提醒发送失败：${(err as Error).message}`);
        }
      }
    }
    this.#rearm();
  }
}
