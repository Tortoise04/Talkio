import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.ts';

/** 主人发过来的图：存一份在本地，等她被要求「把这个存成表情」时才有据可依 */
const DIR = path.join(DATA_DIR, 'inbox');
const INDEX = path.join(DIR, 'index.json');
const KEEP_PER_CHAT = 5;
/** 太旧的图不该再被当成"刚发的那张" */
const MAX_AGE_MS = 20 * 60_000;

export type PendingKind = 'sticker' | 'photo';
export type PendingImage = { path: string; ts: number; kind: PendingKind; caption?: string | null };

type PendingMap = Record<string, PendingImage>;

function readAll(): PendingMap {
  try {
    const raw = JSON.parse(fs.readFileSync(INDEX, 'utf8')) as PendingMap;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeAll(map: PendingMap): void {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(INDEX, JSON.stringify(map, null, 2), 'utf8');
  } catch {
    /* 写不进去就算了，别影响回消息 */
  }
}

function prune(safe: string): void {
  try {
    const files = fs
      .readdirSync(DIR)
      .filter((n) => n.startsWith(`${safe}-`) && /\.(jpe?g|png|gif|webp)$/i.test(n))
      .map((n) => ({ n, t: fs.statSync(path.join(DIR, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const extra of files.slice(KEEP_PER_CHAT)) {
      try {
        fs.unlinkSync(path.join(DIR, extra.n));
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/** 记下这个会话最新的一张图（表情包优先），返回落盘信息 */
export function rememberImage(
  chatKey: string,
  data: { buf: Buffer; ext: string; kind: PendingKind; caption?: string | null },
): PendingImage | null {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const safe = chatKey.replace(/[^\w.-]+/g, '_') || 'chat';
    const ts = Date.now();
    const ext = data.ext.replace(/[^a-z0-9]/gi, '') || 'jpg';
    const file = path.join(DIR, `${safe}-${ts}.${ext}`);
    fs.writeFileSync(file, data.buf);
    const all = readAll();
    const entry: PendingImage = { path: file, ts, kind: data.kind, caption: data.caption ?? null };
    all[chatKey] = entry;
    // 同会话里，表情包不该被后面一张普通照片顶掉
    prune(safe);
    writeAll(all);
    return entry;
  } catch {
    return null;
  }
}

export function getPending(chatKey: string): PendingImage | null {
  const hit = readAll()[chatKey];
  if (!hit) return null;
  if (Date.now() - Number(hit.ts ?? 0) > MAX_AGE_MS) return null;
  try {
    if (!fs.existsSync(hit.path)) return null;
  } catch {
    return null;
  }
  return hit;
}
