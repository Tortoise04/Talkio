import type { ArchiveLine } from '../store/archive.ts';

/**
 * 「根据群里谁最近的发言编个故事」的意图解析。纯函数，不碰磁盘。
 *
 * 触发条件刻意收得比较紧：既要动词又要故事类名词（或者直接点名风格），
 * 而且只在被 @ / 私聊的时候才算——免得把"写个总结""讲个道理"当成要故事。
 */

export type StoryStyle = 'shame' | 'hype' | 'oe';

export const STYLE_LABEL: Record<StoryStyle, string> = {
  shame: '社死篇',
  hype: '燃文',
  oe: '开放式结局',
};

const STYLE_HINT: Record<StoryStyle, string> = {
  shame:
    '社死篇：当事人当众出糗、想找个地缝钻进去那种尴尬，越具体越好笑，但别写成骂人或者人身攻击，笑点落在场面上而不是贬低这个人。',
  hype: '燃文：热血、中二、高燃，像给这个人拍了一段黑马逆袭的短片，节奏快，有口号式的高光句。',
  oe: '开放式结局：故事收在一个还没解决的时刻，不解释谜底、不总结道理，最后一句留一点悬念。',
};

export type StoryRequest = {
  style: StoryStyle | null;
  /** 写谁的（没点名就是 undefined = 用全群素材） */
  targetU?: number;
  targetName?: string;
  /** 要多少条素材 */
  want: number;
  /** 只要这个时间之后的（"今天说的"） */
  sinceTs?: number;
  /** 「」里那句原话：精确制导，只拿这一条当素材 */
  quote?: string;
};

const WRITE_RE = /(写|编|来|整|搞|出|作)/;
const NOUN_RE = /(故事|短篇|小作文|段子|小说|短文|成文|一篇|篇)/;
const PAST_RE = /(他|她|别人|老师|作者|那人|这家伙)(写|编)(了|过|的)/;
const STYLE_RES: Array<[RegExp, StoryStyle]> = [
  [/社死|社会性死亡|尴尬死|原地去世/, 'shame'],
  [/燃文|高燃|燃向|热血|爽文|中二/, 'hype'],
  [/\boe\b|OE|开放式|开放结局|开放结尾/, 'oe'],
];
const COUNT_RE = /(?:最近|最新|近|前)\s*(\d{1,3})\s*条/;
const TODAY_RE = /(今天|今日|当天|刚才到现在)/;
const QUOTE_RE = /[「『“"]([^」』”"]{2,120})[」』”"]/;

export function startOfToday(now = new Date()): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

/** 从一句话里认出"要编故事"。认不出来返回 null */
export function parseStoryRequest(input: {
  text: string;
  /** 这条消息里 @ 的其他人（QQ 号），不含自己 */
  atTargets?: number[];
  /** 最近在群里说过话的人：名字 → QQ 号 */
  known?: Map<string, number>;
  /** 自己的名字：别把"根据大肥鱼"当成目标人 */
  selfNames?: string[];
  /** 没说条数时默认取多少条（来自 config.behavior.story.defaultCount） */
  defaultCount?: number;
}): StoryRequest | null {
  const text = input.text.trim();
  if (!text || text.length > 200) return null;

  let style: StoryStyle | null = null;
  for (const [re, s] of STYLE_RES) {
    if (re.test(text)) {
      style = s;
      break;
    }
  }

  const looksLikeAsk = WRITE_RE.test(text) && NOUN_RE.test(text);
  if (!style && !looksLikeAsk) return null;
  // "他写了个故事"这种在讲别人的事，不是让它写
  if (!style && PAST_RE.test(text)) return null;

  const countHit = COUNT_RE.exec(text);
  const want = countHit
    ? Math.max(1, Math.min(50, Number(countHit[1])))
    : Math.max(1, Math.min(50, Math.floor(input.defaultCount ?? 20) || 20));

  const quoteHit = QUOTE_RE.exec(text);
  const quote = quoteHit?.[1]?.trim() || undefined;

  const selfs = new Set((input.selfNames ?? []).map((n) => n.trim()).filter(Boolean));

  // 目标人：@ 的人 > 名字命中 > 没点名
  let targetU: number | undefined;
  let targetName: string | undefined;
  const ats = (input.atTargets ?? []).filter((n) => Number.isFinite(n) && n > 0);
  if (ats.length) {
    targetU = ats[0];
  } else if (input.known && input.known.size) {
    // 取命中的最长名字，免得"薄荷糖"盖住"薄荷"
    let best: string | null = null;
    for (const name of input.known.keys()) {
      if (name.length < 2 || selfs.has(name)) continue;
      if (!text.includes(name)) continue;
      if (!best || name.length > best.length) best = name;
    }
    if (best) {
      targetName = best;
      targetU = input.known.get(best);
    }
  }
  if (targetU && !targetName && input.known) {
    for (const [name, u] of input.known) {
      if (u === targetU) {
        targetName = name;
        break;
      }
    }
  }

  return {
    style,
    targetU,
    targetName,
    want: quote ? 1 : want,
    sinceTs: TODAY_RE.test(text) && !quote ? startOfToday() : undefined,
    quote,
  };
}

/** 风格要求写成人话，直接进提示词 */
export function styleHint(style: StoryStyle | null): string {
  if (!style) return '风格不限，怎么好笑/好看怎么来，但别写成正能量小作文。';
  return STYLE_HINT[style];
}

function hhmm(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 素材行：[20:31] 薄荷：今天这个bug…… */
export function formatMaterial(lines: ArchiveLine[]): string {
  return lines.map((l) => `[${hhmm(l.ts)}] ${l.n || '有人'}：${l.t}`).join('\n');
}

/** 给控制台日志用的一句话概括 */
export function describeRequest(r: StoryRequest): string {
  const who = r.quote ? `「${r.quote.slice(0, 12)}…」` : r.targetName ?? '全群';
  const style = r.style ? STYLE_LABEL[r.style] : '不限风格';
  return `${style} · ${who} · ${r.want} 条`;
}
