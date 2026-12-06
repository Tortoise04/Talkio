/**
 * 记忆的两段提示词（B 通道抽取 / C 通道重写）。
 *
 * 这两个提示词是这次重构最容易翻车的地方 —— 旧版 `buildPersonSummaryPrompt`
 * 要求"每条事实必须是他真的做过、说过的事"，于是必然产出事件流水，
 * 40 条"X对Y说…"塞满 prompt。所以这里把"记什么"写死成结论，
 * 并且给反例、给自检句，让模型自己对照着删。
 *
 * 原则：
 *   记「有对方原话证据的身份、偏好和关系」，不猜心理动机
 *   每条结论必须能回指到证据；证据不足时宁可不写
 */

import type { LlmMessage } from '../prompt/types.ts';
import type { Fact, ProfileLine } from './types.ts';

/** 转述味的词，出现在事实里就说明记成了日志 */
export const TRANSCRIPT_HINTS = /(说|回复|表示|提到|告诉|问道|喊道)["“]/;

export function extractPrompt(opts: {
  selfName: string;
  personName: string;
  profile: ProfileLine[];
  transcript: string;
}): LlmMessage[] {
  const known = opts.profile.length
    ? `你已经知道的（不要重复，矛盾的可以纠正）：\n${opts.profile.map((l) => `- [${l.type}] ${l.text}`).join('\n')}`
    : '你对他还几乎一无所知。';

  return [
    {
      role: 'system',
      content: [
        `你在帮「${opts.selfName}」整理对「${opts.personName}」的印象。`,
        '只输出 JSON，不要解释。',
        '',
        '你要找的是**关于这个人的结论**，不是他说过的话。',
        '',
        '✓ 好的例子（text 是结论，evidence 是对方原话里的连续摘录）：',
        '- {"type":"preference","text":"喜欢冰美式","evidence":"我喜欢冰美式"}',
        '- {"type":"identity","text":"在广州做设计","evidence":"我在广州做设计"}',
        '- {"type":"relation","text":"和鱼是日常互逗的朋友","evidence":"我们是日常互逗的朋友"}',
        '',
        '✗ 坏的例子（这些是日志，不是记忆，一条都不许输出）：',
        '- [event] Dylan对鱼鱼说"想你了"',
        '- [event] 他昨天问鱼吃了没',
        '',
        '硬规则：',
        '1. 每条不超过 30 字，是结论不是复述',
        '2. 每条必须带 evidence：从对方某一行原话里逐字摘出的连续片段，不能改写、拼接或自己造',
        '3. (你) 开头的是鱼自己的话，绝不允许拿来做对方的证据',
        '4. 单次行为不升级成稳定性格；不推断享受、故意、暗恋、掌控、求饶等心理动机',
        '5. 只有对方明确自述喜欢/享受时，才可记对应偏好；倒计时、骂人、催促本身不等于喜欢或享受',
        '6. 不许出现"说/回复/表示/告诉"加引号原话',
        '7. 拿不准就别写 —— 宁缺勿滥，写错比不写糟',
        '8. 最多 2 条，没有就给空数组',
        '9. type 只能是 identity / relation / preference / event / taboo',
        '   （promise 由规则写入，你不要输出）',
        '',
        '自检：把每条当成要对他说的话念一遍。如果像在背聊天记录，就删掉它。',
        '',
        known,
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        '这是最近的一段聊天（从旧到新）：',
        opts.transcript,
        '',
        '输出格式：{"facts":[{"type":"preference","text":"不超过30字的结论","confidence":"high|mid|low","evidence":"对方原话里的连续片段"}]}',
      ].join('\n'),
    },
  ];
}

export function rewritePrompt(opts: {
  selfName: string;
  personName: string;
  profile: ProfileLine[];
  facts: Fact[];
}): LlmMessage[] {
  const old = opts.profile.length
    ? `现在的印象（可以改写、合并、纠正，也可以删掉过时的）：\n${opts.profile
        .map((l) => `- [${l.type}] ${l.text}`)
        .join('\n')}`
    : '现在还没有印象。';

  return [
    {
      role: 'system',
      content: [
        `你在帮「${opts.selfName}」把这个人的印象重新整理一遍。`,
        '只输出 JSON，不要解释。',
        '',
        '做的事：把下面这些零散的事**收敛成结论**。',
        '几条说的是同一件事，就合成一条更长久的判断；过时的、一次性的，删掉。',
        '',
        '硬规则：',
        '1. 每行不超过 30 字，是结论不是复述，不许出现"说/回复"加引号原话',
        '2. 只输出 identity / relation / preference 三类',
        '   identity ≤2 行，relation ≤2 行，preference ≤3 行',
        '3. 一共不超过 7 行；没有就给空数组',
        '4. 事件（哪天发生了什么）不要写进来 —— 那个另有地方放',
        '5. 只能收敛已有事实及其证据，不得新增享受、故意、掌控、求饶等心理动机，不得调换行为主体',
        '',
        '自检：这些行念出来像不像你对他的了解？如果像聊天记录摘要，重写。',
        '',
        old,
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        '这些是还没整理进印象里的事实：',
        opts.facts.map((f) => `- [${f.type}] ${f.text}${f.evidence ? `（证据：${f.evidence}）` : ''}`).join('\n'),
        '',
        '输出格式：{"lines":[{"type":"relation","text":"不超过30字的结论"}]}',
      ].join('\n'),
    },
  ];
}
