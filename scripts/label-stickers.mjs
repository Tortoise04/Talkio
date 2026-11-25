// 给表情包重新打标签：看图为每张图产出 1-3 个情绪 + 一句画面描述
//   node scripts/label-stickers.mjs                 # 补齐还没打过的
//   node scripts/label-stickers.mjs --force         # 全部重打
//   node scripts/label-stickers.mjs --limit 5       # 只打 5 张（试跑）
//   node scripts/label-stickers.mjs --dry           # 只打印结果，不写 index.json
// 需要 .env 里的 LLM_VISION_BASE_URL / LLM_VISION_API_KEY / LLM_VISION_MODEL
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIR = path.join(ROOT, 'data', 'stickers');
const MANIFEST = path.join(DIR, 'index.json');
const CACHE = path.join(ROOT, '.tmp', 'sticker-labels.json');

// 跟 src/agent/stickers.ts 的 EMOTIONS 对齐 —— 模型只能从这几个词里选，否则挑图时匹配不上
const EMOTIONS = {
  开心: '在笑、开心、比心、喜欢、撒娇、可爱',
  馋: '在吃东西、端着饭、喝奶茶、馋、饿',
  累: '困、打哈欠、躺平、瘫着、累到不行',
  委屈: '难过、要哭、掉眼泪、受伤、求哄',
  无语: '翻白眼、扶额、沉默、被蠢到、嫌弃',
  生气: '生气、哼、凶人、不满、跺脚',
  怕: '害怕、发抖、被吓到、躲起来',
  期待: '眼巴巴等着、伸手要、拜托、期待',
  惊讶: '吃惊、愣住、瞪眼、问号脸',
  打招呼: '招手、你好、嗨、递东西',
};

const args = process.argv.slice(2);
const numOf = (flag, dflt) => {
  const i = args.indexOf(flag);
  return i >= 0 ? Number(args[i + 1]) || dflt : dflt;
};
const FORCE = args.includes('--force');
const DRY = args.includes('--dry');
const LIMIT = numOf('--limit', 0);
const CONC = numOf('--concurrency', 3);
const filesArg = args.indexOf('--files');
const FILES = filesArg >= 0 ? String(args[filesArg + 1] || '').split(',').filter(Boolean) : [];
const RETAG_ONLY = args.includes('--retag-only'); // 只按已有缓存重算 index.json，不再调模型
const RETRY_WEAK = args.includes('--retry-weak'); // 只重打那些'只看得出睁眼张嘴'的图

// ---- .env ----
function loadEnv() {
  const p = path.join(ROOT, '.env');
  const out = {};
  if (!fs.existsSync(p)) return out;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}
const env = { ...loadEnv(), ...process.env };
const BASE = (env.LLM_VISION_BASE_URL || '').replace(/\/+$/, '');
const KEY = env.LLM_VISION_API_KEY || '';
const MODEL = env.LLM_VISION_MODEL || '';
if (!BASE || !KEY || !MODEL) {
  console.error('缺视觉模型配置：.env 里要 LLM_VISION_BASE_URL / LLM_VISION_API_KEY / LLM_VISION_MODEL');
  process.exit(1);
}

const PROMPT = `你在给 QQ 表情包分类。看这张图里的二次元人物，判断它适合在什么情绪下发。

先看人物：眼睛是睁着/闭着/瞪大/含泪？嘴是笑/张着/撇着？身体是后仰/瘫着/举拳？
再看图上有没有文字，文字说了什么。

只能从这些词里选 1-3 个（最多 3 个，宁可少选别硬凑）：
${Object.entries(EMOTIONS).map(([k, v]) => `- ${k}：${v}`).join('\n')}

规则：
1. 不要描述你没看到的东西。画面里的小物件（蛋糕、玩偶、鲸鱼、爱心）不是情绪依据。
2. 先看嘴角再定开心：嘴角上扬、有笑弧、眼睛弯成月牙才算开心；只是嘴张着但没有笑，不算开心。
3. 「怕」要求很严：瞪大眼睛 + 往后仰/缩成一团/发抖/躲/逃，或者画面里有黑影、怪物、刀在威胁。只是睁大眼睛说话的，算惊讶。
4. 表情中性、看不出情绪时，选最接近神态的那个词，别硬凑成开心。
5. 图上写了话的，按那句话的口气判断。

输出 JSON（不要 markdown 代码块）：
{"face":"眼睛瞪大、嘴张开","emotions":["怕"],"desc":"蓝发女孩瞪眼张嘴"}`;

