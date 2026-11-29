/**
 * 把 Dyu 的记忆搬进 Talkio。
 *
 * **只搬两样东西**（用户定的：事实层清空）：
 *   1. 会话消息  data/memory/{g_,p_}*.json → data/tenants/<id>/conversations/<key>.json
 *   2. 原始归档  data/memory/archive/*.jsonl → data/tenants/<id>/archive/
 *
 * **不搬**：
 *   - people/*.json 的 facts（428 条同构转述，正是"莫名其妙说自己记得"的来源）
 *   - Chat.relations / Chat.commitments / Chat.facts（旧口径的会话三档）
 *   新记忆从空开始，只记以后真发生的事。旧数据原样留在 Dyu 目录里，不动它。
 *
 * 用法：
 *   node tools/migrate-memory.mjs            # 只看会搬什么（默认）
 *   node tools/migrate-memory.mjs --apply    # 真写
 */

import fs from 'node:fs';
import path from 'node:path';

const SRC = path.resolve(import.meta.dirname, '../../Dyu/data/memory');
const DST_ROOT = path.resolve(import.meta.dirname, '../data/tenants');
const TENANT = process.env.TENANT_ID || 'main';
const DST = path.join(DST_ROOT, TENANT);
const APPLY = process.argv.includes('--apply');

const safe = (k) => k.replace(/[^a-zA-Z0-9_-]/g, '_');

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(SRC)) fail(`找不到源目录：${SRC}`);

// ───────── 1. 会话 ─────────
const convSrc = fs.readdirSync(SRC).filter((f) => /^[gp]_.*\.json$/.test(f) && !f.includes('.bak'));
const convOut = [];
let msgTotal = 0;

for (const file of convSrc) {
  let old;
  try {
    old = JSON.parse(fs.readFileSync(path.join(SRC, file), 'utf8'));
  } catch {
    continue;
  }
  const key = old.key;
  if (!key) continue;
  const messages = (old.messages ?? []).map((m) => ({
    role: m.role === 'me' ? 'me' : m.role === 'other' ? 'other' : 'them',
    name: String(m.name ?? ''),
    text: String(m.text ?? ''),
    ts: Number(m.ts ?? 0),
    ...(m.userId ? { userId: m.userId } : {}),
  }));
  msgTotal += messages.length;
  convOut.push({
    name: safe(key),
    data: {
      key,
      kind: old.kind ?? (key.startsWith('g:') ? 'group' : 'private'),
      id: String(old.id ?? key.slice(2)),
      name: String(old.name ?? ''),
      messages,
      turns: Number(old.turns ?? 0),
      lastActive: Number(old.lastActive ?? 0),
      lastSpoke: Number(old.lastSpoke ?? 0),
      unanswered: Number(old.unanswered ?? 0),
    },
  });
}

// ───────── 2. 归档 ─────────
const archSrc = path.join(SRC, 'archive');
const archFiles = fs.existsSync(archSrc) ? fs.readdirSync(archSrc).filter((f) => f.endsWith('.jsonl')) : [];
let archLines = 0;
for (const f of archFiles) {
  const raw = fs.readFileSync(path.join(archSrc, f), 'utf8');
  archLines += raw.split('\n').filter(Boolean).length;
}

// ───────── 3. 报告 ─────────
console.log(`源：${SRC}`);
console.log(`目标：${DST}（租户 ${TENANT}）`);
console.log(`\n会话：${convOut.length} 个，消息 ${msgTotal} 条`);
for (const c of convOut.slice(0, 8)) {
  console.log(`  ${c.data.key.padEnd(16)} ${c.data.kind.padEnd(8)} ${String(c.data.messages.length).padStart(5)} 条  ${c.data.name}`);
}
if (convOut.length > 8) console.log(`  …另有 ${convOut.length - 8} 个`);

console.log(`\n归档：${archFiles.length} 个文件，${archLines} 行`);
console.log('\n不搬：people/*.facts（428 条）、Chat.relations / commitments / facts');

if (!APPLY) {
  console.log('\n这是预览。要真写：node tools/migrate-memory.mjs --apply');
  process.exit(0);
}

// ───────── 4. 写 ─────────
const convDir = path.join(DST, 'conversations');
const archDir = path.join(DST, 'archive');
fs.mkdirSync(convDir, { recursive: true });
fs.mkdirSync(archDir, { recursive: true });

let wrote = 0;
let skipped = 0;
for (const c of convOut) {
  const file = path.join(convDir, `${c.name}.json`);
  if (fs.existsSync(file)) {
    skipped++;
    continue;
  }
  fs.writeFileSync(file, JSON.stringify(c.data, null, 2), 'utf8');
  wrote++;
}

let copied = 0;
for (const f of archFiles) {
  const dst = path.join(archDir, f);
  if (fs.existsSync(dst)) continue;
  fs.copyFileSync(path.join(archSrc, f), dst);
  copied++;
}

console.log(`\n✓ 会话写入 ${wrote} 个（已存在跳过 ${skipped}），归档拷贝 ${copied} 个文件`);
