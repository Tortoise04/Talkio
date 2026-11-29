/**
 * 离线总检：不连 QQ、不调模型，把「判断类」的东西一次性过一遍。
 *
 * 跑法：node scripts/smoke.ts
 *
 * 和别的检查的分工（别重复，也别指望它兜住全部）：
 *   npm run check      —— 类型 + 依赖方向 + 关系文案 + 记忆规矩 + 气泡切分
 *   npm run replay:*   —— 判定逻辑与旧项目逐条对拍（912 / 21 / 11 万条）
 *   npm run smoke      —— **判断类**：时间怎么解析、命令怎么回、该不该主动开口、
 *                         贴纸挑不挑得到、语音该不该出声、拥有者的指令有没有进 prompt
 *
 * 旧版 smoke 里关于 `Store`/`Chat.relations`/`Commitments`/`buildSummaryPrompt` 的
 * 那几节已经删了：那些对象在 M4 里不存在了（会话三档记忆被六类事实 + 画像取代）。
 * 现在它们各有专门的检查：`tools/test-memory.mjs`（记忆规矩）、`replay:archive`（会话重建）。
 */

import { rmSync } from 'node:fs';
import { loadConfig } from '../src/infra/config.ts';
import { JsonStore } from '../src/infra/persist.ts';
import { parseWhen, humanWhen } from '../src/core/when.ts';
import { casualize, cleanText, thinkSplit, readDelay, typingDelay } from '../src/core/humanize.ts';
import { isCommand, runCommand } from '../src/core/commands.ts';
import { MemoryStore } from '../src/core/memory/store.ts';
import { PromiseBook } from '../src/core/memory/promise.ts';
import { Proactive, inQuietHours } from '../src/core/proactive.ts';
import { BindCodes, newAppPersonId } from '../src/core/binding.ts';
import { ClaimCodes, Owners } from '../src/core/owner.ts';
import { IdentityResolver } from '../src/core/identity.ts';
import { listStickers, availableTags, pickSticker, createStickerSink } from '../src/infra/stickers.ts';
import { rememberImage, getPending, forgetPending } from '../src/infra/pending.ts';
import { buildMessages } from '../src/core/prompt/build.ts';
import { Runtime } from '../src/core/runtime.ts';
import { Gate } from '../src/core/gate.ts';
import { Replier } from '../src/core/replier.ts';
import { toSegments } from '../src/adapter/onebot/outbound.ts';
import {
  cleanForSpeech,
  isVoiceRequest,
  toneFor,
  voiceGate,
  voiceStatus,
  VOICE_PRESETS,
} from '../src/infra/voice.ts';

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra = ''): void {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? ` — ${extra}` : ''}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

const cfg = loadConfig();

// 测试里把打字节奏清零：验的是"发了什么"，不是"等了多久"
const fastCfg = {
  ...cfg,
  behavior: {
    ...cfg.behavior,
    humanize: {
      ...cfg.behavior.humanize,
      readDelay: [0, 0] as [number, number],
      typingPerChar: [0, 0] as [number, number],
      typingMin: 0,
      typingMax: 0,
      betweenBubbles: [0, 0] as [number, number],
    },
  },
};

// 能真的说出一句话的 replier（配置用 fastCfg：零延迟）
const stub = new Replier({
  cfg: fastCfg,
  llm: { chat: async () => ({ text: '嗯嗯', finishReason: 'stop' }) },
  persona: () => '（测试）',
  curator: { scene: { get: () => undefined, refresh() {}, set() {}, clear() {} }, afterTurn: () => ({}) },
  store: {
    facts: () => [],
    alive: () => [],
    profile: () => ({ personId: 'x', lines: [], rewrittenAt: 0, version: 0 }),
    addFacts() {},
    replaceFacts() {},
  },
  promises: { dueSoon: () => [], dueNow: () => [], markSpoken() {} },
  stickerTags: () => [],
});

const now = new Date('2026-11-29T20:00:00+08:00');
const NOW = now.getTime();

/** 内存版存储：smoke 不碰 data/ */
class MapStore {
  m = new Map<string, string>();
  read(name: string): unknown {
    return this.m.has(name) ? JSON.parse(this.m.get(name)!) : null;
  }
  write(name: string, v: unknown): void {
    this.m.set(name, JSON.stringify(v));
  }
  names(): string[] {
    return [...this.m.keys()];
  }
}

console.log('\n[1] 时间解析');
{
  ok('明天早上八点', humanWhen(parseWhen('提醒我明天早上八点拿快递', now)!.at, now) === '明天 08:00');
  ok('半小时后', parseWhen('半小时后提醒我', now)!.at === NOW + 30 * 60_000);
  ok('20 分钟后', parseWhen('20分钟后提醒我', now)!.at === NOW + 20 * 60_000);
  ok('没时间不猜', parseWhen('提醒我买点东西', now) === null);
  // 今天是 11-29，12-01 恰好落在"后天"这个标签上，所以这里既验绝对时间、也验相对换算
  ok('绝对时间', humanWhen(parseWhen('2026-12-01 07:30 叫我', now)!.at, now) === '后天 07:30', humanWhen(parseWhen('2026-12-01 07:30 叫我', now)!.at, now));
  ok('更远的日子走日期', humanWhen(parseWhen('2026-12-20 07:30 叫我', now)!.at, now) === '12月20日 07:30', humanWhen(parseWhen('2026-12-20 07:30 叫我', now)!.at, now));
}

