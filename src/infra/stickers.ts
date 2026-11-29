/**
 * 表情库（从 Dyu `src/agent/stickers.ts` 搬）。
 *
 * 放 infra 是因为它要读文件夹；挑选逻辑本身没什么状态，但缓存和"上一张发过什么"
 * 得跟着进程走，所以还是个模块级单例。
 *
 * 与旧版的差别：**这里不再产出 `MessageSegment`**。`stickerSegment` 那一步属于适配器，
 * 这里只给出文件夹里的文件名，出站交给 `adapter/onebot/outbound.ts` 翻译。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, type Config } from './config.ts';
import { log } from './log.ts';
import type { StickerSink } from '../core/ports.ts';
import { getPending } from './pending.ts';

export type Sticker = { file: string; pack: string; tags: string[]; emotions?: string[]; desc?: string; weak?: boolean };

type Cache = { dir: string; at: number; items: Sticker[] };
let cache: Cache | null = null;
let lastSent: string | null = null;

export function stickerDir(cfg: Config): string {
  const d = cfg.behavior.stickers.dir || 'data/stickers';
  return path.isAbsolute(d) ? d : path.join(ROOT, d);
}

/** 表情文件的绝对路径（出站要用） */
export function stickerPath(cfg: Config, file: string): string {
  return path.join(stickerDir(cfg), file);
}

/** 读 index.json；没有就扫文件夹，用文件名当标签 */
export function listStickers(cfg: Config): Sticker[] {
  const dir = stickerDir(cfg);
  if (cache && cache.dir === dir && Date.now() - cache.at < 15_000) return cache.items;

  const items: Sticker[] = [];
  const manifest = path.join(dir, 'index.json');
  try {
    const raw = JSON.parse(fs.readFileSync(manifest, 'utf8')) as Sticker[];
    for (const it of raw) {
      if (it?.file && fs.existsSync(path.join(dir, it.file))) {
        const emotions = Array.isArray(it.emotions) ? it.emotions.filter((e) => typeof e === 'string') : undefined;
        items.push({
          file: it.file,
          pack: String(it.pack ?? 'local'),
          tags: Array.isArray(it.tags) ? it.tags : [],
          ...(emotions?.length ? { emotions } : {}),
          ...(it.desc ? { desc: String(it.desc) } : {}),
          ...(it.weak ? { weak: true } : {}),
        });
      }
    }
  } catch {
    /* 没 manifest，扫目录 */
  }

  if (!items.length) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/\.(jpe?g|png|gif|webp)$/i.test(name)) continue;
        const tags = name
          .replace(/\.[^.]+$/, '')
          .split(/[\s_\-—]+/)
          .filter((t) => t.length >= 2)
          .slice(0, 6);
        items.push({ file: name, pack: 'local', tags });
      }
    } catch {
      /* 文件夹都不存在 */
    }
  }

  cache = { dir, at: Date.now(), items };
  return items;
}

/** 情绪 → 文件名里的关键词。模型只会说「馋」「累」这种词，得翻译成图里能匹配的字 */
const EMOTIONS: Record<string, string[]> = {
  开心: ['开心', '笑', '喜欢', '亲', '抱', '可爱', '高兴', '爱', '棒', '妙', '好耶'],
  馋: ['吃', '饭', '奶茶', '饿', '馋', '汉堡', '橘子', '一碗饭', '夹一筷子'],
  累: ['困', '睡', '累', '躺', '不想动', '晚安', '发呆'],
  委屈: ['委屈', '哭', '难过', '眼泪', '哄', '心好累', '可怜'],
  无语: ['无语', '呵呵', '智障', '打脸', '服', '沉默', '不解', '智慧的眼神'],
  生气: ['气', '哼', '不喜欢', '撤回去', '欺负', '必须爱我'],
  怕: ['怕', '吓', '好黑', '可怕'],
  期待: ['等', '冲', '回应', '想做', '拜托', '要亲亲'],
  惊讶: ['吃惊', '惊', '诶', '什么'],
  打招呼: ['招手', '你好', '嗨', '举手', '递', '给你'],
};

function targetEmotions(tag: string): string[] {
  const t = tag.trim();
  if (!t) return [];
  if (EMOTIONS[t]) return [t];
  const out = new Set<string>();
  for (const [k, words] of Object.entries(EMOTIONS)) {
    if (words.some((w) => (w.length >= 2 ? t.includes(w) : t === w))) out.add(k);
  }
  return [...out];
}

/** 库里现在有哪些情绪可用（给模型看，免得它瞎编标签） */
export function availableTags(cfg: Config): string[] {
  const all = listStickers(cfg);
  const count = new Map<string, number>();
  // weak 的图（模型只看出"睁眼张嘴"）不算数，免得报给模型一个其实挑不出几张的情绪
  for (const s of all) for (const e of s.emotions ?? []) if (!s.weak) count.set(e, (count.get(e) ?? 0) + 1);
  if (!count.size) {
    // 还没打过标：退回老办法，看文件名里有没有情绪关键词
    const hay = all.map((s) => `${s.file} ${s.tags.join(' ')}`).join(' ');
    for (const k of Object.keys(EMOTIONS)) if (EMOTIONS[k]!.some((w) => hay.includes(w))) count.set(k, 1);
  }
  const saved = all
    .filter((s) => s.pack === 'inbox')
    .flatMap((s) => s.tags)
    .filter((t) => t && t !== '主人给的');
  // 只有一两张的情绪不报给模型 —— 说了它也挑不出几张，反而容易撞图
  const ranked = [...count.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k);
  return [...new Set([...saved, ...ranked])].slice(0, 12);
}

