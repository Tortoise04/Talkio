// 下表情包：抓「和大肥鱼长得像」的那一类——蓝发可爱女孩 + 干饭 + 海洋
//   node scripts/get-stickers.mjs                # 默认抓整套（会清空旧的）
//   node scripts/get-stickers.mjs --limit 20     # 每包上限
//   node scripts/get-stickers.mjs --only aqua
//   node scripts/get-stickers.mjs --keep         # 不删旧文件，只补
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIR = path.join(ROOT, 'data', 'stickers');
const MANIFEST = path.join(DIR, 'index.json');

const REPO = 'zhaoolee/ChineseBQB';
const UA = 'Talkio-sticker-fetcher';

// 大肥鱼：蓝头发、白蕾丝发带、鱼鳍耳朵、鲸鱼尾巴、爱白米饭的软萌小家伙
// 所以挑：蓝发/可爱女孩（跟她长得像）、干饭、海洋
const PACKS = [
  { key: 'aqua', dir: '068Aqua阿库娅BQB', limit: 20, note: '蓝发动漫女孩，跟她一个色系' },
  { key: 'beifang', dir: '078BeiFang_北方栖姬_BQB', limit: 24, note: 'Q版动漫小女孩，表情多' },
  { key: 'frieren', dir: '106_Frieren_芙莉莲🪄_BQB', limit: 12, note: '软萌动漫小女孩' },
  { key: 'eat', dir: '033Eat_吃🍔BQB', limit: 6, note: '干饭，白米饭相关' },
  { key: 'squirtle', dir: '052Squirtle_杰尼龟BQB', limit: 8, note: '蓝蓝的水乌龟，海水氛围' },
];

// 越靠前越想要（按文件名里的中文挑）
const WANT = [
  '吃', '饭', '饿', '馋', '奶茶', '好吃', '香',
  '笑', '开心', '高兴', '爱', '喜欢', '亲', '抱', '可爱', '乖', '好耶', '妙', '棒',
  '困', '睡', '累', '躺', '瘫', '摆烂', '不想动',
  '哭', '委屈', '难过', '呜', '可怜', '撒娇',
  '无语', '汗', '服', '白眼', '离谱', '醉了', '沉默',
  '生气', '气', '哼', '凶',
  '怕', '吓', '惊',
  '等', '来', '冲', '看', '嗯', '好', '赞', '嗨', '摸', '头',
];
// 一看就不要的
const BAN = [
  '污', '黄', '色情', '裸', '屎', '尿', '滚', '死', '杀', '枪', '恐怖', '鬼', '尸',
  '政治', '港独', '台独', '蔡徐坤', '兄贵', '哲学', '马保国', '特朗普', '罗翔',
  '奥特曼', '进击', '电锯', '地狱', '血', '垃圾', '傻逼', '操', '妈的', '日你',
  '妈', '逼', '丁丁', '麻痹', '约炮', '去死', '借钱', '借我', '吃鸡',
];

const args = process.argv.slice(2);
const numOf = (flag, dflt) => {
  const i = args.indexOf(flag);
  return i >= 0 ? Number(args[i + 1]) || dflt : dflt;
};
const LIMIT = numOf('--limit', 0);
const onlyArg = args.indexOf('--only');
const ONLY = onlyArg >= 0 ? String(args[onlyArg + 1] || '').split(',').filter(Boolean) : null;
const KEEP = args.includes('--keep');

const MAX_KEEP_BYTES = 900 * 1024; // 超过这个的 gif 转静态图
const HARD_MAX = 3 * 1024 * 1024;
const OK_EXT = /\.(jpe?g|png|gif|webp)$/i;

