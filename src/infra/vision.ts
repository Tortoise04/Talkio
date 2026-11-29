/**
 * 看图。
 *
 * 分两步，不是"让聊天模型顺便看"：
 *   1. 视觉模型把图讲清楚（`describeImages`）—— 只说图里有什么，不聊天
 *   2. 聊天模型拿着这段描述去回话（描述由 core 塞进 system）
 *
 * 为什么要分开：聊天模型在看图这件事上会偷懒（只看个大概就开始接话），
 * 而且不少文字模型压根没有视觉能力 —— 我们的主模型 deepseek-flash 就是。
 * 分开之后，换视觉模型不用动 prompt，换聊天模型也不影响看图。
 *
 * 这里是 infra：要 sharp、要 fetch、要读文件，core 一律不许碰（见 tools/check-layers.mjs）。
 */

import path from 'node:path';
import fs from 'node:fs';
import { log } from './log.ts';
import { ROOT, type Config } from './config.ts';
import type { MediaRef } from '../core/types.ts';
import type { LlmMessage } from '../core/prompt/types.ts';
import type { VisionPort, VisionRead } from '../core/ports.ts';
import { rememberImage } from './pending.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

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

// ── sharp 按需加载：没装也能跑，只是不缩图 ──

type SharpChain = {
  metadata(): Promise<{ format?: string; width?: number; height?: number }>;
  resize(o: Record<string, unknown>): SharpChain;
  jpeg(o?: Record<string, unknown>): SharpChain;
  toBuffer(o?: Record<string, unknown>): Promise<Buffer>;
};
type SharpLike = (input: Buffer, opts?: Record<string, unknown>) => SharpChain;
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
    const meta = await sharp(buf, { animated: false }).metadata().catch(() => ({}) as { format?: string });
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
    if (fmt === 'gif' || fmt === 'webp') {
      log.info(`动图/WebP 转成静态 JPEG（${(buf.length / 1024) | 0}K → ${(out.length / 1024) | 0}K）`);
    }
    return out;
  } catch {
    return buf;
  }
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
      // file:///C:/… 或 C:\… 或 NapCat 缓存里的裸文件名
      let local = target.replace(/^file:\/\//i, '').replace(/^file:/i, '');
      try {
        local = decodeURIComponent(local);
      } catch {
        /* 保留原样 */
      }
      if (/^\/[a-zA-Z]:/.test(local)) local = local.slice(1);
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

// ── 视觉模型 ──

function visionEndpoint(cfg: Config): { baseUrl: string; apiKey: string; model: string } | null {
  const v = cfg.llm.vision;
  if (!v?.model) return null;
  return { baseUrl: v.baseUrl || cfg.llm.baseUrl, apiKey: v.apiKey || cfg.llm.apiKey, model: v.model };
}

/** 直接调视觉模型。core 不认它 —— 只用下面的 VisionPort */
export async function visionChat(
  cfg: Config,
  messages: LlmMessage[],
  opts: { temperature?: number; maxTokens?: number } = {},
): Promise<string> {
  const ep = visionEndpoint(cfg);
  if (!ep) throw new Error('没配视觉模型（llm.vision.model 为空）');
  const url = `${ep.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(ep.apiKey ? { authorization: `Bearer ${ep.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: ep.model,
        messages,
        // 不少视觉模型只接受 temperature <= 1（智谱 glm-4v 直接 400），统一压住
        temperature: Math.min(opts.temperature ?? 0.2, 0.95),
        max_tokens: opts.maxTokens ?? 220,
        stream: false,
      }),
      signal: controller.signal,
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 200)}`);
    const json = JSON.parse(raw) as { choices?: Array<{ message?: { content?: string; reasoning_content?: string } }> };
    const choice = json.choices?.[0]?.message;
    // reasoning_content 是内部思考，绝不能当描述用
    const text = (choice?.content ?? '').replace(/<think[\s>][\s\S]*?<\/think>/gi, '').trim();
    return text || (choice?.reasoning_content ?? '').trim();
  } finally {
    clearTimeout(timer);
  }
}

const DESCRIBE_SYSTEM =
  '你在帮人读图。用 1-3 句中文说清楚图里具体是什么：什么东西/什么角色或人物（认得出就说名字）、在做什么、有没有文字写了什么、什么氛围。只描述，不评价，不聊天，不要客套。';

/**
 * 让视觉模型先把图讲清楚。
 * 失败一律返回 null 并记日志 —— 调用方会退化成"这张图没加载出来"，不能猜。
 */
export async function describeImages(cfg: Config, dataUrls: string[]): Promise<string | null> {
  if (!dataUrls.length) return null;
  try {
    const text = await visionChat(cfg, [
      { role: 'system', content: DESCRIBE_SYSTEM },
      {
        role: 'user',
        content: [
          { type: 'text', text: dataUrls.length > 1 ? '这几张图里都是什么' : '这张图里是什么' },
          ...dataUrls.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
        ],
      },
    ]);
    const flat = text.replace(/\s*\n+\s*/g, ' ').trim();
    if (!flat) return null;
    log.info(`看图：${flat.slice(0, 60)}${flat.length > 60 ? '…' : ''}`);
    return flat;
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    log.warn(`看图失败，当看不见处理：${e.message}${e.cause ? `（${e.cause.code ?? e.cause.message}）` : ''}`);
    return null;
  }
}

/** 表情包和照片在 QQ 协议里长得一样，只能靠特征猜 */
function isStickerish(it: { src: MediaRef; r: ImageLoad }, saidText: boolean): boolean {
  if (it.src.isSticker || it.r.dims?.format === 'gif') return true;
  if (saidText) return false;
  const d = it.r.dims;
  const bytes = it.r.bytes?.length ?? 0;
  if (!d) return false;
  const maxSide = Math.max(d.w, d.h);
  const ratio = d.w / d.h;
  const kb = bytes / 1024;
  const stickerish = kb > 0 && kb <= 200 && ratio >= 0.72 && ratio <= 1.4 && maxSide <= 1400;
  return stickerish || maxSide <= 400;
}

/**
 * core 看到的那个口子。
 *
 * `getImage` 用于 NapCat 只给一串缓存文件名的情况 —— 由 index.ts 从适配器接进来，
 * 这样 vision 本身不认识协议端。
 */
export function createVision(
  cfg: Config,
  deps: { getImage?: (file: string) => Promise<string | null> } = {},
): VisionPort {
  return {
    get enabled() {
      return Boolean(visionEndpoint(cfg));
    },
    /**
     * 只把图留下，不描述。
     * 配不配视觉模型都要做：主人说「把这个存成表情」时，靠的就是这一张。
     */
    async capture(refs: MediaRef[], key: string): Promise<void> {
      const usable = refs.filter((r) => r.url || r.file).slice(-3);
      if (!usable.length) return;
      let newest: { bytes?: Buffer; format?: string } | null = null;
      let stickerish = false;
      for (const ref of usable) {
        const loaded = await loadImage({ url: ref.url, file: ref.file }).catch(() => null);
        if (!loaded?.bytes) continue;
        newest = { bytes: loaded.bytes, format: loaded.dims?.format };
        stickerish = isStickerish({ src: ref, r: loaded }, false);
      }
      if (!newest?.bytes) return;
      const fmt = newest.format ?? '';
      rememberImage(key, {
        buf: newest.bytes,
        ext: fmt === 'jpeg' || !fmt ? 'jpg' : fmt,
        kind: stickerish ? 'sticker' : 'photo',
      });
    },

    async describe(refs: MediaRef[], opts: { saidText: boolean; key?: string }): Promise<VisionRead> {
      const count = refs.length;
      if (!count) return { count: 0, stickers: 0, photos: 0, caption: null };
      const loaded: Array<{ src: MediaRef; r: ImageLoad }> = [];
      for (const src of refs.slice(0, 6)) {
        let r = await loadImage(src);
        // NapCat 有时只给一串 cache 文件名，得让它把图落到本地
        if (!r.dataUrl && src.file && deps.getImage) {
          const p = await deps.getImage(src.file).catch(() => null);
          if (p) r = await loadImage({ file: p });
        }
        if (!r.dataUrl) log.warn(`图片拿不到：${JSON.stringify(src)} → ${r.reason}`);
        loaded.push({ src, r });
      }

      const stickers = loaded.filter((it) => isStickerish(it, opts.saidText)).length;
      const photos = loaded.length - stickers;
      if (!photos) {
        if (stickers) log.think(`${stickers} 个表情包（不解说）`);
        return { count, stickers, photos: 0, caption: null };
      }
      if (!visionEndpoint(cfg)) return { count, stickers, photos, caption: null };

      const urls = loaded
        .filter((it) => !isStickerish(it, opts.saidText))
        .map((it) => it.r.dataUrl)
        .filter((u): u is string => Boolean(u));
      if (!urls.length) {
        const why = loaded.map((it) => it.r.reason).join('；');
        log.warn(`图片拿不到（${why}），按"看不到图"处理`);
        return { count, stickers, photos, caption: null };
      }
      return { count, stickers, photos, caption: await describeImages(cfg, urls) };
    },
  };
}

const EMOTION_WORDS = ['开心', '馋', '累', '委屈', '无语', '生气', '怕', '期待', '惊讶'];

/**
 * 给一张表情包定情绪。模型没给标签时用它，之后 `[表情:情绪]` 才挑得中。
 * 认不出就返回 null —— 不允许瞎标，标错了以后每次发图都是错的。
 */
export async function tagSticker(cfg: Config, filePath: string): Promise<string | null> {
  if (!visionEndpoint(cfg)) return null;
  try {
    const loaded = await loadImage({ file: filePath });
    if (!loaded.dataUrl) return null;
    const text = await visionChat(
      cfg,
      [
        {
          role: 'system',
          content: `你看这张表情包，从这些情绪里选最合适的一个，只回这个词：${EMOTION_WORDS.join('、')}。都不像就回"其他"。`,
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: '这张表情包是什么情绪' },
            { type: 'image_url', image_url: { url: loaded.dataUrl } },
          ],
        },
      ],
      // 20 不能更小：模型先吐一点思考或引号就把额度吃光，回来是空串
      { temperature: 0.2, maxTokens: 20 },
    );
    // 顺手剥掉句号引号，否则「开心。」对不上那九个词
    const t = text.trim().replace(/[。！!，,、"「」\s]/g, '');
    return EMOTION_WORDS.includes(t) ? t : null;
  } catch (err) {
    log.warn(`视觉打标失败：${(err as Error).message}`);
    return null;
  }
}