/** 按关键词挑一张；挑不到就随便挑一张；不想重复上一张 */
export function pickSticker(cfg: Config, tag?: string, prefer?: Sticker | null): Sticker | null {
  const all = listStickers(cfg);
  if (!all.length) return null;
  const pool = all.length > 1 ? all.filter((s) => s.file !== lastSent) : all;

  if (tag) {
    const key = tag.trim().toLowerCase();
    const targets = targetEmotions(tag).map((k) => k.toLowerCase());
    const byEmotion = targets.length
      ? all.filter((s) => s.emotions?.some((e) => targets.includes(e.toLowerCase())))
      : [];
    const words = (EMOTIONS[key] ?? [key]).map((w) => w.toLowerCase());
    const byText = all.filter((s) => {
      const hay = `${s.file} ${s.tags.join(' ')}`.toLowerCase();
      return words.some((w) => hay.includes(w));
    });
    const strong = byEmotion.filter((s) => !s.weak);
    const matched = strong.length ? strong : byEmotion.length ? byEmotion : byText;
    // 明确要某种情绪时，同一张可以再发（别因为"刚发过"就换成不相干的）
    const hit = matched.filter((s) => s.file !== lastSent);
    const use = hit.length ? hit : matched;
    if (use.length) {
      const s = use[Math.floor(Math.random() * use.length)]!;
      lastSent = s.file;
      return s;
    }
    log.think(`没有带「${tag}」的表情包，随便来一张`);
    if (prefer && pool.some((s) => s.file === prefer.file)) {
      lastSent = prefer.file;
      return prefer;
    }
  } else if (prefer && pool.some((s) => s.file === prefer.file)) {
    lastSent = prefer.file;
    return prefer;
  }

  const s = pool[Math.floor(Math.random() * pool.length)]!;
  lastSent = s.file;
  return s;
}

/** 主人给的表情包：挪进表情库并登记，之后就能用 [表情:某个情绪] 发出来 */
export function saveSticker(cfg: Config, srcPath: string, tag?: string): Sticker | null {
  const dir = stickerDir(cfg);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const ext = (path.extname(srcPath).replace('.', '') || 'jpg').toLowerCase();
    const label = (tag ?? '存').replace(/[\\/:*?"<>|\s]+/g, '').slice(0, 8) || '存';
    // 同一张图存两次不必占两份：拿内容哈希当名字
    const hash = crypto.createHash('sha1').update(fs.readFileSync(srcPath)).digest('hex').slice(0, 8);
    const name = `主人给的-${hash}-${label}.${ext}`;
    const dest = path.join(dir, name);
    if (!fs.existsSync(dest)) fs.copyFileSync(srcPath, dest);

    const tags = ['主人给的', ...(tag ? [tag] : [])].map((t) => t.toLowerCase());
    const manifest = path.join(dir, 'index.json');
    let items: Sticker[] = [];
    try {
      const raw = JSON.parse(fs.readFileSync(manifest, 'utf8')) as Sticker[];
      if (Array.isArray(raw)) items = raw;
    } catch {
      /* 没 manifest 就从空的开始 */
    }
    if (!items.some((it) => it.file === name)) {
      const emotions = tag && EMOTIONS[tag] ? [tag] : undefined;
      items.push({ file: name, pack: 'inbox', tags, ...(emotions ? { emotions } : {}) });
    }
    fs.writeFileSync(manifest, JSON.stringify(items, null, 2), 'utf8');
    cache = null;
    return { file: name, pack: 'inbox', tags };
  } catch (err) {
    log.warn(`存表情失败：${(err as Error).message}`);
    return null;
  }
}

/**
 * core 看到的表情库写入口。
 *
 * 它只给一个会话键和一个可选标签 —— 图从哪来（pending 里那张）、
 * 没标签时怎么定情绪（视觉模型）、存到哪个目录，全在这一层。
 */
export function createStickerSink(cfg: Config, deps: { tag?: (file: string) => Promise<string | null> } = {}): StickerSink {
  return {
    async save(input) {
      const pending = getPending(input.key);
      if (!pending) {
        log.warn('要存表情，但这个会话近期没有可存的图');
        return null;
      }
      let tag = input.tag?.trim() || undefined;
      if (!tag && deps.tag) {
        const guessed = await deps.tag(pending.path).catch(() => null);
        if (guessed) {
          tag = guessed;
          log.think(`视觉识别表情标签：${guessed}`);
        }
      }
      const saved = saveSticker(cfg, pending.path, tag);
      if (!saved) return null;
      // 「主人给的」是内部标记，不该当成情绪报给模型
      const finalTag = saved.tags.find((t) => t !== '主人给的') ?? '存';
      log.ok(`存了一张表情包：${saved.file}（${finalTag}）`);
      return { tag: finalTag, file: saved.file };
    },
  };
}
