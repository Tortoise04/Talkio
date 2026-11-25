import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { type Config, saveConfig, deepMerge } from '../config.ts';
import type { Store } from '../store/store.ts';
import { readPersona, writePersona, PERSONA_PATH } from '../store/persona.ts';
import type { OneBotClient } from '../onebot/client.ts';
import type { ActivityEvent } from '../agent/runner.ts';
import { log } from '../log.ts';
import type { Health } from '../health.ts';
import {
  DEFAULT_TONES,
  EDGE_VOICES,
  VOICE_PRESETS,
  previewVoice,
  voiceCacheStats,
  voiceStatus,
  voiceUsageToday,
} from '../agent/voice.ts';

export type ConsoleDeps = {
  cfg: Config;
  store: Store;
  client: OneBotClient;
  health: Health;
  getSelf: () => { selfId: number; selfName: string; online: boolean };
  activity: ActivityEvent[];
  /** 控制台自己发的消息也要进「动态」，否则手动发的在记录里查不到 */
  emitActivity?: (ev: ActivityEvent) => void;
  onRestart?: () => void;
  supervised?: boolean;
};

const UI_PATH = path.join(import.meta.dirname, 'ui.html');

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const COOKIE = 'dyu_console';

function json(res: http.ServerResponse, code: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 2 * 1024 * 1024) throw new Error('请求体过大');
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

