#!/usr/bin/env node
/** 体检：协议端通不通、QQ 在不在线、有多少好友和群。 */
import { loadConfig } from '../src/infra/config.ts';
import { OneBotClient } from '../src/adapter/onebot/client.ts';

const cfg = loadConfig();
const c = new OneBotClient({ wsUrl: cfg.onebot.wsUrl, token: cfg.onebot.token });
c.connect();
await new Promise((r) => setTimeout(r, 1500));

let failed = false;
async function probe(label, action, params = {}) {
  try {
    const r = await c.call(action, params, 8000);
    console.log(`  ✓ ${label}：${JSON.stringify(r)}`);
    return r;
  } catch (err) {
    failed = true;
    console.log(`  ✗ ${label}：${err.message}`);
    return null;
  }
}

console.log(`\n  协议端 ${cfg.onebot.wsUrl}\n`);
await probe('协议端连接', 'get_version_info');
const login = await probe('登录账号', 'get_login_info');
const status = await probe('账号状态', 'get_status');

const groups = await probe('群数量', 'get_group_list');
if (Array.isArray(groups)) {
  for (const g of groups.slice(0, 10)) console.log(`        - ${g.group_name}（${g.group_id}，${g.member_count} 人）`);
}
const friends = await probe('好友数量', 'get_friend_list');
if (Array.isArray(friends)) console.log(`        共 ${friends.length} 个`);

console.log('');
if (failed) {
  console.log('  ✗ 有问题。协议端连不上就先双击 login-qq.bat 把 NapCat 起来。\n');
  process.exit(1);
}
if (status && status.online === false) {
  console.log('  ✗ QQ 账号不在线：双击 login-qq.bat 重新扫码登录（Talkio 不用重启）\n');
  process.exit(1);
}
console.log(`  ✓ 一切正常，${login?.nickname ?? ''} 在线\n`);

c.close();
setTimeout(() => process.exit(0), 200);
