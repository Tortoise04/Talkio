#!/usr/bin/env node
/**
 * 把 NapCat 的 OneBot v11 正向 WebSocket（127.0.0.1:3001）配好。
 *
 * 登录过小号之后跑一次：
 *   node scripts/enable-ws.mjs
 * 然后重启 NapCat（关掉那个黑窗口，重新双击 launcher.bat）。
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CFG_DIR = path.join(ROOT, 'napcat', 'config');

const SERVER = {
  name: 'talkio',
  enable: true,
  host: '127.0.0.1',
  port: 3001,
  messagePostFormat: 'array',
  reportSelfMessage: false,
  token: '',
  enableForcePushEvent: true,
  debug: false,
  heartInterval: 30000,
};

function patch(cfg) {
  cfg.network ??= {};
  cfg.network.websocketServers ??= [];
  const list = cfg.network.websocketServers;
  const hit = list.find((s) => s?.port === 3001 || s?.name === 'talkio');
  if (hit) {
    Object.assign(hit, SERVER);
    return 'updated';
  }
  list.push({ ...SERVER });
  return 'added';
}

if (!fs.existsSync(CFG_DIR)) {
  console.error(`\n  ✗ 没找到 ${CFG_DIR}，先把 NapCat 装好（node scripts/setup-napcat.mjs）\n`);
  process.exit(1);
}

const files = fs.readdirSync(CFG_DIR).filter((f) => /^onebot11.*\.json$/.test(f));
if (!files.length) {
  console.error('\n  ✗ napcat/config 里还没有 onebot11*.json。\n');
  console.error('   先双击 napcat\\launcher.bat 登录一次小号，再来跑这个脚本。\n');
  process.exit(1);
}

for (const f of files) {
  const p = path.join(CFG_DIR, f);
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    console.warn(`  ! ${f} 不是合法 JSON，跳过（${err.message}）`);
    continue;
  }
  const how = patch(cfg);
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
  console.log(`  ✓ ${f}：正向 WS 127.0.0.1:3001 已${how === 'added' ? '添加' : '更新'}`);
}

console.log('\n  下一步：重启 NapCat（关掉黑窗口再双击 launcher.bat），它会在 3001 上等 Talkio 连。\n');