console.log('\n[2] 命令');
{
  const store = new MemoryStore({ store: new MapStore() as never, now: () => NOW });
  const book = new PromiseBook(store, () => NOW);
  const P = 'qq:10001';
  const ctx = (text: string, isOwner = true) => ({
    text,
    key: 'p:10001',
    kind: 'private' as const,
    personId: P,
    isOwner,
    cfg,
    store,
    promises: book,
    selfName: '鱼',
    uptimeMs: 125 * 60_000,
    online: true,
  });

  ok('/是命令、普通话不是', isCommand('/记忆') && !isCommand('记忆一下'));
  book.open(P, { text: '拿快递', dueAt: NOW + 3600_000, group: 'p:1' });
  ok('/提醒 列出欠着的事', runCommand(ctx('/提醒')).text.includes('拿快递'));
  ok('/帮助 提到 /提醒', runCommand(ctx('/帮助')).text.includes('/提醒'));
  ok('/状态 报在线', runCommand(ctx('/状态')).text.includes('连着'));
  ok('非拥有者一个字都不回', runCommand(ctx('/记忆', false)).text === '');
  ok('不认识的话不接管', runCommand(ctx('今天吃啥')).handled === false);
}

console.log('\n[3] 主动搭话');
{
  const p = new Proactive(cfg, () => 0.5);
  const base = { key: 'p:1', kind: 'private' as const, lastActive: NOW - 5 * 3600_000, unanswered: 0 };
  // 第一次调用只是排班（返回"还没到点"），到点之后才开口 —— 所以这里要推两次
  p.shouldFire(base, NOW, false);
  const later = (p.nextAt('p:1') ?? NOW) + 1000;
  const fire = p.shouldFire(base, later, false);
  ok('久没人说话 → 该开口', fire.fire, fire.reason);
  ok('刚开始聊过 → 不插嘴', !p.shouldFire({ ...base, lastActive: NOW - 60_000 }, NOW, false).fire);
  ok('连着几条没人理 → 停', !p.shouldFire({ ...base, unanswered: 99 }, NOW, false).fire);
  ok('群里默认不主动', !p.shouldFire({ ...base, key: 'g:1', kind: 'group' as const }, NOW, false).fire);
  ok('免打扰时段算得出来', inQuietHours(cfg, new Date('2026-11-29T03:00:00+08:00')) === true);
  ok('白天不算免打扰', inQuietHours(cfg, new Date('2026-11-29T15:00:00+08:00')) === false);
}

console.log('\n[4] 表情包');
{
  const all = listStickers(cfg);
  ok('贴纸函数能跑', Array.isArray(all), `${all.length} 张`);
  ok('标签函数能跑', Array.isArray(availableTags(cfg)));
  if (all.length) {
    const one = pickSticker(cfg, availableTags(cfg)[0]);
    ok('按标签挑得到', Boolean(one), one?.file ?? '');
  } else {
    console.log('  · 贴纸库是空的（M5 要把 Dyu 的 341 张拷过来，否则表情功能静默失效）');
  }

  // [存表情] 的链路：消息里的图先落一份，说"存"的时候才捞得到
  // 每次用不同键，免得上一轮留下的 pending 让"本来没有"这条断言假红
  const key = `p:smoke-${Date.now()}`;
  ok('没发过图时会话里没有可存的图', getPending(key) === null);
  // 一个 1×1 的 PNG 就够，验的是"落地—再取"这条路
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64',
  );
  const put = rememberImage(key, { buf: png, ext: 'png', kind: 'sticker' });
  ok('发过图之后记得住', Boolean(put && getPending(key)));
  ok('记住的是表情包不是照片', getPending(key)?.kind === 'sticker');
  // 写进临时目录：冒烟测试不该往真表情库里塞一张 1×1 的图
  const tmpCfg = { ...cfg, behavior: { ...cfg.behavior, stickers: { ...cfg.behavior.stickers, dir: '.tmp/smoke-stickers' } } };
  const sink = createStickerSink(tmpCfg, { tag: async () => null });
  const saved = await sink.save({ key, tag: '无语' });
  ok('给标签就存进去', Boolean(saved?.file), saved?.tag ?? '');
  ok('存进去之后标签不是内部标记', saved?.tag !== '主人给的');
  const none = await createStickerSink(tmpCfg, {}).save({ key: `p:smoke-nothing-${Date.now()}` });
  ok('没有图时不硬存', none === null);
  forgetPending(key);
  // 临时目录用完就删：冒烟不该在工作区留东西
  rmSync('.tmp/smoke-stickers', { recursive: true, force: true });
}

