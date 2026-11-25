import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.ts';

/**
 * 聊天归档：只追加、不删除、不参与提示词。
 *
 * 为什么要有它：QQ 协议端压根不支持"往前翻聊天记录"（NapCat 的 get_group_msg_history
 * 无论拿 message_seq 还是 real_seq 当锚点都不生效，实测结论见 .tmp/probe-history-*.json），
 * 所以"根据某人最近的发言写东西"只能靠自己存。现有的 Chat.messages 是 400 条的环形缓冲、
 * 每次保存整文件重写，活跃群里 17 分钟就转一圈，不能拿来当素材库。
 *
 * 这里一天一个文件、一行一条，坏掉了也不影响聊天（所有写操作都吞异常）。
 */

const ARCH_DIR = path.join(DATA_DIR, 'memory', 'archive');
const DAY = 24 * 60 * 60 * 1000;
/** 最多往回找几天：再久的故事素材也没人要看 */
const MAX_LOOKBACK_DAYS = 10;

export type ArchiveLine = {
  /** 毫秒时间戳 */
  ts: number;
  /** 说话人的 QQ 号（0 = 不是具体某个人，比如引用的那句话） */
  u: number;
  /** 当时的昵称 */
  n: string;
  /** 文字内容 */
  t: string;
};

export function archiveDir(): string {
  return ARCH_DIR;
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
  return path.join(ARCH_DIR, `${safeKey(key)}-${dayOf(ts)}.jsonl`);
}

/** 追加一条。只增不删、写失败就吞掉——归档是锦上添花，绝不能把聊天搞挂 */
export function append(
  key: string,
  m: { ts: number; userId?: number; name: string; text: string },
): void {
  const u = Number(m.userId ?? 0);
  if (!u || !m.text) return;
  const line: ArchiveLine = { ts: m.ts, u, n: m.name, t: m.text };
  try {
    fs.mkdirSync(ARCH_DIR, { recursive: true });
    fs.appendFileSync(fileFor(key, m.ts), `${JSON.stringify(line)}\n`, 'utf8');
  } catch {
    /* 磁盘满 / 没权限 / 文件被占用：都不该影响聊天 */
  }
}

function readDay(file: string): ArchiveLine[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: ArchiveLine[] = [];
  for (const row of raw.split('\n')) {
    if (!row) continue;
    try {
      const v = JSON.parse(row) as Partial<ArchiveLine>;
      if (typeof v.ts === 'number' && typeof v.t === 'string') {
        out.push({ ts: v.ts, u: Number(v.u ?? 0), n: String(v.n ?? ''), t: v.t });
      }
    } catch {
      /* 半行（正好在写的时候读到）直接跳过 */
    }
  }
  return out;
}

/**
 * 取最近若干条，按时间正序返回（旧→新），方便直接拼进提示词。
 * userId 给了就只要这个人的；sinceTs 给了就只要那之后的。
 */
export function query(
  key: string,
  opts: { userId?: number; sinceTs?: number; limit: number },
): ArchiveLine[] {
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit) || 1));
  const since =
    opts.sinceTs && opts.sinceTs > 0 ? opts.sinceTs : Date.now() - MAX_LOOKBACK_DAYS * DAY;
  const want = opts.userId && opts.userId > 0 ? opts.userId : 0;

  let out: ArchiveLine[] = [];
  for (let d = 0; d < MAX_LOOKBACK_DAYS; d++) {
    const ts = Date.now() - d * DAY;
    if (ts < since) break;
    const chunk = readDay(fileFor(key, ts)).filter(
      (l) => l.ts >= since && (!want || l.u === want),
    );
    // 越往后读的日子越旧，拼到前面，整体保持正序
    out = chunk.concat(out);
    if (out.length >= limit) break;
  }
  return out.slice(-limit);
}

/** 最近这些天谁说过话：名字 → QQ 号。同名取最近说话的那个 */
export function names(key: string, opts?: { days?: number }): Map<string, number> {
  const days = Math.max(1, Math.min(MAX_LOOKBACK_DAYS, opts?.days ?? 3));
  const files: { ts: number; file: string }[] = [];
  for (let d = 0; d < days; d++) {
    files.push({ ts: Date.now() - d * DAY, file: fileFor(key, Date.now() - d * DAY) });
  }
  // 旧的先读、新的后读 → 同名时留下最近说话的那个人
  const out = new Map<string, number>();
  for (const it of files.reverse()) {
    for (const line of readDay(it.file)) {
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
  const cutoff = Date.now() - keep * DAY;
  let removed = 0;
  let files: string[];
  try {
    files = fs.readdirSync(ARCH_DIR);
  } catch {
    return 0;
  }
  for (const f of files) {
    const m = /-(\d{4})-(\d{2})-(\d{2})\.jsonl$/.exec(f);
    if (!m) continue;
    const at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
    if (at >= cutoff) continue;
    try {
      fs.unlinkSync(path.join(ARCH_DIR, f));
      removed++;
    } catch {
      /* ignore */
    }
  }
  return removed;
}