async function api(dirPath) {
  const res = await fetch(`https://api.github.com/repos/${REPO}/contents/${encodeURI(dirPath)}`, {
    headers: { 'user-agent': UA, accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error(`列目录失败 ${res.status}`);
  const j = await res.json();
  if (!Array.isArray(j)) throw new Error('列目录返回异常');
  return j;
}

/** 文件名 → 标签。ChineseBQB 的命名是「前缀00001-中文描述」 */
function tagsOf(key, name) {
  const base = name.replace(/\.[^.]+$/, '');
  const parts = base
    .split('-')
    .map((t) => t.trim())
    .filter((t) => t && !/^\d+$/.test(t));
  const words = [];
  for (const p of parts) {
    const cleaned = p.replace(/^[^\u4e00-\u9fa5a-zA-Z]+/, '').trim();
    if (cleaned.length >= 2 && cleaned.length <= 14) words.push(cleaned);
    for (const w of cleaned.split(/[\s_,，、。了是和的地得]+/)) {
      if (w.length >= 2 && w.length <= 6) words.push(w);
    }
  }
  return [...new Set([key, ...words])].slice(0, 8);
}

function score(name) {
  let s = 0;
  for (let i = 0; i < WANT.length; i++) if (name.includes(WANT[i])) s += WANT.length - i;
  return s;
}

const banned = (name) => BAN.some((b) => name.includes(b));

/** 有些是仓库的封面图，名字是纯数字，没有描述，别要 */
const isCover = (name) => /^\d{6,}\.[a-z]+$/i.test(name);

function safeName(name) {
  return name.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+/, '').slice(0, 80);
}

// 直连 raw.githubusercontent.com 时通时不通，用国内加速节点兜底
const RAW_BASES = [
  'https://ghfast.top/https://raw.githubusercontent.com',
  'https://ghproxy.net/https://raw.githubusercontent.com',
  'https://raw.githubusercontent.com',
];

async function fetchBuf(repoPath) {
  let lastErr = null;
  for (const base of RAW_BASES) {
    try {
      const res = await fetch(`${base}/${REPO}/master/${repoPath}`, {
        headers: { 'user-agent': UA },
        redirect: 'follow',
        signal: AbortSignal.timeout(25_000),
      });
      if (!res.ok) {
        lastErr = new Error(`下载失败 ${res.status}`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length) return buf;
      lastErr = new Error('下载到 0 字节');
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error('下载失败');
}

/** 并发跑任务，最多 n 个同时 */
async function pool(items, n, worker) {
  const queue = [...items];
  const runners = Array.from({ length: Math.min(n, queue.length) }, async () => {
    for (let it = queue.shift(); it; it = queue.shift()) await worker(it);
  });
  await Promise.all(runners);
}

/** 体积超了就压：gif 取首帧，png/jpg 缩到 400px */
async function normalize(buf, name) {
  if (buf.length <= MAX_KEEP_BYTES) return { buf, out: safeName(name) };
  try {
    const sharp = (await import('sharp')).default;
    const out = safeName(name).replace(/\.[^.]+$/, '.jpg');
    const jpg = await sharp(buf, { animated: false })
      .resize({ width: 400, height: 400, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer();
    return { buf: jpg, out };
  } catch {
    return { buf, out: safeName(name) };
  }
}

async function main() {
  fs.mkdirSync(DIR, { recursive: true });
  if (!KEEP) {
    for (const f of fs.readdirSync(DIR)) {
      if (f === 'index.json') continue;
      fs.rmSync(path.join(DIR, f), { force: true });
    }
    console.log('已清空旧表情包');
  }

  const packs = PACKS.filter((p) => !ONLY || ONLY.includes(p.key));
  const manifest = [];
  for (const pack of packs) {
    const want = LIMIT || pack.limit;
    process.stdout.write(`\n[${pack.key}] ${pack.note} … 列目录`);
    let files;
    try {
      files = await api(pack.dir);
    } catch (err) {
      console.log(` 失败：${err.message}`);
      continue;
    }
    const cands = files
      .filter((f) => f.type === 'file' && OK_EXT.test(f.name) && !banned(f.name) && !isCover(f.name) && f.size <= HARD_MAX)
      .map((f) => ({ name: f.name, size: f.size, s: score(f.name) + Math.random() * 3 }))
      .sort((a, b) => b.s - a.s)
      .slice(0, want);
    console.log(` 候选 ${files.length} → 取 ${cands.length} ${want === LIMIT ? '(--limit)' : ''}`);

    const got = [];
    await pool(cands, 4, async (c) => {
      const repoPath = `${encodeURI(pack.dir)}/${encodeURI(c.name)}`;
      try {
        const raw = await fetchBuf(repoPath);
        const { buf, out } = await normalize(raw, c.name);
        fs.writeFileSync(path.join(DIR, out), buf);
        got.push({ file: out, pack: pack.key, tags: tagsOf(pack.key, c.name), size: buf.length });
        process.stdout.write('.');
      } catch {
        process.stdout.write('x');
      }
    });
    manifest.push(...got);
    console.log('');
  }

  for (const f of fs.readdirSync(DIR)) {
    if (f === 'index.json' || !OK_EXT.test(f)) continue;
    if (!manifest.some((m) => m.file === f)) {
      manifest.push({ file: f, pack: 'local', tags: ['local'], size: fs.statSync(path.join(DIR, f)).size });
    }
  }

  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2), 'utf8');
  const bytes = manifest.reduce((n, m) => n + (m.size || 0), 0);
  console.log(`\n完成：${manifest.length} 张，${(bytes / 1024 / 1024).toFixed(1)}MB → ${DIR}`);
  console.log('想加自己的图：丢进这个文件夹，文件名里写情绪词（比如 好奇.jpg），删掉 index.json 让它重建。');
}

main().catch((err) => {
  console.error('失败：', err.message);
  process.exit(1);
});
