import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import type { Config } from './config.ts';
import { DATA_DIR } from './config.ts';
import { log } from './log.ts';

/**
 * 发语音。
 *
 * 两个引擎：
 *  - volc  火山引擎豆包语音合成（HTTP 非流式，v1，Bearer token，回 base64）
 *  - edge  微软 Edge 朗读（免费，WebSocket，2026-10 换了域名，旧域名一律 403）
 *
 * 默认 auto：填了火山凭证就走火山，没填或失败自动退 Edge；两个都不行就退回文字，
 * 不报错刷屏——宁可不发语音，也不能发一条听不见的。
 */

const CACHE_DIR = path.join(DATA_DIR, 'voice');
const USAGE_PATH = path.join(DATA_DIR, 'voice-usage.json');
/** 缓存最多留多少个 mp3，超了删最旧的 */
const MAX_CACHE_FILES = 200;

export type VoiceSituation = 'night' | 'comfort' | 'goodnight' | 'request';

export type VoiceDecision = {
  allow: boolean;
  situation: VoiceSituation | null;
  /** 给控制台/日志看的一句话理由 */
  why: string;
  /** 对方明确点了语音：这轮务必出声，模型忘了写 [语音] 也替它发 */
  must?: boolean;
};

/**
 * 语气指令：2.0 的「指令遵循」能力。
 * 传给接口的 context_texts，模型照着这段话去调语气，**不念出来、也不计费**。
 * 音色再挑得好，如果照稿子念，还是一股播报味——这段才是把 AI 味压下去的关键。
 * 写的时候照人话写：讲情绪、讲语速、讲场景，别写「请使用温柔语气」这种公文。
 */
export const DEFAULT_TONES: Record<VoiceSituation, string> = {
  night: '你已经很困了，说话有点含糊，声音放轻、放慢，不要播音腔，不要字正腔圆',
  comfort: '你在低声哄人，语气软，稍微有点心疼，句子之间停一下，别急着说完',
  goodnight: '很轻地说，像已经躺下了，带点困意，尾音放软、收得慢一点',
  request: '像随手举着手机跟熟人说话，别端着，句子中间能喘气，尾音别上扬、别像在念稿',
};

/** 情境对应的语气指令；用户在控制台改过就用他的，没改用默认 */
export function toneFor(cfg: Config, situation?: VoiceSituation | null): string {
  const v = cfg.behavior.voice;
  const custom = situation ? v.tones?.[situation] : '';
  const base = (custom || (situation ? DEFAULT_TONES[situation] : '') || v.tone || '').trim();
  // 全局附加：想给所有语音都加一句「像跟熟人聊天」之类的，填在 voice.tone
  return base;
}

/** 对方在难受：这时候说话比打字暖 */
const COMFORT_WORDS = [
  '难受', '难过', '想哭', '哭了', '好累', '累死', '好烦', '烦死', '压力大', '崩溃',
  '失眠', '睡不着', '委屈', '不开心', '心情不好', '撑不住', '郁闷', '焦虑', '失望',
  '好孤单', 'emo', '破防', '心累',
];

/** 睡前那一句 */
const NIGHT_WORDS = ['晚安', '睡了', '去睡', '早点睡', '睡觉了', '好梦', '困了', '抱抱'];

/**
 * 「你让它发」——只要对方明确点了语音，就不看时间、不看情绪。
 * 情境只是「它自己判断该不该出声」，不是拦住你的门。
 */
const REQUEST_WORDS = [
  '发语音', '发条语音', '发个语音', '发段语音', '发个声', '发声音',
  '语音说', '语音回', '语音听', '语音来', '来句语音', '来个语音',
  '说给我听', '念给我听', '说话给我听', '说句给我听',
  '听你声音', '听听声音', '想听你声', '想听你说', '念一下', '念给我',
  '录个音', '发个录音', '来点声音', '用语音',
  // 群里点的更口语的说法（m01095）："我要听语音的…""用语音说…""唱一句"
  '听语音', '要听语音', '语音讲', '语音念', '语音唱',
  '唱一首', '唱首歌', '唱一段', '唱给我听', '唱句',
];

/** 别把「别发语音」「不用语音了」当成下令 */
const REQUEST_NEGATIVE = /(不要|不用|别|甭|不想听|别在|不许)[^，。！？,.!?]{0,6}(语音|声音|念|说给我听|唱)/;

export function isVoiceRequest(text: string): boolean {
  const t = (text ?? '').replace(/\s+/g, '');
  if (!t || t.length > 40) return false;
  if (REQUEST_NEGATIVE.test(t)) return false;
  return REQUEST_WORDS.some((w) => t.includes(w));
}

function hhmmToMinutes(s: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

function inWindow(now: Date, start: string, end: string): boolean {
  const s = hhmmToMinutes(start);
  const e = hhmmToMinutes(end);
  if (s === null || e === null) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  return s <= e ? cur >= s && cur < e : cur >= s || cur < e; // 跨零点
}

// ─────────────────────────── 一天发几条 ───────────────────────────

type Usage = { date: string; count: number };

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function readUsage(): Usage {
  try {
    const u = JSON.parse(fs.readFileSync(USAGE_PATH, 'utf8')) as Usage;
    if (u.date === today()) return { date: u.date, count: Number(u.count) || 0 };
  } catch {
    /* 第一次跑，或者文件坏了 */
  }
  return { date: today(), count: 0 };
}

function bumpUsage(): void {
  const u = readUsage();
  const next = { date: u.date, count: u.count + 1 };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(USAGE_PATH, JSON.stringify(next), 'utf8');
  } catch {
    /* 记不上就算了，不是致命问题 */
  }
}

