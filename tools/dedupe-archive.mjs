#!/usr/bin/env node
/**
 * 清掉历史里"同一条消息记了两三份"的残渣。默认只数，不写。
 *
 * 用法：
 *   node tools/dedupe-archive.mjs                 只数（安全）
 *   node tools/dedupe-archive.mjs --apply         真的改写归档（先备份成 *.dup.bak）
 *   node tools/dedupe-archive.mjs --images        连 inbox 里重复下载的图一起数
 *   node tools/dedupe-archive.mjs --images --apply 连图一起删（每组只留最早那张）
 *
 * 判重口径：同一个人（u）同一句话（t），时间差 ≤ --window（默认 200ms）。
 * 只看相邻的这一簇 —— 同一个人过两分钟又说一遍一模一样的话，那是两件事。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
const ARCHIVE = path.join(ROOT, 'data/tenants/main/archive');
const INBOX = path.join(ROOT, 'data/tenants/main/inbox');

const APPLY = process.argv.includes('--apply');
const IMAGES = process.argv.includes('--images');
const arg = (name, dflt) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split('=')[1]) || dflt : dflt;
};
const WINDOW = arg('window', 200);

const hhmmss = (ts) => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });

let dupRows = 0;
let keptRows = 0;
let totalRows = 0;

if (!fs.existsSync(ARCHIVE)) {
  console.log(`没有归档目录：${ARCHIVE}`);
  process.exit(0);
}

for (const name of fs.readdirSync(ARCHIVE).filter((n) => n.endsWith('.jsonl')).sort()) {
  const file = path.join(ARCHIVE, name);
  const lines = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim());
  if (!lines.length) continue;

  const kept = [];
  /** `${u}|${t}` → 上一份保留记录的时间戳 */
  const lastKept = new Map();
  const samples = [];

  for (const line of lines) {
    totalRows++;
    let row = null;
    try {
      row = JSON.parse(line);
    } catch {
      kept.push(line);
      keptRows++;
      continue;
    }
    const key = `${row.u}|${row.t}`;
    const prev = lastKept.get(key);
    const dup = typeof prev === 'number' && typeof row.ts === 'number' && row.ts - prev <= WINDOW;
    if (dup) {
      dupRows++;
      if (samples.length < 3) samples.push(`${hhmmss(row.ts)} ${row.n}｜${String(row.t).slice(0, 22)}`);
      continue; // 不更新 lastKept：三份里后两份都对着第一份比
    }
    lastKept.set(key, row.ts);
    kept.push(line);
    keptRows++;
  }

  if (dupRows === 0 && !samples.length) {
    console.log(`${name}：${lines.length} 行，无重复`);
    continue;
  }
  const fileDup = lines.length - kept.length;
  console.log(`${name}：${lines.length} 行 → 重复 ${fileDup} 行`);
  for (const s of samples) console.log(`   · ${s}`);

  if (APPLY && fileDup > 0) {
    const bak = `${file}.dup.bak`;
    fs.copyFileSync(file, bak);
    fs.writeFileSync(file, kept.join('\n') + '\n', 'utf8');
    console.log(`   已改写，备份：${path.basename(bak)}`);
  }
}

console.log(`\n归档合计：${totalRows} 行，重复 ${dupRows} 行，保留 ${keptRows} 行`);

// ── inbox 里重复下载的图 ──────────────────────────────────────
if (IMAGES) {
  let groups = 0;
  let extraBytes = 0;
  let extraFiles = 0;
  if (fs.existsSync(INBOX)) {
    const byHash = new Map();
    for (const n of fs.readdirSync(INBOX)) {
      const p = path.join(INBOX, n);
      let st;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      const hash = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      const list = byHash.get(hash) ?? [];
      list.push({ n, p, size: st.size, ts: Number((n.match(/-(\d{13})\./) ?? [])[1] ?? st.mtimeMs) });
      byHash.set(hash, list);
    }
    for (const [, list] of byHash) {
      if (list.length < 2) continue;
      groups++;
      list.sort((a, b) => a.ts - b.ts);
      const drop = list.slice(1);
      extraFiles += drop.length;
      for (const d of drop) extraBytes += d.size;
      console.log(`重复图 ×${list.length}：${list[0].n}（留最早一张）`);
      if (APPLY) {
        for (const d of drop) fs.unlinkSync(d.p);
      }
    }
  }
  console.log(`图：${groups} 组重复，多出 ${extraFiles} 个文件、${(extraBytes / 1024 / 1024).toFixed(1)} MB`);
}

if (!APPLY) console.log('\n只数了，没动任何文件。确认无误后加 --apply 再跑一次。');
