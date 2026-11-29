/**
 * 搬家体检。只读，不改任何东西。
 *
 *   npm run doctor        或        node scripts/doctor.mjs
 *
 * 换机器 / 重启之后想知道「现在到底缺什么」，先跑这个，别猜。
 * 有 ✗ 就是必须解决的，⚠ 是可选的。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const P = (...xs) => path.join(ROOT, ...xs);
let fatals = 0;

function row(level, name, detail = '') {
  if (level === 'bad') fatals++;
  const mark = level === 'ok' ? '✓' : level === 'warn' ? '⚠' : '✗';
  console.log(`  ${mark} ${name}${detail ? '  — ' + detail : ''}`);
}
const ok = (n, d) => row('ok', n, d);
const warn = (n, d) => row('warn', n, d);
const bad = (n, d) => row('bad', n, d);
const section = (t) => console.log(`\n${t}`);

function readEnv() {
  const out = {};
  try {
    for (const line of fs.readFileSync(P('.env'), 'utf8').split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const i = s.indexOf('=');
      if (i < 0) continue;
      out[s.slice(0, i).trim()] = s.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    /* 没 .env 就算了，下面单独报 */
  }
  return { ...out, ...process.env };
}

function tcp(port, host = '127.0.0.1', timeout = 900) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    const done = (v) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeout);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

async function getJson(url, ms = 2500) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    if (!r.ok) return { error: `HTTP ${r.status}` };
    return { data: await r.json() };
  } catch (err) {
    return { error: err.message };
  }
}