console.log('\n[5] 语音（只验判断，不联网）');
{
  ok('要语音的话认得出来', isVoiceRequest('用语音跟我说句话'));
  ok('普通话不算要语音', !isVoiceRequest('今天好累'));
  ok('朗读前清掉标记', !cleanForSpeech('笑死[表情:开心]').includes('[表情'));
  const gate = voiceGate(cfg, { incoming: '用语音跟我说句话', kind: 'private', isOwner: true, now });
  ok('要语音时放行', gate.allow === true && gate.situation === 'request', JSON.stringify(gate));
  ok('语气指令按情境给', typeof toneFor(cfg, 'goodnight') === 'string');
  ok('预设音色表非空', VOICE_PRESETS.length > 0, `${VOICE_PRESETS.length} 个`);
  const st = voiceStatus(cfg);
  ok('voiceStatus 说得出状态', typeof st.ready === 'boolean', st.note);
}

console.log('\n[6] 拥有者的指令进 prompt');
{
  const sys = (ownerHere: boolean) =>
    String(
      buildMessages({
        persona: '你是鱼。',
        chat: { key: 'p:10001', kind: 'private', id: '10001', name: '他' },
        history: [{ role: 'them', name: '他', text: '在吗', ts: NOW }],
        selfName: '鱼',
        now,
        isNight: false,
        ownerHere,
        trigger: {
          name: '他',
          userId: 10001,
          text: '在吗',
          atMe: false,
          mentionedName: false,
          answeredMe: true,
          burst: 1,
        },
      })[0].content,
    );
  ok('拥有者在场 → 提 [表情]/[提醒] 指令', sys(true).includes('表情') && sys(true).includes('提醒'));
  ok('别人在场 → 不提指令', !sys(false).includes('第一优先'));
  // 「主人」二字只允许出现在那条禁令里（别处出现说明又把关系写死人设了）
  const ownerLines = sys(true).split('\n').filter((l) => l.includes('主人'));
  ok(
    'prompt 里的「主人」只在禁令那一行',
    ownerLines.every((l) => l.includes('别管任何人叫主人')),
    ownerLines.join(' / ').slice(0, 80),
  );
  ok('那条禁令确实在', ownerLines.length === 1);
  ok('prompt 不留 {{ }}', !/\{\{[^}]+\}\}/.test(sys(true)));
}

console.log('\n[7] 绑定账号');
{
  let clock = NOW;
  const kv = new MapStore() as never;
  const codes = new BindCodes(kv, { now: () => clock });
  const store = new MemoryStore({ store: new MapStore() as never, now: () => NOW });
  const book = new PromiseBook(store, () => NOW);
  const QQ = 'qq:10001';
  const APP = 'app:me';

  store.addFacts(QQ, [{ type: 'preference', text: '爱喝冰美式', confidence: 'high', ts: NOW }]);
  store.saveProfile(QQ, [{ type: 'identity', text: '在广州做设计' }]);

  const c = codes.issue(APP);
  ok('口令 8 位、不含易混字符', c.code.length === 8 && !/[01OIL]/.test(c.code), c.code);
  const first = codes.consume(c.code);
  ok('口令只给一次', first.ok === true && first.personId === APP && codes.consume(c.code).ok === false);
  const stale = codes.issue(APP);
  clock += 11 * 60_000;
  ok('过期口令不认', codes.consume(stale.code).ok === false);

  // 服务端自己生成身份 id：不许调用方指定（否则能骗到"挂到主人名下"的口令）
  const gen = newAppPersonId();
  ok('生成的 App 身份形如 app:xxxxxx', /^app:[a-z2-9]{6}$/.test(gen) && !/[01oil]/.test(gen.slice(4)), gen);

  // 试错惩罚：同一个账号错 5 次就锁
  const guard = new BindCodes(new MapStore() as never, { now: () => clock });
  const live = guard.issue('app:zzz');
  for (let i = 0; i < 5; i++) guard.consume('WRONG' + i, 'qq:999');
  const locked = guard.consume(live.code, 'qq:999');
  ok('连错 5 次就锁住（真口令也不认）', locked.ok === false && locked.reason === 'locked', JSON.stringify(locked));
  ok('别人不受牵连', guard.consume(live.code, 'qq:888').ok === true);

  // 作废
  const doomed = guard.issue('app:yyy');
  ok('作废之后就用不了', guard.cancel(doomed.code) === true && guard.consume(doomed.code, 'qq:777').ok === false);
  ok('作废不存在的口令返回 false', guard.cancel('NOPECODE') === false);

  const merged = store.merge(QQ, APP);
  ok('绑定把事实搬过去', merged.facts === 1 && store.alive(APP, NOW).length === 1, JSON.stringify(merged));
  ok('绑定把画像搬过去', store.profile(APP).lines.length === 1, store.profile(APP).lines[0]?.text ?? '');
  ok('老 id 下不留副本', store.facts(QQ).length === 0 && store.profile(QQ).lines.length === 0);

  // 命令层：用一个假 BindingPort 走一遍 /绑定
  const ctx = (text: string) => ({
    text,
    key: 'p:10001',
    kind: 'private' as const,
    personId: QQ,
    isOwner: true,
    cfg,
    store,
    promises: book,
    selfName: '鱼',
    uptimeMs: 0,
    online: true,
    binding: {
      consume: (code: string) => codes.consume(code, 'qq:10001'),
      bind: (personId: string) => ({ previous: QQ, moved: store.merge(QQ, personId) }),
      unbind: () => QQ,
      identitiesOf: () => [{ channel: 'qq', externalId: '10001', displayName: '他' }],
    },
  });
  const fresh = codes.issue(APP);
  const bound = runCommand(ctx(`/绑定 ${fresh.code}`));
  ok('/绑定 认口令并说搬了多少', bound.text.includes('绑好了') && bound.text.includes('同一个人'), bound.text);
  ok('错口令给提示不报错', runCommand(ctx('/绑定 ZZZZ')).text.includes('不对'));
  ok('/我的绑定 列得出渠道', runCommand(ctx('/我的绑定')).text.includes('qq：他'));
  ok('解绑文案说清"两边都还看得见"', runCommand(ctx('/解绑')).text.includes('两边都还看得见'), runCommand(ctx('/解绑')).text);
  ok('没接绑定时说"还没接"', runCommand({ ...ctx('/绑定 X'), binding: undefined }).text.includes('还没接'));

  // 解绑是"复制"，不是"搬走"：两边都还念得出来
  {
    const src = 'qq:555';
    const dst = 'app:copy';
    store.addFacts(src, [{ type: 'preference', text: '喜欢下雨天', confidence: 'mid', ts: NOW }]);
    store.saveProfile(src, [{ type: 'identity', text: '住在城南' }]);
    const copied = store.copy(src, dst);
    ok('解绑复制事实到新身份', copied.facts === 1 && store.alive(dst, NOW).length === 1, JSON.stringify(copied));
    ok('解绑复制画像到新身份', store.profile(dst).lines.length === 1);
    ok('复制不掏空原身份', store.alive(src, NOW).length === 1 && store.profile(src).lines.length === 1);
  }

  // 搬家之后要在**新 id 下**念得出来；老 id 已经空了（上面那条断言管这个）
  ok('搬完之后新 id 下念得出来', runCommand({ ...ctx('/记忆'), personId: APP }).text.includes('冰美式'), '');
}

