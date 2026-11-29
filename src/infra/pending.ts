/**
 * 刚发过来的图，先在本机留一张。
 *
 * 为什么要留：主人说「把这个存成表情」时，那张图早就不在消息里了 ——
 * 它可能是一小时前发的，也可能消息体里只有一串缓存文件名。
 * 所以每条带图的消息都落一份，等真被要求存的时候才有据可依。
 *
 * 这是 infra：core 不许碰 fs。core 只说「存这个会话最新那张」。
 */

import fs from 'node:fs';
import path from 'node:path';
import { TENANT_DIR } from './config.ts';

const DIR = path.join(TENANT_DIR, 'inbox');
const INDEX = path.join(DIR, 'index.json');
/** 每个会话留最近几张就够，多了纯占地方 */
const KEEP_PER_CHAT = 5;
/** 太旧的图不该再被当成"刚发的那张" */
const MAX_AGE_MS = 20 * 60_000;

export type PendingKind = 'sticker' | 'photo';
export type PendingImage = { path: string; ts: number; kind: PendingKind; caption?: string | null };

type PendingMap = Record<string, PendingImage>;

function safeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, '_');
}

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
      .filter((n) => n.startsWith(`${safe}-`) && /\.(jpe?g|png|gif|webp|bmp)$/i.test(n))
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

/** 记下这个会话最新的一张图，返回落盘信息 */
export function rememberImage(
  chatKey: string,
  data: { buf: Buffer; ext: string; kind: PendingKind; caption?: string | null },
): PendingImage | null {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const safe = safeKey(chatKey);
    const ext = (data.ext || 'jpg').toLowerCase().replace(/^\./, '');
    const file = `${safe}-${Date.now()}.${ext}`;
    fs.writeFileSync(path.join(DIR, file), data.buf);
    const map = readAll();
    map[chatKey] = { path: path.join(DIR, file), ts: Date.now(), kind: data.kind, caption: data.caption ?? null };
    writeAll(map);
    prune(safe);
    return map[chatKey]!;
  } catch {
    return null;
  }
}

/** 这个会话最近那张还作数的图 */
export function getPending(chatKey: string): PendingImage | null {
  const hit = readAll()[chatKey];
  if (!hit) return null;
  if (Date.now() - hit.ts > MAX_AGE_MS) return null;
  try {
    if (!fs.existsSync(hit.path)) return null;
  } catch {
    return null;
  }
  return hit;
}

/** 忘掉这个会话记着的那张（存过了、或者明显不再需要） */
export function forgetPending(chatKey: string): void {
  const map = readAll();
  const hit = map[chatKey];
  if (!hit) return;
  delete map[chatKey];
  writeAll(map);
  try {
    fs.unlinkSync(hit.path);
  } catch {
    /* ignore */
  }
}
