import path from 'node:path';
import fs from 'node:fs';
import { log } from '../log.ts';
import { ROOT, type Config } from '../config.ts';
import type { LlmMessage } from './prompt.ts';

export type LlmResult = { text: string; ms: number; usage?: Record<string, number>; /** 正文被 finish_reason=length 截断（可能非空） */ truncated?: boolean };

export class LlmError extends Error {
  /** 正文被 max_tokens 截断（思考把预算吃光了）——这种要加预算重试，原样重试没用 */
  truncated = false;
}

type Endpoint = { baseUrl: string; apiKey: string; model: string };

function endpointOf(cfg: Config, vision: boolean): Endpoint {
  const v = cfg.llm.vision;
  const useVision = vision && Boolean(v.model);
  return {
    baseUrl: (useVision && v.baseUrl) || cfg.llm.baseUrl,
    apiKey: (useVision && v.apiKey) || cfg.llm.apiKey,
    model: (useVision && v.model) || cfg.llm.model,
  };
}

async function postChat(
  cfg: Config,
  ep: Endpoint,
  messages: LlmMessage[],
  opts: { temperature?: number; maxTokens?: number } = {},
): Promise<LlmResult> {
  const started = Date.now();
  const url = `${ep.baseUrl.replace(/\/+$/, '')}/chat/completions`;

  const body: Record<string, unknown> = {
    model: ep.model,
    messages,
    temperature: opts.temperature ?? cfg.llm.temperature,
    top_p: cfg.llm.topP,
    max_tokens: opts.maxTokens ?? cfg.llm.maxTokens,
    stream: false,
    presence_penalty: 0.25,
    frequency_penalty: 0.35,
    ...cfg.llm.extraBody,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(ep.apiKey ? { authorization: `Bearer ${ep.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const raw = await res.text();
    if (!res.ok) {
      throw new LlmError(`HTTP ${res.status}: ${raw.slice(0, 300)}`);
    }
    const json = JSON.parse(raw) as {
      choices?: Array<{ message?: { content?: string; reasoning_content?: string }; finish_reason?: string }>;
      usage?: Record<string, number>;
    };
    const choice = json.choices?.[0];
    // reasoning_content 是模型的内部思考过程，绝不当作回复发出去——
    // 之前 content 为空就 fallback 到 reasoning_content，导致过整段英文推理泄漏到群里
    let text = stripThink(choice?.message?.content ?? '');
    // finish_reason=length：正文可能为空，也可能是半截话。半截话不能当成功——
    // 调用方（retryOnTruncate）要能看见这个标记，才能加预算重试而不是原样发出去。
    const truncated = choice?.finish_reason === 'length';
    if (!text) {
      // deepseek-flash 这类推理模型的思考 token 也算进 max_tokens：
      // 上下文一长思考就写到 200~300 token，260 的预算被吃光，正文就是空的。
      // finish_reason=length 说明是"预算不够"而不是"模型不想说话"，得加预算重试。
      if (truncated) {
        const err = new LlmError(
          `思考把 max_tokens 吃光了（${json.usage?.completion_tokens ?? '?'} token 全是思考）`,
        );
        err.truncated = true;
        throw err;
      }
      throw new LlmError('模型返回空内容（仅有思考过程，无正文）');
    }
    return { text, ms: Date.now() - started, usage: json.usage, truncated };
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw new LlmError('请求超时（60s）');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 带一次重试的调用，失败抛错由上层决定怎么办 */
export async function chat(
  cfg: Config,
  messages: LlmMessage[],
  opts: { temperature?: number; maxTokens?: number; retryOnTruncate?: boolean } = {},
): Promise<LlmResult> {
  const ep = endpointOf(cfg, false);
  const base = opts.maxTokens ?? cfg.llm.maxTokens;
  // 和下面失败重试用同一套翻倍公式；上限 2000 是为了让故事的 1600 预算也能真正翻上去
  const bigger = Math.min(Math.max(base * 2, base + 400), 2000);
  let res: LlmResult;
  try {
    res = await postChat(cfg, ep, messages, opts);
  } catch (err) {
    // 预算被思考吃光 → 原样重试必然再失败一次，直接把预算翻倍
    const trunc = err instanceof LlmError && err.truncated;
    log.warn(
      trunc
        ? `模型调用失败，重试一次（预算 ${base} → ${bigger}）：${(err as Error).message}`
        : `模型调用失败，重试一次：${(err as Error).message}`,
    );
    await new Promise((r) => setTimeout(r, 1200));
    return await postChat(cfg, ep, messages, trunc ? { ...opts, maxTokens: bigger } : opts);
  }
  // 正文非空但被截断（半截话）：只在调用方明确要求时重试；分类/记忆等小预算调用保持原样
  if (res.truncated && opts.retryOnTruncate) {
    log.warn(
      `模型输出被截断（正文 ${res.text.length} 字，finish_reason=length），加预算重试（${base} → ${bigger}）`,
    );
    await new Promise((r) => setTimeout(r, 1200));
    try {
      return await postChat(cfg, ep, messages, { ...opts, maxTokens: bigger });
    } catch (err) {
      // 加大预算仍失败：宁可发已经拿到的半截，也别让这一轮彻底哑火
      log.warn(`截断重试失败，改用原输出：${(err as Error).message}`);
      return res;
    }
  }
  return res;
}

/**
 * 看图。失败直接抛错，由上层决定"当看不见"——
 * 绝不能让文本模型接着答，否则它会编图里有什么。
 */
/** 推理型视觉模型会先吐  thinking…<｜end▁of▁thinking｜>，别把它当正文发出去 */
export function stripThink(text: string): string {
  return text
    .replace(/<think[\s>][\s\S]*?<\/think>/gi, '')
    .replace(/^\s*<\/think>/i, '')
    .replace(/<\/think>/gi, '')
    .trim();
}

export async function visionChat(
  cfg: Config,
  messages: LlmMessage[],
  opts: { temperature?: number; maxTokens?: number } = {},
): Promise<LlmResult> {
  const ep = endpointOf(cfg, true);
  // 不少视觉模型只接受 temperature <= 1（智谱 glm-4v 直接 400），这里统一压住
  const temperature = Math.min(opts.temperature ?? cfg.llm.temperature, 0.95);
  const res = await postChat(cfg, ep, messages, { ...opts, temperature });
  return { ...res, text: stripThink(res.text) };
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function sniffMime(buf: Buffer): string {
  const h = buf[0];
  if (h === 0xff) return 'image/jpeg';
  if (h === 0x89) return 'image/png';
  if (h === 0x47) return 'image/gif';
  if (h === 0x52) return 'image/webp';
  if (h === 0x42) return 'image/bmp';
  return 'image/jpeg';
}

function toDataUrl(buf: Buffer): string {
  return `data:${sniffMime(buf)};base64,${buf.toString('base64')}`;
}

type SharpLike = {
  (input: Buffer, opts?: Record<string, unknown>): {
    metadata(): Promise<{ format?: string; width?: number; height?: number }>;
    resize(o: Record<string, unknown>): any;
    jpeg(o?: Record<string, unknown>): any;
    toBuffer(o?: Record<string, unknown>): Promise<Buffer>;
  };
};
let sharpP: Promise<SharpLike | null> | null = null;

async function getSharp(): Promise<SharpLike | null> {
  sharpP ??= import('sharp')
    .then((m) => ((m as { default?: SharpLike }).default ?? (m as unknown as SharpLike)))
    .catch(() => null);
  return sharpP;
}

/**
 * 视觉 API 的脾气：GIF / WEBP 多半直接 400，几 MB 的图也容易被拒。
 * 统一转成「最长边 1024 的 JPEG」，顺便瘦身。
 */
export async function prepForVision(buf: Buffer): Promise<Buffer> {
  const sharp = await getSharp();
  if (!sharp) return buf;
  try {
    const img = sharp(buf, { animated: false });
    const meta = await img.metadata().catch(() => ({}) as { format?: string });
    const fmt = (meta.format ?? '').toLowerCase();
    const out = await sharp(buf, { animated: false })
      .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toBuffer()
      .catch(() => null);
    if (!out || !out.length) return buf;
    if (out.length > 1.6 * 1024 * 1024) {
      const smaller = await sharp(buf, { animated: false })
        .resize({ width: 800, height: 800, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 68 })
        .toBuffer()
        .catch(() => null);
      if (smaller?.length) return smaller;
    }
    if (fmt === 'gif' || fmt === 'webp') log.info(`动图/WebP 转成静态 JPEG（${(buf.length / 1024) | 0}K → ${(out.length / 1024) | 0}K）`);
    return out;
  } catch {
    return buf;
  }
}

export type ImageDims = { w: number; h: number; format: string };
export type ImageLoad = {
  dataUrl: string | null;
  reason: string;
  from: string;
  /** 原始字节：要存成表情包时得留着 */
  bytes: Buffer | null;
  dims: ImageDims | null;
};

/** 只读文件头，判断这是什么图、多大。表情包通常很小（≤400px），照片不会 */
export function sniffImage(buf: Buffer): ImageDims | null {
  try {
    if (buf.length > 24 && buf.toString('ascii', 1, 4) === 'PNG') {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), format: 'png' };
    }
    if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') {
      return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8), format: 'gif' };
    }
    if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const kind = buf.toString('ascii', 12, 16);
      if (kind === 'VP8X') return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3), format: 'webp' };
      if (kind === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff, format: 'webp' };
      if (kind === 'VP8L') {
        const bits = buf.readUInt32LE(21);
        return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1, format: 'webp' };
      }
    }
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) {
          i += 1;
          continue;
        }
        const marker = buf[i + 1]!;
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5), format: 'jpeg' };
        }
        i += 2 + len;
      }
    }
  } catch {
    /* 坏文件就当不知道 */
  }
  return null;
}

/**
 * 把 NapCat 给的图变成 data URL。
 * QQ 的图有两个来源：一条 https URL（有时要 UA 才给），或者一个本地文件（file:// 或缓存里的文件名）。
 * 拿不到就返回原因，不要静默 —— 不然"看不到图"永远查不出来。
 */
export async function loadImage(
  source: { url?: string; file?: string },
  maxBytes = 6 * 1024 * 1024,
): Promise<ImageLoad> {
  const tries: string[] = [];
  if (source.url) tries.push(source.url);
  if (source.file && source.file !== source.url) tries.push(source.file);
  if (!tries.length) return { dataUrl: null, reason: '消息里没给图片地址', from: '', bytes: null, dims: null };

  const reasons: string[] = [];
  for (const raw of tries) {
    const target = raw.trim();
    let buf: Buffer | null = null;
    let from = '';

    if (/^base64:\/\//i.test(target)) {
      buf = Buffer.from(target.slice(9), 'base64');
      from = 'base64';
    } else if (/^https?:\/\//i.test(target)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const res = await fetch(target, {
          signal: controller.signal,
          redirect: 'follow',
          headers: { 'user-agent': UA, accept: 'image/*,*/*;q=0.8' },
        });
        if (!res.ok) reasons.push(`HTTP ${res.status}`);
        else buf = Buffer.from(await res.arrayBuffer());
        from = 'http';
      } catch (err) {
        const e = err as Error;
        reasons.push(e.name === 'AbortError' ? '下载超时' : e.message);
      } finally {
        clearTimeout(timer);
      }
    } else {
      // file:///C:/... 或 C:\... 或 NapCat 缓存里的裸文件名
      let local = target.replace(/^file:\/\//i, '').replace(/^file:/i, '');
      try {
        local = decodeURIComponent(local);
      } catch {
        /* 保留原样 */
      }
      if (/^\/[a-zA-Z]:/.test(local)) local = local.slice(1); // file:///C:/x → C:/x
      const candidates = [
        local,
        path.join(ROOT, 'napcat', 'data', 'images', path.basename(local)),
        path.join(ROOT, 'napcat', 'data', 'image', path.basename(local)),
      ];
      for (const c of candidates) {
        try {
          if (fs.existsSync(c) && fs.statSync(c).isFile()) {
            buf = fs.readFileSync(c);
            from = 'file';
            break;
          }
        } catch {
          /* 试下一个 */
        }
      }
      if (!buf) reasons.push('本地文件找不到');
    }

    if (buf && buf.length) {
      if (buf.length > maxBytes) {
        reasons.push(`图太大（${(buf.length / 1024 / 1024).toFixed(1)}MB）`);
        continue;
      }
      const dims = sniffImage(buf);
      const prepped = await prepForVision(buf);
      return { dataUrl: toDataUrl(prepped), reason: 'ok', from, bytes: buf, dims };
    }
    if (buf && !buf.length) reasons.push('空文件');
  }
  return { dataUrl: null, reason: reasons.join('；') || '拿不到图', from: '', bytes: null, dims: null };
}

/** 老接口：只要 data URL */
export async function imageToDataUrl(src: string, maxBytes = 6 * 1024 * 1024): Promise<string | null> {
  return (await loadImage({ url: src }, maxBytes)).dataUrl;
}

/** 从模型回复里抠 JSON（容忍 ```json 包裹） */
export function extractJson<T>(text: string): T | null {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}