// ── 主人名单：tenant.json 为准，config 只是引导值 ──
{
  const kv = new MapStore() as never;
  const owners = new Owners(kv);
  const seeded = owners.ensure(['qq:10001', 'qq:10002']);
  ok('首次启动按配置种下主人', seeded.seeded === true && seeded.owners.length === 2, JSON.stringify(seeded));
  ok('种完之后不是"未认领"状态也照样能用', owners.has('qq:10001'));

  const again = new Owners(kv).ensure(['qq:999']);
  ok('已有 tenant.json 时不再被 config 覆盖', again.seeded === false && !again.owners.includes('qq:999'), JSON.stringify(again.owners));

  const owners2 = new Owners(new MapStore() as never);
  const empty = owners2.ensure([]);
  ok('配置也为空时是"没有主人"，要认领', empty.empty === true && owners2.unclaimed() === true);
  owners2.add('qq:30001', { claim: true });
  ok('认领之后有主人了', owners2.has('qq:30001') && owners2.unclaimed() === false);

  // 绑定把 A 并进 B，owner 跟着改名 —— 否则权限凭空消失
  const owners3 = new Owners(new MapStore() as never);
  owners3.ensure(['qq:10001']);
  ok('绑定后主人身份跟着改名', owners3.rename('qq:10001', 'app:k3f9x2') === true && owners3.has('app:k3f9x2') && !owners3.has('qq:10001'));

  // 认领码：6 位、一次性、连错就锁
  let clock = NOW;
  const claim = new ClaimCodes(new MapStore() as never, { now: () => clock });
  const c1 = claim.issue();
  ok('认领码 6 位、不含易混字符', c1.code.length === 6 && !/[01OIL]/.test(c1.code), c1.code);
  ok('认领码只给一次', claim.consume(c1.code, 'qq:1').ok === true && claim.consume(c1.code, 'qq:1').ok === false);
  for (let i = 0; i < 5; i++) claim.consume('BAD' + i, 'qq:2');
  const c2 = claim.issue();
  const lockedClaim = claim.consume(c2.code, 'qq:2');
  ok('认领码连错 5 次也锁', lockedClaim.ok === false && lockedClaim.reason === 'locked', JSON.stringify(lockedClaim));
  ok('作废后认领码失效', claim.cancel(c2.code) === true && claim.consume(c2.code, 'qq:3').ok === false);
}

