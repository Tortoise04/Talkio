/**
 * M1/M3 对拍：新 Gate（src/core/gate.ts，rng 可注入）vs 旧 Gate 冻结副本（tools/replay/gate-legacy.ts）。
 *
 * 为什么要打桩：旧 Gate 里有 6 处 Math.random()、3 处 Date.now()。
 * 不打桩的话，同一份输入跑两遍、旧代码自己都会给出不同结果 —— 那就没有参照物。
 * 所以：两边喂同一个种子、同一个时钟，逐条比对 {reply, reason, score}。
 *
 * 用法：node tools/replay-gate.mjs [--verbose]
 * 退出码：0 全等；1 有不一致。
 */

import { readFileSync } from 'node:fs';
import { Gate as GateNew } from '../src/core/gate.ts';
import { Gate as GateLegacy } from './replay/gate-legacy.ts';

// ── 真实配置（不调 loadConfig，避免它去复制 .env） ──
const raw = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
const cfg = {
  behavior: {
    owner: raw.behavior?.owner ?? '',
    presence: { sleepMentionChance: raw.behavior?.presence?.sleepMentionChance ?? 1 },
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
  allow: {
    friends: raw.allow?.friends ?? 'all',
    groups: raw.allow?.groups ?? 'all',
  },
};

// ── 固定时钟 ──
const BASE = Date.parse('2026-11-29T20:00:00+08:00');
const realNow = Date.now;
const realRandom = Math.random;
let clock = BASE;
Date.now = () => clock;

/** mulberry32：给同一个种子，两边拿到同一串随机数 */
function mulberry32(a) {
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const OWNER = String(cfg.behavior.owner || '').split(',')[0] || '10001';
const GKEY = 'g_283171942';
const PKEY = 'p_10001';

function msg(over = {}) {
  const m = {
    key: GKEY,
    messageId: 1,
    // userId 只有对照物 gate-legacy.ts 还在读；新 gate 读 externalId
    userId: 111111,
    name: '某人',
    text: '今天天气不错',
    atMe: false,
    mentionedName: false,
    answeredMe: false,
    ts: BASE,
    images: [],
    ...over,
  };
  // 两者同源：QQ 的 externalId 就是 QQ 号的字符串形式；userId 0 表示"没有发送者"
  m.externalId = m.userId ? String(m.userId) : '';
  return m;
}

function chat(over = {}) {
  return { key: GKEY, kind: 'group', id: '283171942', lastSpoke: 0, ...over };
}

/**
 * 用例矩阵：把 Gate 的每一条分支都点名走一遍。
 * sends 是「历史发言时间偏移（毫秒，相对 BASE）」。
 */
const CASES = [
  // ── 通用 ──
  { name: '无发送者', chat: chat(), msg: msg({ userId: 0 }) },

  // ── 私聊 ──
  { name: '私聊·允许·白天', chat: chat({ kind: 'private', key: PKEY, id: '10001' }), msg: msg({ key: PKEY }) },
  { name: '私聊·允许·深夜', night: true, chat: chat({ kind: 'private', key: PKEY, id: '10001' }), msg: msg({ key: PKEY }) },
  { name: '私聊·不在白名单', chat: chat({ kind: 'private', key: PKEY, id: '999' }), msg: msg({ key: PKEY }) },
  { name: '私聊·一分钟超限', sends: Array.from({ length: 12 }, () => 1000), chat: chat({ kind: 'private', key: PKEY, id: '10001' }), msg: msg({ key: PKEY }) },

  // ── 群聊·白名单 ──
  { name: '群·不在白名单', chat: chat({ id: '999' }), msg: msg() },

  // ── 群聊·随机筛掉 60% ──
  { name: '群·没点到你', chat: chat(), msg: msg() },

  // ── 群聊·频率 ──
  { name: '群·十分钟超限', sends: Array.from({ length: 60 }, (_, i) => i * 1000), chat: chat(), msg: msg({ atMe: true }) },

  // ── 群聊·被 @ ──
  { name: '群·被@·白天', chat: chat(), msg: msg({ atMe: true }) },
  { name: '群·被@·深夜', night: true, chat: chat(), msg: msg({ atMe: true }) },

  // ── 群聊·冷却 ──
  { name: '群·冷却中', chat: chat({ lastSpoke: BASE - 30_000 }), msg: msg({ answeredMe: true }) },
  { name: '群·冷却已过', chat: chat({ lastSpoke: BASE - 3_600_000 }), msg: msg({ answeredMe: true }) },

  // ── 群聊·回我上一条 ──
  { name: '群·回我上一条', chat: chat(), msg: msg({ answeredMe: true }) },

  // ── 群聊·叫到名字 ──
  { name: '群·叫到名字·白天', chat: chat(), msg: msg({ mentionedName: true }) },
  { name: '群·叫到名字·深夜', night: true, chat: chat(), msg: msg({ mentionedName: true }) },

  // ── 群聊·普通概率 ──
  { name: '群·主人说话', chat: chat(), msg: msg({ userId: Number(OWNER) }) },
  { name: '群·主人说短句', chat: chat(), msg: msg({ userId: Number(OWNER), text: '嗯' }) },
  { name: '群·主人问句', chat: chat(), msg: msg({ userId: Number(OWNER), text: '你在干嘛呢？' }) },
  { name: '群·陌生人问句', chat: chat(), msg: msg({ text: '这是什么东西？' }) },
];

// 24 个种子：够把 0.45 那类概率分支都撞出来（期望命中 ~11 次）
const SEEDS = Array.from({ length: 24 }, (_, i) => i * 13 + 1);

/** 两组授权配置：全放开 / 白名单收紧 —— 后者才走得到「不在允许列表」两条分支 */
const CFG_VARIANTS = [
  { name: 'allow=all', v: cfg },
  { name: 'allow=白名单', v: { ...cfg, allow: { friends: ['10001'], groups: ['283171942'] } } },
];

/** Gate 的 reason 全集（冷却里带秒数，统计时归一） */
const KNOWN_REASONS = [
  '无发送者', '不在允许的私聊列表', '不在允许的群列表', '群里没点到你',
  '私聊频率超限', '私聊随机略过', '私聊·深夜', '私聊',
  '十分钟发言超限', '群人@我', '群人@我但随机没回', '群聊冷却中',
  '群聊·回我上一条', '群聊·叫到名字', '叫到名字但随机没接',
  '群聊·主人在说话', '群聊·随机插话', '群聊·这次不想说话',
];
const norm = (r) => (r.startsWith('群聊冷却中') ? '群聊冷却中' : r);

function prefill(gate, key, offsets) {
  if (!offsets) return;
  for (const off of offsets) {
    clock = BASE - off;
    gate.noteSend(key);
  }
  clock = BASE;
}

function runLegacy(kase, seed, cfgV) {
  const g = new GateLegacy();
  prefill(g, kase.msg.key, kase.sends);
  Math.random = mulberry32(seed);
  try {
    return g.decide({ cfg: cfgV, chat: kase.chat, msg: kase.msg, isNight: !!kase.night, selfName: '鱼鱼' });
  } finally {
    Math.random = realRandom;
  }
}

function runNew(kase, seed, cfgV) {
  const g = new GateNew(mulberry32(seed));
  prefill(g, kase.msg.key, kase.sends);
  return g.decide({ cfg: cfgV, chat: kase.chat, msg: kase.msg, isNight: !!kase.night, selfName: '鱼鱼' });
}

const fmt = (d) => `${d.reply ? '回' : '不回'}｜${d.reason}｜${Number(d.score).toFixed(6)}`;

let total = 0;
let failed = 0;
const verbose = process.argv.includes('--verbose');
let replyYes = 0;
const covered = new Set();

for (const variant of CFG_VARIANTS) {
  console.log(`\n── ${variant.name} ──`);
  for (const kase of CASES) {
    const seen = new Set();
    for (const seed of SEEDS) {
      total++;
      const a = runLegacy(kase, seed, variant.v);
      const b = runNew(kase, seed, variant.v);
      if (a.reply) replyYes++;
      covered.add(norm(a.reason));
      seen.add(a.reason);
      const sa = fmt(a);
      const sb = fmt(b);
      if (sa !== sb) {
        failed++;
        console.log(`✗ ${kase.name}  seed=${seed}`);
        console.log(`    旧 ${sa}`);
        console.log(`    新 ${sb}`);
      } else if (verbose) {
        console.log(`✓ ${kase.name}  seed=${seed}  ${sa}`);
      }
    }
    if (!verbose) {
      const kinds = [...seen].map(norm);
      console.log(`  ${kase.name}：${[...new Set(kinds)].join(' / ')}`);
    }
  }
}

// ─────────────────────────────────────────────────────────────
// 拥有者分支：旧闸门里这一条永远走不到（整串比单值），现在由调用方按
// personId 判好传进来。上面 912 组没传 ownerSpeaking，所以逐字不变；
// 这一段专门验「传了之后行为对不对」。
// ─────────────────────────────────────────────────────────────
function seqRng(values) {
  let i = 0;
  return () => (i < values.length ? values[i++] : 0);
}

const ownerCases = [];
{
  const g = (speak) => new GateNew(seqRng([0.9, 0.1]));
  const c = chat();
  const m = msg({ userId: Number(OWNER), text: '今天天气不错' });
  const call = (gate, extra) => gate.decide({ cfg, chat: c, msg: m, isNight: false, selfName: '鱼鱼', ...extra });

  ownerCases.push({
    name: '拥有者说话（ownerSpeaking=true）',
    want: { reply: true, reason: '群聊·主人在说话' },
    got: call(g(), { ownerSpeaking: true }),
  });
  ownerCases.push({
    name: '同一个人但不是拥有者（ownerSpeaking=false）',
    want: { reply: false, reason: '群聊·这次不想说话' },
    got: call(g(), { ownerSpeaking: false }),
  });
  ownerCases.push({
    name: '不传 ownerSpeaking（旧行为，逐字不变）',
    want: { reply: false, reason: '群聊·这次不想说话' },
    got: call(g(), {}),
  });

  let ownerBad = 0;
  for (const t of ownerCases) {
    const ok = t.got.reply === t.want.reply && t.got.reason === t.want.reason;
    console.log(`  ${ok ? '✓' : '✗'} ${t.name} → ${fmt(t.got)}`);
    if (!ok) ownerBad++;
  }
  if (ownerBad === 0) covered.add('群聊·主人在说话');
  else failed += ownerBad;
  console.log(ownerBad === 0 ? '  拥有者分支：通了 ✓' : `  拥有者分支：${ownerBad} 条不符 ✗`);
  console.log('');
}

Date.now = realNow;

const missing = KNOWN_REASONS.filter((r) => !covered.has(r));
console.log('');
console.log(`比对 ${total} 组（${CASES.length} 用例 × ${SEEDS.length} 种子 × ${CFG_VARIANTS.length} 组授权）`);
console.log(`判「回」${replyYes} 组、判「不回」${total - replyYes} 组`);
console.log(`分支覆盖 ${covered.size}/${KNOWN_REASONS.length}` + (missing.length ? `，未覆盖：${missing.join('、')}` : '（全齐）'));
console.log(failed === 0 ? '结论：逐条全等 ✓' : `结论：${failed} 组不一致 ✗`);
process.exit(failed === 0 && missing.length === 0 ? 0 : 1);

