/**
 * 按人摘要（每攒够几次互动跑一次，把一段对话压成"关于他的事"）。
 * 原样搬自 Dyu `src/agent/prompt.ts:429-477`，逻辑一字未改。
 *
 * ⚠️ 这个 prompt 就是"鱼会莫名其妙说自己记得什么"的病根之一：
 * 它要求"每条事实必须是他真的做过、说过的事"，于是必然产出事件流水
 * （"Dylan 对鱼鱼说'想你了'"）。M4 用 memory/rewrite.ts 的 C 通道重写替代它，
 * 改成记"他是个什么样的人、你俩什么关系"。
 *
 * 另一个函数 `buildSummaryPrompt`（会话级摘要，Dyu prompt.ts:369-427）没有搬 ——
 * 它在旧项目里已经没有任何调用者，M4 重写后也不会存在。
 */

import type { LlmMessage } from './types.ts';

export function buildPersonSummaryPrompt(
  person: { uin: number; name: string },
  /** 这一段里除了他和鱼，还带着别人的话（用来看他接的是谁的话，不算互动） */
  lines: { who: '我' | '他' | '别人'; text: string; name?: string }[],
  existing: string[] = [],
  selfUin?: number,
  /** 鱼自己的名字。旧项目写死"鱼鱼"，分发出去要能换 */
  selfName = '鱼',
): LlmMessage[] {
  const body = lines
    .map((l) =>
      l.who === '我'
        ? `${selfName}：${l.text}`
        : l.who === '他'
          ? `${person.name}：${l.text}`
          : `${l.name || '别人'}（第三个人）：${l.text}`,
    )
    .join('\n');
  return [
    {
      role: 'system',
      content: [
        `你在帮「${selfName}」（一个 QQ 小号，${selfUin ?? ''}）记一个人：${person.name}（QQ ${person.uin}）。`,
        '材料里标「（第三个人）」的是别的群友说的话，只用来看他接的是谁的话，别把别人的话算成他说的、也别算成' +
          `${selfName}和他的互动。`,
        '他接话的对象要看前后顺序：他回的是第三个人，就不能写成他对' + selfName + '说。',
        `可以记：他请${selfName}吃过什么、答应过${selfName}什么、怎么称呼${selfName}、和${selfName}开过什么玩笑、${selfName}怎么回他的、他送过${selfName}什么。`,
        `不要记：他跟${selfName}无关的游戏/抽卡/装备话题、他对别人的评价、他的私人情况（除非这件事就是他跟${selfName}之间的互动）。`,
        `不要记「他否认/纠正${selfName}的猜测」这类内容，也不要记「某某是谁」的身份问答——那只是${selfName}的认知，不是他的事实。`,
        `每条事实必须是他真的做过、说过的事；${selfName}说的话只当互动背景，不能改写成关于他的事实。`,
        `不要记${selfName}的人设，也不要编造。宁可少记，也不要凑数。`,
        '如果这段里没有值得长期记住的，facts 输出空数组。',
        '',
        '输出 JSON：{"facts":["..."],"alias":"","note":"","commitments":["..."]}',
        `facts 每条不超过 40 字、最多 5 条，主语必须是「${person.name}」或「他/她」，要能看出和${selfName}的关系。`,
        'alias：他明确要求过的称呼，没有就空字符串；note：一句话关系（≤25 字），没有就空；',
        `commitments：只记${selfName}答应过他、还没做到的事，每条 ≤30 字，最多 2 条。`,
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        `已经记住的（别重复）：\n${existing.length ? existing.map((f) => `- ${f}`).join('\n') : '（无）'}`,
        `这段对话：\n${body}`,
      ].join('\n\n'),
    },
  ];
}
