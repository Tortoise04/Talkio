#!/usr/bin/env node
/**
 * 依赖方向闸门 —— 「判定是主体、QQ 是连接件」的唯一硬标准。
 *
 * 规则：
 *   src/core/  不许 import adapter/ 下的任何东西（判定不认识 QQ）
 *   src/core/  不许 import node:fs      （判定不碰磁盘）
 *
 * 扫不到文件算通过；有一处违规就退出码 1。
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CORE = path.join(ROOT, 'src', 'core');

const BANNED = [
  { test: (spec) => /(^|\/)adapter\//.test(spec), why: 'core 不许依赖 adapter（判定不认识 QQ）' },
  { test: (spec) => spec === 'node:fs' || spec === 'fs', why: 'core 不许碰磁盘（node:fs）' },
  { test: (spec) => spec === 'ws', why: 'core 不许直接持有 WebSocket' },
];

const IMPORT_RE = /(?:^|\n)\s*import\s+(?:type\s+)?(?:[^'"]*?from\s+)?['"]([^'"]+)['"]/g;
const RE_EXPORT_RE = /(?:^|\n)\s*export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g;
const REQUIRE_RE = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function walk(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(p));
    else if (ent.name.endsWith('.ts') || ent.name.endsWith('.mjs') || ent.name.endsWith('.js')) out.push(p);
  }
  return out;
}

const violations = [];
for (const file of walk(CORE)) {
  const src = fs.readFileSync(file, 'utf8');
  const rel = path.relative(ROOT, file).replaceAll('\\', '/');
  for (const re of [IMPORT_RE, RE_EXPORT_RE, REQUIRE_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src))) {
      const spec = m[1];
      for (const rule of BANNED) {
        if (rule.test(spec)) {
          const line = src.slice(0, m.index).split('\n').length;
          violations.push(`${rel}:${line}  import "${spec}"  —— ${rule.why}`);
        }
      }
    }
  }
}

if (violations.length) {
  console.error('依赖方向违规：');
  for (const v of violations) console.error('  ' + v);
  process.exit(1);
}

const n = walk(CORE).length;
console.log(`依赖方向检查通过（core/ 共 ${n} 个文件）`);
