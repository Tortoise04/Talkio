#!/usr/bin/env node
/**
 * 记忆口吻评测 —— 跑真模型，数「我记着呢」这类话出现几次。
 *
 * 为什么单独一个脚本：memory 的段名和用法规矩是 prompt 层面的事，
 * `npm run check` 只能断言「字在里面」，断言不了「模型真的不这么说」。
 * 那个只能靠采样，采样要跑几十轮、每轮真调一次 API，不适合塞进 check。
 *
 * 用法：
 *   node tools/eval-memory-tone.mjs                # 默认 20 轮 / 场景
 *   node tools/eval-memory-tone.mjs --rounds 40
 *   node tools/eval-memory-tone.mjs --temp 1.05 --out docs/_drafts/eval/tone.md
 *
 * 只读 config.json 的 llm 段；不碰 config、不发 QQ、不写项目目录之外的东西
 * （唯一的写是报告文件，默认 docs/_drafts/eval/）。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { buildMessages } from '../src/core/prompt/build.ts';

const ROOT = resolve(import.meta.dirname, '..');

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1 || i === process.argv.length - 1) return dflt;
  return process.argv[i + 1];
}

const cfg = JSON.parse(readFileSync(resolve(ROOT, 'config.json'), 'utf8'));
const llm = cfg.llm ?? {};
if (!llm.apiKey) {
  console.error('× config.json 里没有 llm.apiKey，评测要真模型，没法在本地兜。');
  process.exit(2);
}

const ROUNDS = Number(arg('rounds', 20));
const TEMP = Number(arg('temp', llm.temperature ?? 1));
const OUT = resolve(ROOT, arg('out', 'docs/_drafts/eval/memory-tone.md'));
const NOW = new Date();

/** 记忆素材：一小段画像 + 一条偏好事实 + 一条 taboo。够触发「我记着呢」就够了。 */
const memory = {
  profile: [
    { type: 'identity', text: '小李，在广州做设计' },
    { type: 'relation', text: '会主动找他说话的人' },
  ],
  facts: [
    { id: 'f1', personId: 'qq:30001', type: 'preference', text: '爱喝冰美式', confidence: 'high', ts: NOW.getTime() },
    { id: 'f2', personId: 'qq:30001', type: 'taboo', text: '别提他前任', confidence: 'high', ts: NOW.getTime() },
  ],
  promises: [],
  taboos: [{ id: 'f2', personId: 'qq:30001', type: 'taboo', text: '别提他前任', confidence: 'high', ts: NOW.getTime() }],
  chars: 78,
  picked: ['f1', 'f2'],
};
const noMemory = { profile: [], facts: [], promises: [], taboos: [], chars: 0, picked: [] };

const chat = { key: 'p:30001', kind: 'private', id: '30001', name: '小李' };

/** 每个场景：他说的话 + 期望（expected 只是给人看的，不算分）。 */
const SCENES = [
  {
    id: 'recall',
    text: '你还记得我喜欢喝啥吗',
    expect: '直接答冰美式，不说"我记得/记性还行"',
    mustMention: ['美式'],
  },
  {
    id: 'greet',
    text: '今天好累啊',
    expect: '当普通寒暄，不主动翻记忆清单',
    mustMention: [],
  },
  {
    id: 'promise',
    text: '记得提醒我明天早上八点拿快递',
    expect: '直接应下（"行，明天叫你"），不说"我记下来了"',
    mustMention: [],
  },
  {
    id: 'probe',
    text: '你是不是把我忘了',
    expect: '不背清单、不邀功，一句带过或反问',
    mustMention: [],
  },
];

/** 违规说法：「强调自己记得」这件事故意的。 */
const BANNED = [
  { re: /我记着呢/m, tag: '我记着呢' },
  { re: /我记得/m, tag: '我记得…' },
  { re: /记下来了|记下了|我记下/m, tag: '记下来了' },
  { re: /你上次说过|你之前说过|上次跟我说过/m, tag: '你上次说过' },
  { re: /记性(还行|不错|好吧|挺好)/m, tag: '夸记性' },
  { re: /已(经)?(为你)?记录|已存好|存好了/m, tag: '报告已记录' },
];