export function voiceUsageToday(): number {
  return readUsage().count;
}

// ─────────────────────────── 该不该发 ───────────────────────────

export type GateInput = {
  /** 对方刚发来的话（拿来找情绪词 / 找「发语音」这种命令） */
  incoming: string;
  kind: 'private' | 'group' | 'app';
  /** 发消息的人是不是主人。配了 ownerOnly 时不是主人就一律不发 */
  isOwner?: boolean;
  now?: Date;
  /** 已经判定过是不是深夜，省一次计算 */
  isNight?: boolean;
  /** 调用方自己判过「这是在要语音」，传了就以此为准 */
  requested?: boolean;
};

/**
 * 该不该出声。两条路，先看你、再看场合：
 *  1. 你让它发（「发条语音」「说给我听」）—— 这就是命令，不看时间不看情绪，
 *     也不吃每日上限（上限是拦它自己乱发的，不是拦你的）。
 *  2. 它自己判断这是该出声的时候：深夜 / 对方难受 / 睡前。
 * 两条都没命中就打字——语音是调味，不是常态。
 */
export function voiceGate(cfg: Config, input: GateInput): VoiceDecision {
  const v = cfg.behavior.voice;
  if (!v.enabled) return { allow: false, situation: null, why: '语音没开' };
  // 只对主人开口：别人再晚、再喊累也不发语音（默认就是只给主人）
  if (v.ownerOnly && input.isOwner === false) {
    return { allow: false, situation: null, why: '只有主人能让它发语音' };
  }
  if (input.kind === 'group' && v.privateOnly) {
    return { allow: false, situation: null, why: '群里不发语音' };
  }

  const requested = input.requested ?? isVoiceRequest(input.incoming);
  if (v.onRequest && requested && input.isOwner !== false) {
    return { allow: true, situation: 'request', why: '你让它发语音', must: true };
  }

  // 群聊只认「点名要语音」（m01095 选了 A）：不按深夜/情绪自己开口。
  // 放在 onRequest 之后，所以主人点名的那条仍然走上面的命令分支。
  if (input.kind === 'group') {
    return { allow: false, situation: null, why: '群里只在你点名要语音时出声' };
  }

  const now = input.now ?? new Date();
  const used = readUsage();
  if (used.count >= v.maxPerDay) {
    return { allow: false, situation: null, why: `今天已经发了 ${used.count} 条` };
  }

  const text = input.incoming || '';
  const situations = v.situations;

  if (situations.includes('comfort') && COMFORT_WORDS.some((w) => text.includes(w))) {
    return { allow: true, situation: 'comfort', why: '对方状态不好' };
  }
  if (situations.includes('goodnight') && NIGHT_WORDS.some((w) => text.includes(w))) {
    return { allow: true, situation: 'goodnight', why: '睡前那句' };
  }
  if (situations.includes('night') && inWindow(now, v.nightStart, v.nightEnd)) {
    return { allow: true, situation: 'night', why: '深夜' };
  }
  return { allow: false, situation: null, why: '不是该说话的时候' };
}

// ─────────────────────────── 文本清洗 ───────────────────────────

/** 念出来的东西不该带标记、链接、表情 */
export function cleanForSpeech(text: string): string {
  return text
    .replace(/\[[^\]]{0,12}\]/g, '') // [表情] [语音] 之类
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[~～]+/g, '，')
    .replace(/[.。]{3,}/g, '…')
    .replace(/\s+/g, ' ')
    .trim();
}

// ─────────────────────────── 火山引擎 ───────────────────────────

/** 旧版控制台：APP ID + Access Token（v1 接口） */
const VOLC_URL_V1 = 'https://openspeech.bytedance.com/api/v1/tts';
/** 新版控制台：一把 API Key（v3 接口，语音合成 2.0 走这条） */
const VOLC_URL_V3 = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';

/**
 * 从响应里挖音频。
 * v3 的响应不是单个 JSON，而是几个 JSON 对象首尾相接：
 *   {"code":0,"message":"","data":"<一段 base64 音频>"}{"code":0,...}{"code":20000000,"message":"OK","data":null}
 * 长句会被切成好几段，只取第一段就会得到一小截音频，所以这里全部收集再拼起来。
 */
