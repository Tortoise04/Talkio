/**
 * 离线自检：新加的四块（指令 / 提醒 / 主动 / 表情包）不需要连 QQ 也能验。
 * 跑法：node scripts/smoke.ts
 */
import { loadConfig } from '../src/config.ts';
import { parseWhen, humanWhen } from '../src/agent/when.ts';
import { isCommand, runCommand, type CommandResult } from '../src/agent/commands.ts';
import { Reminders } from '../src/agent/reminders.ts';
import { Proactive, inQuietHours } from '../src/agent/proactive.ts';
import { listStickers, availableTags } from '../src/agent/stickers.ts';
import { Store, type Chat } from '../src/store/store.ts';
import { buildMessages, buildSummaryPrompt } from '../src/agent/prompt.ts';
import { cleanForSpeech, isVoiceRequest, recordSegment, toneFor, voiceGate, voiceStatus, VOICE_PRESETS } from '../src/agent/voice.ts';

/** 指令偶尔返回 {text, voice}，取文字那部分 */
const asText = (r: string | CommandResult): string => (typeof r === 'string' ? r : r.text);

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
const now = new Date('2026-10-26T20:00:00');

console.log('\n[1] 时间解析');
const cases: Array<[string, boolean]> = [
  ['明天8点', true],
  ['2026-10-27 08:00', true],
  ['晚上九点半', true],
  ['30分钟后', true],
  ['半小时后', true],
  ['2小时后', true],
  ['随便说点什么', false],
];
for (const [text, expect] of cases) {
  const r = parseWhen(text, now);
  ok(`「${text}」`, Boolean(r) === expect, r ? humanWhen(r.at) : '认不出');
}

console.log('\n[2] 指令');
ok('以 / 开头算指令', isCommand('/帮助') && isCommand('／状态'));
ok('普通聊天不算指令', !isCommand('今天吃什么'));

const store = new Store(200);
const reminders = new Reminders(() => {});
const ctx = {
  text: '',
  key: 'private:1',
  kind: 'private' as const,
  chatId: '1',
  isOwner: true,
  store,
  cfg,
  reminders,
  selfName: 'Dyu',
  uptimeMs: 60_000,
  stickerCount: listStickers(cfg).length,
  online: true,
};
const help = runCommand({ ...ctx, text: '/帮助' });
ok('/帮助 有回话', asText(help).includes('/提醒') && asText(help).includes('/状态'), asText(help).split('\n')[0]);

const added = runCommand({ ...ctx, text: '/提醒 明天8点 吃药' });
ok('/提醒 建成功', reminders.list().length === 1, asText(added).split('\n')[0]);
const listed = runCommand({ ...ctx, text: '/提醒列表' });
ok('/提醒列表 能看到', asText(listed).includes('吃药'), asText(listed).replace(/\n/g, ' | ').slice(0, 60));
const removed = runCommand({ ...ctx, text: '/提醒删 1' });
ok('/提醒删 1', reminders.list().length === 0, asText(removed).split('\n')[0]);

const stranger = runCommand({ ...ctx, text: '/状态', isOwner: false });
ok('非主人指令被忽略', stranger === '');

console.log('\n[3] 主动搭话');
const proactive = new Proactive(cfg);
const chat = store.get('private:1', 'private', '1', '主人');
chat.lastActive = Date.now() - 45 * 60_000;
const first = proactive.shouldFire(chat, Date.now(), false);
ok('第一次只排班不开口', !first.fire, first.why);
const next = proactive.nextAt(chat.key);
ok('排了下次时间', typeof next === 'number' && next > Date.now());
ok('免打扰判定', typeof inQuietHours(cfg) === 'boolean');

console.log('\n[4] 表情包');
const stickers = listStickers(cfg);
ok('表情总数 ≥ 331', stickers.length >= 331, `实际 ${stickers.length}`);
const packs = new Set(stickers.map((s) => s.pack));
ok('两套都在', packs.has('大肥鱼') && packs.has('deepseek二创'), [...packs].join(' / '));
const tags = availableTags(cfg);
ok('情绪标签可用', tags.length >= 6, tags.join(' '));

