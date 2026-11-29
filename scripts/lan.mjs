#!/usr/bin/env node
/**
 * 手机 / 另一台电脑怎么打开这只鱼的控制台。
 *
 *   npm run lan
 *
 * 只读 config.json 本身，不走 loadConfig —— 因为 loadConfig 会在"对外开放但没设 token"
 * 的时候故意炸掉，而这个脚本存在的意义就是**帮你把那个 token 补上**。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readEnvFile() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return {};
  const out = {};
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

const env = { ...readEnvFile(), ...process.env };
const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const c = raw.console ?? {};

const access = (env.CONSOLE_ACCESS || c.access || 'local').trim();
const port = Number(env.CONSOLE_PORT || c.port || 8789);
const token = (env.CONSOLE_TOKEN || c.token || '').trim();
const publicUrl = (env.CONSOLE_PUBLIC_URL || c.publicUrl || '').trim().replace(/\/+$/, '');

const bind = access === 'lan' ? '0.0.0.0' : '127.0.0.1';
const lanIps = Object.values(os.networkInterfaces())
  .flat()
  .filter((n) => n && n.family === 'IPv4' && !n.internal)
  .map((n) => n.address);

const line = (s = '') => console.log(s);

line();
line('  控制台在哪');
line('  ─────────────────────────────────────────────');
line(`  谁可以打开     ${access === 'local' ? '只有本机（127.0.0.1）' : access === 'lan' ? '同一个 WiFi 里的设备' : '外网（隧道转发进来）'}`);
line(`  监听地址       ${bind}:${port}`);
line(`  令牌           ${token ? `已设（${token.length} 位）` : '没设'}`);
if (publicUrl) line(`  对外地址       ${publicUrl}`);
line('  ─────────────────────────────────────────────');

if (access === 'local') {
  line();
  line('  现在只有这台电脑能打开：');
  line(`    http://127.0.0.1:${port}/`);
  line();
  line('  想用手机看？把 config.json 里的 console.access 改成 "lan"，再跑一次 npm run lan。');
  line();
  process.exit(0);
}

if (!token) {
  const fresh = crypto.randomBytes(24).toString('base64url');
  line();
  line('  ⚠ 对外开放了，但没设令牌 —— 现在任何能连上这台机器的人都能控制这只鱼。');
  line('    而 loadConfig 会因此拒绝启动，所以它现在还起不来。');
  line();
  line('  照这个填（二选一）：');
  line(`    config.json → "console": { "token": "${fresh}" }`);
  line(`    .env        → CONSOLE_TOKEN=${fresh}`);
  line();
  process.exit(1);
}

line();
line('  手机 / 别的电脑打开这些地址：');
for (const ip of lanIps) {
  const host = access === 'tunnel' ? '（隧道模式一般走下面那个对外地址）' : `http://${ip}:${port}/?t=${encodeURIComponent(token)}`;
  line(`    ${ip.padEnd(15)} ${host}`);
}
if (access === 'lan' && lanIps.length === 0) {
  line('    （没找到局域网地址 —— 这台机器现在没连 WiFi 或没插网线）');
}
if (access === 'tunnel') {
  line();
  if (publicUrl) {
    line(`  隧道转发到这里，对外地址是：`);
    line(`    ${publicUrl}/?t=${encodeURIComponent(token)}`);
  } else {
    line('  ⚠ tunnel 模式下 console.publicUrl 还是空的 —— App / 二维码没地址可用。');
    line('    填成隧道给你的地址，例如 https://yu.example.com 或 http://100.x.x.x:8789');
  }
  line();
  line('  隧道怎么搭（三选一，都不用改代码）：');
  line('    Tailscale    tailscale ip -4 拿到 100.x 地址，填进 console.publicUrl');
  line('    Cloudflare   cloudflared tunnel --url http://127.0.0.1:' + port);
  line('    frp          把本机 ' + port + ' 端口映射到 VPS');
}
line();
line('  提示：令牌等同于这只鱼的密码，别发到群里截图里。');
line();
