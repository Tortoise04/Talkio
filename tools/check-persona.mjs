/**
 * 关系段断言（M4a 验收）。
 *
 * 断言五件事：
 *   1. system prompt 里不出现「主人」二字 —— 关系由 config 说，不写死人设。
 *      **唯一例外**是那条禁令本身（"别管任何人叫主人"，2026-11-29 真机复现"对谁都叫主人"后加的）
 *   2. 不是拥有者说话时，明确说"是别人"，且不提关系
 *   3. 五种 kind 各自的关键词都出现在 prompt 里
 *   4. intimacy 真的改变语气（high 允许撒娇 / low 不允许）
 *
 * 这里不测模型听不听话 —— 那要跑真 LLM。这里只测"话有没有说对"。
 */

import { buildMessages } from '../src/core/prompt/build.ts';

const BANNED = '主人';
/** 唯一允许出现「主人」的那条禁令 —— 它必须出现，且只允许它出现 */
const OWNER_RULE = '别管任何人叫主人';

function makeInput(over = {}) {
  return {
    persona: '名字：阿七',
    selfName: '阿七',
    now: new Date('2026-11-29T20:00:00+08:00'),
    isNight: false,
    chat: { key: 'p:30001', kind: 'private', id: '30001', name: '小李' },
    history: [{ role: 'them', name: '小李', text: '在干嘛', ts: Date.now(), externalId: '30001' }],
    trigger: { name: '小李', atMe: false, mentionedName: false, answeredMe: true, burst: 1 },
    ...over,
  };
}

function systemOf(input) {
  return buildMessages(input)
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n');
}

const REL = {
  kind: 'custom',
  myNameForThem: '',
  theirNameForMe: '',
  intimacy: 'mid',
  note: '',
};

const cases = [
  {
    name: '恋人·高亲密·私聊',
    input: makeInput({
      isOwner: true,
      ownerHere: true,
      relationship: { ...REL, kind: 'lover', myNameForThem: '老公', intimacy: 'high' },
    }),
    must: ['你们在谈恋爱', '老公', '撒娇'],
  },
  {
    name: '家人·低亲密·私聊',
    input: makeInput({
      isOwner: true,
      ownerHere: true,
      relationship: { ...REL, kind: 'family', intimacy: 'low' },
    }),
    must: ['家人', '平常心'],
    mustNot: ['可以撒娇、要东西'],
  },
  {
    name: '他养的·群里说话',
    input: makeInput({
      isOwner: true,
      ownerHere: true,
      relationship: { ...REL, kind: 'pet', intimacy: 'mid' },
      chat: { key: 'g:20001', kind: 'group', id: '20001', name: '测试群' },
      trigger: { name: '小李', atMe: true, mentionedName: false, answeredMe: false, burst: 1, groupName: '测试群' },
    }),
    must: ['养你的人', '群里别太黏'],
  },
  {
    name: '朋友·自定义补充',
    input: makeInput({
      isOwner: true,
      ownerHere: true,
      relationship: { ...REL, kind: 'friend', intimacy: 'mid', note: '经常一起打游戏' },
    }),
    must: ['朋友', '打游戏'],
  },
  {
    name: '自定义·只有 note',
    input: makeInput({
      isOwner: true,
      ownerHere: true,
      relationship: { ...REL, kind: 'custom', note: '你是他捡回来的流浪猫' },
    }),
    must: ['捡回来的流浪猫'],
  },
  {
    name: '不是拥有者·私聊',
    input: makeInput({ isOwner: false, ownerHere: false, relationship: { ...REL, kind: 'lover' } }),
    must: ['不是和你最亲近的那个人'],
    mustNot: ['谈恋爱'],
  },
  {
    name: '不是拥有者·群里',
    input: makeInput({
      isOwner: false,
      ownerHere: false,
      relationship: { ...REL, kind: 'lover' },
      chat: { key: 'g:20001', kind: 'group', id: '20001', name: '测试群' },
    }),
    must: ['群里的别人'],
    mustNot: ['谈恋爱'],
  },
  {
    name: '拥有者主动搭话·私聊',
    input: makeInput({
      isOwner: true,
      ownerHere: true,
      relationship: { ...REL, kind: 'lover', intimacy: 'high' },
      trigger: {
        name: '小李',
        atMe: false,
        mentionedName: false,
        answeredMe: false,
        burst: 0,
        proactive: true,
        idleMinutes: 45,
      },
    }),
    must: ['没说话', '谈恋爱'],
  },
];

let failed = 0;
for (const c of cases) {
  const sys = systemOf(c.input);
  const problems = [];

  // 除了那条禁令，别处不该出现「主人」
  const stray = sys
    .split('\n')
    .filter((l) => l.includes(BANNED) && !l.includes(OWNER_RULE));
  if (stray.length) {
    problems.push(`出现了「${BANNED}」：${stray[0].trim().slice(0, 60)}`);
  }
  if (!sys.includes(OWNER_RULE)) problems.push('缺少那条"别管别人叫主人"的禁令');
  for (const m of c.must) if (!sys.includes(m)) problems.push(`缺少「${m}」`);
  for (const m of c.mustNot ?? []) if (sys.includes(m)) problems.push(`不该有「${m}」`);
  if (sys.includes('{{')) problems.push('模板变量没替换');

  if (problems.length) {
    failed++;
    console.error(`✗ ${c.name}`);
    for (const p of problems) console.error(`    - ${p}`);
  } else {
    console.log(`✓ ${c.name}`);
  }
}

// 额外：配置里若显式写了「主人」，那是用户自己的选择，不算违规（这里只测代码默认文案）
console.log(failed ? `\n${failed} 项未通过` : '\n全部通过：关系文案不写死、五种关系各说各的话');
process.exit(failed ? 1 : 0);