/** 第二轮用：先把图上的字抄下来，靠配文判断情绪 */
const TEXT_PROMPT = `你在给 QQ 表情包分类。这张图里的二次元人物表情不太明显，线索多半在文字上。

第一步：把图上出现的所有文字抄下来（看不清就说"看不清"，一个字都没有就写"无"；超过 20 个字只抄前 20 个字，别把整段清单搬进来）。
第二步：这个人物在做什么动作。
第三步：结合配文和动作，判断这张图适合在什么情绪下发。

只能从这些词里选 1-3 个：
${Object.entries(EMOTIONS).map(([k, v]) => `- ${k}：${v}`).join('\n')}

规则：
1. 不要描述你没看到的东西。
2. 配文是反问、嫌弃、无语的口气 → 无语或生气；是求人、等着的口气 → 期待；是抱怨累 → 累；是撒娇 → 开心或委屈。
3. 实在没线索就给出最接近神态的那个词。

输出 JSON（不要 markdown 代码块）：
{"text":"图上的字","face":"动作或神态","emotions":["无语"],"desc":"一句话描述"}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 动图取中间那帧放大 —— 首帧往往只是"抱着爱心"，动作在后半段 */
async function toJpegBase64(file) {
  const sharp = (await import('sharp')).default;
  const abs = path.join(DIR, file);
  let pages = 1;
  try {
    pages = (await sharp(abs, { animated: true }).metadata()).pages ?? 1;
  } catch {
    /* 读不出页数就当静态 */
  }
  const mid = pages > 2 ? Math.floor(pages / 2) : 0;
  const buf = await sharp(abs, { page: mid, pages: 1 })
    .resize({ width: 768, height: 768, fit: 'inside' })
    .jpeg({ quality: 88 })
    .toBuffer();
  return buf.toString('base64');
}

/** 文件名里的中文当成原作者的分类，给模型当参考（二创那套只有编号，就没得给） */
function nameHint(file) {
  const words = (file.replace(/\.[^.]+$/, '').match(/[\u4e00-\u9fa5]+/g) ?? [])
    .filter((w) => w.length >= 2 && !['大肥鱼', '主人给的', '二创', '存'].includes(w));
  return words.length ? `\n原作者给这张图的标注：${words.join(' / ')}（和画面接近时优先采用）` : '';
}

async function label(file, prompt = PROMPT) {
  const b64 = await toJpegBase64(file);
  const body = prompt + nameHint(file);
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${BASE}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
        body: JSON.stringify({
          model: MODEL,
          temperature: 0.1,
          // TEXT_PROMPT 要抄配文，200 会被截断成没闭合的 JSON（实测 deepseek二创-328 就死在这）
          max_tokens: 400,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: body },
                { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 120)}`);
      const j = await res.json();
      const text = j.choices?.[0]?.message?.content ?? '';
      return parse(text);
    } catch (err) {
      lastErr = err;
      await sleep(1200 * (attempt + 1) + Math.random() * 800);
    }
  }
  throw lastErr;
}

function parse(text) {
  const raw = String(text)
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/, '')
    .trim();
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) throw new Error(`看不懂模型输出：${raw.slice(0, 80)}`);
  // 模型偶尔把多行配文原样塞进字符串（裸换行/制表符），JSON 规范要求转义 —— 先照原样试，失败再把控制字符压成空格
  let json = m[0];
  let obj;
  try {
    obj = JSON.parse(json);
  } catch {
    json = json.replace(/[\u0000-\u001f]+/g, ' ');
    obj = JSON.parse(json);
  }
  const allowed = Object.keys(EMOTIONS);
  const emotions = [...new Set((obj.emotions ?? []).map((e) => String(e).trim()))]
    .filter((e) => allowed.includes(e))
    .slice(0, 3);
  const descRaw = String(obj.desc ?? obj.face ?? '').replace(/\s+/g, ' ').slice(0, 40);
  const onImg = String(obj.text ?? '').replace(/\s+/g, ' ').trim();
  const hasText = onImg && !/^(无|看不清|没有|none)$/i.test(onImg);
  const desc = (hasText ? `${descRaw}｜配文「${onImg.slice(0, 20)}」` : descRaw).slice(0, 60);
  if (!emotions.length) throw new Error('模型没给出合法情绪');
  return { emotions, desc };
}

// 老标签里能留的：中文、不是包名、不是单字编号
const JUNK = new Set(['deepseek二创', 'sticker', 'bf', 'issue', '大肥鱼', 'local', '二创', 'deepseek']);
function cleanTags(tags) {
  return (tags ?? [])
    .map((t) => String(t).trim())
    .filter((t) => t && !JUNK.has(t) && !/^[0-9a-zA-Z_]+$/.test(t) && t.length >= 2 && t.length <= 12);
}

