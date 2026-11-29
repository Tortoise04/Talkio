/**
 * 组装点：config → 身份表 → runtime → 适配器。
 *
 * 这里是唯一知道「核心 + 哪个渠道」的地方。换协议端只改这一行；
 * core/ 里没有任何一行知道 QQ 的存在（由 tools/check-layers.mjs 强制）。
 */

import { CONV_DIR, GLOBAL_DIR, MEM_DIR, ROOT, TENANT_ID, loadConfig } from './infra/config.ts';
import fs from 'node:fs';
import path from 'node:path';
import { crashLog, log } from './infra/log.ts';
import { TENANT_DIR } from './infra/config.ts';
import { JsonStore } from './infra/persist.ts';
import { AppendLog } from './infra/append-log.ts';
import { append as archiveAppend } from './infra/archive.ts';
import { availableTags, createStickerSink, pickSticker, stickerPath } from './infra/stickers.ts';
import { createVision, tagSticker } from './infra/vision.ts';
import { noteVoiceSent, synthesize, voiceGate } from './infra/voice.ts';
import { Conversations } from './core/conversation.ts';
import { MemoryStore } from './core/memory/store.ts';
import { PromiseBook } from './core/memory/promise.ts';
import { Curator } from './core/memory/curator.ts';
import { Replier } from './core/replier.ts';
import { readPersona } from './infra/persona.ts';
import type { LlmPort } from './core/ports.ts';
import { chat as llmChat } from './infra/llm.ts';
import { IdentityResolver } from './core/identity.ts';
import { BindCodes } from './core/binding.ts';
import { ClaimCodes, Owners } from './core/owner.ts';
import { Runtime } from './core/runtime.ts';
import { OneBotAdapter } from './adapter/onebot/adapter.ts';
import { startConsole } from './console/server.ts';
import { appendBindLog } from './infra/bindLog.ts';

const cfg = loadConfig();

const identities = new IdentityResolver(new JsonStore(GLOBAL_DIR));
// 绑定口令：App（或控制台）发一个 8 位码，你在 QQ 里发 /绑定 那个码
const bindCodes = new BindCodes(new JsonStore(GLOBAL_DIR));
// 主人名单：权威在 data/tenants/<id>/tenant.json；config.behavior.owner 只是引导值
const owners = new Owners(new JsonStore(TENANT_DIR));
// 认领码：全新部署时用来定主（谁拿码发 /认领，谁就是主人）
const claimCodes = new ClaimCodes(new JsonStore(GLOBAL_DIR));
const conversations = new Conversations({
  // 追加一行，不整份重写；行数涨到 2×maxStored 时整理一次
  log: new AppendLog({
    dir: CONV_DIR,
    onCompact: (key, n) => log.think(`会话整理：${key}（${n} 条）`),
  }),
  maxStored: cfg.behavior.memory.maxStoredMessages,
  windowSize: cfg.behavior.memory.window,
});
// ── 记忆 ──
// L1/L2 走注入的 KeyValueStore（core 不碰 fs），落 data/tenants/<id>/memory/
const memoryStore = new MemoryStore({ store: new JsonStore(MEM_DIR) });
const promises = new PromiseBook(memoryStore);
// 没配 API key 就别造模型端口：记忆只走规则（A 通道），出口退回固定文本
const llmPort: LlmPort | null = cfg.llm.apiKey
  ? {
      chat: (req) =>
        llmChat(cfg, req.messages, {
          temperature: req.temperature,
          maxTokens: req.maxTokens,
          retryOnTruncate: req.retryOnTruncate,
        }),
    }
  : null;

const curator = new Curator({
  store: memoryStore,
  promises,
  llm: llmPort ?? undefined,
  selfName: cfg.behavior.names[0] ?? '我',
});

const vision = createVision(cfg, { getImage: (file) => adapter.getImage(file) });

const replier = llmPort
  ? new Replier({
      cfg,
      llm: llmPort,
      persona: () => readPersona({ relationship: cfg.relationship, selfName: cfg.behavior.names[0] }),
      curator,
      store: memoryStore,
      promises,
      // 表情只在开着的时候才告诉模型"你有表情库"，否则它会一直写 [表情:xx] 而一张也发不出去
      stickerTags: cfg.behavior.stickers.enabled
        ? () => availableTags(cfg)
        : undefined,
      // 看图：视觉模型单独一个端点，配了才开；没配就等于"看不见图"
      vision,
      stickers: createStickerSink(cfg, { tag: (file) => tagSticker(cfg, file) }),
      note: (msg, level) => (level === 'warn' ? log.warn(msg) : level === 'ok' ? log.ok(msg) : log.info(msg)),
    })
  : null;
if (!replier) log.warn('没配 llm.apiKey：出口退回固定文本');

const runtime = new Runtime({
  cfg,
  identities,
  conversations,
  archive: { append: archiveAppend },
  curator,
  replier: replier ?? undefined,
  memory: { store: memoryStore, promises },
  // 图在"收到"时就落一份：等它说「把这个存成表情」的时候，那条消息往往都不用回
  captureImages: (refs, key) => {
    void vision.capture?.(refs, key).catch(() => {});
  },
  bindCodes,
  owners,
  claimCodes,
  bindLog: (entry) => appendBindLog(TENANT_DIR, entry),
  sticker: cfg.behavior.stickers.enabled
    ? (tag) => pickSticker(cfg, tag)?.file ?? null
    : undefined,
  voice: cfg.behavior.voice.enabled
    ? {
        // "要不要出声"由 voiceGate 一个人说了算（深夜/哄人/对方点名/每天的额度）
        must: (incoming, ctx) =>
          voiceGate(cfg, { incoming, kind: ctx.kind, isOwner: ctx.isOwner }).must === true,
        speak: async (text, ctx) => {
          const d = voiceGate(cfg, { incoming: text, kind: ctx.kind, isOwner: ctx.isOwner });
          // 模型主动写了 [语音] 时不看 voiceGate 的 allow（它就是想说），但仍然受额度与开关约束
          if (!d.allow && !cfg.behavior.voice.enabled) return null;
          const r = await synthesize(cfg, text, d.situation ?? null);
          if (!r.file) return null;
          noteVoiceSent();
          return r.file;
        },
      }
    : undefined,
});

