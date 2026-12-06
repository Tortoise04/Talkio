/**
 * M3 对拍（第二层：真实时间线）。
 *
 * 用历史归档目录（`data/memory/archive/*.jsonl`）当输入，把一整天的消息按真实间隔
 * 逐条喂给新 Gate 和旧 Gate，比对每一条的 Decision，以及冷却 / 十分钟配额这些**跨条状态**。
 *
 * 归档长这样：{"ts":1794758418092,"u":2067948341,"n":"…","t":"@3200799487 想挤进…"}
 * 注意它**是翻译后的纯文本**，@ 已经变成字符串、图片已经是 "[图片]"，
 * 所以 `atMe` / `answeredMe` 无法从这里还原 —— 这是这层对拍的已知盲区，
 * 入站翻译的覆盖由 `replay-inbound.mjs` 的黄金用例负责，两者合起来才完整。
 *
 * 用法：node tools/replay-archive.mjs <归档目录> [--verbose]
 * 归档目录必须显式给出：命令行参数优先，其次环境变量 TALKIO_REPLAY_ARCHIVE；
 * 两者都没有就报错退出。输入是历史归档，只读，不改动里面任何文件。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Gate as GateNew } from '../src/core/gate.ts';
import { Gate as GateLegacy } from './replay/gate-legacy.ts';

const verbose = process.argv.includes('--verbose');
const argDir = process.argv.slice(2).find((a) => !a.startsWith('--'));
const HERE = path.dirname(fileURLToPath(import.meta.url));
const envDir = process.env.TALKIO_REPLAY_ARCHIVE;
if (!argDir && !envDir) {
  console.error('没指定归档目录：请设环境变量 TALKIO_REPLAY_ARCHIVE，或传参数 <归档目录>。');
  process.exit(1);
}
const ARCHIVE_DIR = path.resolve(HERE, '..', argDir ?? envDir);

if (!existsSync(ARCHIVE_DIR)) {
  console.error(`找不到归档目录：${ARCHIVE_DIR}`);
  process.exit(1);
}

const raw = JSON.parse(readFileSync(path.join(HERE, '..', 'config.json'), 'utf8'));
const cfg = {
  behavior: {
    owner: raw.behavior?.owner ?? '',
    presence: { sleepMentionChance: raw.behavior?.presence?.sleepMentionChance ?? 0.35 },
    private: { replyChance: 0.97, maxPerMinute: 12, ...raw.behavior?.private },
    group: {
      replyChance: 0.05,
      nameMentionChance: 0.85,
      atChance: 1,
      cooldownSeconds: [90, 240],
      maxPerTenMinutes: 6,
      ...raw.behavior?.group,
    },
  },
  allow: { friends: raw.allow?.friends ?? 'all', groups: raw.allow?.groups ?? 'all' },
};
const OWNERS = String(cfg.behavior.owner ?? '')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter(Boolean);

const realNow = Date.now;
const realRandom = Math.random;
let clock = 0;
Date.now = () => clock;

function mulberry32(a) {
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 归档行 → Incoming。atMe / answeredMe 无法还原，一律 false（见文件头） */
function toMsg(row, key) {
  const kind = key.startsWith('g:') ? 'group' : 'private';
  return {
    key,
    messageId: String(row.ts),
    userId: Number(row.u) || 0,
    externalId: String(row.e ?? row.u ?? ''),
    name: String(row.n || ''),
    text: String(row.t || ''),
    atMe: false,
    mentionedName: false,
    answeredMe: false,
    ts: Number(row.ts) || 0,
    images: [],
    hasSticker: false,
    personId: `qq:${row.u}`,
    _kind: kind,
  };
}

/** 深夜判定：按归档时间戳本身算，两边都用这个值，保证输入一致 */
function isNightAt(ts) {
  const d = new Date(ts);
  const cur = d.getHours() * 60 + d.getMinutes();
  const [sh, sm] = String(cfg.behavior.presence.sleepStart ?? '01:00').split(':').map(Number);
  const [eh, em] = String(cfg.behavior.presence.sleepEnd ?? '07:00').split(':').map(Number);
  const start = (sh || 0) * 60 + (sm || 0);
  const end = (eh || 0) * 60 + (em || 0);
  return start <= end ? cur >= start && cur < end : cur >= start || cur < end;
}

const files = readdirSync(ARCHIVE_DIR)
  .filter((f) => f.endsWith('.jsonl'))
  .sort();

let total = 0;
let compared = 0;
let diff = 0;
let repliesNew = 0;
let repliesOld = 0;
const reasons = new Map();

for (const file of files) {
  const key = file.replace(/-\d{4}-\d{2}-\d{2}\.jsonl$/, '').replace('_', ':');
  const lines = readFileSync(path.join(ARCHIVE_DIR, file), 'utf8').split('\n').filter(Boolean);
  const rngNew = mulberry32(20261129);
  const rngOld = mulberry32(20261129);
  const gateNew = new GateNew(rngNew);
  const gateOld = new GateLegacy();
  Math.random = rngOld;
  const chat = { key, kind: key.startsWith('g:') ? 'group' : 'private', id: key.slice(2), lastSpoke: 0 };

  let lastTs = 0;
  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row?.ts) continue;
    total++;
    clock = row.ts;
    // 真实间隔：只在消息之间推进时钟，不用固定步长 —— 这样冷却才跑在真实节奏上
    if (lastTs && row.ts < lastTs) clock = lastTs;
    lastTs = clock;

    const msg = toMsg(row, key);
    const night = isNightAt(clock);
    const dNew = gateNew.decide({ cfg, chat, msg, isNight: night, selfName: '我' });
    const dOld = gateOld.decide({ cfg, chat, msg, isNight: night, selfName: '我' });
    compared++;

    const reasonKey = dNew.reason.replace(/[\d.]+/g, 'N');
    reasons.set(reasonKey, (reasons.get(reasonKey) ?? 0) + 1);

    const same = dNew.reply === dOld.reply && dNew.reason === dOld.reason && Math.abs(dNew.score - dOld.score) < 1e-9;
    if (!same) {
      diff++;
      if (diff <= 10) {
        console.error(`✗ ${file} ts=${row.ts}「${msg.text.slice(0, 20)}」新 ${JSON.stringify(dNew)} vs 旧 ${JSON.stringify(dOld)}`);
      }
    }
    if (dNew.reply) repliesNew++;
    if (dOld.reply) repliesOld++;
    if (dNew.reply && dOld.reply) {
      gateNew.noteSend(key);
      gateOld.noteSend(key);
      chat.lastSpoke = clock;
    }
  }
}

Date.now = realNow;
Math.random = realRandom;

console.log('');
console.log(`归档：${files.length} 个文件，${total} 条消息`);
console.log(`判定：${compared} 次比对，${diff} 处不一致`);
console.log(`会回的比例：新 ${repliesNew} 条 / 旧 ${repliesOld} 条`);
if (verbose) {
  console.log('判定原因分布：');
  for (const [r, n] of [...reasons].sort((a, b) => b[1] - a[1])) console.log(`  ${r}：${n}`);
}
console.log(diff === 0 ? '结论：全等 ✓' : '结论：有不一致 ✗');
process.exit(diff === 0 ? 0 : 1);