console.log('\n[5] 语音（只验判断，不联网）');
const vcfg = loadConfig();
vcfg.behavior.voice.enabled = true;
const lateNight = new Date('2026-10-26T23:30:00');
ok('深夜能发', voiceGate(vcfg, { incoming: '在干嘛', kind: 'private', now: lateNight }).situation === 'night');
ok('对方难受能发', voiceGate(vcfg, { incoming: '今天好累啊', kind: 'private', now }).situation === 'comfort');
ok('说晚安能发', voiceGate(vcfg, { incoming: '晚安', kind: 'private', now }).situation === 'goodnight');
ok('普通闲聊不发', !voiceGate(vcfg, { incoming: '吃了吗', kind: 'private', now }).allow);
ok('群里默认不发', !voiceGate(vcfg, { incoming: '晚安', kind: 'group', now: lateNight }).allow);
ok('主人私聊能发', voiceGate(vcfg, { incoming: '晚安', kind: 'private', isOwner: true, now }).allow);
ok('非主人深夜也不发', !voiceGate(vcfg, { incoming: '晚安', kind: 'private', isOwner: false, now: lateNight }).allow);
ok('非主人说不舒服也不发', !voiceGate(vcfg, { incoming: '今天好累啊', kind: 'private', isOwner: false, now }).allow);
ok('关掉 ownerOnly 后非主人也能发', voiceGate(
  { ...vcfg, behavior: { ...vcfg.behavior, voice: { ...vcfg.behavior.voice, ownerOnly: false } } },
  { incoming: '晚安', kind: 'private', isOwner: false, now },
).allow);
ok('关掉就完全不发', !voiceGate({ ...vcfg, behavior: { ...vcfg.behavior, voice: { ...vcfg.behavior.voice, enabled: false } } }, {
  incoming: '晚安',
  kind: 'private',
  now: lateNight,
}).allow);
ok('念之前去掉标记', cleanForSpeech('[表情:累] 睡不着…') === '睡不着…', cleanForSpeech('[表情:累] 睡不着…'));

// 「你让它发就发」：不看时间、不看情绪，也不吃配额
const afternoon = new Date('2026-10-26T15:00:00');
ok('认得出「发条语音」', isVoiceRequest('发条语音'), isVoiceRequest('发条语音') ? '是' : '否');
ok('认得出「说给我听」', isVoiceRequest('说句给我听嘛'));
ok('「别发语音」不算要', !isVoiceRequest('别发语音'));
ok('下午点它也能发', voiceGate(vcfg, { incoming: '发条语音', kind: 'private', isOwner: true, now: afternoon }).allow);
ok('点了语音就标 must', voiceGate(vcfg, { incoming: '用语音回我', kind: 'private', isOwner: true, now: afternoon }).must === true);
ok('点了语音走 request 语气', voiceGate(vcfg, { incoming: '发语音', kind: 'private', isOwner: true, now: afternoon }).situation === 'request');
ok('点了语音也不吃每日上限', voiceGate(
  { ...vcfg, behavior: { ...vcfg.behavior, voice: { ...vcfg.behavior.voice, maxPerDay: 0 } } },
  { incoming: '发条语音', kind: 'private', isOwner: true, now: afternoon },
).allow);
ok('配额满了它自己就不发', !voiceGate(
  { ...vcfg, behavior: { ...vcfg.behavior, voice: { ...vcfg.behavior.voice, maxPerDay: 0 } } },
  { incoming: '晚安', kind: 'private', isOwner: true, now: lateNight },
).allow);
ok('非主人点名也不发', !voiceGate(vcfg, { incoming: '发条语音', kind: 'private', isOwner: false, now: afternoon }).allow);
ok('关掉「我要就发」后下午不发', !voiceGate(
  { ...vcfg, behavior: { ...vcfg.behavior, voice: { ...vcfg.behavior.voice, onRequest: false } } },
  { incoming: '发条语音', kind: 'private', isOwner: true, now: afternoon },
).allow);
// 语气指令：三个情境各有默认，用户写了就用用户的，写了空的就当没写（回落默认）
ok('深夜有默认语气', toneFor(vcfg, 'night').includes('困'), toneFor(vcfg, 'night').slice(0, 18));
ok('四种语气都不一样', new Set([toneFor(vcfg, 'request'), toneFor(vcfg, 'night'), toneFor(vcfg, 'comfort'), toneFor(vcfg, 'goodnight')]).size === 4);
const customToneCfg = {
  ...vcfg,
  behavior: { ...vcfg.behavior, voice: { ...vcfg.behavior.voice, tones: { request: '', night: '语气自己写的那条', comfort: '', goodnight: '' } } },
};
ok('自己写的语气优先', toneFor(customToneCfg, 'night') === '语气自己写的那条', toneFor(customToneCfg, 'night'));
ok('情境没配就回落默认', toneFor(customToneCfg, 'comfort') === toneFor(vcfg, 'comfort'));
ok('音色库够宽', VOICE_PRESETS.length >= 60, `${VOICE_PRESETS.length} 个 · 角色 ${VOICE_PRESETS.filter((p) => p.group === 'role').length} 个`);
ok('音色 id 不重复', new Set(VOICE_PRESETS.map((p) => p.id)).size === VOICE_PRESETS.length);
ok('record 是 file URI', recordSegment('D:\\a\\b.mp3').data.file === 'file:///D:/a/b.mp3', recordSegment('D:\\a\\b.mp3').data.file);
const vs = runCommand({ ...ctx, text: '/语音' });
ok('/语音 报状态', asText(vs).includes('语音'), asText(vs).split('\n').slice(0, 2).join(' '));
ok('语音状态可读', typeof voiceStatus(vcfg).note === 'string', voiceStatus(vcfg).note);