function collectVolcAudio(body: string): { chunks: Buffer[]; code: number | null; message: string } {
  const chunks: Buffer[] = [];
  const re = /"data"\s*:\s*"([A-Za-z0-9+/=]{100,})"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const b = Buffer.from(m[1]!, 'base64');
    if (b.length) chunks.push(b);
  }

  // 报错包的两种样子：{"header":{"code":45000010,"message":"..."}} 和 {"code":55000000,...}
  let code: number | null = null;
  let message = '';
  const hdr = /"header"\s*:\s*\{[^}]*?"code"\s*:\s*(\d+)[^}]*?"message"\s*:\s*"([^"]*)"/.exec(body);
  if (hdr) {
    code = Number(hdr[1]);
    message = hdr[2] ?? '';
  } else {
    const flat = /"code"\s*:\s*(\d{4,9})\s*,\s*"message"\s*:\s*"([^"]*)"/.exec(body);
    // 20000000 是正常结束标记，不是错误
    if (flat && flat[1] !== '20000000') {
      code = Number(flat[1]);
      message = flat[2] ?? '';
    }
  }
  return { chunks, code, message };
}

/** 新版控制台：单头 X-Api-Key + 资源 ID（2.0 音色必须是 *_uranus_bigtts） */
async function volcTtsV3(cfg: Config, text: string, situation?: VoiceSituation | null): Promise<Buffer> {
  const v = cfg.behavior.voice.volc;
  const tone = toneFor(cfg, situation);
  const res = await fetch(VOLC_URL_V3, {
    method: 'POST',
    headers: {
      'X-Api-Key': v.apiKey,
      'X-Api-Resource-Id': v.resourceId,
      'X-Api-Request-Id': crypto.randomUUID(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      user: { uid: 'talkio' },
      req_params: {
        text,
        speaker: v.voiceType,
        audio_params: {
          format: 'mp3',
          sample_rate: 24_000,
          // v3 的语速是 [-50,100] 的百分比，跟 v1 的倍率不是一回事
          ...(v.speedRatio !== 1 ? { speech_rate: Math.round((v.speedRatio - 1) * 100) } : {}),
          ...(cfg.behavior.voice.loudnessRate ? { loudness_rate: cfg.behavior.voice.loudnessRate } : {}),
          ...(v.emotion ? { emotion: v.emotion } : {}),
        },
        // 实测：必须放在 req_params 下、且必须是数组。写成字符串会被静默忽略（跟不加一样）
        ...(tone ? { context_texts: [tone] } : {}),
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });

  const body = await res.text().catch(() => '');
  if (!res.ok) throw new Error(`火山 HTTP ${res.status}${body ? `：${body.slice(0, 160)}` : ''}`);
  const { chunks, code, message } = collectVolcAudio(body);
  if (!chunks.length) {
    // 55000000 = 音色和资源 ID 对不上（2.0 传了 1.0 的音色）；45000010 = key 不对
    throw new Error(`火山返回 ${code ?? '?'}${message ? `：${message}` : '：没有音频'}`);
  }
  const buf = Buffer.concat(chunks);
  if (buf.length < 1000) throw new Error('火山的音频太小，八成是空音频');
  return buf;
}

async function volcTts(cfg: Config, text: string, situation?: VoiceSituation | null): Promise<Buffer> {
  const v = cfg.behavior.voice.volc;
  // 新版 key 优先：一把 key 走 v3，不用凑 APP ID + Token
  if (v.apiKey) return volcTtsV3(cfg, text, situation);

  // 分开报，不然用户只知道"失败"，不知道是缺哪个
  if (!v.appId && !v.token) throw new Error('火山凭证没填（新版填 API Key，旧版填 APP ID + Access Token）');
  if (!v.appId) throw new Error('缺火山 APP ID（旧版控制台 → 语音技术 → 应用管理，纯数字那个）');
  if (!v.token) throw new Error('缺火山 Access Token（和 APP ID 在同一个页面）');
  if (v.voiceType.includes('uranus')) {
    throw new Error(`旧版 v1 接口不认识 2.0 音色 ${v.voiceType}，要换成 *_moon_bigtts 这类 1.0 音色`);
  }

  const body = {
    app: { appid: v.appId, token: v.token, cluster: v.cluster },
    user: { uid: 'talkio' },
    audio: {
      voice_type: v.voiceType,
      encoding: 'mp3',
      speed_ratio: v.speedRatio,
      ...(v.emotion ? { emotion: v.emotion } : {}),
    },
    request: {
      reqid: crypto.randomUUID(),
      text,
      operation: 'query',
    },
  };

  const res = await fetch(VOLC_URL_V1, {
    method: 'POST',
    headers: {
      // 注意：Bearer 和 token 之间是分号，不是空格——写成空格会 401
      Authorization: `Bearer;${v.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });

  if (!res.ok) {
    // 401/403 都在这：把服务端的原话带出来，"Invalid Access Token" 比光秃秃的 401 有用
    const detail = await res.text().catch(() => '');
    throw new Error(`火山 HTTP ${res.status}${detail ? `：${detail.slice(0, 160)}` : ''}`);
  }

  const json = (await res.json()) as { code?: number; message?: string; data?: string };
  // 3000 是成功；其余都是业务错误（音色没授权、额度用完、token 不对）
  if (json.code !== 3000 || !json.data) {
    throw new Error(`火山返回 ${json.code ?? '?'}：${json.message ?? '没有 data'}`);
  }
  const buf = Buffer.from(json.data, 'base64');
  if (buf.length < 1000) throw new Error('火山的音频太小，八成是空音频');
  return buf;
}

// ─────────────────────────── Edge 朗读 ───────────────────────────

const EDGE_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
/** 2026-10 微软迁移后的新域名；旧域名现在一律 403，留着只当最后兜底 */
const EDGE_HOSTS = [
  'wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1',
  'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1',
];
const EDGE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0';

/**
 * 微软要求的防滥用签名：Windows filetime（100ns）向下取整到 5 分钟，拼上令牌取 sha256。
 * 每 5 分钟变一次，算错就是 403。
 */
function secMsGec(): string {
  const WIN_EPOCH = 11644473600n;
  let ticks = BigInt(Math.floor(Date.now() / 1000)) + WIN_EPOCH;
  ticks -= ticks % 300n;
  ticks *= 10_000_000n;
  return crypto.createHash('sha256').update(`${ticks}${EDGE_TOKEN}`, 'utf8').digest('hex').toUpperCase();
}

function ssml(text: string, voice: string, rate: string, pitch: string): string {
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return (
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>` +
    `<voice name='${voice}'><prosody pitch='${pitch}' rate='${rate}' volume='+0%'>${esc}</prosody></voice></speak>`
  );
}

function edgeTts(cfg: Config, text: string): Promise<Buffer> {
  const e = cfg.behavior.voice.edge;
  // 每次尝试都重新生成：ConnectionId 要新，Sec-MS-GEC 也可能刚好跨了 5 分钟窗口
  const buildQuery = () =>
    new URLSearchParams({
      // 新域名认这个；旧域名认 TrustedClientToken，两个都带上互不影响
      'Ocp-Apim-Subscription-Key': EDGE_TOKEN,
      TrustedClientToken: EDGE_TOKEN,
      'Sec-MS-GEC': secMsGec(),
      'Sec-MS-GEC-Version': '1-143.0.3650.96',
      ConnectionId: crypto.randomUUID().replace(/-/g, ''),
    });

  const attempt = (host: string): Promise<Buffer> =>
    new Promise<Buffer>((resolve, reject) => {
      const ws = new WebSocket(`${host}?${buildQuery()}`, {
        headers: {
          Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
          'User-Agent': EDGE_UA,
          Pragma: 'no-cache',
          'Cache-Control': 'no-cache',
        },
        handshakeTimeout: 10_000,
      });

      const chunks: Buffer[] = [];
      let done = false;
      const finish = (err: Error | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          /* 已经关了 */
        }
        if (err) reject(err);
        else if (!chunks.length) reject(new Error('Edge 没返回音频'));
        else resolve(Buffer.concat(chunks));
      };
      const timer = setTimeout(() => finish(new Error('Edge 合成超时')), 12_000);

      ws.on('open', () => {
        // 1) 先声明要什么格式：只有这三种服务端认，发 riff/raw 会被 1007 断开
        ws.send(
          `X-Timestamp:${new Date().toISOString()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
            `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}`,
        );
        // 2) 再发 SSML
        ws.send(
          `X-RequestId:${crypto.randomUUID().replace(/-/g, '')}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${new Date().toISOString()}\r\nPath:ssml\r\n\r\n` +
            ssml(text, e.voice, e.rate, e.pitch),
        );
      });

      ws.on('message', (raw, isBinary) => {
        if (!isBinary) {
          const s = raw.toString();
          if (s.includes('Path:turn.end')) finish(null);
          return;
        }
        const buf = raw as Buffer;
        // 二进制帧：前 2 字节是大端 header 长度，跳过 header 才是 mp3
        const headerLen = buf.readUInt16BE(0);
        const payload = buf.subarray(2 + headerLen);
        if (payload.length) chunks.push(payload);
      });

      ws.on('error', (err) => finish(new Error(`Edge 连接失败：${(err as Error).message}`)));
      ws.on('close', () => {
        // 有时候不给 turn.end 直接关，有音频就当成功
        if (!done && chunks.length) finish(null);
        else if (!done) finish(new Error('Edge 提前断开'));
      });
    });

  return (async () => {
    // 微软这边 403 是间歇性的（实测三次里成一次），重试比换域名管用
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const deadline = Date.now() + 16_000;
    let lastErr: Error | null = null;
    for (let round = 0; round < 3; round++) {
      for (const host of EDGE_HOSTS) {
        if (Date.now() > deadline) break;
        try {
          return await attempt(host);
        } catch (err) {
          lastErr = err as Error;
        }
        if (Date.now() > deadline) break;
        await sleep(250 + round * 350 + Math.random() * 200);
      }
      if (Date.now() > deadline) break;
    }
    throw lastErr ?? new Error('Edge 合成失败');
  })();
}

// ─────────────────────────── 缓存 + 入口 ───────────────────────────

function cacheKey(cfg: Config, text: string, situation?: VoiceSituation | null): string {
  const v = cfg.behavior.voice;
  // 语气/语速也算进 key：同一句「晚安」用哄人的语气和用困倦的语气，音频不是一回事
  const tone = v.volc.apiKey ? toneFor(cfg, situation) : '';
  const tag = `${v.provider}|${v.volc.voiceType}|${v.edge.voice}|${v.volc.speedRatio}|${v.loudnessRate ?? 0}|${tone}|${text}`;
  return crypto.createHash('sha1').update(tag).digest('hex').slice(0, 16);
}

function pruneCache(): void {
  try {
    const files = fs
      .readdirSync(CACHE_DIR)
      .filter((f) => f.endsWith('.mp3'))
      .map((f) => ({ f, t: fs.statSync(path.join(CACHE_DIR, f)).mtimeMs }))
      .sort((a, b) => a.t - b.t);
    for (const { f } of files.slice(0, Math.max(0, files.length - MAX_CACHE_FILES))) {
      fs.unlinkSync(path.join(CACHE_DIR, f));
    }
  } catch {
    /* 清缓存失败不影响发送 */
  }
}

export type SynthResult = {
  /** 本地 mp3 绝对路径，发不出去就是 null */
  file: string | null;
  provider: 'volc' | 'edge' | null;
  cached: boolean;
  error?: string;
};

/**
 * 把一句话合成成 mp3。失败不抛异常，返回 file: null 让调用方退回文字。
 * situation 决定用哪条语气指令（深夜/哄人/睡前各不一样），不传就用全局语气。
 */
export async function synthesize(
  cfg: Config,
  rawText: string,
  situation?: VoiceSituation | null,
): Promise<SynthResult> {
  const v = cfg.behavior.voice;
  let text = cleanForSpeech(rawText);

  if (!text) return { file: null, provider: null, cached: false, error: '空文本' };
  if (text.length > v.maxChars) {
    // 太长就只念前面那一口，别为了长度整条退回打字（尤其是对方点名要语音的时候）
    const cut = text.slice(0, v.maxChars);
    const at = Math.max(
      cut.lastIndexOf('。'), cut.lastIndexOf('，'), cut.lastIndexOf('？'),
      cut.lastIndexOf('！'), cut.lastIndexOf('、'), cut.lastIndexOf('；'),
    );
    text = (at >= Math.floor(v.maxChars * 0.4) ? cut.slice(0, at) : cut).trim();
    if (!text) return { file: null, provider: null, cached: false, error: '空文本' };
    log.think(`语音文本 ${rawText.length} 字，超过 ${v.maxChars}，只念前 ${text.length} 字`);
  }

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const file = path.join(CACHE_DIR, `${cacheKey(cfg, text, situation)}.mp3`);
  if (fs.existsSync(file) && fs.statSync(file).size > 1000) {
    return { file, provider: null, cached: true };
  }

  const hasVolc = Boolean(v.volc.apiKey || (v.volc.appId && v.volc.token));
  const order: Array<'volc' | 'edge'> =
    v.provider === 'volc'
      ? ['volc']
      : v.provider === 'edge'
        ? ['edge']
        : hasVolc
          ? ['volc', 'edge']
          : ['edge'];

  const errors: string[] = [];
  for (const provider of order) {
    try {
      const buf = provider === 'volc' ? await volcTts(cfg, text, situation) : await edgeTts(cfg, text);
      fs.writeFileSync(file, buf);
      pruneCache();
      // 时长也打出来：一句 6 个字只有 1 秒，QQ 那头很容易"听着像被吞了半句"
      const kbps = provider === 'volc' ? 64 : 48;
      const sec = (buf.length * 8) / (kbps * 1000);
      log.ok(
        `语音合成好了（${provider}，${Math.round(buf.length / 1024)}KB ≈ ${sec.toFixed(1)}s）：${text.slice(0, 20)}`,
      );
      if (sec < 0.9) log.warn(`这条只有 ${sec.toFixed(1)} 秒，太短了，听起来像半句`);
      return { file, provider, cached: false };
    } catch (err) {
      errors.push(`${provider}: ${(err as Error).message}`);
    }
  }

  const error = errors.join(' / ');
  if (!v.quietFallback) log.warn(`语音没合成出来，这条改成打字：${error}`);
  return { file: null, provider: null, cached: false, error };
}

/** 合成成功就记一笔，用于 maxPerDay */
export function noteVoiceSent(): void {
  bumpUsage();
}


/** 两个引擎都配好没有——给控制台和 /语音 指令用 */
export function voiceStatus(cfg: Config): { ready: boolean; note: string } {
  const v = cfg.behavior.voice;
  if (!v.enabled) return { ready: false, note: '语音关着（behavior.voice.enabled）' };
  const hasKey = Boolean(v.volc.apiKey);
  const hasApp = Boolean(v.volc.appId);
  const hasToken = Boolean(v.volc.token);
  const volcName = `火山 2.0（${v.volc.voiceType}）`;

  if (hasKey) {
    return { ready: true, note: v.provider === 'edge' ? 'Edge 朗读（火山 key 有，但 provider 写死了 edge）' : `${volcName} → Edge 兜底` };
  }
  // 常见半步状态：token 抄来了、APP ID 忘了——直接说出来，省得来回试
  if (hasToken && !hasApp) return { ready: true, note: 'Edge 朗读（火山的 token 有了，还差 APP ID）' };
  if (hasApp && !hasToken) return { ready: true, note: 'Edge 朗读（火山的 APP ID 有了，还差 Access Token）' };
  if (v.provider === 'volc') return { ready: false, note: '选了火山但凭证不全' };
  if (v.provider === 'edge') return { ready: true, note: 'Edge 朗读（免费）' };
  return { ready: true, note: 'Edge 朗读（免费，没配火山）' };
}

// ─────────────────────── 音色清单 / 试听（控制台用） ───────────────────────

export type VoiceGroup = 'role' | 'daily' | 'male' | 'fun';

export type VoicePreset = {
  /** 就是传给接口的 speaker */
  id: string;
  name: string;
  note: string;
  gender: '女' | '男';
  /** role=角色扮演（情绪最浓、AI 味最淡）；daily=日常；male=男声；fun=配音搞怪 */
  group: VoiceGroup;
  /** 情绪张力 1~3。1 接近播报，越往上起伏越大——想不 AI 味就往 3 挑 */
  drama: 1 | 2 | 3;
};

/**
 * 语音合成 2.0 里实测能用的音色（2026-10-30 拿真 key 逐个打过一遍）。
 * 只收 2.0 的：要么带 _uranus，要么是 ICL_uranus_* / saturn_*_tob。
 * 带 _moon / _jupiter 的是 1.0 的，配 seed-tts-2.0 会报 resource ID is mismatched。
 *
 * 为什么 role 这一组放最前面：ICL 系列本来就是给角色扮演练的，
 * 同一句话的起伏比通用音色大得多，是「听着像 AI」和「听着像个人」的分界。
 */
export const VOICE_PRESETS: VoicePreset[] = [
  // ── 角色扮演（情绪浓，最不像播报）──
  { id: 'ICL_uranus_zh_female_aojiaonvyou_tob', name: '傲娇女友', note: '嘴硬心软，尾音会翘一下', gender: '女', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_female_bingjiaojiejie_tob', name: '病娇姐姐', note: '黏、慢、有点危险的温柔', gender: '女', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_female_bingjiaomengmei_tob', name: '病娇萌妹', note: '甜的底下压着点执念', gender: '女', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_female_xiemeinvwang_tob', name: '邪魅女王', note: '低、慢，带笑的那种', gender: '女', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_female_jiaohannvwang_tob', name: '娇憨女王', note: '又娇又横，气音多', gender: '女', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_female_jiaoruoluoli_tob', name: '娇弱萝莉', note: '软、小，气声明显', gender: '女', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_female_wumeiyujie_tob', name: '妩媚御姐', note: '慢，尾音往下压', gender: '女', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_female_xingganyujie_tob', name: '性感御姐', note: '更低更哑，适合深夜', gender: '女', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_female_chuliannvyou_tob', name: '初恋女友', note: '干净、有点拘谨', gender: '女', group: 'role', drama: 2 },
  { id: 'ICL_uranus_zh_female_wenroubaiyueguang_tob', name: '温柔白月光', note: '轻、稳，不抢话', gender: '女', group: 'role', drama: 2 },
  { id: 'ICL_uranus_zh_female_tiexinguimi_tob', name: '贴心闺蜜', note: '像在电话那头听你讲话', gender: '女', group: 'role', drama: 2 },
  { id: 'ICL_uranus_zh_female_chengshujiejie_tob', name: '成熟姐姐', note: '松弛，带点笑意', gender: '女', group: 'role', drama: 2 },
  { id: 'ICL_uranus_zh_female_qinglenggaoya_tob', name: '清冷高雅', note: '淡、不热络', gender: '女', group: 'role', drama: 2 },
  { id: 'ICL_uranus_zh_female_huoponvhai_tob', name: '活泼女孩', note: '起伏大，爱笑', gender: '女', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_female_ruanmengtangtang_tob', name: '软萌糖糖', note: '软，句尾化开', gender: '女', group: 'role', drama: 2 },
  { id: 'ICL_uranus_zh_female_yuanqitianmei_tob', name: '元气甜妹', note: '亮，冲，带劲', gender: '女', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_female_tianmeihuopo_tob', name: '甜美活泼', note: '甜但不腻', gender: '女', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_female_zhixinjiejie_tob', name: '知心姐姐', note: '慢条斯理，会安慰人', gender: '女', group: 'role', drama: 2 },
  { id: 'ICL_uranus_zh_female_aomanjiaosheng_tob', name: '傲慢娇声', note: '挑剔感，带鼻音', gender: '女', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_female_wenrounvshen_tob', name: '温柔女神', note: '圆润、克制', gender: '女', group: 'role', drama: 2 },
  { id: 'ICL_uranus_zh_female_chunzhenshaonv_tob', name: '纯真少女', note: '没修饰感，像真人在说', gender: '女', group: 'role', drama: 2 },
  { id: 'ICL_uranus_zh_male_badaozongcai_tob', name: '霸道总裁', note: '低、短句、不容置疑', gender: '男', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_male_zhenbiandiyu_tob', name: '枕边低语', note: '贴着耳朵说话的气声', gender: '男', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_male_cixingnansang_tob', name: '磁性男嗓', note: '胸腔共鸣，慢', gender: '男', group: 'role', drama: 2 },
  { id: 'ICL_uranus_zh_male_bingjiaogege_tob', name: '病娇哥哥', note: '温柔里带压迫感', gender: '男', group: 'role', drama: 3 },
  { id: 'ICL_uranus_zh_male_aojiaogongzi_tob', name: '傲娇公子', note: '端着，嘴硬', gender: '男', group: 'role', drama: 3 },

  // ── 日常女声 ──
  { id: 'zh_female_vv_uranus_bigtts', name: 'vv', note: '通用女声，干净', gender: '女', group: 'daily', drama: 1 },
  { id: 'zh_female_xiaohe_uranus_bigtts', name: '小何', note: '邻家、自然', gender: '女', group: 'daily', drama: 1 },
  { id: 'zh_female_tianmeixiaoyuan_uranus_bigtts', name: '甜美小源', note: '甜，撒娇时好听', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_qingxinnvsheng_uranus_bigtts', name: '清新女声', note: '轻，气泡少', gender: '女', group: 'daily', drama: 1 },
  { id: 'zh_female_wenrouxiaoya_uranus_bigtts', name: '温柔小雅', note: '慢、软，适合哄人', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_linjianvhai_uranus_bigtts', name: '邻家女孩', note: '平实、日常', gender: '女', group: 'daily', drama: 1 },
  { id: 'zh_female_shuangkuaisisi_uranus_bigtts', name: '爽快思思', note: '语速偏快、利落', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_gaolengyujie_uranus_bigtts', name: '高冷御姐', note: '冷一点，别惹我那种', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_meilinvyou_uranus_bigtts', name: '魅力女友', note: '黏，尾音软', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_roumeinvyou_uranus_bigtts', name: '柔美女友', note: '更轻更慢', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_cancan_uranus_bigtts', name: '知性灿灿', note: '稳，字正腔圆（偏播音）', gender: '女', group: 'daily', drama: 1 },
  { id: 'zh_female_sajiaoxuemei_uranus_bigtts', name: '撒娇学妹', note: '上扬，爱拖音', gender: '女', group: 'daily', drama: 3 },
  { id: 'zh_female_gufengshaoyu_uranus_bigtts', name: '古风少御', note: '古装剧那种腔调', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_tvbnv_uranus_bigtts', name: 'TVB女声', note: '港剧译制味', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_gujie_uranus_bigtts', name: '顾姐', note: '干脆，有点凶', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_linxiao_uranus_bigtts', name: '林潇', note: '清亮，年轻', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_lingling_uranus_bigtts', name: '玲玲姐姐', note: '亲切，像熟人', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_mengyatou_uranus_bigtts', name: '萌丫头', note: '小，带鼻音', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_qiaopinv_uranus_bigtts', name: '俏皮女声', note: '跳脱，尾音往上', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_qingchezizi_uranus_bigtts', name: '清澈梓梓', note: '透亮，不拖', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_tianmeitaozi_uranus_bigtts', name: '甜美桃子', note: '果汁感，甜', gender: '女', group: 'daily', drama: 2 },
  { id: 'zh_female_liuchangnv_uranus_bigtts', name: '流畅女声', note: '顺，像念稿', gender: '女', group: 'daily', drama: 1 },
  { id: 'zh_female_wenjingmaomao_uranus_bigtts', name: '文静毛毛', note: '轻，话少的感觉', gender: '女', group: 'daily', drama: 1 },
  { id: 'saturn_zh_female_keainvsheng_tob', name: '可爱女生', note: '圆，软，无攻击性', gender: '女', group: 'daily', drama: 2 },
  { id: 'saturn_zh_female_tiaopigongzhu_tob', name: '调皮公主', note: '故意气你那种', gender: '女', group: 'daily', drama: 3 },

  // ── 男声 ──
  { id: 'zh_male_shaonianzixin_uranus_bigtts', name: '少年梓辛', note: '少年感男声', gender: '男', group: 'male', drama: 2 },
  { id: 'zh_male_wennuanahu_uranus_bigtts', name: '温暖阿虎', note: '温和大哥', gender: '男', group: 'male', drama: 2 },
  { id: 'zh_male_ruyayichen_uranus_bigtts', name: '儒雅逸辰', note: '斯文、偏成熟', gender: '男', group: 'male', drama: 1 },
  { id: 'zh_male_yuanboxiaoshu_uranus_bigtts', name: '渊博小叔', note: '大叔感，稳', gender: '男', group: 'male', drama: 1 },
  { id: 'zh_male_m191_uranus_bigtts', name: '云舟', note: '沉稳大气，通用', gender: '男', group: 'male', drama: 1 },
  { id: 'zh_male_taocheng_uranus_bigtts', name: '小天', note: '年轻，轻快', gender: '男', group: 'male', drama: 2 },
  { id: 'zh_male_qingcang_uranus_bigtts', name: '擎苍', note: '有声书男主腔', gender: '男', group: 'male', drama: 2 },
  { id: 'zh_male_silang_uranus_bigtts', name: '四郎', note: '戏腔，起伏夸张', gender: '男', group: 'male', drama: 3 },
  { id: 'zh_male_shenyeboke_uranus_bigtts', name: '深夜播客', note: '电台夜话那种低音', gender: '男', group: 'male', drama: 2 },
  { id: 'zh_male_lanyinmianbao_uranus_bigtts', name: '懒音绵宝', note: '懒得使劲，正好不像 AI', gender: '男', group: 'male', drama: 3 },
  { id: 'zh_male_fanjuanqingnian_uranus_bigtts', name: '反卷青年', note: '散漫，带口气', gender: '男', group: 'male', drama: 2 },
  { id: 'zh_male_kailangxuezhang_uranus_bigtts', name: '开朗学长', note: '阳光，上扬', gender: '男', group: 'male', drama: 2 },
  { id: 'zh_male_xuanyijieshuo_uranus_bigtts', name: '悬疑解说', note: '压着嗓子讲', gender: '男', group: 'male', drama: 2 },
  { id: 'zh_male_baqiqingshu_uranus_bigtts', name: '霸气青叔', note: '硬，沉', gender: '男', group: 'male', drama: 2 },
  { id: 'saturn_zh_male_shuanglangshaonian_tob', name: '爽朗少年', note: '明亮，少年气', gender: '男', group: 'male', drama: 2 },

  // ── 配音搞怪 ──
  { id: 'zh_female_jiaochuannv_uranus_bigtts', name: '娇喘女声', note: '气声很重，别乱用', gender: '女', group: 'fun', drama: 3 },
  { id: 'zh_female_popo_uranus_bigtts', name: '婆婆', note: '老太太腔', gender: '女', group: 'fun', drama: 3 },
  { id: 'zh_female_yingtaowanzi_uranus_bigtts', name: '樱桃丸子', note: '动画小丸子，很跳', gender: '女', group: 'fun', drama: 3 },
  { id: 'zh_female_nvleishen_uranus_bigtts', name: '女雷神', note: '喊出来的那种', gender: '女', group: 'fun', drama: 3 },
  { id: 'zh_male_xionger_uranus_bigtts', name: '熊二', note: '憨，拖音', gender: '男', group: 'fun', drama: 3 },
  { id: 'zh_male_sunwukong_uranus_bigtts', name: '猴哥', note: '一股猴味', gender: '男', group: 'fun', drama: 3 },
];

/** Edge 这边常用的中文音色（免费那条腿） */
export const EDGE_VOICES = [
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓 · 温柔女声' },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊 · 活泼女声' },
  { id: 'zh-CN-XiaomoNeural', name: '晓墨 · 温婉女声' },
  { id: 'zh-CN-YunxiNeural', name: '云希 · 年轻男声' },
  { id: 'zh-CN-YunjianNeural', name: '云健 · 沉稳男声' },
  { id: 'zh-CN-YunyangNeural', name: '云扬 · 播报男声' },
];

/** 缓存占了多少——控制台显示用 */
export function voiceCacheStats(): { count: number; bytes: number } {
  try {
    const files = fs.readdirSync(CACHE_DIR).filter((f) => f.endsWith('.mp3'));
    let bytes = 0;
    for (const f of files) {
      try {
        bytes += fs.statSync(path.join(CACHE_DIR, f)).size;
      } catch {
        /* 刚好被删了 */
      }
    }
    return { count: files.length, bytes };
  } catch {
    return { count: 0, bytes: 0 };
  }
}

/**
 * 控制台试听：换一个音色念同一句，**不写缓存、不计入一天配额**。
 * 只走指定的那个引擎，失败就把原因抛出去（试听时不该悄悄降级，不然你以为在听火山其实是 Edge）。
 * tone 给了就用这句当语气指令（能当场听出「有语气」和「没语气」差多少）。
 */
export async function previewVoice(
  cfg: Config,
  opts: {
    text?: string;
    speaker?: string;
    edgeVoice?: string;
    provider?: 'volc' | 'edge';
    /** 直接指定语气指令；不传就按 situation / 现有配置 */
    tone?: string | null;
    situation?: VoiceSituation | null;
    speedRatio?: number;
  } = {},
): Promise<{ buf: Buffer; provider: 'volc' | 'edge' }> {
  const text = cleanForSpeech(opts.text ?? '晚安，早点睡，明天记得吃早饭。').slice(0, 60) || '在呢';
  const provider = opts.provider ?? (cfg.behavior.voice.volc.apiKey ? 'volc' : 'edge');

  const c = structuredClone(cfg);
  if (opts.speaker) c.behavior.voice.volc.voiceType = opts.speaker;
  if (opts.edgeVoice) c.behavior.voice.edge.voice = opts.edgeVoice;
  if (typeof opts.speedRatio === 'number') c.behavior.voice.volc.speedRatio = opts.speedRatio;

  let sit: VoiceSituation | null = opts.situation ?? 'goodnight';
  if (opts.tone !== undefined && opts.tone !== null) {
    const t = opts.tone.trim();
    c.behavior.voice.tones = { request: t, night: t, comfort: t, goodnight: t };
    c.behavior.voice.tone = t;
    // 传空字符串是「故意不要语气」（裸音色对比），这时要绕过默认语气兜底
    if (!t) sit = null;
  }

  if (provider === 'volc') return { buf: await volcTts(c, text, sit), provider: 'volc' };
  return { buf: await edgeTts(c, text), provider: 'edge' };
}
