/**
 * M3 对拍（第一层：入站翻译 + 下游判定）。
 *
 *   1. 翻译层：OneBot 原始事件 → toIncoming，逐字段比对黄金用例
 *   2. 判定层：把翻译出来的 Incoming 喂给新 Gate 与旧 Gate 冻结副本，逐条比对 Decision
 *
 * 为什么两层都要：只比 Decision 的话，翻译错了也可能"碰巧判定一样"，查不出根；
 * 只比翻译的话，判定状态机在真实输入上跑偏也发现不了。
 *
 * 用法：node tools/replay-inbound.mjs [--verbose]
 * 退出码：0 全等；1 有不一致。
 */

import { readFileSync } from 'node:fs';
import { Gate as GateNew } from '../src/core/gate.ts';
import { Gate as GateLegacy } from './replay/gate-legacy.ts';
import { toIncoming } from '../src/adapter/onebot/inbound.ts';
import { isMessageEvent } from '../src/adapter/onebot/types.ts';
import { CASES, OWN_SENT, SELF_ID, SELF_NAMES } from './replay/inbound-cases.mjs';

const verbose = process.argv.includes('--verbose');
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
  allow: { friends: raw.allow?.friends ?? 'all', groups: raw.allow?.groups ?? 'all' },
};

const BASE = Date.parse('2026-11-29T20:00:00+08:00');
const realNow = Date.now;
const realRandom = Math.random;
let clock = BASE;
Date.now = () => clock;

function mulberry32(a) {
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const deps = {
  channel: 'qq',
  selfId: () => SELF_ID,
  selfNames: () => SELF_NAMES,
  isOwnSent: (key, id) => (OWN_SENT[key] ?? []).includes(id),
  memberName: (groupId, qq) => (groupId === 20001 && qq === '99999' ? '张三' : undefined),
};

// ── 第 1 层：翻译 ──
let bad = 0;
let translated = 0;
const incoming = [];

for (const c of CASES) {
  const pass = isMessageEvent(c.event) ? toIncoming(c.event, deps) : null;
  if (c.expect.drop) {
    if (pass) {
      bad++;
      console.error(`✗ ${c.name}：本该丢弃，却翻译出了 ${JSON.stringify({ text: pass.text, key: pass.key })}`);
    }
    continue;
  }
  if (!pass) {
    bad++;
    console.error(`✗ ${c.name}：本该翻译出来，却返回 null`);
    continue;
  }
  translated++;
  incoming.push(pass);

  const checks = {
    key: pass.key,
    text: pass.text,
    name: pass.name,
    atMe: pass.atMe,
    atOthers: pass.atOthers,
    mentionedName: pass.mentionedName,
    answeredMe: pass.answeredMe,
    images: pass.images.length,
    hasSticker: pass.hasSticker,
  };
  for (const [field, want] of Object.entries(c.expect)) {
    if (field === 'drop') continue;
    const got = checks[field];
    const same = JSON.stringify(got) === JSON.stringify(want);
    if (!same) {
      bad++;
      console.error(`✗ ${c.name} · ${field}：期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}`);
    } else if (verbose) {
      console.log(`  ✓ ${c.name} · ${field} = ${JSON.stringify(got)}`);
    }
  }
}

// ── 第 2 层：判定（同一批 Incoming，新 Gate vs 旧 Gate）──
// m00846 是有意变更：@ 了别人（且没 @ 我/回我/叫我名字）的消息，新闸门直接不回。
// 这类消息不参与对拍 —— 旧闸门没有这条判断，强行对拍还会让两边 rng 消耗错位，
// 把后面本来一致的消息也带歪。它们单独在第 2.5 层断言。
const atOthersOnly = incoming.filter(
  (ev) => ev.atOthers && !ev.atMe && !ev.answeredMe && !ev.mentionedName,
);
const compareIncoming = incoming.filter((ev) => !atOthersOnly.includes(ev));
let compared = 0;
let diff = 0;
for (const seed of [1, 7, 33]) {
  clock = BASE;
  const rngNew = mulberry32(seed);
  const rngOld = mulberry32(seed);
  Math.random = rngOld;
  const gateNew = new GateNew(rngNew);
  const gateOld = new GateLegacy();
  const chat = { key: 'g:20001', kind: 'group', id: '20001', lastSpoke: 0 };

  for (const ev of compareIncoming) {
    const decisionNew = gateNew.decide({ cfg, chat, msg: ev, isNight: false, selfName: '阿七' });
    const decisionOld = gateOld.decide({ cfg, chat, msg: ev, isNight: false, selfName: '阿七' });
    compared++;
    const same =
      decisionNew.reply === decisionOld.reply &&
      decisionNew.reason === decisionOld.reason &&
      Math.abs(decisionNew.score - decisionOld.score) < 1e-9;
    if (!same) {
      diff++;
      console.error(
        `✗ seed=${seed} ${ev.text.slice(0, 16)}：新 ${JSON.stringify(decisionNew)} vs 旧 ${JSON.stringify(decisionOld)}`,
      );
    }
    // 两边都"回"的时候，把状态往前推，测的是跨条的冷却/配额
    if (decisionNew.reply && decisionOld.reply) {
      gateNew.noteSend(chat.key);
      gateOld.noteSend(chat.key);
      chat.lastSpoke = clock;
      clock += 1000;
    } else {
      clock += 1000;
    }
  }
}

// ── 第 2.5 层：m00846 的新闸门行为：@ 别人时直接不回 ──
let guardBad = 0;
for (const ev of atOthersOnly) {
  const gate = new GateNew(() => 0.99); // 拉到 0.99：不进随机分支，专门验这条早退
  const decision = gate.decide({
    cfg,
    chat: { key: ev.key, kind: 'group', id: ev.chatId, lastSpoke: 0 },
    msg: ev,
    isNight: false,
    selfName: '阿七',
  });
  if (decision.reply || decision.reason !== '群里在@别人') {
    guardBad++;
    console.error(`✗ @别人应不回：${ev.text} 实际 ${JSON.stringify(decision)}`);
  }
}

Date.now = realNow;
Math.random = realRandom;

console.log('');
console.log(`翻译：${CASES.length} 个用例，${translated} 条通过翻译，${bad} 处不符`);
console.log(`判定：${compared} 次比对（${compareIncoming.length} 条 × 3 个种子），${diff} 处不一致`);
console.log(`有意变更：${atOthersOnly.length} 条 @别人消息单独断言「不回」，${guardBad} 处不符`);
const failed = bad + diff + guardBad;
console.log(failed === 0 ? '结论：全等 ✓' : '结论：有不一致 ✗');
process.exit(failed === 0 ? 0 : 1);
