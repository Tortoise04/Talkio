/**
 * L0 原始层：`data/tenants/<id>/archive/<key>-YYYY-MM-DD.jsonl`。
 *
 * 规矩（搬迁时定下的，别破坏）：
 *   1. **只增不删**，永远不进 prompt。它是"万一以后要重算记忆"的底料
 *   2. 行格式 `{ts,u,n,t}` **冻结** —— `npm run replay:archive` 靠它比对 11 万条历史。
 *      要加信息只能**新增键**，不能改名、不能少字段。`e`（externalId 字符串）就是
 *      这样加上去的：非 QQ 渠道的 id 塞不进数字 `u`，但 `u` 一个字节都没动。
 *   3. 写失败就吞掉。归档是锦上添花，绝不能把聊天搞挂
 */

import fs from 'node:fs';
import path from 'node:path';
import { ARCHIVE_DIR } from './config.ts';

const DAY = 24 * 60 * 60 * 1000;
/** 往回看多少天。story（编故事）取素材时也走这个上限 */
const MAX_LOOKBACK_DAYS = 10;

export type ArchiveLine = {
  /** 毫秒时间戳 */
  ts: number;
  /** 说话人的 QQ 号（0 = 不是 QQ 号，或者是"我"）。老数据只有这个 */
  u: number;
  /** 说话人的 externalId，字符串形式。新写入必有；老数据没有这个键 */
  e?: string;
  /** 当时的昵称 */
  n: string;
  /** 文字内容 */
  t: string;
};

export function archiveDir(): string {
  return ARCHIVE_DIR;
}

function safeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function dayOf(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function fileFor(key: string, ts: number): string {
  return path.join(ARCHIVE_DIR, `${safeKey(key)}-${dayOf(ts)}.jsonl`);
}

/** 追加一条。只增不删、写失败就吞掉 */
export function append(
  key: string,
  m: { ts: number; externalId?: string; name: string; text: string },
): void {
  const e = m.externalId ?? '';
  // `u` 保持数字：只有纯数字 id（QQ）才填得进去，其余渠道留 0，真值放 `e`
  const u = /^\d+$/.test(e) ? Number(e) : 0;
  if (!e || !m.text) return;
  const line: ArchiveLine = { ts: m.ts, u, n: m.name, t: m.text, e };
  try {
    fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
    fs.appendFileSync(fileFor(key, m.ts), `${JSON.stringify(line)}\n`, 'utf8');
  } catch {
    // 静默：磁盘满了也不该让聊天挂掉
  }
}

function readDay(file: string): ArchiveLine[] {
  try {
    if (!fs.existsSync(file)) return [];
    const out: ArchiveLine[] = [];
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!raw) continue;
      try {
        const l = JSON.parse(raw) as ArchiveLine;
        if (typeof l.ts === 'number' && typeof l.t === 'string') out.push(l);
      } catch {
        // 坏行跳过，不影响后面
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** 某个会话所有的日文件（按日期升序） */
function dayFiles(key: string): { start: number; file: string }[] {
  let names: string[];
  try {
    names = fs.readdirSync(ARCHIVE_DIR);
  } catch {
    return [];
  }
  const prefix = `${safeKey(key)}-`;
  const out: { start: number; file: string }[] = [];
  for (const f of names) {
    if (!f.startsWith(prefix)) continue;
    const m = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/.exec(f.slice(prefix.length));
    if (!m) continue;
    const start = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
    out.push({ start, file: path.join(ARCHIVE_DIR, f) });
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * 控制台翻历史用：从 `before` 往前取 limit 条（正序返回）。
 *
 * 和 `query()` 的区别：不设 `MAX_LOOKBACK_DAYS`，也不封顶 200 —— 那是给编故事取素材的。
 * 这里靠文件名里的日期定位起始天，所以翻到 11 月也只读那几天的文件，不会把最近的全扫一遍。
 */
export function page(key: string, opts: { before?: number; limit?: number } = {}): ArchiveLine[] {
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100) || 100));
  const before = opts.before && opts.before > 0 ? opts.before : 0;
  const files = dayFiles(key);
  if (!files.length) return [];

  let start = files.length - 1;
  if (before) {
    const firstLater = files.findIndex((f) => f.start > before);
    start = firstLater < 0 ? files.length - 1 : firstLater - 1;
    if (start < 0) return [];
  }

  const out: ArchiveLine[] = [];
  for (let i = start; i >= 0 && out.length < limit; i--) {
    const chunk = readDay(files[i].file);
    for (let j = chunk.length - 1; j >= 0 && out.length < limit; j--) {
      const l = chunk[j];
      if (before && l.ts >= before) continue;
      out.push(l);
    }
  }
  return out.reverse();
}

type DayStat = { size: number; lines: number; from: number; to: number };
/** 按「文件大小没变就复用」缓存：归档只增不删，size 变了才重读 */
const dayStats = new Map<string, DayStat>();

function statDay(file: string): DayStat {
  let size = -1;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { size: -1, lines: 0, from: 0, to: 0 };
  }
  const hit = dayStats.get(file);
  if (hit && hit.size === size) return hit;
  let lines = 0;
  let from = 0;
  let to = 0;
  try {
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!raw) continue;
      try {
        const l = JSON.parse(raw) as ArchiveLine;
        if (typeof l.ts !== 'number') continue;
        lines++;
        if (!from || l.ts < from) from = l.ts;
        if (l.ts > to) to = l.ts;
      } catch {
        // 坏行跳过
      }
    }
  } catch {
    // 读不到就当空的
  }
  const st: DayStat = { size, lines, from, to };
  dayStats.set(file, st);
  return st;
}

