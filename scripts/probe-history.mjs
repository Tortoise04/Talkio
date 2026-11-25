#!/usr/bin/env node
/**
 * 只读探针：确认 NapCat 的 get_group_msg_history 到底怎么翻页、返回什么字段。
 *
 * 它只调三个接口：get_login_info / get_group_list / get_group_msg_history。
 * 不发任何消息、不写 data/、不改配置。唯一写盘的是 .tmp/probe-history-latest.json
 * （原始返回，方便回传分析；.tmp 已在 .gitignore 里）。
 *
 *   node scripts/probe-history.mjs --group 123456789          # 按群号
 *   node scripts/probe-history.mjs --group 星空 --pages 3     # 按群名子串
 *   node scripts/probe-history.mjs                            # 只列群，不翻
 *
 * 退出码：0 = 成功；2 = 连不上协议端；3 = 某个 API 调失败。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── 读配置（只认 config.json + .env 里那两行，够用就行） ──
function loadEndpoint() {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  let wsUrl = cfg?.onebot?.wsUrl ?? 'ws://127.0.0.1:3001';
  let token = cfg?.onebot?.token ?? '';
  const envPath = path.join(ROOT, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      const v = m[2].trim().replace(/^["']|["']$/g, '');
      if (m[1] === 'ONEBOT_WS_URL' && v) wsUrl = v;
      if (m[1] === 'ONEBOT_TOKEN') token = v;
    }
  }
  return { wsUrl, token };
}

// ── 极简 OneBot 客户端（只用来发 API） ──
function connect(wsUrl, token) {
  const url = token
    ? `${wsUrl}${wsUrl.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`
    : wsUrl;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { handshakeTimeout: 10_000 });
    const pending = new Map();
    let seq = 0;

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!msg.echo) return;
      const p = pending.get(msg.echo);
      if (!p) return;
      pending.delete(msg.echo);
      clearTimeout(p.timer);
      if (msg.status === 'failed' || (msg.retcode ?? 0) !== 0) {
        p.reject(new Error(`retcode=${msg.retcode} ${msg.wording ?? ''}`));
      } else {
        p.resolve(msg.data);
      }
    });

    ws.on('error', (err) => {
      if (!ws.__opened) reject(err);
    });

    ws.on('open', () => {
      ws.__opened = true;
      const call = (action, params = {}, timeoutMs = 20_000) =>
        new Promise((res, rej) => {
          const echo = `probe-${++seq}`;
          const timer = setTimeout(() => {
            pending.delete(echo);
            rej(new Error(`${action} 超时`));
          }, timeoutMs);
          pending.set(echo, { resolve: res, reject: rej, timer });
          ws.send(JSON.stringify({ action, params, echo }));
        });
      resolve({ ws, call });
    });

    ws.on('close', () => reject(new Error('连接被关闭')));
  });
}

// ── 参数 ──
const args = process.argv.slice(2);
const arg = (name, def = null) => {
  const hit = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return def;
  if (hit.includes('=')) return hit.split('=').slice(1).join('=');
  const i = args.indexOf(hit);
  return args[i + 1] ?? def;
};
const groupArg = arg('group');
const count = Number(arg('count', '50'));
const pages = Number(arg('pages', '2'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 消息段 → 一行文本（跟 src/onebot/types.ts 的 toPlainText 一个意思） ──
function plain(segments) {
  if (typeof segments === 'string') return segments;
  if (!Array.isArray(segments)) return '';
  let out = '';
  for (const s of segments) {
    const d = s?.data ?? {};
    switch (s?.type) {
      case 'text':
        out += d.text ?? '';
        break;
      case 'at':
        out += `@${d.qq ?? ''}`;
        break;
      case 'face':
        out += '[表情]';
        break;
      case 'image':
        out += d.summary ? `[图片:${d.summary}]` : '[图片]';
        break;
      case 'mface':
      case 'marketface':
        out += '[表情包]';
        break;
      case 'record':
        out += '[语音]';
        break;
      case 'video':
        out += '[视频]';
        break;
      case 'file':
        out += '[文件]';
        break;
      case 'reply':
        out += '';
        break;
      default:
        out += `[${s?.type ?? '?'}]`;
    }
  }
  return out.trim();
}

function senderName(m) {
  return (m?.sender?.card || m?.sender?.nickname || String(m?.user_id ?? '?')).trim();
}

const short = (s, n = 40) => {
  const t = String(s ?? '').replace(/\s+/g, ' ');
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

const fmt = (ts) => (ts ? new Date(ts * 1000).toLocaleString('zh-CN') : '-');

// ── 主流程 ──
const { wsUrl, token } = loadEndpoint();
console.log(`协议端：${wsUrl}`);
let conn;
try {
  conn = await connect(wsUrl, token);
} catch (err) {
  console.error(`✗ 连不上协议端：${err.message}`);
  console.error('  NapCat 开着吗？3001 的正向 WS 配了吗？npm run doctor 看看。');
  process.exit(2);
}
const { ws, call } = conn;

try {
  const info = await call('get_login_info');
  console.log(`✓ 已登入：${info?.nickname ?? '?'}（${info?.user_id ?? '?'}）`);

  const groups = await call('get_group_list');
  const list = Array.isArray(groups) ? groups : [];
  console.log(`✓ 群列表：${list.length} 个`);
  for (const g of list.slice(0, 25)) console.log(`   - ${g.group_name ?? '?'}（${g.group_id}）`);

  let target = null;
  if (groupArg) {
    target =
      list.find((g) => String(g.group_id) === String(groupArg)) ??
      list.find((g) => String(g.group_name ?? '').includes(String(groupArg)));
    if (!target) {
      console.error(`✗ 群列表里没找到「${groupArg}」`);
      process.exit(3);
    }
  }

  if (!target) {
    console.log('\n没带 --group，只列群。要翻记录再加：--group <群号或群名子串>');
    ws.close();
    process.exit(0);
  }

  console.log(`\n目标群：${target.group_name}（${target.group_id}），每页 ${count} 条，最多 ${pages} 页\n`);

  const dump = { probedAt: new Date().toISOString(), group: target, pages: [] };
  let seq = undefined;
  let prevOldest = null;
  let prevOldestTs = null;
  let scorecard = { hasMessageSeqKey: false, hasMessageIdKey: false, advanced: false, order: 'unknown' };

  for (let page = 1; page <= pages; page++) {
    const params = { group_id: target.group_id, count };
    if (seq !== undefined) params.message_seq = seq;
    const t0 = Date.now();
    const data = await call('get_group_msg_history', params);
    const ms = Date.now() - t0;

    const msgs = data?.messages ?? data?.message ?? [];
    const arr = Array.isArray(msgs) ? msgs : [];
    if (page === 1) console.log(`返回 data 的键：${Object.keys(data ?? {}).join(', ')}`);

    const oldest = arr[0];
    const newest = arr[arr.length - 1];
    const hasSeq = arr.some((m) => m && 'message_seq' in m);
    const hasId = arr.some((m) => m && 'message_id' in m);
    scorecard.hasMessageSeqKey ||= hasSeq;
    scorecard.hasMessageIdKey ||= hasId;

    // 时间顺序：第一条比最后一条早 = 正序
    if (oldest?.time && newest?.time) {
      scorecard.order = Number(oldest.time) <= Number(newest.time) ? '正序（旧→新）' : '倒序（新→旧）';
    }

    console.log(`第 ${page} 页：${arr.length} 条，耗时 ${ms}ms`);
    if (arr.length) {
      console.log(`   时间：${fmt(oldest?.time)} → ${fmt(newest?.time)}`);
      console.log(`   首条：${senderName(oldest)}：${short(plain(oldest?.message))}`);
      console.log(`   末条：${senderName(newest)}：${short(plain(newest?.message))}`);
      console.log(`   message_seq：${oldest?.message_seq ?? '(无此字段)'} … ${newest?.message_seq ?? '(无此字段)'}`);
      console.log(`   message_id：${oldest?.message_id ?? '?'} … ${newest?.message_id ?? '?'}`);
    }

    dump.pages.push({ params, keys: Object.keys(data ?? {}), count: arr.length, messages: arr });

    if (page === 1 && arr[0]) {
      console.log('\n第一条消息的字段：');
      console.log(`   顶层：${Object.keys(arr[0]).join(', ')}`);
      console.log(`   sender：${Object.keys(arr[0].sender ?? {}).join(', ') || '(无)'}`);
      console.log(`   段类型：${[...new Set((arr[0].message ?? []).map((s) => s.type))].join(', ') || '(无)'}`);
      console.log(`   原样（截断）：${short(JSON.stringify(arr[0]), 600)}`);
    }

    // 下一页的锚点：用这一页最旧那条
    const anchorSeq = oldest?.message_seq ?? oldest?.message_id;
    if (anchorSeq === undefined || anchorSeq === null) {
      console.log('   ⚠ 这条没有 message_seq 也没有 message_id，没法往前翻');
      break;
    }
    // 检测是否真的往前走了
    if (String(anchorSeq) === String(seq) || (oldest?.time && prevOldestTs && Number(oldest.time) >= Number(prevOldestTs))) {
      console.log('   ⚠ 这一页没比上一页更旧，翻页没生效');
      break;
    }
    prevOldestTs = oldest?.time ?? prevOldestTs;
    prevOldest = anchorSeq;
    scorecard.advanced ||= page > 1;
    seq = anchorSeq;
    await sleep(300);
  }

  const outPath = path.join(ROOT, '.tmp', 'probe-history-latest.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(dump, null, 2));

  console.log('\n── 结论 ──');
  console.log(`message_seq 字段：${scorecard.hasMessageSeqKey ? '有' : '没有'}`);
  console.log(`message_id 字段：${scorecard.hasMessageIdKey ? '有' : '没有'}`);
  console.log(`翻页是否生效：${scorecard.advanced ? '是' : '否（或只翻了 1 页）'}`);
  console.log(`时间顺序：${scorecard.order}`);
  console.log(`\n原始返回已写到 ${path.relative(ROOT, outPath)}（共享目录里，我可以直接读）`);
} catch (err) {
  console.error(`✗ 调用失败：${err.message}`);
  console.error('  如果报 retcode=1404 之类，说明这个 NapCat 版本没实现 get_group_msg_history。');
  process.exitCode = 3;
} finally {
  try {
    ws.close();
  } catch {
    /* ignore */
  }
  await sleep(200);
  process.exit(process.exitCode ?? 0);
}