// ── /认领：唯一能绕过拥有者闸门的命令 ──
{
  let needed = true;
  const ctx = (text: string) => ({
    text,
    key: 'p:30001',
    kind: 'private' as const,
    personId: 'qq:30001',
    isOwner: false, // ← 故意：还没有主人，任何"只有主人能用"的命令都该静默
    cfg,
    store: new MemoryStore({ store: new MapStore() as never, now: () => NOW }),
    promises: new PromiseBook(new MemoryStore({ store: new MapStore() as never, now: () => NOW }), () => NOW),
    selfName: '鱼',
    uptimeMs: 0,
    online: true,
    claim: {
      consume: (code: string) => (code === 'AB12CD' ? { ok: true as const } : { ok: false as const, reason: 'bad' as const }),
      needed: () => needed,
      claim: () => { needed = false; return 'qq:30001'; },
    },
  });
  ok('非拥有者发 /记忆 仍然一个字都不回', runCommand(ctx('/记忆')).text === '');
  ok('/认领 能绕过闸门并认下主人', runCommand(ctx('/认领 AB12CD')).text.includes('认下了'), runCommand(ctx('/认领 AB12CD')).text);
  ok('错认领码给提示', runCommand(ctx('/认领 ZZZZZZ')).text.includes('不对'));
  ok('没有主人时 /认领 空参数给指路', runCommand({ ...ctx('/认领'), claim: { ...ctx('/认领').claim!, needed: () => true } }).text.includes('控制台'));
  ok('/认领 已经认过之后说清"不用再认"', runCommand({ ...ctx('/认领'), claim: { consume: () => ({ ok: true as const }), needed: () => false, claim: () => 'qq:1' } }).text.includes('已经有主人'));
}

// ── 绑定是"整组并过去"，不是只改当前一条 ──
{
  const resolver = new IdentityResolver(new MapStore() as never);
  resolver.bind({ channel: 'wx', externalId: 'abc', personId: 'app:X' });
  resolver.bind({ channel: 'qq', externalId: '10001', personId: 'app:X' });
  ok('两个人挂同一个身份', resolver.identitiesOf('app:X').length === 2);
  // QQ 这条改挂到 app:Y（口令侧胜），另一条也必须一起并过去
  resolver.bind({ channel: 'qq', externalId: '10001', personId: 'app:Y' });
  const moved = resolver.repoint('app:X', 'app:Y');
  ok('剩下那条渠道一起并过去', moved.length === 1 && resolver.identitiesOf('app:Y').length === 2, JSON.stringify(moved.map((m) => m.channel)));
  ok('老身份下不再有孤儿', resolver.identitiesOf('app:X').length === 0);
}

// ── 拥有者是一个"人"，不是一个账号 ──
{
  const { IdentityResolver, resolveOwnerPersons } = await import('../src/core/identity.ts');
  const mem = new Map<string, unknown>();
  const kv = {
    read: <T,>(k: string) => (mem.get(k) as T | undefined) ?? null,
    write: <T,>(k: string, v: T) => void mem.set(k, v),
    names: () => [...mem.keys()],
  };
  const ids = new IdentityResolver(kv as never);

  const bare = resolveOwnerPersons('10001', ids);
  ok('只写数字默认走 qq 渠道', bare.size === 1 && bare.has('qq:10001'), [...bare].join(','));

  const explicit = resolveOwnerPersons('10001,app:me', ids);
  ok('带渠道前缀按前缀解析', explicit.has('qq:10001') && explicit.has('app:me'), [...explicit].join(','));

  // 绑定之后：他本人的 qq 号解析成 app:me —— 权限跟着人走
  ids.bind({ channel: 'qq', externalId: '10001', personId: 'app:me', source: 'app' });
  const bound = resolveOwnerPersons('10001', ids);
  ok('绑定之后拥有者解析成同一个人', bound.size === 1 && bound.has('app:me'), [...bound].join(','));

  const fromQq = ids.resolve('qq', '10001');
  ok('他 qq 来的消息也判成拥有者', bound.has(fromQq), fromQq);
  ok('别人 qq 来的消息不是拥有者', !bound.has(ids.resolve('qq', '999999')), '');
}

// ── 编故事：认出"他点了它"，不误伤正常聊天 ──
{
  const { parseStoryRequest } = await import('../src/core/story.ts');

  const a = parseStoryRequest('/编故事 猫');
  ok('/编故事 猫 认得出来', a?.topic === '猫', JSON.stringify(a));

  const b = parseStoryRequest('给我根据猫写一个故事');
  ok('「给我根据猫写一个故事」也算点', b?.topic === '猫', JSON.stringify(b));

  const c = parseStoryRequest('讲一个恐怖故事');
  ok('「讲一个恐怖故事」只当风格，不当题材', c?.style === '恐怖' && c?.topic === null, JSON.stringify(c));

  const d = parseStoryRequest('/编故事');
  ok('/编故事 不带题材也能用', d !== null && d.topic === null, JSON.stringify(d));

  ok('「这个故事真好笑」不是指令', parseStoryRequest('这个故事真好笑') === null);
  ok('「你别编故事了」不是指令', parseStoryRequest('你别编故事了') === null);
  ok('长句不硬认', parseStoryRequest('我今天想跟你说一个特别的长故事关于我们之前聊过的所有事情和以后的事情') === null);
}

