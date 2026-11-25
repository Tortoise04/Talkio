import type { Config } from '../config.ts';

export function rand(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

export function randInt(min: number, max: number): number {
  return Math.floor(rand(min, max + 1));
}

export function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]!;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

/** 去掉模型带出来的排版痕迹，变成"人在手机上打字"的样子 */
export function cleanText(input: string, cfg: Config): string {
  let s = input.trim();

  // 包住整句的引号
  s = s.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, '').trim();

  // Markdown / 列表 / 标题
  s = s.replace(/```[\s\S]*?```/g, '');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/__([^_]+)__/g, '$1');
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/^#{1,6}\s*/gm, '');
  s = s.replace(/^\s*(?:[-*+•]|\d+[.、)])\s+/gm, '');
  s = s.replace(/^\s*>\s?/gm, '');

  // 旁白式括号
  s = s.replace(/^\s*[（(][^）)]{0,12}[）)]\s*/g, '');
  s = s.replace(/[（(]\s*(?:停顿|思考|笑|沉默|认真脸|挠头|耸肩|叹气|doge)\s*[）)]/gi, '');

  // 多行压成一句，但保留"换行=换条"的意图（交给 splitBubbles 处理）
  s = s.replace(/\r/g, '');
  s = s.replace(/\n{2,}/g, '\n');
  s = s.replace(/[ \t]+/g, ' ');

  // 中文标点前后的空格
  s = s.replace(/\s+([，。！？、；：）】」』…])/g, '$1');
  s = s.replace(/([（【「『])\s+/g, '$1');
  s = s.replace(/([，。！？、；：])\1+/g, '$1');

  // 句末句号：聊天里更像人不打
  if (cfg.behavior.style.dropTrailingPeriod) {
    s = s.replace(/。\s*$/g, '');
    s = s.replace(/([!！?？~～])。+$/g, '$1');
  }

  // 冒号后面的换行列表残留
  s = s.replace(/\s*：\s*$/g, '');

  return s.trim();
}

/** 把一段话切成"气泡"，模拟人分几条发。maxBubbles 传了就临时放宽/收紧，不改配置 */
export function splitBubbles(text: string, cfg: Config, maxBubbles?: number): string[] {
  const max = Math.max(1, Math.floor(maxBubbles ?? cfg.behavior.humanize.maxBubbles));
  const soft = cfg.behavior.style.softBubbleChars;

  let pieces = text
    .split(/\|\|\||\|\s*\|/)
    .flatMap((p) => p.split('\n'))
    .map((p) => p.trim())
    .filter(Boolean);

  if (!pieces.length) return [];

  // 太长的再按句切
  const out: string[] = [];
  for (const piece of pieces) {
    if (piece.length <= soft * 1.8) {
      out.push(piece);
      continue;
    }
    const sentences = piece.match(/[^。！？!?…~～]+[。！？!?…~～]*/g) ?? [piece];
    let buf = '';
    for (const s of sentences) {
      if (buf && buf.length + s.length > soft * 1.4) {
        out.push(buf.trim());
        buf = s;
      } else {
        buf += s;
      }
    }
    if (buf.trim()) out.push(buf.trim());
  }

  // 超过上限就合并到最后一 bubble
  if (out.length > max) {
    const head = out.slice(0, max - 1);
    const tail = out.slice(max - 1).join('，');
    return [...head, tail];
  }
  return out;
}

/** "想一半先发出去"：把一条切成两段，中间停一下 */
export function thinkSplit(bubble: string, chance: number): string[] {
  if (bubble.length < 12 || Math.random() > chance) return [bubble];
  const candidates: number[] = [];
  for (let i = 6; i < bubble.length - 2; i++) {
    if (/[，,、]/.test(bubble[i]!) && i > bubble.length * 0.35) candidates.push(i);
  }
  const cut = candidates.length
    ? pick(candidates)
    : Math.floor(rand(bubble.length * 0.55, bubble.length * 0.8));
  const a = bubble.slice(0, cut).replace(/[，,、]$/, '').trim();
  const b = bubble.slice(cut).replace(/^[，,、]/, '').trim();
  if (!a || !b) return [bubble];
  return [a, b];
}

const TAILS = ['啊', '吧', '了', '嘛', '咯', '欸', '哈哈'];

/** 偶尔语气更口语一点，别每次都规规矩矩 */
export function casualize(bubble: string): string {
  if (Math.random() > 0.12) return bubble;
  // 句末已经是语气词或标点就别再追加，否则会出"欸了""呀了"这种病句
  // （"欸"口旁和"诶"讠旁是两个字，守卫两个都要认）
  if (/[啊吧了嘛咯诶欸呀哦呜呐哈！？~～.…]$|(嘿嘿|哈哈|呵呵|呜呜)$/.test(bubble)) return bubble;
  if (bubble.length < 4 || bubble.length > 30) return bubble;
  if (Math.random() > 0.5) return `${bubble}${pick(TAILS)}`;
  return bubble.replace(/^我/, '我').replace(/不是$/, '不是吧');
}

/** 打字耗时：按字数、深夜变慢，带一点随机抖动 */
export function typingDelay(chars: number, cfg: Config, isNight: boolean): number {
  const h = cfg.behavior.humanize;
  const perChar = rand(h.typingPerChar[0], h.typingPerChar[1]);
  let ms = chars * perChar;
  ms = Math.min(h.typingMax, Math.max(h.typingMin, ms));
  if (isNight) ms *= h.nightSlowdown;
  return Math.round(ms * rand(0.85, 1.2));
}

export function readDelay(cfg: Config): number {
  const [a, b] = cfg.behavior.humanize.readDelay;
  return Math.round(rand(a, b));
}

export function gapDelay(cfg: Config): number {
  const [a, b] = cfg.behavior.humanize.betweenBubbles;
  return Math.round(rand(a, b));
}

/** 字符二元组相似度，用来防复读 */
export function similarity(a: string, b: string): number {
  const grams = (s: string) => {
    const clean = s.replace(/[\s\p{P}]/gu, '');
    const out = new Set<string>();
    for (let i = 0; i < clean.length - 1; i++) out.add(clean.slice(i, i + 2));
    return out;
  };
  const A = grams(a);
  const B = grams(b);
  if (!A.size || !B.size) return a === b ? 1 : 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

export function tooSimilar(text: string, recent: string[], threshold = 0.62): boolean {
  return recent.some((r) => similarity(text, r) >= threshold);
}

export function hitBanned(text: string, banned: string[]): string | null {
  for (const b of banned) {
    if (b && text.includes(b)) return b;
  }
  return null;
}

export function nowIsNight(cfg: Config, d = new Date()): boolean {
  const toMin = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };
  const cur = d.getHours() * 60 + d.getMinutes();
  const start = toMin(cfg.behavior.presence.sleepStart);
  const end = toMin(cfg.behavior.presence.sleepEnd);
  return start <= end ? cur >= start && cur < end : cur >= start || cur < end;
}