console.log('\n[8] 只有主人能触发的动作（存表情 / 定闹钟）');
const smChat: Chat = {
  key: 'g_1',
  kind: 'group',
  id: '1',
  name: '测试群',
  facts: [],
  messages: [],
  turns: 0,
  lastActive: 0,
  lastSpoke: 0,
};
const mkPrompt = (ownerHere: boolean) =>
  buildMessages({
    persona: '测试人设',
    chat: smChat,
    history: [],
    selfName: '大肥鱼',
    now,
    isNight: false,
    isOwner: ownerHere,
    ownerHere,
    trigger: {
      name: ownerHere ? '主人' : '路人',
      userId: ownerHere ? 123456789 : 999,
      text: '把这个表情包存了',
      atMe: true,
      mentionedName: false,
      answeredMe: false,
      burst: 1,
      groupName: '测试群',
    },
    images: { dataUrls: [], count: 1, stickers: 1 },
  })[0]!.content as string;

const sysOwner = mkPrompt(true);
const sysOther = mkPrompt(false);
ok('主人在场：prompt 里教它 [存表情]', sysOwner.includes('[存表情]'));
ok('主人在场：prompt 里教它 [提醒:', sysOwner.includes('[提醒:'));
ok('别人在场：prompt 里没有 [存表情]', !sysOther.includes('[存表情]'));
ok('别人在场：prompt 里没有 [提醒:', !sysOther.includes('[提醒:'));
ok('别人在场：照常能发 [表情]', sysOther.includes('[表情:'), '表情包功能不受影响');

console.log('\n[9] 关系记忆 / 承诺记忆');
{
  const memKey = 'test:mem';
  const c = store.get(memKey, 'group', '9', '自检群');
  c.messages.length = 0;
  c.relations = [];
  c.commitments = [];
  const push = (name: string, userId: number | undefined, text: string, role: 'me' | 'them') =>
    store.record(memKey, { role, name, text, ts: Date.now(), userId });
  for (let i = 0; i < 6; i++) push('张三', 1001, `第${i}句`, 'them');
  for (let i = 0; i < 2; i++) push('李四', 1002, `第${i}句`, 'them');
  push('我', undefined, '嗯', 'me');

  const sp = store.speakers(memKey, 5);
  ok('speakers 只留高频的人', sp.length === 1 && sp[0]!.userId === 1001, JSON.stringify(sp));
  ok('speakers 统计条数正确', sp[0]!.count === 6);

  store.upsertRelation(memKey, { userId: 1001, name: '张三', alias: '三哥', note: '一起抽卡' });
  store.upsertRelation(memKey, { userId: 1001, name: '张三', note: '一起抽卡，爱熬夜' });
  const rel = c.relations!;
  ok('同一个人只留一条关系', rel.length === 1, `${rel.length} 条`);
  ok('没传 alias 时保留旧称呼', rel[0]!.alias === '三哥');
  ok('note 被更新', rel[0]!.note === '一起抽卡，爱熬夜');

  store.addCommitment(memKey, '帮他看简历');
  store.addCommitment(memKey, '帮他看简历');
  store.addCommitment(memKey, '周一把图发他');
  ok('承诺去重', c.commitments!.length === 2);

  const sys = buildMessages({
    persona: '测试人设',
    chat: c,
    history: [],
    selfName: '大肥鱼',
    now,
    isNight: false,
    trigger: {
      name: '张三',
      userId: 1001,
      text: '在吗',
      atMe: true,
      mentionedName: false,
      answeredMe: false,
      burst: 1,
      groupName: '自检群',
    },
    images: { dataUrls: [], count: 0, stickers: 0 },
  })[0]!.content as string;
  ok('prompt 注入熟悉的人', sys.includes('【你熟悉的这些人】') && sys.includes('三哥'));
  ok('prompt 注入答应过的事', sys.includes('【你自己答应过、还没确认做到的事】') && sys.includes('周一把图发他'));

  const sum = buildSummaryPrompt([], [], sp, rel, c.commitments!.map((x) => x.text));
  const sumText = sum.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
  ok('摘要要求三个字段', sumText.includes('"relations"') && sumText.includes('"commitments"') && sumText.includes('"facts"'));
  ok('摘要里带常说话的人名单', sumText.includes('常说话的人') && sumText.includes('1001'));

  // 上限测试放最后，别影响上面的注入断言
  for (let i = 0; i < 20; i++) store.upsertRelation(memKey, { userId: 5000 + i, name: `人${i}`, note: 'x' });
  ok('关系最多留 15 个', c.relations!.length === 15, `${c.relations!.length} 个`);
  for (let i = 0; i < 15; i++) store.addCommitment(memKey, `第${i}件事`);
  ok('承诺最多留 10 条', c.commitments!.length === 10, `${c.commitments!.length} 条`);

  store.chats.delete(memKey);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
process.exit(fail ? 1 : 0);
