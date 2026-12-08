import type { LlmPort } from './ports.ts';
import type { Incoming } from './types.ts';
import type { LlmMessage, StoredMsg } from './prompt/types.ts';

export type GroundingProblem = { code: string; reason: string };
export type GroundingContext = {
  current: Incoming;
  history: StoredMsg[];
  structuredText?: string;
  memory: string;
  image: { caption?: string | null };
};

const CORRECTION = /不是我|我没|不是我.*(?:熬|睡|做|说)|别乱说|你认错|你搞错|不是我/;
const FIRST_PERSON_QUESTION = /我[^？?]{0,20}(?:多少|几个|多久|是不是|有没有|怎么)[？?]?/;
const WRONG_RECIPIENT = /^我吗[？?]?|你问我吗|说我吗/;
const IMAGE_CLAIM = /(?:看|从|按|根据)[^，。！？\n]{0,8}(?:图|照片|截图)|(?:图里|图中|图上|照片里|截图里)/;

/** 当前明确否认优先；近期同一人的否认也继续约束这一轮。 */
export function recentCorrection(ctx: GroundingContext, nowMs: number): string | undefined {
  if (CORRECTION.test(ctx.current.text)) return ctx.current.text;
  for (let i = ctx.history.length - 1; i >= 0; i--) {
    const h = ctx.history[i];
    if (nowMs - h.ts > 10 * 60_000) break;
    if (h.role === 'them' && h.name === ctx.current.name && CORRECTION.test(h.text)) return h.text;
  }
  return undefined;
}

/** 可确定的对错直接裁决，不花一次模型调用。 */
export function localGroundingProblem(ctx: GroundingContext, reply: string): GroundingProblem | undefined {
  if (FIRST_PERSON_QUESTION.test(ctx.current.text) && WRONG_RECIPIENT.test(reply)) {
    return { code: 'first_person', reason: '当前消息里的“我”指当前说话人，不是鱼自己' };
  }
  if (!ctx.image.caption && IMAGE_CLAIM.test(reply)) {
    return { code: 'unseen_image', reason: '没有当前图片的识别依据，不得描述图中内容或数字' };
  }
  return undefined;
}

/** 纯@、代词问题、图片和否认属于高风险轮次，其余普通聊天不追加模型调用。 */
export function needsModelReview(ctx: GroundingContext, reply: string, correction?: string): boolean {
  return Boolean(
    correction ||
    /^@[^\s]+\s*$/.test(ctx.current.text.trim()) ||
    FIRST_PERSON_QUESTION.test(ctx.current.text) ||
    ctx.current.images.length > 0 ||
    ctx.image.caption ||
    IMAGE_CLAIM.test(reply),
  );
}

export async function reviewGrounding(
  llm: LlmPort, ctx: GroundingContext, reply: string, correction?: string,
): Promise<GroundingProblem | undefined> {
  const messages: LlmMessage[] = [
    { role: 'system', content: `【回复真实性复核】只检查下面五类错误：把“我”说成鱼自己；把别人的行为安给当前说话人；本人否认后仍坚持原归因；没有图片识别结果却声称看图；用不相关的旧画像回答当下。普通口癖、语气和简短闲聊不算错误。只输出 {"ok":true} 或 {"ok":false,"reason":"具体原因"}。` },
    { role: 'user', content: `当前说话人：${ctx.current.name}\n当前原话：${ctx.current.text}\n当前图片数：${ctx.current.images.length}\n视觉结果：${ctx.image.caption || '没有'}\n本人近期纠正：${correction || '没有'}\n同批背景：${ctx.structuredText || '没有'}\n近期历史：\n${ctx.history.slice(-12).map((h) => `${h.name}：${h.text}`).join('\n') || '没有'}\n实际召回记忆：${ctx.memory || '没有'}\n候选回复：${reply}` },
  ];
  try {
    const res = await llm.chat({ messages, maxTokens: 100, temperature: 0 });
    const text = res.text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    const data = JSON.parse(text);
    if (data.ok === true) return undefined;
    if (data.ok === false && typeof data.reason === 'string') return { code: 'review', reason: data.reason.slice(0, 100) };
    return { code: 'review_failed', reason: '复核返回格式无效' };
  } catch {
    return { code: 'review_failed', reason: '复核服务异常' };
  }
}

export function groundingFallback(code: string): string {
  if (code === 'unseen_image') return '我没看';
  if (code === 'review') return '我刚接错人了';
  return '这个我不知道';
}