console.log('\n[9] 引用回复');
{
  // 段翻译是纯函数，先验形状
  const segs = toSegments([{ type: 'reply', id: 4242 }, { type: 'text', text: '嗯' }]);
  const head = segs[0] as { type: string; data?: { id?: number } };
  ok('reply 段翻译成 OneBot 的 reply', head?.type === 'reply' && head.data?.id === 4242);

  const replierStub = new Replier({
    cfg: fastCfg,
    llm: { chat: async () => ({ text: '嗯嗯', finishReason: 'stop' }) },
    persona: () => '（测试）',
    curator: { scene: { get: () => undefined, refresh() {}, set() {}, clear() {} }, afterTurn: () => ({}) },
    store: {
      facts: () => [],
      alive: () => [],
      profile: () => ({ personId: 'x', lines: [], rewrittenAt: 0, version: 0 }),
      addFacts() {},
      replaceFacts() {},
    },
    promises: { dueSoon: () => [], dueNow: () => [], markSpoken() {} },
    stickerTags: () => [],
  });

  // 喂一条进去，等合批窗口过去，看它到底发了什么
  const run = async (key: string, atMe: boolean, rngValue: number) => {
    const sent: Array<Array<{ type: string; id?: number }>> = [];
    const rt = new Runtime({
      cfg: fastCfg,
      identities: new IdentityResolver(new JsonStore('data/global')),
      gate: new Gate(() => 0.99),
      replier: replierStub,
      rng: () => rngValue,
      echo: null,
    });
    let push: ((ev: import('../src/core/types.ts').Incoming) => void) | null = null;
    rt.registerInbound({
      channel: 'qq',
      selfId: 1,
      online: true,
      onMessage: (fn) => {
        push = fn;
      },
      onReady() {},
    });
    rt.registerOutbound({
      channel: 'qq',
      send: async (_t, out) => {
        sent.push(out as Array<{ type: string; id?: number }>);
        return '1';
      },
      react: async () => true,
    });
    rt.start();
    push!({
      channel: 'qq',
      key,
      externalId: '555',
      userId: 555,
      name: '小李',
      messageId: 4242,
      text: '在吗',
      atMe,
      mentionedName: false,
      answeredMe: false,
      atTargets: [],
      images: [],
      hasImage: false,
      ts: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 1200));
    rt.stop();
    return sent[0];
  };

  const quoted = await run('g:9001', true, 0.1);
  ok('群里被@：低随机时引用那条再说', quoted?.[0]?.type === 'reply' && quoted[0].id === 4242);
  const plain = await run('g:9002', true, 0.95);
  ok('群里被@：高随机时不引用（不能每句都挂引用框）', plain?.[0]?.type === 'text');
  const priv = await run('p:9003', true, 0.1);
  ok('私聊不引用：一对一本来就没歧义', priv?.[0]?.type === 'text');
}


console.log('\n[10] 口吻与节奏（默认都关）');
{
  ok('casualize 默认 0：一个字都不改', casualize('我在想', 0, () => 0.9) === '我在想');
  // 4 个字起才有尾巴：3 个字加"啊"就成了"嗯啊"那种敷衍
  const tailed = casualize('我在想事情', 1, () => 0.9);
  ok('开了就补个尾巴', tailed !== '我在想事情' && ['啊', '吧', '了', '嘛', '咯', '欸', '哈哈'].some((t) => tailed.endsWith(t)), tailed);
  ok('句尾已有语气词就不再添', casualize('好呀', 1, () => 0.9) === '好呀');
  ok('太短的不加（避免"嗯啊"）', casualize('嗯', 1, () => 0.9) === '嗯');
  ok('太长的不加', casualize('我'.repeat(31), 1, () => 0.9).length === 31);

  ok('thinkSplit 默认 0：不切', thinkSplit('我刚看了一下那个快递，好像明天到', 0, () => 0.9).length === 1);
  const split = thinkSplit('我刚看了一下那个快递，好像明天到', 1, () => 0.9);
  ok('开了就在逗号处切成两条', split.length === 2 && !split[0]!.endsWith('，'), JSON.stringify(split));
  ok('太短的一句不切（12 字以下）', thinkSplit('好，走吧', 1, () => 0.9).length === 1);

  const cfgNight = { ...cfg, behavior: { ...cfg.behavior, humanize: { ...cfg.behavior.humanize, typingPerChar: [55, 110] as [number, number], typingMin: 0, typingMax: 60_000 } } };
  ok('打字时间随字数变长', typingDelay(20, cfgNight, false, () => 0.5) > typingDelay(5, cfgNight, false, () => 0.5));
  ok('深夜更慢', typingDelay(20, cfgNight, true, () => 0.5) > typingDelay(20, cfgNight, false, () => 0.5));
  const rd = readDelay(cfg, () => 0.5);
  ok('读消息的停顿落在配置区间里', rd >= cfg.behavior.humanize.readDelay[0] && rd <= cfg.behavior.humanize.readDelay[1], `${rd}ms`);
}