async function main() {
  console.log(`Talkio 体检  ${new Date().toLocaleString('zh-CN')}`);
  console.log(`目录  ${ROOT}`);
  console.log(
    `系统  ${os.type()} ${os.release()}  ${os.arch()}  ${os.cpus().length} 核 / ${(os.totalmem() / 2 ** 30).toFixed(1)} GB 内存`,
  );

  section('① 运行环境');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major > 22 || (major === 22 && minor >= 6)) ok('Node', `v${process.versions.node}`);
  else bad('Node 版本太低', `v${process.versions.node}，需要 >= 22.6（要原生跑 .ts）`);

  for (const f of ['package.json', 'src/index.ts', 'config.json', '.env']) {
    if (fs.existsSync(P(f))) ok(`文件 ${f}`);
    else bad(`缺文件 ${f}`, f === '.env' ? '从 .env.example 复制一份再填 key' : '搬家时漏拷了');
  }

  if (!fs.existsSync(P('node_modules'))) {
    bad('node_modules 不存在', '在新机器上跑 npm install（不要从旧机器拷，sharp 有平台相关的二进制）');
  } else {
    try {
      const sharp = (await import('sharp')).default;
      ok('依赖 sharp 能加载', `v${sharp.versions?.sharp ?? '?'}`);
    } catch (err) {
      bad('sharp 加载失败', `${err.message} —— 删 node_modules 重跑 npm install`);
    }
  }

  section('② 模型配置');
  const env = readEnv();
  // 两处都认：.env 覆盖，config.json 是主配置（分发出去的用户多半只改 json）
  const envKey = String(env.LLM_API_KEY ?? '');
  let cfgKey = '';
  try {
    cfgKey = String(JSON.parse(fs.readFileSync(P('config.json'), 'utf8')).llm?.apiKey ?? '');
  } catch {
    /* 下面单独报 config.json 解析失败 */
  }
  const apiKey = envKey || cfgKey;
  const baseUrl = String(env.LLM_BASE_URL ?? '').trim();
  if (!apiKey) bad('llm.apiKey 没配', 'config.json 的 llm.apiKey 填上（或在 .env 里写 LLM_API_KEY）');
  else ok('llm.apiKey', `${apiKey.slice(0, 6)}…${apiKey.slice(-4)}（${apiKey.length} 位）${envKey ? ' 来自 .env' : ' 来自 config.json'}`);
  ok('LLM_BASE_URL', baseUrl || '（空，用 config.json 里的默认值）');
  ok('LLM_MODEL', String(env.LLM_MODEL ?? '（空，用 config.json 里的）'));

  let cfg = null;
  try {
    cfg = JSON.parse(fs.readFileSync(P('config.json'), 'utf8'));
    ok('config.json 是合法 JSON');
  } catch (err) {
    bad('config.json 解析失败', err.message);
  }
  if (cfg) {
    const llm = cfg.llm ?? {};
    if (!llm.apiKey && !apiKey) bad('没有任何地方配了 apiKey');
    if (llm.vision && !llm.vision.model) warn('llm.vision 空着', '看图走主模型；要本地打标就填本地 VLM');
    const con = cfg.console ?? {};
    ok('控制台', `host=${con.host ?? '127.0.0.1'} port=${con.port ?? 8789}${con.token ? ' 带口令' : ' 无口令'}`);
    if ((con.host ?? '127.0.0.1') !== '127.0.0.1' && !con.token) bad('控制台绑了非本机地址却没口令', '会被强制退回 127.0.0.1');
    const mem = cfg.memory ?? {};
    ok('记忆', `窗口 ${mem.window ?? 30} 条 / 每 ${mem.summarizeEvery ?? 10} 轮压缩${cfg.memory ? '' : '（都是默认值）'}`);
  }

  section('③ NapCat / 协议端');
  const napcat = P('napcat');
  if (!fs.existsSync(napcat)) {
    bad('napcat 目录不存在', 'node scripts/setup-napcat.mjs 装一份');
  } else {
    const files = fs.readdirSync(napcat);
    const launch = files.find((f) => /launcher.*\.bat$/i.test(f));
    if (launch) ok('NapCat 启动器', launch);
    else warn('没找到 launcher*.bat', '可能还没装完整');

    // NapCat 的配置在安装目录深处（napcat/NapCat.*.Shell/versions/*/resources/app/napcat/config），
    // 死认 napcat/config 会漏。往下找一层，取最新的那个。
    let found = null;
    const candidates = [];
    const walk = (dir, depth) => {
      if (depth > 7) return;
      let items = [];
      try {
        items = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const it of items) {
        const full = path.join(dir, it.name);
        if (it.isDirectory()) walk(full, depth + 1);
        else if (/^onebot11.*\.json$/.test(it.name)) {
          try {
            candidates.push({ full, mtime: fs.statSync(full).mtimeMs });
          } catch {
            /* 跳过 */
          }
        }
      }
    };
    walk(napcat, 0);
    candidates.sort((a, b) => b.mtime - a.mtime);
    const newest = candidates[0];
    if (newest) {
      try {
        found = { file: path.basename(newest.full), ...JSON.parse(fs.readFileSync(newest.full, 'utf8')) };
      } catch {
        /* 坏文件 */
      }
    }
    if (!found) bad('找不到 onebot11 配置', 'node scripts/enable-ws.mjs 生成一份');
    else {
      const ws = found.network?.websocketServers?.[0];
      if (!ws) bad(`${found.file} 里没有 WS 服务端`, 'node scripts/enable-ws.mjs');
      else {
        const port = ws.port ?? 3001;
        if (ws.enable && ws.host === '127.0.0.1') ok('OneBot WS 服务端', `${ws.host}:${port}${ws.token ? ' 带 token' : ''}`);
        else if (!ws.enable) bad('WS 服务端没启用', 'node scripts/enable-ws.mjs');
        else warn('WS 服务端没绑 127.0.0.1', `现在是 ${ws.host}:${port}`);
        if (await tcp(port)) ok(`端口 ${port} 在听`, 'NapCat 已启动');
        else warn(`端口 ${port} 没在听`, 'NapCat 没起，或者还没扫码登录 QQ');
        const m = /^onebot11_(\d+)\.json$/.exec(found.file);
        if (m) ok('已登录的号', m[1]);
        else warn('配置里没看到 QQ 号', '还没登录过');
      }
    }
  }

  section('④ Talkio 自身');
  const conPort = Number(cfg?.console?.port ?? 8789);
  if (await tcp(conPort)) ok(`控制台端口 ${conPort} 在听`, 'npm run status 看细节');
  else warn(`控制台端口 ${conPort} 没在听`, '机器人没在跑（单独跑体检时这是正常的）');

  // 租户目录：一个人一只鱼，路径永远带租户层（默认 main）
  const tenantId = (process.env.TENANT_ID ?? 'main').trim() || 'main';
  const T = (...xs) => P('data', 'tenants', tenantId, ...xs);
  console.log(`     租户：${tenantId}`);

  const persona = T('persona.md');
  if (fs.existsSync(persona)) {
    const n = fs.readFileSync(persona, 'utf8').trim().length;
    if (n > 200) ok('人设 persona.md', `${n} 字`);
    else warn('人设太短', `${n} 字，像是空的模板`);
  } else bad(`缺 data/tenants/${tenantId}/persona.md`, '她就没有性格了，必须补（或从 personas/example.md 复制）');

  const tenantFile = T('tenant.json');
  if (fs.existsSync(tenantFile)) {
    try {
      const t = JSON.parse(fs.readFileSync(tenantFile, 'utf8'));
      const owners = t.owners ?? [];
      if (owners.length) ok('主人名单 tenant.json', owners.join('、') + (t.claimedAt ? '（已认领）' : '（未认领）'));
      else warn('主人名单是空的', '没人能下指令：控制台取认领码，或 npm run claim -- --qq 你的号');
    } catch {
      bad('tenant.json 坏了', 'JSON 解析失败，指令会全都不响应');
    }
  } else {
    warn('还没有 tenant.json', '第一次启动会按 config 的 behavior.owner 种一份');
  }

  const convDir = T('conversations');
  if (fs.existsSync(convDir)) {
    const js = fs.readdirSync(convDir).filter((f) => f.endsWith('.json'));
    let msgs = 0;
    for (const f of js) {
      try {
        const c = JSON.parse(fs.readFileSync(path.join(convDir, f), 'utf8'));
        msgs += (c.messages ?? []).length;
      } catch {
        warn(`会话文件坏了 ${f}`);
      }
    }
    ok('会话缓冲', `${js.length} 个会话 / ${msgs} 条消息`);
    if (!js.length) warn('会话是空的', '新机器第一次跑是正常的；老机器空了就是 data/tenants 没拷过来');
  } else warn('没有 conversations 目录', '第一次跑会自己创建');

  const memDir = T('memory');
  if (fs.existsSync(memDir)) {
    const all = fs.readdirSync(memDir).filter((f) => f.endsWith('.json'));
    const factFiles = all.filter((f) => f.startsWith('facts_'));
    const profileFiles = all.filter((f) => f.startsWith('profile_'));
    let facts = 0;
    let open = 0;
    for (const f of factFiles) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(memDir, f), 'utf8'));
        const list = Array.isArray(raw) ? raw : (raw.facts ?? []);
        facts += list.length;
        open += list.filter((x) => x?.type === 'promise' && x?.status === 'open').length;
      } catch {
        warn(`记忆文件坏了 ${f}`);
      }
    }
    ok('长期记忆', `${profileFiles.length} 个人有画像 / ${factFiles.length} 个人有事实 / ${facts} 条事实（其中 ${open} 件事没做成）`);
  } else warn('没有 memory 目录', '第一次跑会自己创建');

  const archDir = T('archive');
  if (fs.existsSync(archDir)) {
    const files = fs.readdirSync(archDir).filter((f) => f.endsWith('.jsonl')).sort();
    let lines = 0;
    for (const f of files) {
      try {
        lines += fs.readFileSync(path.join(archDir, f), 'utf8').split('\n').filter(Boolean).length;
      } catch {
        /* 读不动就算了 */
      }
    }
    ok('原始归档', `${files.length} 个文件 / ${lines} 行` + (files.length ? `，最近 ${files.at(-1)}` : ''));
  } else warn('没有 archive 目录', '归档只增不删，缺了不影响聊天，只影响"编故事"的素材');

  const idFile = P('data', 'global', 'identities.json');
  if (fs.existsSync(idFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(idFile, 'utf8'));
      const list = raw.identities ?? raw ?? [];
      ok('跨渠道绑定', `${Array.isArray(list) ? list.length : Object.keys(list).length} 条身份`);
    } catch {
      warn('identities.json 坏了', '绑定会全部失效（不绑也能跑）');
    }
  } else ok('跨渠道绑定', '还没人绑过（不绑也能跑，personId 就是 qq:<号>）');

  const stickerDir = P('data', 'stickers');
  if (fs.existsSync(stickerDir)) {
    const n = fs.readdirSync(stickerDir).filter((f) => /\.(png|jpe?g|gif|webp)$/i.test(f)).length;
    if (n >= 100) ok('表情包', `${n} 张`);
    else warn('表情包太少', `${n} 张，node scripts/get-stickers.mjs 补`);
  } else warn('没有 data/stickers', 'node scripts/get-stickers.mjs 下 300 张');

  section('⑤ 语音（TTS）');
  const voice = cfg?.behavior?.voice ?? {};
  const volcKey = env.VOLC_TTS_API_KEY || voice.volc?.apiKey || '';
  const volcApp = env.VOLC_TTS_APPID || voice.volc?.appId || '';
  const volcToken = env.VOLC_TTS_TOKEN || voice.volc?.token || '';
  const voiceOn = Boolean(voice.enabled) || Boolean(volcKey) || Boolean(volcApp && volcToken);
  if (!voiceOn) {
    warn(
      '语音没开',
      '想开：.env 填 VOLC_TTS_API_KEY（新版一把 UUID）或 APP ID + Access Token（旧版）；不填就走免费 Edge，把 config.json 的 behavior.voice.enabled 改成 true',
    );
  } else {
    if (volcKey) {
      ok('火山豆包 2.0', `API Key ${volcKey.slice(0, 8)}… · ${voice.volc?.resourceId ?? 'seed-tts-2.0'} · ${voice.volc?.voiceType ?? '默认音色'}`);
      if (!String(voice.volc?.voiceType ?? '').includes('uranus')) {
        warn('音色可能不对版', '2.0 的音色名都以 _uranus_bigtts 结尾，别的会报 resource ID 不匹配');
      }
      if (voice.provider === 'edge') warn('provider 写死成 edge', '火山的 key 填了但没用上，要强制火山就把 provider 改成 volc 或 auto');
    } else if (volcApp && volcToken) {
      ok('火山引擎豆包', `APP ID ${volcApp} · ${voice.volc?.voiceType ?? '默认音色'}`);
      if (voice.provider === 'edge') warn('provider 写死成 edge', '火山的 key 填了但没用上，要强制火山就把 provider 改成 volc 或 auto');
    } else {
      ok('走 Edge 朗读', `${voice.edge?.voice ?? 'zh-CN-XiaoxiaoNeural'}（免费，不用 key）`);
      if (voice.provider === 'volc') bad('provider 是 volc 但没有火山凭证', '.env 补 VOLC_TTS_APPID / VOLC_TTS_TOKEN，或者把 provider 改成 auto');
      else if (volcToken && !volcApp) warn('火山还差 APP ID', 'token 有了，APP ID 空着（控制台 → 语音技术 → 应用管理，纯数字）');
      else if (volcApp && !volcToken) warn('火山还差 Access Token', 'APP ID 有了，token 空着（同一个页面上）');
    }
    const sits = (voice.situations ?? []).filter(Boolean);
    ok(
      '什么时候发',
      voice.onRequest === false
        ? sits.length ? `只在 ${sits.join(' / ')}（情境）` : '只有手动 /语音 命令'
        : `你说发就发（不看时间、不吃上限）${sits.length ? ` · 平时自己判断：${sits.join(' / ')}` : ''}`,
      voice.onRequest === false ? '「我要就发」关着，下午点它也没反应' : '',
    );
    ok(
      '上限',
      `一天 ${voice.maxPerDay ?? 12} 条 · ${voice.privateOnly === false ? '私聊和群都发' : '只私聊'} · ${
        voice.ownerOnly === false ? '谁都可能收到' : '只对主人发'
      }`,
    );
    const tones = voice.tones ?? {};
    const custom = Object.keys(tones).filter((k) => String(tones[k] ?? '').trim());
    ok(
      '语气指令',
      custom.length
        ? `${custom.length} 条自己写的（${custom.join(' / ')}）`
        : '四档语气都用内置默认（控制台「语音 → 语气」可以改）',
    );
    const vdir = P('data', 'voice');
    if (fs.existsSync(vdir)) {
      const n = fs.readdirSync(vdir).filter((f) => f.endsWith('.mp3')).length;
      const size = fs.readdirSync(vdir).reduce((s, f) => {
        try {
          return s + fs.statSync(path.join(vdir, f)).size;
        } catch {
          return s;
        }
      }, 0);
      ok('语音缓存', `${n} 条 / ${(size / 1024 / 1024).toFixed(1)}MB（同样的话不重复花钱）`);
    }
    try {
      const u = JSON.parse(fs.readFileSync(P('data', 'voice-usage.json'), 'utf8'));
      const dd = new Date();
      const todayStr = `${dd.getFullYear()}-${String(dd.getMonth() + 1).padStart(2, '0')}-${String(dd.getDate()).padStart(2, '0')}`;
      ok('今天已经发过', `${u.date === todayStr ? (u.count ?? 0) : 0} 条`);
    } catch {
      /* 还没发过 */
    }
    console.log('     试一下：QQ 里说「发条语音」或发 /语音 晚安（会真的发一条语音过来）');
    console.log('     没声音：npm run voice:check（真合成一句，直接说哪一步不对）');
  }


  section('⑥ 本地模型（Ollama）');
  const tags = await getJson('http://127.0.0.1:11434/api/tags');
  if (tags.error) {
    warn('Ollama 连不上 127.0.0.1:11434', tags.error);
    console.log('     （还没装的阶段无视这条。要装：winget install Ollama.Ollama）');
  } else {
    const models = (tags.data?.models ?? []).map((m) => m.name);
    ok('Ollama 在跑', `${models.length} 个模型`);
    const embedding = models.find((m) => m.includes('bge-m3'));
    if (embedding) {
      ok('embedding 模型', embedding);
      const started = Date.now();
      let vec = null;
      try {
        const r = await fetch('http://127.0.0.1:11434/api/embed', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: embedding, input: '今天有点累' }),
          signal: AbortSignal.timeout(20000),
        });
        const j = await r.json();
        vec = j?.embeddings?.[0] ?? null;
      } catch {
        /* 老版本 Ollama 没有 /api/embed，下面试 /api/embeddings */
      }
      if (!vec) {
        try {
          const r = await fetch('http://127.0.0.1:11434/api/embeddings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: embedding, prompt: '今天有点累' }),
            signal: AbortSignal.timeout(20000),
          });
          const j = await r.json();
          vec = j?.embedding ?? null;
        } catch {
          /* 两个都不通 */
        }
      }
      if (vec) ok('向量接口可用', `维度 ${vec.length}，${Date.now() - started}ms`);
      else warn('向量接口没测通', '模型在但调用失败，看 ollama 那边的日志');
    } else {
      warn('没有 bge-m3', '记忆要做向量召回就得 ollama pull bge-m3（约 1.2 GB）');
    }
    console.log(`     现有模型：${models.join(', ') || '（空）'}`);
  }

  section('⑥ 开机自启');
  const startup = process.env.APPDATA
    ? path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
    : '';
  const vbs = startup ? path.join(startup, 'Talkio.vbs') : '';
  if (vbs && fs.existsSync(vbs)) ok('自启已装', vbs);
  else warn('没装自启', 'npm run autostart -- --with-qq（注意是登录后触发，要先配自动登录）');

  section('⑦ 磁盘');
  try {
    const drive = path.parse(ROOT).root.replace('\\', '');
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-c', `(Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${drive}'").FreeSpace`],
      { encoding: 'utf8' },
    ).trim();
    const free = Number(out) / 2 ** 30;
    if (free > 5) ok(`磁盘 ${drive}`, `剩 ${free.toFixed(1)} GB`);
    else warn(`磁盘 ${drive} 快满了`, `剩 ${free.toFixed(1)} GB`);
  } catch {
    /* 非 windows 或 powershell 不通就算了 */
  }

  console.log('');
  if (fatals === 0) console.log('结论：没有硬伤，可以跑。');
  else console.log(`结论：有 ${fatals} 个 ✗ 必须先解决（上面带 ✗ 的行）。`);
  if (!fs.existsSync(P('node_modules')) || !apiKey) {
    console.log('下一步：npm install → 填 .env 的 LLM_API_KEY → npm run doctor 再看一遍');
  }
  process.exitCode = fatals === 0 ? 0 : 1;
}

await main();
