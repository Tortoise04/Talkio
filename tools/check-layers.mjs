#!/usr/bin/env node
/**
 * 依赖方向闸门 —— 「判定是主体、QQ 是连接件」的唯一硬标准。
 *
 * 规则：
 *   src/core/  不许 import adapter/ 下的任何东西（判定不认识 QQ）
 *   src/core/  不许 import node:fs      （判定不碰磁盘）
 *   src/core/  代码里不许出现渠道字面量（'qq' / "feishu" / `wechat:` …）
 *   Incoming  不许出现 number 字段（各家的 id 都是字符串，数值是 QQ 的形状）
 *
 * 白名单只有一处：`ChannelId` 的类型定义本身，那一行带 `@allow-channel-literal`。
 * 其它地方想写渠道名，说明该由配置或适配器来回答。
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

// ── 渠道字面量：core 只认 ChannelId，不该知道哪一家 ──────────────────────

const CHANNEL_WORDS = ['qq', 'wechat', 'weixin', 'feishu', 'lark', 'telegram', 'discord', 'dingtalk'];
const CHANNEL_RE = new RegExp(`['\"\`](${CHANNEL_WORDS.join('|')})\\b`, 'i');

/** 把注释换成空格，保留行号 —— 注释里举例子是允许的 */
function stripComments(src) {
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  return src.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + blank(m.slice(p1.length)));
}

for (const file of walk(CORE)) {
  const rel = path.relative(ROOT, file).replaceAll('\\', '/');
  const lines = stripComments(fs.readFileSync(file, 'utf8')).split('\n');
  const raw = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (raw[i]?.includes('@allow-channel-literal')) return;
    const m = CHANNEL_RE.exec(line);
    if (m) violations.push(`${rel}:${i + 1}  代码里出现渠道字面量 ${m[1]} —— 渠道差异归配置或适配器`);
  });
}

// ── 契约不许 number ──────────────────────────────────────────────────────

const TYPES = path.join(CORE, 'types.ts');
if (fs.existsSync(TYPES)) {
  const text = stripComments(fs.readFileSync(TYPES, 'utf8'));
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /export type Incoming\s*=/.test(l));
  if (start >= 0) {
    let depth = 0;
    let opened = false;
    for (let i = start; i < lines.length; i++) {
      const l = lines[i];
      depth += (l.match(/\{/g) ?? []).length - (l.match(/\}/g) ?? []).length;
      if (l.includes('{')) opened = true;
      if (opened && depth === 0) break;
      const f = /^\s*([A-Za-z_]\w*)\??:\s*number\b/.exec(l);
      // `ts` 例外：毫秒时间戳本来就是数字，跟哪一家无关
      if (opened && f && f[1] !== 'ts') {
        violations.push(`src/core/types.ts:${i + 1}  Incoming.${f[1]} 是 number —— 各家的 id 都是字符串`);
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
