/**
 * 语音引擎实测。会真的合成一句话（烧几分钱 / 或走免费 Edge），不碰 QQ。
 *
 *   npm run voice:check        或        node scripts/voice-check.mjs
 *
 * 换了 key、怀疑"为什么没声音"的时候跑这个，比自己猜 header 快。
 * 想只看不花钱：加 --no-volc，就只测 Edge。
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, ENV_PATH } from '../src/infra/config.ts';
import { synthesize, voiceStatus } from '../src/infra/voice.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const onlyEdge = process.argv.includes('--no-volc');

const cfg = loadConfig();
const v = cfg.behavior.voice;
if (!v.enabled) {
  console.log('语音是关着的（config.json → behavior.voice.enabled = false）。\n先打开再测，否则测了也不会发。');
  process.exit(1);
}

const mask = (s, keep = 6) => (s ? `${s.slice(0, keep)}…${s.slice(-4)}（共 ${s.length} 字符）` : '（空）');

console.log('\n语音引擎实测\n');
console.log('【配置】');
console.log(`  配置来源     : ${path.relative(ROOT, ENV_PATH)} + config.json`);
if (v.volc.apiKey) {
  console.log(`  火山鉴权     : 新版 API Key ${mask(v.volc.apiKey, 8)}`);
  console.log(`  资源 ID      : ${v.volc.resourceId}`);
} else if (v.volc.appId || v.volc.token) {
  console.log(`  火山鉴权     : 旧版 APP ID ${mask(v.volc.appId, 4)} + Token ${mask(v.volc.token)}`);
} else {
  console.log('  火山鉴权     : （没填，只走 Edge）');
}
console.log(`  火山音色     : ${v.volc.voiceType}`);
console.log(`  Edge 音色    : ${v.edge.voice}`);
console.log(`  当前状态     : ${voiceStatus(cfg).note}`);
console.log(`  允许的对象   : ${v.ownerOnly === false ? '谁都可能收到' : '只有主人'}${v.privateOnly === false ? '（含群聊）' : '（只私聊）'}`);

async function run(provider, text) {
  const c = structuredClone(cfg);
  c.behavior.voice.provider = provider;
  const t0 = Date.now();
  const r = await synthesize(c, text);
  const ms = Date.now() - t0;
  if (!r.file) return { ok: false, note: r.error ?? '没合成出来', ms };
  const bytes = fs.statSync(r.file).size;
  // 测试产物不留在缓存里，免得占名额
  if (!r.cached) {
    try {
      fs.unlinkSync(r.file);
    } catch {
      /* 删不掉也不影响结论 */
    }
  }
  return {
    ok: true,
    note: `${Math.round(bytes / 1024)}KB · ${(ms / 1000).toFixed(1)}s${r.cached ? '（命中缓存，没走网络）' : ''}`,
    ms,
  };
}

const stamp = Date.now().toString().slice(-4);
const edges = [];

console.log('\n【实测】');
if (!onlyEdge) {
  const volc = await run('volc', `这是火山的测试语音${stamp}`);
  console.log(`  火山  ${volc.ok ? '✓' : '✗'}  ${volc.note}`);
  edges.push(volc);
} else {
  console.log('  火山  —  跳过了（--no-volc）');
}

const edge = await run('edge', `这是微软朗读的测试语音${stamp}`);
console.log(`  Edge  ${edge.ok ? '✓' : '✗'}  ${edge.note}`);

function hint(msg, provider) {
  if (provider === 'edge') {
    if (/403|Sec-MS-GEC|连接失败|websocket/i.test(msg)) {
      return '微软那边间歇性 403（免费接口的老毛病）。再跑一次常常就过了；要是长期不行，就把火山凭证填上';
    }
    if (/timeout|ECONN|ETIMEDOUT|断开/i.test(msg)) return '网络抖了，稍后重试';
    return null;
  }
  if (/凭证没填|都没填/.test(msg)) {
    return '新版控制台填 .env 的 VOLC_TTS_API_KEY（一串 UUID）；旧版填 APP ID + Access Token';
  }
  if (/缺火山 APP ID/.test(msg) || /缺火山 Access Token/.test(msg)) {
    return '旧版控制台 → 语音技术 → 应用管理，APP ID（纯数字）和 Access Token 在同一个页面';
  }
  if (/resource ID is mismatched|55000000/.test(msg)) {
    return '音色和资源 ID 对不上：2.0 要用 *_uranus_bigtts 的音色（或把 VOLC_TTS_RESOURCE 改成 seed-tts-1.0）';
  }
  if (/Invalid X-Api-Key/.test(msg)) {
    return '这把 key 不是语音服务的：新版控制台要在「API Key 管理」里建，复制整串 UUID';
  }
  if (/grant/.test(msg)) return 'APP ID 在系统里查不到授权：确认是语音技术的 APP ID，并且那个应用开通了「语音合成」服务';
  if (/401|403|Unauthorized/i.test(msg)) return '鉴权没过：新版只用 API Key 一把，别再混 APP ID；旧版 APP ID 与 Token 必须成对';
  if (/timeout|ECONN|ETIMEDOUT/i.test(msg)) return '网络问题，稍后重试';
  return null;
}

console.log('\n【结论】');
const volcRes = edges[0];
if (volcRes?.ok) {
  console.log('  火山豆包能用 —— 这就是主引擎，音色最像真人。');
} else if (volcRes) {
  console.log(`  火山还不能用：${volcRes.note}`);
  const h = hint(volcRes.note, 'volc');
  if (h) console.log(`  怎么办：${h}`);
}
if (edge.ok) {
  console.log(`  Edge 能用 —— ${volcRes?.ok ? '火山挂了会自动退到它。' : '所以现在照样能发语音，只是音色一般。'}`);
} else {
  console.log(`  Edge 也不能用：${edge.note}`);
  const h = hint(edge.note, 'edge');
  if (h) console.log(`  怎么办：${h}`);
  console.log('  两个都不行的话，发语音会静默退回打字，聊天不受影响。');
}
console.log('');
