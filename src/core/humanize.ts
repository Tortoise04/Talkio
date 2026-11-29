/**
 * 人话层：把模型吐出来的一整段切成"几条气泡"，再决定节奏。
 *
 * 三块：切气泡（`splitBubbles`）、改口吻（`casualize`）、改节奏（`thinkSplit` 与几个 delay）。
 * 随机源全部可注入 —— 否则"偶尔"这两个字没法测。
 */

import type { Config } from '../infra/config.ts';

/**
 * 切气泡：先按 `|||` 和换行切，太长的按句切，超上限合并到最后一 bubble。
 * 与 Dyu `src/agent/humanize.ts:62-101` 一致。
 */
/**
 * 去掉模型带出来的排版痕迹，变成"人在手机上打字"的样子。
 *
 * 从 Dyu `src/agent/humanize.ts:cleanText` 原样搬。不搬的后果很具体：
 * 模型偶尔吐 `**笑死**`、`## 想法`、`（停顿）`、句末句号，这些在 QQ 里一眼假。
 * 换行**保留**（单 \n 不动）—— 它是 splitBubbles 的"换条"信号，不能在这里吃掉。
 */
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

export function splitBubbles(text: string, cfg: Config, maxBubbles?: number): string[] {
  const max = Math.max(1, Math.floor(maxBubbles ?? cfg.behavior.humanize.maxBubbles));
  const soft = cfg.behavior.style.softBubbleChars;

  const pieces = text
    .split(/\|\|\||\|\s*\|/)
    .flatMap((p) => p.split('\n'))
    // 模型有时写成 |||| 或 ｜｜，切完会留下孤零零一根竖线，别让它进气泡
    .map((p) => p.replace(/^[|｜\s]+|[|｜\s]+$/g, '').trim())
    .filter(Boolean);

  if (!pieces.length) return [];

  const out: string[] = [];
  for (const piece of pieces) {
    if (piece.length <= soft * 1.8) {
      out.push(piece);
      continue;
    }
    // 太长的按句切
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

  if (out.length > max) {
    const head = out.slice(0, max - 1);
    const tail = out.slice(max - 1).join('，');
    return [...head, tail];
  }
  return out;
}

/** 区间随机 */
export function rand(min: number, max: number, rng: () => number = Math.random): number {
  return min + rng() * (max - min);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

const TAILS = ['啊', '吧', '了', '嘛', '咯', '欸', '哈哈'];

/**
 * 偶尔让句尾松一点，别每次都规规矩矩。
 *
 * **默认 0 = 关**：补语气词是"人设的口味"，不是通用拟人。
 * 冷淡、简短、带书卷气的人设一加就变样；要多口语由用户在 config 里开。
 * 与 Dyu `humanize.ts:122-131` 同一条规则，只是概率改成传参。
 */
export function casualize(bubble: string, chance: number, rng: () => number = Math.random): string {
  if (chance <= 0 || rng() > chance) return bubble;
  // 句尾已经有语气词或标点就别再添，否则出"欸了""呀了"这种病句
  if (/[啊吧了嘛咯诶欸呀哦呜呐哈！？~～.…]$|(嘿嘿|哈哈|呵呵|呜呜)$/.test(bubble)) return bubble;
  if (bubble.length < 4 || bubble.length > 30) return bubble;
  if (rng() > 0.5) return `${bubble}${TAILS[Math.floor(rng() * TAILS.length)]!}`;
  return bubble;
}

/**
 * "想一半先发出去"：把一条切成两段，中间停一下。
 * 切点优先找逗号，且必须在句子 35% 之后 —— 一开口就断像结巴。
 */
export function thinkSplit(bubble: string, chance: number, rng: () => number = Math.random): string[] {
  if (bubble.length < 12 || chance <= 0 || rng() > chance) return [bubble];
  const candidates: number[] = [];
  for (let i = 6; i < bubble.length - 2; i++) {
    if (/[，,、]/.test(bubble[i]!) && i > bubble.length * 0.35) candidates.push(i);
  }
  const cut = candidates.length
    ? candidates[Math.floor(rng() * candidates.length)]!
    : Math.floor(rand(bubble.length * 0.55, bubble.length * 0.8, rng));
  const a = bubble.slice(0, cut).replace(/[，,、]$/, '').trim();
  const b = bubble.slice(cut).replace(/^[，,、]/, '').trim();
  if (!a || !b) return [bubble];
  return [a, b];
}

/** 看到消息到"开始打字"之间停多久 */
export function readDelay(cfg: Config, rng: () => number = Math.random): number {
  const [a, b] = cfg.behavior.humanize.readDelay;
  return Math.round(rand(a, b, rng));
}

/** 这条打完要多久：按字数算，深夜变慢，再抖一点 */
export function typingDelay(chars: number, cfg: Config, isNight: boolean, rng: () => number = Math.random): number {
  const h = cfg.behavior.humanize;
  const perChar = rand(h.typingPerChar[0], h.typingPerChar[1], rng);
  let ms = chars * perChar;
  ms = Math.min(h.typingMax, Math.max(h.typingMin, ms));
  if (isNight) ms *= h.nightSlowdown;
  return Math.round(ms * rand(0.85, 1.2, rng));
}

/** 两条气泡之间再空一下 —— 打字快的人中间也会看一眼 */
export function gapDelay(cfg: Config, rng: () => number = Math.random): number {
  const [a, b] = cfg.behavior.humanize.betweenBubbles;
  return Math.round(rand(a, b, rng));
}