let selfName = '';
const adapter = new OneBotAdapter({
  wsUrl: cfg.onebot.wsUrl,
  token: cfg.onebot.token,
  selfNames: () => [selfName, ...(cfg.behavior.names ?? [])],
  dryRun: () => cfg.debug.dryRun,
  resolveSticker: (file) => stickerPath(cfg, file),
});

adapter.onReady((self) => {
  selfName = self.nickname;
  log.ok(`登录账号：${self.nickname}（${self.selfId}）`);
  // 旧数据里群名被说话人的昵称顶掉过（M4c-15 之前的老毛病），登录后按群列表校一遍
  void adapter.refreshGroupNames().then(() => {
    let fixed = 0;
    for (const [id, name] of adapter.groupNames) {
      const before = conversations.get(`g:${id}`, 'group', String(id), name).name;
      if (before === name) fixed += 1;
    }
    if (fixed) log.ok(`群名已按群列表校对：${fixed} 个`);
  });
});

runtime.registerInbound(adapter);
runtime.registerOutbound(adapter);
runtime.start();

// 主动搭话的节拍器：一分钟看一眼，该开口才开口（判断都在 runtime 里）
const tick = setInterval(() => {
  void runtime.proactiveTick().catch((err) => log.error(`主动搭话节拍失败：${(err as Error).message}`));
}, 60_000);
tick.unref?.();

// 承诺到点兑现：独立于主动搭话 —— 关掉主动搭话不该连带失约
const promiseTick = setInterval(() => {
  void runtime.promiseTick().catch((err) => log.error(`承诺兑现节拍失败：${(err as Error).message}`));
}, 60_000);
promiseTick.unref?.();

// 控制台：手机/浏览器打开看状态、改人格、看它记住了什么、手动说一句
const startedAt = Date.now();
// 重启 = 让守护进程重拉：只有 supervisor.pid 正好是当前父进程才算"有人在看着"，
// 否则退出就真的没人拉起来了，宁可在按钮上就拒掉
const SUPERVISOR_PID = path.join(ROOT, '.tmp', 'supervisor.pid');
function supervisorOwning(): boolean {
  try {
    const pid = Number(fs.readFileSync(SUPERVISOR_PID, 'utf8').trim());
    return Number.isFinite(pid) && pid > 0 && pid === process.ppid;
  } catch {
    return false;
  }
}
const restartDeps = {
  get canRestart(): boolean {
    return supervisorOwning();
  },
  run(): { ok: boolean; error?: string } {
    if (!supervisorOwning()) {
      return { ok: false, error: '没有守护进程在看着（不是 npm start / supervisor 起的），重启会直接停掉，没东西拉它回来' };
    }
    log.ok('控制台要求重启：先断开协议端，再 exit(75) 交给守护进程');
    adapter.close();
    runtime.stop();
    setTimeout(() => process.exit(75), 400);
    return { ok: true };
  },
};

if (cfg.console.enabled) {
  startConsole({
    cfg,
    conversations,
    store: memoryStore,
    promises,
    identities,
    runtime,
    bindCodes,
    owners,
    claimCodes,
    tenant: TENANT_ID,
    selfName: () => selfName,
    startedAt,
    adapter,
    restart: restartDeps,
  }).on('error', (err: Error) => log.error(`控制台起不来：${err.message}`));
}

log.info(
  `租户：${TENANT_ID}｜关系：${cfg.relationship.kind}/${cfg.relationship.intimacy}` +
    `｜拥有者：${owners.list().join('、') || '(未认领)'}` +
    `｜dryRun=${cfg.debug.dryRun}`,
);
if (cfg.debug.dryRun) log.info('dryRun 开着：只判定、打日志，不真的发消息。要真发把 config.json 的 debug.dryRun 改成 false');

// ── 崩溃取证 ───────────────────────────────────────────────────────────────
// 之前日志里出现过 7 次「小号挂了（code=1）」却没有一个字的栈：console 写的是管道，
// 进程直接死的时候缓冲区还没刷出来。这里三个钩子都走 writeSync，死之前一定落盘。
const bootedAt = Date.now();
process.on('uncaughtException', (err) => {
  crashLog('uncaughtException', err, `跑了 ${Math.round((Date.now() - bootedAt) / 1000)}s`);
  try {
    adapter.close();
    runtime.stop();
  } catch {
    // 收尾本身也可能失败，别把它变成第二个异常
  }
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  // Node 22 默认把未处理的 rejection 当致命错误；这里先记下来，再让它按默认走
  crashLog('unhandledRejection', reason, `跑了 ${Math.round((Date.now() - bootedAt) / 1000)}s`);
});
process.on('exit', (code) => {
  crashLog(`exit code=${code}`, undefined, `跑了 ${Math.round((Date.now() - bootedAt) / 1000)}s｜pid ${process.pid}`);
});

adapter.connect();

let closing = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    if (closing) return;
    closing = true;
    adapter.close();
    runtime.stop();
    process.exit(0);
  });
}