// 描述里出现这些词，说明模型确实看到了东西（表情/动作/配文），标签才可信
const INFO_WORDS = [
  '配文', '盘', '锤', '杯', '螺旋', '墨镜', '糊', '通', '冒烟', '扶',
  '哭', '泪', '笑', '汗', '皱眉', '抿嘴', '撇嘴', '扶额', '发抖', '颤', '后仰', '躲', '缩',
  '趴', '躺', '瘫', '举', '挥', '抱', '捧', '拿', '端', '吃', '喝', '指', '跑', '跳', '跪',
  '叹气', '星星', '脸红', '红晕', '害羞', '惊讶', '问号', '爱心', '手机', '拳', '刀', '电',
  '捂', '比心', '敲', '拍', '骂', '凶', '月牙', '嘴角', '流', '吐', '袋', '箱', '门', '电脑',
  '床', '碗', '牌', '纸', '书', '笔', '喇叭', '话筒', '泪', '闭眼', '睁不开',
];
/** 只写了「睁眼张嘴」这种，等于没看出情绪 —— 标 weak，挑图时排最后 */
function isWeak(desc) {
  return !INFO_WORDS.some((w) => desc.includes(w));
}

async function pool(items, n, worker) {
  const queue = [...items];
  const runners = Array.from({ length: Math.min(n, queue.length) }, async () => {
    for (let it = queue.shift(); it; it = queue.shift()) await worker(it);
  });
  await Promise.all(runners);
}

async function main() {
  if (!fs.existsSync(MANIFEST)) {
    console.error(`没有 ${MANIFEST}，先跑 npm run stickers 或直接把图丢进 data/stickers/`);
    process.exit(1);
  }
  const items = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  fs.mkdirSync(path.dirname(CACHE), { recursive: true });
  let cache = {};
  try {
    cache = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
  } catch {
    /* 第一次跑 */
  }

  const todo = RETAG_ONLY
    ? []
    : items
        .filter((it) => fs.existsSync(path.join(DIR, it.file)))
        .filter((it) => !FILES.length || FILES.includes(it.file))
        .filter((it) =>
          RETRY_WEAK
            ? cache[it.file]?.emotions?.length && isWeak(cache[it.file]?.desc ?? '')
            : FORCE || !cache[it.file]?.emotions?.length,
        )
        .slice(0, LIMIT || undefined);

  console.log(`共 ${items.length} 张，这次要打 ${todo.length} 张（并发 ${CONC}）`);
  let done = 0;
  let failed = 0;
  let quotaHits = 0;
  let aborted = false;

  await pool(todo, CONC, async (it) => {
    if (aborted) return;
    try {
      const r = await label(it.file, RETRY_WEAK ? TEXT_PROMPT : PROMPT);
      cache[it.file] = r;
      done++;
      process.stdout.write(`\r✓ ${done}/${todo.length} ${it.file.slice(0, 28).padEnd(30)} → ${r.emotions.join('/')}  ${r.desc.slice(0, 18)}   `);
    } catch (err) {
      failed++;
      cache[it.file] = cache[it.file] ?? {};
      console.log(`\n✗ ${it.file}：${err.message}`);
      // 免费额度是按天算的，连续撞 429 就别再打了，省得空跑半小时
      if (/429/.test(err.message)) {
        if (++quotaHits >= 6) {
          aborted = true;
          console.log('\n今天这个模型的额度用完了（连续 429），剩下的明天再跑一次就行。');
        }
      } else {
        quotaHits = 0;
      }
    }
    if (done % 5 === 0) fs.writeFileSync(CACHE, JSON.stringify(cache, null, 1), 'utf8');
  });
  fs.writeFileSync(CACHE, JSON.stringify(cache, null, 1), 'utf8');

  if (DRY) {
    console.log('\n--dry，没写 index.json');
    return;
  }

  // 合并回 index.json：保留 file/pack，tags 洗净 + 情绪，另存 emotions/desc 供精确匹配
  const merged = items.map((it) => {
    const r = cache[it.file];
    const tags = cleanTags(it.tags);
    if (!r?.emotions?.length) return { ...it, tags };
    const emotions = r.emotions;
    return {
      file: it.file,
      pack: it.pack ?? 'local',
      emotions,
      desc: r.desc,
      ...(isWeak(r.desc || '') ? { weak: true } : {}),
      tags: [...new Set([...emotions, ...tags])].slice(0, 8),
      ...(it.size ? { size: it.size } : {}),
    };
  });
  fs.writeFileSync(MANIFEST, JSON.stringify(merged, null, 2), 'utf8');

  const labeled = merged.filter((m) => m.emotions?.length).length;
  const cov = {};
  for (const k of Object.keys(EMOTIONS)) cov[k] = merged.filter((m) => m.emotions?.includes(k)).length;
  console.log(`\n\n完成：${labeled}/${merged.length} 张有情绪标签${failed ? `，本次失败 ${failed} 张（重跑会补齐）` : ''}`);
  console.log('情绪覆盖：' + Object.entries(cov).map(([k, v]) => `${k} ${v}`).join('  '));
  if (labeled < merged.length) console.log('再跑一次 `node scripts/label-stickers.mjs` 会把没打上的补齐。');
}

main().catch((err) => {
  console.error('失败：', err.message);
  process.exit(1);
});
