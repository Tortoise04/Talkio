/**
 * 控制台 HTTP 服务。
 *
 * 为什么在这里重写而不是搬 Dyu 的 473 行：旧控制台的 API 一半在念**已经不存在的对象**
 * （会话三档记忆 `relations/commitments`、`Store.chats`、`Runner` 私有状态），
 * 照着搬只会搬进一堆假数据。这里只留现在真能给出答案的东西：
 *
 *   GET  /                 单页 UI
 *   GET  /api/state        运行状态 + 会话列表（谁最近说过话、有多少条）
 *   GET  /api/history      某个会话的聊天记录（内存里 400 条 + 归档全量，靠 before 往前翻）
 *   GET  /api/memory       某个人被记住的东西（画像 / 事实 / 承诺 / 规矩）
 *   GET  /api/persona      人格全文
 *   POST /api/persona      { text } 覆盖人格
 *   GET  /api/settings     设置页能改的项（白名单 + 当前值，key 只给掩码）
 *   POST /api/settings     { path, value } 改一项，写回 config.json 并立刻生效
 *   POST /api/send         { key, text } 手动让它说一句
 *   GET  /api/ping         存活
 *   GET  /api/bot          连接状态 / 是否暂停 / 能不能重启
 *   POST /api/bot          { action: start|stop|pause|resume|restart }
 *
 * 口令门沿用旧做法：配了 `console.token` 就必须带 `?t=<token>`（换 cookie，30 天）。
 * 绑在 `console.access` 上：`lan` 时 token 是**必填**的，这条在 config 里就挡住了。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../infra/config.ts';
import type { Conversations } from '../core/conversation.ts';
import type { MemoryStore } from '../core/memory/store.ts';
import type { PromiseBook } from '../core/memory/promise.ts';
import type { PersonId } from '../core/types.ts';
import type { IdentityResolver } from '../core/identity.ts';
import { newAppPersonId } from '../core/binding.ts';
import type { ClaimCodes, Owners } from '../core/owner.ts';
import type { BindCodes } from '../core/binding.ts';
import type { Runtime } from '../core/runtime.ts';
import { PERSONA_FILE, readPersona, writePersona } from '../infra/persona.ts';
import { apply as applySetting, configPath, view as settingsView } from './settings.ts';
import { page as archivePage, stats as archiveStats } from '../infra/archive.ts';
import { log } from '../infra/log.ts';

const UI_PATH = path.join(import.meta.dirname, 'ui.html');
const COOKIE = 'talkio_console';

export type ConsoleDeps = {
  cfg: Config;
  conversations: Conversations;
  store: MemoryStore;
  promises: PromiseBook;
  identities: IdentityResolver;
  runtime: Runtime;
  bindCodes: BindCodes;
  owners: Owners;
  claimCodes: ClaimCodes;
  tenant: string;
  selfName: () => string;
  startedAt: number;
  /** 启停看的是连接：close() 之后不再收消息，控制台还活着 */
  adapter: { online: boolean; connect(): void; close(): void };
  /** 重启交给 index.ts 判断（有没有守护进程在看着），成功时它自己退出 code 75 */
  restart: { canRestart: boolean; run: () => { ok: boolean; error?: string } };
};

function json(res: http.ServerResponse, code: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(text);
}

