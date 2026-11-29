/**
 * 编故事：它演一段给你看。
 *
 * 和主动搭话不是一回事 —— 主动搭话是"我想跟你说句话"，故事是"我演一段"。
 * 所以它只由人点，不定时自己开演：两个都挂定时器，就会抢同一分钟。
 *
 * 素材只用画像与事实（结论级），**不碰 L0 原文** —— 拿真实聊天记录改写成故事，
 * 用户会觉得"它在拿我说的话编"，那是恐怖谷，不是惊喜。
 */

export type StoryRequest = {
  /** 关于什么。null = 看着办（就写它自己或你俩） */
  topic: string | null;
  /** 风格词，直接进 prompt */
  style: string | null;
};

const STYLE_WORDS = [
  '可爱',
  '温馨',
  '温暖',
  '搞笑',
  '沙雕',
  '恐怖',
  '悬疑',
  '科幻',
  '奇幻',
  '古风',
  '治愈',
  '伤感',
  '浪漫',
  '童话',
];

/** 命令：`/编故事`、`/编故事 猫` */
const CMD = /^\/编故事\s*([\s\S]*)$/;

/**
 * 自然说法：`给我根据xx写一个xx的故事`、`编个关于猫的故事`、`讲一个恐怖故事`。
 *
 * 收得紧一点：必须同时有"写/编/讲/来"和"故事/小说"，整句不超过 40 字。
 * 松了会把"这个故事真好笑""你别编故事了"当成指令。
 */
const NATURAL =
  /(?:给|帮|替|为)?\s*(?:我)?\s*(?:根据|按照|以|关于)?\s*([^\s，。！？,\.!?]{0,16}?)\s*(?:写|编|讲|来)(?:一个|个|一段|篇|则)?\s*(?:关于|根据|以|按照)?\s*([^\s，。！？,\.!?]{0,16}?)\s*(?:的)?\s*(?:故事|小说)(?:吧|呗|啊|呀|嘛)?\s*[。！!？?~～]*$/;

function clean(s: string): string {
  return s
    .replace(/^[的地得]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 从一句话里认出"要我讲故事"，认不出就是 null */
export function parseStoryRequest(text: string): StoryRequest | null {
  const raw = String(text ?? '').trim();
  if (!raw) return null;

  const cmd = CMD.exec(raw);
  if (cmd) {
    const arg = clean(cmd[1] ?? '');
    return { topic: arg || null, style: pickStyle(arg) };
  }

  if (raw.length > 40) return null;
  const m = NATURAL.exec(raw);
  if (!m) return null;

  // 两段捕获里通常会有一段是空的（"写一个猫的故事" / "根据猫写个故事"），取有内容的那段
  // 两段捕获里通常只有一段是题材（"根据猫写个故事" / "写一个猫的故事"），
  // 另一段可能是风格（"写一个温暖的故事"）—— 风格词不当题材用。
  const cands = [clean(m[2] ?? ''), clean(m[1] ?? '')].filter((x) => x && !STYLE_WORDS.includes(x));
  const topic = cands[0] ?? null;
  return { topic, style: pickStyle(raw) };
}

function pickStyle(text: string): string | null {
  const hit = STYLE_WORDS.find((w) => text.includes(w));
  return hit ?? null;
}

/** 拼这一段 story 的提示词片段（系统侧） */
export function storyRules(opts: { selfName: string; topic: string | null; style: string | null }): string {
  const lines: string[] = [];
  lines.push('【这一轮是编故事】');
  lines.push(`用第一人称写，你就是"${opts.selfName}"。`);
  if (opts.topic) lines.push(`写什么：${opts.topic}`);
  if (opts.style) lines.push(`风格：${opts.style}`);
  lines.push('规矩：');
  lines.push('- 这是个故事，可以有想象、有夸张，但别把它说成真事（别写"上次我真的…"这种）。');
  lines.push('- 不许引用聊天记录里的原句，也不许写"你上次说过"。');
  lines.push('- 150 字以内，两三句到一小段就够。短比长好。');
  lines.push('- 结尾别问"要不要再讲一个"，讲完就停。');
  return lines.join('\n');
}