console.log('\n[11] 排版清洗 / 只回表情');
{

  const c = (t: string) => cleanText(t, cfg);
  ok('去掉 **加粗**', c('**笑死**') === '笑死');
  ok('去掉标题符号', c('## 想法\n走了') === '想法\n走了');
  ok('去掉包住整句的引号', c('"我先睡了"') === '我先睡了');
  ok('去掉旁白括号', c('（停顿）嗯') === '嗯');
  ok('句末句号不留', c('我先睡了。') === '我先睡了');
  ok('换行保留：那是"分条"的信号', c('一\n二').includes('\n'));

  // 只回表情：群聊、没点我 → 点个表情就走；私聊不做
  // 只回表情发生在「判定本来要回、但没点我」的场合：群聊里叫到名字就属于这种
  const mkRt = (chance: number, kindChat: 'group' | 'private') => {
    const events = { sent: [] as string[], reacts: [] as string[] };
    const rt = new Runtime({
      cfg: { ...fastCfg, behavior: { ...fastCfg.behavior, humanize: { ...fastCfg.behavior.humanize, reactInsteadChance: chance } } },
      identities: new IdentityResolver(new JsonStore('data/global')),
      gate: new Gate(() => 0.5),
      replier: stub,
      echo: null,
      rng: () => 0.5,
    });
    let push: ((ev: unknown) => void) | undefined;
    rt.registerInbound({ channel: 'qq', selfId: 1, online: true, onMessage: (fn) => { push = fn; }, onReady() {} });
    rt.registerOutbound({
      channel: 'qq',
      send: async (_t, segs) => { events.sent.push(segs.map((x) => (x as { text?: string }).text ?? x.type).join('|')); return '1'; },
      react: async (_t, id) => { events.reacts.push(String(id)); return true; },
    });
    rt.start();
    push?.({
      channel: 'qq',
      key: kindChat === 'group' ? 'g:9101' : 'p:9101',
      externalId: '9101',
      userId: 9101,
      name: '小李',
      messageId: 5150,
      text: '今天好热',
      atMe: false,
      mentionedName: kindChat === 'group',
      answeredMe: false,
      atTargets: [],
      images: [],
      hasImage: false,
      ts: Date.now(),
    });
    return { rt, events };
  };

  const hot = mkRt(1, 'group');
  await new Promise((r) => setTimeout(r, 1400));
  hot.rt.stop();
  ok('群聊开了就只点表情、不说话', hot.events.reacts.length === 1 && hot.events.sent.length === 0, JSON.stringify(hot.events));

  const cold = mkRt(0, 'group');
  await new Promise((r) => setTimeout(r, 1400));
  cold.rt.stop();
  ok('关掉就正常回话（判定本来就要回）', cold.events.reacts.length === 0 && cold.events.sent.length > 0, JSON.stringify(cold.events));

  const priv = mkRt(1, 'private');
  await new Promise((r) => setTimeout(r, 1400));
  priv.rt.stop();
  ok('私聊不用表情代替（光丢个表情像敷衍）', priv.events.reacts.length === 0 && priv.events.sent.length > 0);
}


console.log('\n[12] 图在收到时就落一份');
{
  // 关键场景：群里有人发图、没点我（判定不回），随后说「把这个存成表情」
  const caps: Array<{ count: number; key: string }> = [];
  const rt = new Runtime({
    cfg: fastCfg,
    identities: new IdentityResolver(new JsonStore('data/global')),
    gate: new Gate(() => 0.5),
    replier: stub,
    echo: null,
    rng: () => 0.5,
    captureImages: (refs, key) => caps.push({ count: refs.length, key }),
  });
  let push: ((ev: unknown) => void) | undefined;
  rt.registerInbound({ channel: 'qq', selfId: 1, online: true, onMessage: (fn) => { push = fn; }, onReady() {} });
  rt.registerOutbound({ channel: 'qq', send: async () => '1', react: async () => true });
  rt.start();
  push?.({
    channel: 'qq',
    key: 'g:9201',
    externalId: '9201',
    userId: 9201,
    name: '小李',
    messageId: 6161,
    text: '[图片]',
    atMe: false,
    mentionedName: false,
    answeredMe: false,
    atTargets: [],
    images: [{ url: 'https://example.invalid/a.png', summary: '' }],
    hasImage: true,
    ts: Date.now(),
  });
  await new Promise((r) => setTimeout(r, 400));
  ok('带图的消息：判定还没跑就已经落图', caps.length === 1 && caps[0]!.count === 1, JSON.stringify(caps));

  push?.({
    channel: 'qq',
    key: 'g:9201',
    externalId: '9201',
    userId: 9201,
    name: '小李',
    messageId: 6162,
    text: '纯文字',
    atMe: false,
    mentionedName: false,
    answeredMe: false,
    atTargets: [],
    images: [],
    hasImage: false,
    ts: Date.now(),
  });
  await new Promise((r) => setTimeout(r, 400));
  ok('纯文字不落图', caps.length === 1);
  rt.stop();
}


