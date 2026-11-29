/**
 * 会话缓冲迁移：整份 .json  →  追加式 .jsonl
 *
 * 默认只预览，加 --apply 才动文件。
 * 旧文件不删，改名成 .json.bak-<时间戳>（想回滚就 --revert）。
 *
 * 其实不跑它也能用：运行时发现 .jsonl 不存在会自动读旧的 .json 并转一份。
 * 这个脚本的用处是"在起进程之前一次性搬家"，以及确认每个文件都读得通。
 *
 *   node tools/migrate-conversations.mjs            # 预览
 *   node tools/migrate-conversations.mjs --apply    # 真搬
 *   node tools/migrate-conversations.mjs --revert   # 回滚：jsonl → json
 */

import fs from 'node:fs';
import path from 'node:path';

const APPLY = process.argv.includes('--apply');
const REVERT = process.argv.includes('--revert');
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);

const ROOT = process.cwd();
const DIRS = [path.join(ROOT, 'logs')];
const tenants = path.join(ROOT, 'data', 'tenants');
if (fs.existsSync(tenants)) {
  for (const id of fs.readdirSync(tenants)) DIRS.push(path.join(tenants, id, 'conversations'));
}

function metaLine(obj) {
  return JSON.stringify({
    t: 'meta',
    v: {
      kind: obj.kind ?? '',
      id: String(obj.id ?? ''),
      name: obj.name ?? '',
      turns: obj.turns ?? 0,
      lastActive: obj.lastActive ?? 0,
      lastSpoke: obj.lastSpoke ?? 0,
      unanswered: obj.unanswered ?? 0,
    },
  });
}

function toJsonl(obj) {
  const msgs = Array.isArray(obj.messages) ? obj.messages : [];
  return [metaLine(obj), ...msgs.map((m) => JSON.stringify({ t: 'msg', v: m }))].join('\n') + '\n';
}

let done = 0;
let skipped = 0;
let totalMsgs = 0;

for (const dir of DIRS) {
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue; // 只认整份旧格式
    const src = path.join(dir, f);
    const base = f.slice(0, -'.json'.length);
    const dst = path.join(dir, base + '.jsonl');
    let obj;
    try {
      obj = JSON.parse(fs.readFileSync(src, 'utf8'));
    } catch (e) {
      console.log(`✗ ${path.relative(ROOT, src)}：读不懂（${e.message}），跳过`);
      skipped++;
      continue;
    }
    const n = Array.isArray(obj.messages) ? obj.messages.length : 0;

    if (REVERT) {
      if (!fs.existsSync(dst)) {
        console.log(`· ${path.relative(ROOT, src)}：没有对应的 .jsonl，跳过`);
        skipped++;
        continue;
      }
      const lines = fs.readFileSync(dst, 'utf8').split('\n').filter(Boolean);
      let meta = {};
      const messages = [];
      for (const line of lines) {
        try {
          const l = JSON.parse(line);
          if (l.t === 'meta') meta = l.v;
          else if (l.t === 'msg') messages.push(l.v);
        } catch {}
      }
      const out = { key: base.replace(/^([a-z]+)_/, '$1:'), ...meta, messages };
      console.log(`- ${path.relative(ROOT, dst)} → .json（${messages.length} 条）`);
      if (APPLY) {
        fs.writeFileSync(src, JSON.stringify(out));
        fs.renameSync(dst, dst + `.bak-${STAMP}`);
      }
      done++;
      totalMsgs += messages.length;
      continue;
    }

    console.log(`${APPLY ? '-' : '·'} ${path.relative(ROOT, src)} → .jsonl（${n} 条消息）`);
    if (APPLY) {
      fs.writeFileSync(dst, toJsonl(obj));
      fs.renameSync(src, src + `.bak-${STAMP}`);
    }
    done++;
    totalMsgs += n;
  }
}

console.log(
  `\n${APPLY ? '已处理' : '待处理'} ${done} 个会话 / ${totalMsgs} 条消息${skipped ? `，跳过 ${skipped}` : ''}` +
    (APPLY ? '' : '\n（预览模式，加 --apply 才真搬；旧文件会改名成 .json.bak-<时间戳>）'),
);