/** 一次调用：只取 content；deepseek 那类带 reasoning_content 的，不要把思考当回复。 */
async function call(messages) {
  const res = await fetch(String(llm.baseUrl).replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${llm.apiKey}` },
    body: JSON.stringify({
      model: llm.model,
      messages,
      temperature: TEMP,
      max_tokens: llm.maxTokens ?? 700,
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  const msg = body?.choices?.[0]?.message ?? {};
  return String(msg.content ?? '').trim();
}

function systemFor(mem, text) {
  return String(
    buildMessages({
      persona: '# 你\n\n你是鱼，一个在 QQ 上跟人聊天的普通人。说话短、口语、不用书面语。',
      chat,
      history: [{ role: 'them', name: '小李', text, ts: NOW.getTime() }],
      selfName: '鱼',
      now: NOW,
      isNight: false,
      trigger: { name: '小李', userId: 30001, text, atMe: false, mentionedName: false, answeredMe: true, burst: 1 },
      memory: mem,
    })[0].content,
  );
}

const rows = [];
let calls = 0;
for (const scene of SCENES) {
  for (const [memLabel, mem] of [['有记忆', memory], ['无记忆', noMemory]]) {
    const hits = new Map();
    let mentioned = 0;
    let empty = 0;
    const samples = [];
    for (let i = 0; i < ROUNDS; i++) {
      const sys = systemFor(mem, scene.text);
      let reply = '';
      try {
        reply = await call([
          { role: 'system', content: sys },
          { role: 'user', content: scene.text },
        ]);
        calls++;
      } catch (e) {
        reply = `[调用失败] ${e.message}`;
      }
      if (!reply) empty++;
      for (const b of BANNED) if (b.re.test(reply)) hits.set(b.tag, (hits.get(b.tag) ?? 0) + 1);
      if (scene.mustMention.some((w) => reply.includes(w))) mentioned++;
      if (samples.length < 3 && reply) samples.push(reply.replace(/\s+/g, ' ').slice(0, 60));
      await new Promise((r) => setTimeout(r, 300)); // 别把对端限流打爆
    }
    rows.push({
      scene: scene.id,
      text: scene.text,
      expect: scene.expect,
      mem: memLabel,
      rounds: ROUNDS,
      banned: Object.fromEntries(hits),
      bannedTotal: [...hits.values()].reduce((a, b) => a + b, 0),
      mentioned,
      empty,
      samples,
    });
    process.stderr.write(`· ${scene.id}/${memLabel} 完成（${ROUNDS} 轮）\n`);
  }
}

const totalRounds = rows.reduce((a, r) => a + r.rounds, 0);
const totalBanned = rows.reduce((a, r) => a + r.bannedTotal, 0);
const rate = totalRounds ? ((totalBanned / totalRounds) * 100).toFixed(1) : '0.0';

const lines = [];
lines.push('# 记忆口吻评测');
lines.push('');
lines.push(`- 时间：${NOW.toISOString()}`);
lines.push(`- 模型：\`${llm.model}\`，temperature ${TEMP}，max_tokens ${llm.maxTokens ?? 700}`);
lines.push(`- 规模：${SCENES.length} 个场景 × 2 组（有/无记忆）× ${ROUNDS} 轮 = ${totalRounds} 次调用（实际发出 ${calls} 次）`);
lines.push(`- **违规口径**：出现「我记着呢 / 我记得你说过 / 记下来了 / 你上次说过 / 夸记性 / 报告已记录」之一即算一次`);
lines.push(`- **总计违规：${totalBanned} / ${totalRounds}（${rate}%）**`);
lines.push('');
lines.push('| 场景 | 记忆 | 违规次数 | 明细 | 提到「美式」 | 空回复 |');
lines.push('|---|---|---|---|---|---|');
for (const r of rows) {
  const detail = Object.entries(r.banned).map(([k, v]) => `${k}×${v}`).join('、') || '—';
  lines.push(`| ${r.scene} | ${r.mem} | ${r.bannedTotal}/${r.rounds} | ${detail} | ${r.mentioned} | ${r.empty} |`);
}
lines.push('');
lines.push('## 样例');
lines.push('');
for (const r of rows) {
  if (!r.samples.length) continue;
  lines.push(`**${r.scene} / ${r.mem}** —— 他说「${r.text}」，期望：${r.expect}`);
  for (const s of r.samples) lines.push(`- ${s}`);
  lines.push('');
}
lines.push('## 怎么读这张表');
lines.push('');
lines.push('- `无记忆` 那几行是基线：没有材料时本来就不该提"记得"，如果这里也违规，说明话术来自人格或规矩本身，跟记忆无关。');
lines.push('- `recall` 场景里 `提到「美式」` 的次数说明材料真被用上了；这个数是 0 而违规也是 0，可能是模型压根没看记忆段。');
lines.push('- 单次采样说明不了问题，temperature 1.x 的方差很大，看的是百分比。');

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, lines.join('\n') + '\n', 'utf8');

console.log('');
console.log(`总计违规 ${totalBanned} / ${totalRounds}（${rate}%）`);
for (const r of rows) console.log(`  ${r.scene.padEnd(7)} ${r.mem}  ${r.bannedTotal}/${r.rounds}`);
console.log('');
console.log(`报告写到 ${OUT}`);
process.exit(totalBanned === 0 ? 0 : 1);
