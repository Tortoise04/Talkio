#!/usr/bin/env node
/**
 * 定主人 —— 不开控制台也能用。
 *
 *   npm run claim -- --list               看现在谁是主人
 *   npm run claim -- --qq 10001      把这个 QQ 号加成主人（默认渠道 qq）
 *   npm run claim -- --app app:k3f9x2     加一个 App 侧身份
 *   npm run claim -- --remove qq:10001
 *
 * 为什么不走 loadConfig：那个函数会校验 config.json（比如 lan 模式缺 token 直接抛错），
 * 而定主人不该被"控制台配置不全"挡住。这里只读需要的两项。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);

function flag(name) {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  return v && !v.startsWith('--') ? v : '';
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

const config = readJson(join(ROOT, 'config.json'), {});
const tenant = (process.env.TENANT_ID ?? 'main').trim() || 'main';
const tenantDir = join(ROOT, 'data', 'tenants', tenant);
const tenantFile = join(tenantDir, 'tenant.json');

const file = readJson(tenantFile, { owners: [], createdAt: Date.now() });

function save() {
  mkdirSync(tenantDir, { recursive: true });
  file.owners = [...new Set(file.owners)];
  writeFileSync(tenantFile, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
}

function show() {
  const bootstrap = String(config?.behavior?.owner ?? '').trim();
  console.log(`租户：${tenant}`);
  console.log(`主人（tenant.json）：${file.owners.length ? file.owners.join('、') : '（还没有）'}`);
  if (bootstrap) console.log(`config 里的引导值：${bootstrap}（只在 tenant.json 不存在时用一次）`);
  console.log(`文件：${tenantFile}${existsSync(tenantFile) ? '' : '（还没生成）'}`);
}

// `--qq 123` / `--channel wx --id abc` / `--app app:xxx` 都收
function personFromArgs() {
  const app = flag('--app');
  if (app) return app.trim();
  const qq = flag('--qq');
  if (qq) return `qq:${qq.trim()}`;
  const channel = flag('--channel');
  const id = flag('--id');
  if (channel && id) return `${channel}:${id.trim()}`;
  const raw = flag('--person');
  if (raw) return raw.trim();
  return '';
}

if (args.includes('--help') || args.includes('-h') || args.length === 0) {
  console.log('用法：');
  console.log('  npm run claim -- --list');
  console.log('  npm run claim -- --qq 10001');
  console.log('  npm run claim -- --app app:k3f9x2');
  console.log('  npm run claim -- --remove qq:10001');
  process.exit(args.length === 0 ? 1 : 0);
}

if (args.includes('--list')) {
  show();
  process.exit(0);
}

// `--remove qq:123` 与 `--remove --qq 123` 都认
const removeAt = args.indexOf('--remove');
const rawRemove = removeAt >= 0 ? args[removeAt + 1] : undefined;
const target =
  rawRemove && !rawRemove.startsWith('--') ? rawRemove.trim() : personFromArgs();
if (!target) {
  console.error('要指定一个人：--qq 10001 / --app app:xxx / --channel wx --id abc');
  process.exit(1);
}
if (!/^[a-z]+:.+/.test(target)) {
  console.error(`看着不像一个 identity：${target}（应该是 qq:123456 这种）`);
  process.exit(1);
}

if (args.includes('--remove')) {
  const before = file.owners.length;
  file.owners = file.owners.filter((o) => o !== target);
  if (file.owners.length === before) {
    console.error(`${target} 本来就不是主人`);
    process.exit(1);
  }
  save();
  console.log(`已移除：${target}`);
  show();
  process.exit(0);
}

if (file.owners.includes(target)) {
  console.log(`${target} 本来就是主人，不用重复加`);
  show();
  process.exit(0);
}

file.owners.push(target);
if (!file.claimedAt) file.claimedAt = Date.now();
save();
console.log(`已加成主人：${target}`);
show();
if (file.owners.length === 1) {
  console.log('\n重启机器人后生效（或直接在控制台点一下刷新）。');
}