export function startConsole(deps: ConsoleDeps): http.Server {
  const { cfg, store, client } = deps;

  // 默认只听本机。要局域网访问就 console.host=0.0.0.0，但必须带 token，
  // 否则等于把「能发消息、能改人设」的后门摊在园区网上。
  let host = (cfg.console.host || '127.0.0.1').trim() || '127.0.0.1';
  const token = (cfg.console.token || '').trim();
  if (!LOOPBACK.has(host) && !token) {
    log.error('控制台配置错误', `host=${host} 但没设 console.token，已退回只听 127.0.0.1`);
    host = '127.0.0.1';
  }
  const gated = !LOOPBACK.has(host) || (host === '127.0.0.1' && token !== '');

  function tokenOk(given: string): boolean {
    if (!token || !given || given.length !== token.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
    } catch {
      return false;
    }
  }

  function cookieToken(req: http.IncomingMessage): string {
    for (const part of String(req.headers.cookie ?? '').split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      if (part.slice(0, i).trim() !== COOKIE) continue;
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return '';
      }
    }
    return '';
  }

  function isLocalReq(req: http.IncomingMessage): boolean {
    const a = req.socket.remoteAddress ?? '';
    return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const route = url.pathname;

    // 口令门：首页带 ?t=<token> 换成 cookie 后跳回干净地址；其它路由带 ?t= 就直接放行这一次
    // （预览面板、命令行这类不存 cookie 的客户端也能用）
    if (gated) {
      const q = url.searchParams.get('t') ?? '';
      if (tokenOk(q)) {
        res.setHeader(
          'set-cookie',
          `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`,
        );
        if (req.method === 'GET' && (route === '/' || route === '/index.html')) {
          const rest = new URL(url.toString());
          rest.searchParams.delete('t');
          res.writeHead(302, { location: rest.pathname + rest.search });
          res.end();
          return;
        }
      } else if (!tokenOk(cookieToken(req))) {
        const port = cfg.console.port;
        if (route.startsWith('/api/')) {
          json(res, 401, { error: `需要口令：/?t=<console.token>（这台机器上可用 http://127.0.0.1:${port}/?t=…）` });
        } else if (isLocalReq(req)) {
          // 本机访问：直接把能点的链接给出来，省得去 config.json 里翻 token
          const link = `/?t=${encodeURIComponent(token)}`;
          const html = `<!doctype html><meta charset="utf-8"><title>Dyu · 需要口令</title>
<style>
  body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
       background:#080a0c;color:#e8e4dc;font:14px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
  .card{max-width:420px;padding:28px 32px;border:1px solid #24282c;border-radius:14px;background:#0e1114}
  h1{margin:0 0 10px;font-size:16px;font-weight:600;color:#e3b472}
  p{margin:0 0 12px;color:#9aa1a8}
  a{display:inline-block;margin:6px 0 12px;padding:9px 16px;border-radius:9px;
    background:#e3b472;color:#15181b;font-weight:600;text-decoration:none}
  small{color:#666e75}
</style>
<div class="card">
  <h1>这个控制台设了口令</h1>
  <p>点下面的按钮进去，浏览器会记住 30 天，之后直接开 127.0.0.1:${port} 就行。</p>
  <a href="${link}">进入控制台</a>
  <p><small>这个入口只在这台机器上（127.0.0.1）才会显示；局域网访问要用带口令的完整地址。</small></p>
</div>`;
          res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(html);
        } else {
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          res.end(`需要口令：http://<这台机器的IP>:${port}/?t=<console.token>`);
        }
        return;
      }
    }

    try {
      if (req.method === 'GET' && (route === '/' || route === '/index.html')) {
        const html = fs.readFileSync(UI_PATH, 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && route === '/api/state') {
        const self = deps.getSelf();
        const chats = [...store.chats.values()]
          .sort((a, b) => b.lastActive - a.lastActive)
          .slice(0, 60)
          .map((c) => ({
            key: c.key,
            id: c.id,
            kind: c.kind,
            name: c.name,
            turns: c.turns,
            lastActive: c.lastActive,
            muted: Boolean(store.state.muted[c.key]),
            owner:
              c.kind === 'private' &&
              String(cfg.behavior.owner || '')
                .split(/[,，;；\s]+/)
                .map((x) => x.trim())
                .filter(Boolean)
                .includes(String(c.id)),
            facts: c.facts.slice(-8),
            messages: c.messages.slice(-14),
          }));
        json(res, 200, {
          self,
          paused: store.state.paused,
          chats,
          // 多给一些：前端只显示最近 60 条，但各个筛选（尤其"发"）要能在更长的
          // 时间窗里找到东西，不然稀疏的"我：xxx"会被收/跳过冲没
          activity: deps.activity.slice(-400),
          model: cfg.llm.model,
          personaPath: PERSONA_PATH,
        });
        return;
      }

      if (req.method === 'GET' && route === '/api/health') {
        json(res, 200, deps.health.snapshot({
          wsOnline: client.online,
          qqOnline: deps.getSelf().online,
          paused: store.state.paused,
        }));
        return;
      }

      if (req.method === 'POST' && route === '/api/restart') {
        if (!deps.supervised) {
          json(res, 409, { error: '现在是直接跑的，没有守护进程会把它拉回来。关掉窗口用 start.bat 起才有这功能。' });
          return;
        }
        json(res, 200, { ok: true, note: '重启中，守护进程会在 1 秒内拉起来' });
        deps.onRestart?.();
        return;
      }

      if (req.method === 'GET' && route === '/api/persona') {
        json(res, 200, { text: fs.readFileSync(PERSONA_PATH, 'utf8') });
        return;
      }

      if (req.method === 'POST' && route === '/api/persona') {
        const body = (await readBody(req)) as { text?: string };
        if (typeof body.text !== 'string' || !body.text.trim()) {
          json(res, 400, { error: '人设不能为空' });
          return;
        }
        writePersona(body.text);
        log.ok('人设已更新');
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'GET' && route === '/api/config') {
        json(res, 200, { behavior: cfg.behavior, debug: cfg.debug });
        return;
      }

      if (req.method === 'POST' && route === '/api/config') {
        const body = (await readBody(req)) as { behavior?: unknown; debug?: unknown };
        const patch: Record<string, unknown> = {};
        if (body.behavior) patch.behavior = body.behavior;
        if (body.debug) patch.debug = body.debug;
        if (!patch.behavior && !patch.debug) {
          json(res, 400, { error: '没有可更新的字段' });
          return;
        }
        // 合并到运行中的 cfg 对象（原地刷顶层字段，行为参数立即生效）
        const merged = deepMerge(cfg, patch);
        Object.assign(cfg, merged);
        saveConfig(cfg);
        log.ok('配置已更新（控制台）');
        json(res, 200, { ok: true, note: '行为参数已立即生效；连接/端口类改动需重启' });
        return;
      }

      // ── 语音：读状态 + 音色清单 ───────────────────────────
      if (req.method === 'GET' && route === '/api/voice') {
        const v = cfg.behavior.voice;
        json(res, 200, {
          // 不把 key/token 原样送到浏览器，只给个能认出来的前缀
          voice: {
            enabled: v.enabled,
            provider: v.provider,
            ownerOnly: v.ownerOnly,
            privateOnly: v.privateOnly,
            situations: v.situations,
            onRequest: v.onRequest,
            nightStart: v.nightStart,
            nightEnd: v.nightEnd,
            maxPerDay: v.maxPerDay,
            maxChars: v.maxChars,
            quietFallback: v.quietFallback,
            tones: { ...v.tones },
            tone: v.tone,
            loudnessRate: v.loudnessRate,
            volc: {
              voiceType: v.volc.voiceType,
              resourceId: v.volc.resourceId,
              emotion: v.volc.emotion,
              speedRatio: v.volc.speedRatio,
            },
            edge: { voice: v.edge.voice },
          },
          keyHint: v.volc.apiKey ? `${v.volc.apiKey.slice(0, 8)}…` : '',
          hasKey: Boolean(v.volc.apiKey),
          hasOldAuth: Boolean(v.volc.appId && v.volc.token),
          status: voiceStatus(cfg),
          usage: voiceUsageToday(),
          cache: voiceCacheStats(),
          presets: VOICE_PRESETS,
          edgeVoices: EDGE_VOICES,
          defaultTones: DEFAULT_TONES,
          // .env 里的这些会盖掉控制台的设置，得让用户看见，不然改了不生效还以为坏了
          envOverride: {
            voiceType: (process.env.VOLC_TTS_VOICE ?? '').trim(),
            edgeVoice: (process.env.EDGE_TTS_VOICE ?? '').trim(),
          },
        });
        return;
      }

      // ── 语音：保存（只认白名单字段，避免把 key 覆盖成空）────
      if (req.method === 'POST' && route === '/api/voice') {
        const body = (await readBody(req)) as { voice?: Record<string, unknown> };
        const p = body.voice ?? {};
        const v = cfg.behavior.voice;
        const num = (x: unknown): number | null =>
          typeof x === 'number' && Number.isFinite(x) ? x : null;
        const bool = (x: unknown): boolean | null => (typeof x === 'boolean' ? x : null);
        const str = (x: unknown): string | null => (typeof x === 'string' ? x : null);
        const hhmm = (x: unknown): string | null =>
          typeof x === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(x) ? x : null;

        if (bool(p.enabled) !== null) v.enabled = Boolean(p.enabled);
        if (bool(p.ownerOnly) !== null) v.ownerOnly = Boolean(p.ownerOnly);
        if (bool(p.privateOnly) !== null) v.privateOnly = Boolean(p.privateOnly);
        if (bool(p.quietFallback) !== null) v.quietFallback = Boolean(p.quietFallback);
        if (bool(p.onRequest) !== null) v.onRequest = Boolean(p.onRequest);
        if (str(p.provider) && ['auto', 'volc', 'edge'].includes(String(p.provider))) {
          v.provider = p.provider as 'auto' | 'volc' | 'edge';
        }
        if (Array.isArray(p.situations)) {
          const ok = p.situations.filter((s): s is 'night' | 'comfort' | 'goodnight' =>
            s === 'night' || s === 'comfort' || s === 'goodnight',
          );
          v.situations = [...new Set(ok)];
        }
        if (hhmm(p.nightStart)) v.nightStart = String(p.nightStart);
        if (hhmm(p.nightEnd)) v.nightEnd = String(p.nightEnd);
        if (num(p.maxPerDay) !== null) v.maxPerDay = Math.max(1, Math.min(100, Math.round(Number(p.maxPerDay))));
        if (num(p.maxChars) !== null) v.maxChars = Math.max(10, Math.min(300, Math.round(Number(p.maxChars))));
        if (str(p.tone) !== null) v.tone = String(p.tone).slice(0, 200);
        if (num(p.loudnessRate) !== null) {
          v.loudnessRate = Math.max(-50, Math.min(100, Math.round(Number(p.loudnessRate))));
        }
        const tones = (p.tones ?? {}) as Record<string, unknown>;
        for (const k of ['request', 'night', 'comfort', 'goodnight'] as const) {
          if (str(tones[k]) !== null) v.tones[k] = String(tones[k]).slice(0, 200);
        }

        const volc = (p.volc ?? {}) as Record<string, unknown>;
        if (str(volc.voiceType)?.trim()) v.volc.voiceType = String(volc.voiceType).trim();
        if (str(volc.resourceId)?.trim()) v.volc.resourceId = String(volc.resourceId).trim();
        if (str(volc.emotion) !== null) v.volc.emotion = String(volc.emotion);
        if (num(volc.speedRatio) !== null) v.volc.speedRatio = Math.max(0.5, Math.min(2, Number(volc.speedRatio)));

        const edge = (p.edge ?? {}) as Record<string, unknown>;
        if (str(edge.voice)?.trim()) v.edge.voice = String(edge.voice).trim();

        saveConfig(cfg);
        log.ok(`语音设置已保存（${v.enabled ? '开' : '关'} · ${v.provider} · ${v.volc.voiceType}）`);
        json(res, 200, { ok: true, status: voiceStatus(cfg) });
        return;
      }

      // ── 语音：试听（不写缓存、不计配额，直接回 mp3）─────────
      if (req.method === 'POST' && route === '/api/voice/preview') {
        const body = (await readBody(req)) as {
          text?: string;
          speaker?: string;
          edgeVoice?: string;
          provider?: 'volc' | 'edge';
          tone?: string | null;
          situation?: 'night' | 'comfort' | 'goodnight' | 'request' | null;
          speedRatio?: number;
        };
        const provider = body.provider === 'edge' ? 'edge' : body.provider === 'volc' ? 'volc' : undefined;
        try {
          const { buf } = await previewVoice(cfg, {
            text: body.text,
            speaker: body.speaker,
            edgeVoice: body.edgeVoice,
            provider,
            tone: body.tone,
            situation: body.situation ?? null,
            ...(typeof body.speedRatio === 'number' ? { speedRatio: body.speedRatio } : {}),
          });
          res.writeHead(200, {
            'content-type': 'audio/mpeg',
            'cache-control': 'no-store',
            'content-length': buf.length,
          });
          res.end(buf);
        } catch (err) {
          json(res, 502, { error: (err as Error).message });
        }
        return;
      }

      if (req.method === 'POST' && route === '/api/pause') {
        const body = (await readBody(req)) as { paused?: boolean };
        store.state.paused = Boolean(body.paused);
        store.saveState();
        log.ok(store.state.paused ? '已暂停回复' : '已恢复回复');
        json(res, 200, { ok: true, paused: store.state.paused });
        return;
      }

      if (req.method === 'POST' && route === '/api/mute') {
        const body = (await readBody(req)) as { key?: string; muted?: boolean };
        if (!body.key) {
          json(res, 400, { error: '缺少 key' });
          return;
        }
        if (body.muted) store.state.muted[body.key] = true;
        else delete store.state.muted[body.key];
        store.saveState();
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && route === '/api/send') {
        const body = (await readBody(req)) as { key?: string; text?: string };
        const text = (body.text ?? '').trim();
        if (!body.key || !text) {
          json(res, 400, { error: '缺少 key 或 text' });
          return;
        }
        const chat = store.chats.get(body.key);
        if (!chat) {
          json(res, 404, { error: '会话不存在' });
          return;
        }
        if (!client.online) {
          json(res, 503, { error: '协议端未连接' });
          return;
        }
        const segments = [{ type: 'text' as const, data: { text } }];
        if (chat.kind === 'group') await client.sendGroup(chat.id, segments);
        else await client.sendPrivate(chat.id, segments);
        store.record(chat.key, { role: 'me', name: deps.getSelf().selfName, text, ts: Date.now() });
        chat.lastSpoke = Date.now();
        log.sent(`[手动] ${text}`);
        deps.emitActivity?.({
          type: 'outgoing',
          key: chat.key,
          text: `[手动] ${text}`,
          ts: Date.now(),
          kind: chat.kind === 'group' ? 'group' : 'private',
        });
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'GET' && route === '/api/ping') {
        json(res, 200, { ok: true, online: client.online });
        return;
      }

      json(res, 404, { error: 'not found' });
    } catch (err) {
      const msg = (err as Error).message || String(err);
      log.error(`控制台 ${route} 出错`, msg);
      json(res, 500, { error: msg });
    }
  });

  server.listen(cfg.console.port, host, () => {
    if (LOOPBACK.has(host) && !token) log.ok(`控制台 http://127.0.0.1:${cfg.console.port}`);
    else log.ok(`控制台 http://${host}:${cfg.console.port}/?t=<console.token>（局域网可开，需口令）`);
  });

  server.on('error', (err) => {
    log.error(`控制台启动失败（端口 ${cfg.console.port}）：${(err as Error).message}`);
  });

  return server;
}