function cookieToken(req: http.IncomingMessage): string {
  const raw = req.headers.cookie ?? '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === COOKIE) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

async function readBody(req: http.IncomingMessage, limit = 1 << 20): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error('请求体太大');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function startConsole(deps: ConsoleDeps): http.Server {
  const { cfg } = deps;
  const token = cfg.console.token ?? '';
  const gated = Boolean(token);
  const tokenOk = (t: string): boolean => !gated || t === token;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const route = url.pathname;

    // 口令门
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
        if (route.startsWith('/api/')) {
          json(res, 401, { error: '需要口令：打开 /?t=<console.token>' });
        } else {
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`需要口令：http://<地址>:${cfg.console.port}/?t=<console.token>`);
        }
        return;
      }
    }

    try {
      if (req.method === 'GET' && (route === '/' || route === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(fs.readFileSync(UI_PATH, 'utf8'));
        return;
      }

      if (req.method === 'GET' && route === '/api/ping') {
        json(res, 200, { ok: true });
        return;
      }

      // 启停 / 暂停回复 / 重启
      if (req.method === 'GET' && route === '/api/bot') {
        json(res, 200, {
          online: deps.adapter.online,
          paused: deps.runtime.paused,
          canRestart: deps.restart.canRestart,
        });
        return;
      }

      if (req.method === 'POST' && route === '/api/bot') {
        const body = JSON.parse(await readBody(req)) as { action?: string };
        const action = String(body.action ?? '');
        if (action === 'start' || action === 'stop') {
          if (action === 'start') deps.adapter.connect();
          else deps.adapter.close();
          log.ok(action === 'start' ? '控制台：已连接协议端' : '控制台：已断开协议端（不再收消息）');
          json(res, 200, { ok: true, online: action === 'start' });
          return;
        }
        if (action === 'pause' || action === 'resume') {
          deps.runtime.setPaused(action === 'pause');
          json(res, 200, { ok: true, paused: action === 'pause' });
          return;
        }
        if (action === 'restart') {
          const r = deps.restart.run();
          if (!r.ok) {
            json(res, 409, { error: r.error });
            return;
          }
          json(res, 200, { ok: true, restarting: true });
          return;
        }
        json(res, 400, { error: 'action 只能是 start / stop / pause / resume / restart' });
        return;
      }

      if (req.method === 'GET' && route === '/api/state') {
        const keys = deps.conversations.storedKeys();
        const chats = keys
          .map((key) => {
            const kind = key.startsWith('g:')
              ? ('group' as const)
              : key.startsWith('a:')
                ? ('app' as const)
                : ('private' as const);
            const conv = deps.conversations.get(key, kind, key.slice(2), '');
            const win = deps.conversations.window(key);
            const last = conv.messages[conv.messages.length - 1];
            const arch = archiveStats(key);
            return {
              key,
              kind,
              name: conv.name || last?.name || key,
              messages: conv.messages.length,
              /** 归档里还留着多少条（只含对方说的，自己说的不进归档） */
              archived: arch.lines,
              archivedFrom: arch.from,
              window: win.length,
              unanswered: conv.unanswered,
              lastActive: conv.lastActive,
              lastSpoke: conv.lastSpoke,
              lastText: last?.text?.slice(0, 60) ?? '',
            };
          })
          .sort((a, b) => b.lastActive - a.lastActive)
          .slice(0, 60);

        const people = deps.store.persons().length;
        json(res, 200, {
          self: deps.selfName(),
          online: deps.adapter.online,
          paused: deps.runtime.paused,
          canRestart: deps.restart.canRestart,
          dryRun: cfg.debug.dryRun,
          tenant: deps.tenant,
          relation: cfg.relationship,
          owner: deps.owners.list(),
          ownerBootstrap: cfg.behavior.owner,
          claimedAt: deps.owners.unclaimed() ? null : 'yes',
          uptimeMs: Date.now() - deps.startedAt,
          chats,
          counts: {
            conversations: keys.length,
            people,
            identities: deps.identities.all().length,
            stickers: 0,
          },
        });
        return;
      }

      // 聊天记录：内存里的会话缓冲（双方，最多 maxStored 条）+ 归档（只有对方说的，但全量）
      // 两边的 ts 有重叠，按 ts+文字去重；`before` 是纯游标（不含），所以翻页不会重复也不会跳。
      if (req.method === 'GET' && route === '/api/history') {
        const key = (url.searchParams.get('key') ?? '').trim();
        // p:/g: 是 QQ，a:<personId> 是 App 自己的会话（personId 里带冒号，所以不放宽成 \d+）
        if (!/^[gpa]:[\w:-]+$/.test(key)) {
          json(res, 400, { error: '要 ?key=p:12345、g:12345 或 a:<personId>' });
          return;
        }
        const before = Number(url.searchParams.get('before') ?? 0) || 0;
        const limit = Math.max(1, Math.min(200, Math.floor(Number(url.searchParams.get('limit') ?? 60)) || 60));
        const kind = key.startsWith('g:')
          ? ('group' as const)
          : key.startsWith('a:')
            ? ('app' as const)
            : ('private' as const);
        const conv = deps.conversations.get(key, kind, key.slice(2), '');

        const seen = new Set<string>();
        const merged: {
          ts: number;
          role: 'me' | 'them' | 'other';
          name: string;
          text: string;
          src: 'live' | 'archive';
        }[] = [];
        const push = (l: (typeof merged)[number]): void => {
          if (before && l.ts >= before) return;
          const id = `${l.ts}|${l.text}`;
          if (seen.has(id)) return;
          seen.add(id);
          merged.push(l);
        };
        for (const m of conv.messages) {
          push({ ts: m.ts, role: m.role, name: m.name, text: m.text, src: 'live' });
        }
        for (const l of archivePage(key, { before: before || undefined, limit })) {
          push({ ts: l.ts, role: 'them', name: l.n, text: l.t, src: 'archive' });
        }
        merged.sort((a, b) => a.ts - b.ts);
        const messages = merged.slice(-limit);
        const oldest = messages.length ? messages[0].ts : 0;
        const arch = archiveStats(key);
        const hasMore = oldest
          ? conv.messages.some((m) => m.ts < oldest) ||
            archivePage(key, { before: oldest, limit: 1 }).length > 0
          : false;

        json(res, 200, {
          key,
          kind,
          id: key.slice(2),
          name: conv.name || key,
          /** 内存里留着的条数（同时也落盘） */
          stored: conv.messages.length,
          /** 进 prompt 的窗口大小，不是保留量 */
          windowSize: deps.conversations.windowSize,
          archive: { lines: arch.lines, from: arch.from, to: arch.to },
          messages,
          oldest,
          hasMore,
        });
        return;
      }

      if (req.method === 'GET' && route === '/api/memory') {
        const personId = (url.searchParams.get('person') ?? '') as PersonId;
        if (!personId) {
          json(res, 400, { error: '要 ?person=qq:12345' });
          return;
        }
        const profile = deps.store.profile(personId);
        const all = deps.store.alive(personId, Date.now());
        json(res, 200, {
          personId,
          profile: profile.lines,
          rewrittenAt: profile.rewrittenAt,
          version: profile.version,
          facts: all.filter((f) => f.type !== 'promise' && f.type !== 'taboo'),
          promises: all.filter((f) => f.type === 'promise'),
          taboos: all.filter((f) => f.type === 'taboo'),
        });
        return;
      }

      if (req.method === 'GET' && route === '/api/persona') {
        json(res, 200, {
          path: PERSONA_FILE,
          raw: fs.existsSync(PERSONA_FILE) ? fs.readFileSync(PERSONA_FILE, 'utf8') : '',
          rendered: readPersona({ relationship: cfg.relationship, selfName: deps.selfName() }),
        });
        return;
      }

      if (req.method === 'POST' && route === '/api/persona') {
        const body = JSON.parse(await readBody(req)) as { text?: string };
        if (typeof body.text !== 'string' || !body.text.trim()) {
          json(res, 400, { error: 'text 不能是空的' });
          return;
        }
        writePersona(body.text);
        log.ok(`人格已更新（${body.text.length} 字符）`);
        json(res, 200, { ok: true, chars: body.text.length });
        return;
      }

      if (req.method === 'GET' && route === '/api/settings') {
        json(res, 200, { path: configPath(), settings: settingsView(cfg) });
        return;
      }

      if (req.method === 'POST' && route === '/api/settings') {
        const body = JSON.parse(await readBody(req)) as { path?: string; value?: unknown };
        const res1 = applySetting(cfg, String(body.path ?? ''), body.value);
        if (!res1.ok) {
          json(res, 400, { error: res1.error });
          return;
        }
        log.ok(`设置已改：${res1.path} → ${JSON.stringify(res1.value)}${res1.restart ? '（重启后彻底生效）' : ''}`);
        json(res, 200, res1);
        return;
      }

      if (req.method === 'GET' && route === '/api/identities') {
        const now = Date.now();
        json(res, 200, {
          identities: deps.identities.all(),
          pending: deps.bindCodes.live().map((c) => ({
            ...c,
            leftSeconds: Math.max(0, Math.round((c.expiresAt - now) / 1000)),
          })),
          claimCodes: deps.claimCodes.live().map((c) => ({
            code: c.code,
            leftSeconds: Math.max(0, Math.round((c.expiresAt - now) / 1000)),
          })),
        });
        return;
      }

      if (req.method === 'POST' && route === '/api/claim') {
        const code = deps.claimCodes.issue();
        log.ok(`发了认领码：${code.code}（10 分钟有效）—— 在 QQ 私聊发 /认领 ${code.code}`);
        json(res, 200, { ...code, leftSeconds: Math.round((code.expiresAt - Date.now()) / 1000) });
        return;
      }

      if (req.method === 'POST' && route === '/api/claim/cancel') {
        const body = JSON.parse(await readBody(req)) as { code?: string };
        const ok = body.code ? deps.claimCodes.cancel(body.code) : false;
        if (!ok) {
          json(res, 404, { error: '没这个认领码，或者已经用掉了' });
          return;
        }
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && route === '/api/owner') {
        const body = JSON.parse(await readBody(req)) as { person?: string; action?: 'add' | 'remove' };
        const person = (body.person ?? '').trim();
        if (!person) {
          json(res, 400, { error: '要 { person: "qq:10001" }' });
          return;
        }
        if (body.action === 'remove') {
          const ok = deps.owners.remove(person);
          deps.runtime.forgetOwnerCache();
          json(res, ok ? 200 : 404, ok ? { ok: true, owners: deps.owners.list() } : { error: '本来就不是主人' });
          return;
        }
        deps.owners.add(person);
        deps.runtime.forgetOwnerCache();
        json(res, 200, { ok: true, owners: deps.owners.list() });
        return;
      }

      if (req.method === 'POST' && route === '/api/bind') {
        // 谁挂谁的号，不能由调用方说了算：`person` 一律由服务端生成。
        // 否则能打开控制台的人只要写 { person: "app:me" } 就能拿到"挂到主人名下"的口令，
        // 再发一条 /绑定 就把自己变成拥有者。
        const body = JSON.parse(await readBody(req)) as { person?: string };
        if (body.person) log.warn(`忽略请求里指定的 person（${body.person}）：一律由服务端生成`);
        const person = newAppPersonId();
        const code = deps.bindCodes.issue(person);
        log.ok(`发了绑定口令：${code.code} → ${person}（10 分钟有效）`);
        json(res, 200, { ...code, personId: person });
        return;
      }

      if (req.method === 'POST' && route === '/api/bind/cancel') {
        const body = JSON.parse(await readBody(req)) as { code?: string };
        const ok = body.code ? deps.bindCodes.cancel(body.code) : false;
        if (!ok) {
          json(res, 404, { error: '没这个口令，或者已经用掉了' });
          return;
        }
        log.info(`作废了一个绑定口令：${body.code}`);
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && route === '/api/unbind') {
        const body = JSON.parse(await readBody(req)) as { channel?: string; externalId?: string };
        if (!body.channel || !body.externalId) {
          json(res, 400, { error: '要 { channel, externalId }' });
          return;
        }
        const back = deps.identities.unbind(body.channel as never, body.externalId);
        json(res, 200, { ok: true, personId: back });
        return;
      }

      if (req.method === 'POST' && route === '/api/send') {
        const body = JSON.parse(await readBody(req)) as { key?: string; text?: string };
        if (!body.key || !body.text) {
          json(res, 400, { error: '要 { key, text }' });
          return;
        }
        // a: 是 App 自己的会话，没有 "QQ 那边发出去" 这回事；让它走 /api/chat 才有回复
        if (body.key.startsWith('a:')) {
          json(res, 400, { error: 'App 会话请用 POST /api/chat { key, text }' });
          return;
        }
        const ok = await deps.runtime.sendManual(body.key, body.text);
        json(res, ok ? 200 : 500, { ok });
        return;
      }

      // App 里说一句话：进模型、拿回复，但**不出站** —— 回复只写进会话，App 自己轮询历史取
      if (req.method === 'POST' && route === '/api/chat') {
        const body = JSON.parse(await readBody(req)) as { key?: string; text?: string };
        if (!body.key || !body.text) {
          json(res, 400, { error: '要 { key: "a:<personId>", text }' });
          return;
        }
        const out = await deps.runtime.appChat(body.key, body.text);
        json(res, out.ok ? 200 : 400, out);
        return;
      }

      json(res, 404, { error: `没有 ${route}` });
    } catch (err) {
      json(res, 500, { error: (err as Error).message });
    }
  });

  server.listen(cfg.console.port, cfg.console.host, () => {
    const where = cfg.console.host === '0.0.0.0' ? '（同一 WiFi 可访问）' : '（只有本机能开）';
    log.ok(`控制台：http://127.0.0.1:${cfg.console.port}/${gated ? '?t=<console.token>' : ''} ${where}`);
  });
  server.unref?.();
  return server;
}