/** 归档总条数与时间跨度（控制台显示「内存 N / 归档 M」用） */
export function stats(key: string): { lines: number; from: number | null; to: number | null } {
  if (dayStats.size > 64) dayStats.clear();
  let lines = 0;
  let from = 0;
  let to = 0;
  for (const f of dayFiles(key)) {
    const s = statDay(f.file);
    lines += s.lines;
    if (s.from && (!from || s.from < from)) from = s.from;
    if (s.to > to) to = s.to;
  }
  return { lines, from: from || null, to: to || null };
}

/** 取某个会话最近的原始记录（正序）。给"编故事"取素材、以及调试用 */
export function query(
  key: string,
  opts: { externalId?: string; sinceTs?: number; limit: number },
): ArchiveLine[] {
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit) || 1));
  const since =
    opts.sinceTs && opts.sinceTs > 0 ? opts.sinceTs : Date.now() - MAX_LOOKBACK_DAYS * DAY;
  const want = opts.externalId ? String(opts.externalId) : '';

  let out: ArchiveLine[] = [];
  for (let d = 0; d < MAX_LOOKBACK_DAYS; d++) {
    const ts = Date.now() - d * DAY;
    if (ts < since) break;
    const chunk = readDay(fileFor(key, ts)).filter(
      (l) => l.ts >= since && (!want || l.e === want || String(l.u) === want),
    );
    out = chunk.concat(out);
    if (out.length >= limit) break;
  }
  return out.slice(-limit);
}

/** 最近这些天谁说过话：名字 → QQ 号。同名取最近说话的那个 */
export function names(key: string, opts?: { days?: number }): Map<string, number> {
  const days = Math.max(1, Math.min(MAX_LOOKBACK_DAYS, opts?.days ?? 3));
  const today = Date.now();
  const files: string[] = [];
  for (let d = 0; d < days; d++) files.push(fileFor(key, today - d * DAY));
  // 旧的先读、新的后读 → 同名时留下最近说话的那个人
  const out = new Map<string, number>();
  for (const file of files.reverse()) {
    for (const line of readDay(file)) {
      const name = line.n.trim();
      if (!name || !line.u) continue;
      out.set(name, line.u);
    }
  }
  return out;
}

/** 清掉超期的归档文件（按文件名里的日期判断，不用逐个打开） */
export function prune(days: number): number {
  const keep = Math.max(1, Math.floor(days) || 7);
  const cutoff = new Date(Date.now() - keep * DAY);
  cutoff.setHours(0, 0, 0, 0);
  let removed = 0;
  let files: string[];
  try {
    files = fs.readdirSync(ARCHIVE_DIR);
  } catch {
    return 0;
  }
  for (const f of files) {
    const m = /-(\d{4})-(\d{2})-(\d{2})\.jsonl$/.exec(f);
    if (!m) continue;
    const day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (day.getTime() >= cutoff.getTime()) continue;
    try {
      fs.unlinkSync(path.join(ARCHIVE_DIR, f));
      removed++;
    } catch {
      // 删不掉就算了，下次再说
    }
  }
  return removed;
}