// ---------------------------------------------------------------- [13] App 会话
{
  const { Conversations } = await import('../src/core/conversation.ts');
  const store = new Map<string, string>();
  const memLog = {
    load: () => null,
    append: (k: string, line: string) => void store.set(k, (store.get(k) ?? '') + line + '\n'),
    compact: (k: string) => void store.set(k, ''),
    names: () => [...store.keys()],
  };
  const convs = new Conversations({ log: memLog as never, maxStored: 400, windowSize: 30 });
  const sent: string[] = [];
  const rt = new Runtime({
    cfg: fastCfg,
    identities: new IdentityResolver(new JsonStore('data/global')),
    gate: new Gate(() => 0.5),
    replier: stub,
    echo: null,
    rng: () => 0.5,
    conversations: convs,
  });
  rt.registerOutbound({
    channel: 'qq',
    send: async (_t: unknown, segs: unknown[]) => {
      sent.push(segs.map((x) => (x as { text?: string }).text ?? '').join('|'));
      return '1';
    },
    react: async () => true,
  });

  const r1 = await rt.appChat('a:app:t1', '你好呀');
  ok('App 会话拿到回复', r1.ok && r1.replies.length > 0);
  ok('App 回复不出站（一句都没发）', sent.length === 0);
  const win = convs.window('a:app:t1');
  ok('App 消息与自己回的都进了会话', win.some((m) => m.role === 'them') && win.some((m) => m.role === 'me'));
  ok('App 会话类型是 app', convs.get('a:app:t1', 'app', 'app:t1', '我').kind === 'app');
  ok('不是 a: 前缀的键被拒', (await rt.appChat('p:123', '你好')).ok === false);
  ok('空消息被拒', (await rt.appChat('a:app:t1', '   ')).ok === false);
  ok('storedKeys 认得 a: 前缀', convs.storedKeys().includes('a:app:t1'));
  rt.stop();
}

// ---------------------------------------------------------------- [14] 崩溃取证与记录核对
{
  const { crashLog } = await import('../src/infra/log.ts');
  ok('crashLog 存在且是同步写', typeof crashLog === 'function');

  // 真起一个子进程：写栈之后立刻 exit(9)，检查栈确实落到了 stderr（console.log 会丢）
  const { spawnSync } = await import('node:child_process');
  const child = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '-e',
      "import('./src/infra/log.ts').then(m=>{m.crashLog('boomtest',new Error('STACKMARK'));process.exit(9)})",
    ],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  ok('崩溃前栈能落进 stderr（writeSync）', (child.stderr ?? '').includes('STACKMARK') && child.status === 9);

  // 记录失败：照样发出去、不崩，只打 warn
  const seen: string[] = [];
  const badConvs = {
    get: () => ({
      key: 'p:31',
      kind: 'private' as const,
      id: '31',
      name: '小李',
      messages: [],
      turns: 0,
      lastActive: 0,
      lastSpoke: 0,
      unanswered: 0,
    }),
    record: (_k: string, m: { role?: string }) => {
      // 只让"自己说的话"写失败：收消息那条路要能走通，才测得到 #recordSent
      if (m?.role === 'me') throw new Error('磁盘满了');
    },
    window: () => [],
    noteTurn: () => {},
    flushAll: () => {},
    keys: () => [],
    storedKeys: () => [],
  };
  const rt = new Runtime({
    cfg: fastCfg,
    identities: new IdentityResolver(new JsonStore('data/global')),
    gate: new Gate(() => 0.5),
    replier: stub,
    echo: null,
    rng: () => 0.5,
    conversations: badConvs as never,
  });
  rt.registerOutbound({
    channel: 'qq',
    send: async (_t: unknown, segs: unknown[]) => {
      seen.push(segs.map((x) => (x as { text?: string }).text ?? '').join(''));
      return '1';
    },
    react: async () => true,
  });
  let push: ((ev: unknown) => void) | undefined;
  rt.registerInbound({ channel: 'qq', selfId: 1, online: true, onMessage: (fn) => { push = fn; }, onReady() {} });
  rt.start();
  push!({
    key: 'p:31',
    channel: 'qq',
    externalId: '31',
    personId: 'qq:31',
    userId: 31,
    name: '小李',
    messageId: 71,
    text: '在吗',
    atMe: false,
    mentionedName: false,
    answeredMe: false,
    atTargets: [],
    images: [],
    hasImage: false,
    ts: Date.now(),
  });
  await new Promise((r) => setTimeout(r, 1200));
  ok('记录抛错也不影响发出去', seen.length > 0);
  rt.stop();
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
process.exit(fail ? 1 : 0);
