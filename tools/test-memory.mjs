/**
 * 记忆系统核心回归断言。
 *
 * 这不是"测实现"，是把设计里那几条硬规矩钉死：
 *   1. 群里别人聊天，一条记忆都不许带（facts/promises 必须为 0）
 *   2. 主动开口，只许带身份和关系，facts 必须为 0
 *   3. 被@ 时 facts ≤3 且总字符 ≤ 硬预算
 *   4. 画像每类不超配额（identity 2 / relation 2 / preference 3），event 不进画像
 *   5. L1 里不许出现转述式事实（"X对Y说…"）—— 那是日志不是记忆
 *   6. 历史 spoken 仍是待履行；回复里碰巧提到承诺也不能自动完成
 *   7. 段内为空 → 整段不输出标题（空段名会诱导模型照标题编）
 */

import { MemoryStore, normalizeProfile } from '../src/core/memory/store.ts';
import { recall, renderMemory } from '../src/core/memory/recall.ts';
import { PromiseBook } from '../src/core/memory/promise.ts';
import { buildScene } from '../src/core/memory/scene.ts';
import { Observer } from '../src/core/memory/observe.ts';
import { buildMessages } from '../src/core/prompt/build.ts';
import { parseWhen, humanWhen } from '../src/core/when.ts';
import { runCommand } from '../src/core/commands.ts';
import { Extractor } from '../src/core/memory/extract.ts';
import { Curator } from '../src/core/memory/curator.ts';
import { rewritePrompt } from '../src/core/memory/prompts.ts';

class MapStore {
  constructor() {
    this.m = new Map();
  }
  read(name) {
    return this.m.has(name) ? JSON.parse(this.m.get(name)) : null;
  }
  write(name, v) {
    this.m.set(name, JSON.stringify(v));
  }
}

const NOW = new Date('2026-11-29T20:00:00+08:00').getTime();
const P = 'qq:10001';

let failed = 0;
function check(name, ok, detail = '') {
  if (ok) {
    console.log(`✓ ${name}`);
  } else {
    failed++;
    console.error(`✗ ${name}${detail ? `：${detail}` : ''}`);
  }
}

function fresh() {
  const store = new MemoryStore({ store: new MapStore(), now: () => NOW });
  store.addFacts(P, [
    { type: 'identity', text: 'Dylan，鱼的主人，管鱼叫"这么笨"', confidence: 'high', ts: NOW },
    { type: 'relation', text: '养鱼的人，日常逗鱼、会惦记鱼', confidence: 'high', ts: NOW },
    { type: 'preference', text: '爱拿鱼的笨开玩笑，不太聊工作', confidence: 'mid', ts: NOW },
    { type: 'event', text: '昨天说过想你了', confidence: 'mid', ts: NOW - 86400_000 },
    { type: 'taboo', text: '别提他前女友', confidence: 'high', ts: NOW },
  ]);
  store.saveProfile(P, [
    { type: 'identity', text: '你叫他 Dylan，他管你叫"这么笨"' },
    { type: 'identity', text: '他是养你的人' },
    { type: 'identity', text: '第三条身份应该被配额砍掉' },
    { type: 'relation', text: '你们日常互相逗' },
    { type: 'preference', text: '他爱拿你的笨开玩笑' },
    { type: 'event', text: '事件不该进画像' },
  ]);
  return store;
}

const sceneOf = (role, terms = ['快递']) =>
  buildScene({
    key: 'p:30001',
    messages: [
      { role: 'them', name: '小李', text: '快递到了吗', ts: NOW - 20000 },
      { role: 'them', name: '小李', text: '那个快递你取了么', ts: NOW - 10000 },
    ],
    role,
    now: NOW,
    pendingTasks: [],
  });

// ── 1. bystander：一条记忆都不许带 ──
{
  const store = fresh();
  const r = recall({ store, personId: P, scene: sceneOf('bystander'), query: { key: 'g:1', personId: P, text: '随便聊', role: 'bystander', now: NOW } });
  check('1a bystander facts = 0', r.facts.length === 0, `实际 ${r.facts.length}`);
  check('1b bystander promises = 0', r.promises.length === 0, `实际 ${r.promises.length}`);
  check('1c bystander 仍带 taboo', r.taboos.length === 1, `实际 ${r.taboos.length}`);
}

// ── 2. proactive：只有身份和关系，facts 为 0 ──
{
  const store = fresh();
  const r = recall({ store, personId: P, scene: sceneOf('proactive'), query: { key: 'p:30001', personId: P, text: '', role: 'proactive', now: NOW } });
  check('2a proactive facts = 0', r.facts.length === 0, `实际 ${r.facts.length}`);
  check('2b proactive profile ≤ 3 行', r.profile.length <= 3, `实际 ${r.profile.length}`);
  check(
    '2c proactive 只含 identity/relation',
    r.profile.every((l) => l.type === 'identity' || l.type === 'relation'),
    r.profile.map((l) => l.type).join(','),
  );
}

// ── 3. at：facts ≤3 且字符不超硬预算 ──
{
  const store = fresh();
  const r = recall({ store, personId: P, scene: sceneOf('at'), query: { key: 'g:2', personId: P, text: '你快递取了么', role: 'at', now: NOW } });
  check('3a at facts ≤ 3', r.facts.length <= 3, `实际 ${r.facts.length}`);
  check('3b at chars ≤ 1000', r.chars <= 1000, `实际 ${r.chars}`);
  const terms = sceneOf('at').topicTerms;
  check(
    '3c at 捞到的每条都命中话题词',
    r.facts.every((f) => terms.some((t) => f.text.includes(t))),
    `话题=${terms.join('/')}，捞到=${r.facts.map((f) => f.text).join('；') || '无'}`,
  );
}

// ── 4. 画像配额 ──
{
  const store = fresh();
  const prof = store.profile(P);
  const byType = (t) => prof.lines.filter((l) => l.type === t).length;
  check('4a identity ≤ 2', byType('identity') <= 2, `实际 ${byType('identity')}`);
  check('4b relation ≤ 2', byType('relation') <= 2, `实际 ${byType('relation')}`);
  check('4c preference ≤ 3', byType('preference') <= 3, `实际 ${byType('preference')}`);
  check('4d event 不进画像', byType('event') === 0, `实际 ${byType('event')}`);
}

// ── 5. 不许出现转述式事实 ──
{
  const store = fresh();
  // 故意塞一条日志味的事实，看能不能被识别出来（这条用例是"检查器自检"）
  store.addFacts(P, [{ type: 'relation', text: 'Dylan对鱼鱼说"想你了"', confidence: 'mid', ts: NOW }]);
  const bad = store
    .facts(P)
    .filter((f) => f.type !== 'event' && /对.{1,4}说["“]/.test(f.text));
  check('5 L1 无转述式事实（写入时就拦掉）', bad.length === 0, `发现 ${bad.length} 条：${bad.map((b) => b.text).join('；')}`);
}

// ── 6. promise：口头关键词不算履行，历史 spoken 仍是待办 ──
{
  const store = fresh();
  const book = new PromiseBook(store, () => NOW);
  const p = book.open(P, { text: '拿快递', dueAt: NOW + 3600_000, saidAs: '明天记得提醒我拿快递' });
  const r = recall({
    store,
    personId: P,
    scene: sceneOf('replied'),
    query: { key: 'p:30001', personId: P, text: '快递', role: 'replied', now: NOW },
    dueSoon: book.dueSoon(P),
    dueNow: book.dueNow(P),
  });
  check('6a 待履行承诺被注入', r.promises.some((x) => x.id === p.id), `实际 ${r.promises.length} 条`);
  // 构造旧版本遗留状态：口头提到过，不等于事情真的做完了。
  store.closePromise(P, p.id, 'spoken');
  const after = store.facts(P).find((f) => f.id === p.id);
  check('6b 历史 spoken 不得变成 done', after.status === 'spoken', `实际 ${after.status}`);
  check('6c 历史 spoken 仍在待履行池', book.openOnes(P).some((x) => x.id === p.id));
  check('6d 历史 spoken 仍可到期兜底', store.markMissedOne(P, p.id)?.status === 'missed');
}

// ── 7. 空段不出标题 ──
{
  const empty = { profile: [], facts: [], promises: [], taboos: [], chars: 0, picked: [] };
  check('7a 全空不输出任何段', renderMemory(empty).length === 0);
  const only = new MemoryStore({ store: new MapStore(), now: () => NOW });
  only.addFacts(P, [{ type: 'taboo', text: '别提他前女友', confidence: 'high', ts: NOW }]);
  const r = recall({ store: only, personId: P, scene: sceneOf('bystander'), query: { key: 'g:1', personId: P, text: '', role: 'bystander', now: NOW } });
  const text = renderMemory(r).join('\n');
  check('7b 只有 taboo 时只出现 taboo 段', text.includes('【别碰这些】') && !text.includes('【他是谁】'), text.slice(0, 60));
  check('7c 渲染出的段不含转述句', !/对.{1,4}说[""]/.test(text));
}

// ── 8. 幂等：同一份输入规范化两次结果全等 ──
{
  const lines = [
    { type: 'preference', text: ' 爱开玩笑 ' },
    { type: 'identity', text: 'Dylan' },
    { type: 'identity', text: 'Dylan' },
  ];
  const a = normalizeProfile(lines);
  const b = normalizeProfile(a);
  check('8 规范化幂等', JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a));
}

// ── 9. A 通道：规矩与承诺只有拥有者能立 ──
{
  const store = new MemoryStore({ store: new MapStore(), now: () => NOW });
  const book = new PromiseBook(store, () => NOW);
  const ob = new Observer({ store, promises: book, now: () => NOW });
  const base = {
    key: 'p:30001',
    personId: P,
    messages: [{ role: 'them', name: '小李', text: '别提我前女友了', ts: NOW }],
    role: 'replied',
    now: NOW,
  };
  const a = ob.observe({ ...base, text: '别提我前女友了', isOwner: true });
  const taboo = store.facts(P).filter((f) => f.type === 'taboo');
  check('9a 拥有者说"别提" → 记下规矩', taboo.length === 1 && /前女友/.test(taboo[0].text), JSON.stringify(taboo.map((x) => x.text)));

  const b = ob.observe({ ...base, text: '明天记得提醒我拿快递', isOwner: true });
  const pr = store.facts(P).filter((f) => f.type === 'promise');
  check('9b 拥有者说"记得" → 建 open 承诺', pr.length === 1 && pr[0].status === 'open', JSON.stringify(pr.map((x) => x.text)));
  check('9c 承诺保留原话（防模型算错时间）', Boolean(pr[0]?.saidAs), String(pr[0]?.saidAs));

  const store2 = new MemoryStore({ store: new MapStore(), now: () => NOW });
  const book2 = new PromiseBook(store2, () => NOW);
  const ob2 = new Observer({ store: store2, promises: book2, now: () => NOW });
  const c = ob2.observe({ ...base, text: '别提我前女友了', isOwner: false });
  check('9d 不是拥有者 → 一条都不写', store2.facts(P).length === 0, `实际 ${store2.facts(P).length} 条`);
  void a; void b; void c;
}

// ── 10. 记忆真的进了 prompt，且空时不出现记忆段标题 ──
{
  const store = fresh();
  const r = recall({ store, personId: P, scene: sceneOf('at'), query: { key: 'g:2', personId: P, text: '我是谁', role: 'at', now: NOW } });
  const base = {
    persona: '你是鱼。',
    chat: { key: 'g:2', kind: 'group', id: '2', name: '测试群' },
    history: [{ role: 'them', name: '小李', text: '在吗', ts: NOW }],
    selfName: '鱼',
    now: new Date(NOW),
    isNight: false,
    trigger: { name: '小李', text: '我是谁', atMe: true, mentionedName: false, answeredMe: false, burst: 1 },
  };
  const withMem = buildMessages({ ...base, memory: r })[0].content;
  check('10a 有画像时 prompt 含记忆段', String(withMem).includes('【他是谁】'));
  check('10b 旧段名不再出现', !String(withMem).includes('【你记得') && !String(withMem).includes('【你隐约知道'), String(withMem).slice(0, 80));

  const empty = { profile: [], facts: [], promises: [], taboos: [], chars: 0, picked: [] };
  const without = String(buildMessages({ ...base, memory: empty })[0].content);
  check('10c 空记忆时没有记忆段标题', !without.includes('【他是谁】') && !without.includes('【另外记着的】'));

  // 11 段名不许叙事：写成「我记着的你」，模型就照着标题回「我记着呢」
  const MEM_TITLES = ['【他是谁】', '【另外记着的】', '【答应过的事】', '【别碰这些】'];
  const NARRATIVE = /记得|记着|记下来|想起来/;
  const memTitles = renderMemory(r).filter((l) => /^【.*】$/.test(l.trim()));
  check('11a 记忆段名不含叙事词', memTitles.length > 0 && memTitles.every((t) => !NARRATIVE.test(t)), memTitles.join(' '));
  check(
    '11b 记忆段名都在白名单里',
    memTitles.every((t) => MEM_TITLES.includes(t.trim())),
    memTitles.join(' '),
  );

  // 12 材料有了，还得有用法规矩
  check('12a 有记忆时带用法规矩', String(withMem).includes('是背景，不是话题') && String(withMem).includes('我记着呢'));
  check('12b 无记忆时不出现用法规矩', !without.includes('是背景，不是话题'));
}

// ── 13 承诺到点兑现 ────────────────────────────────────────────────
{
  check('13a "明天八点"解析成明天 08:00', humanWhen(parseWhen('提醒我明天早上八点拿快递', new Date(NOW)).at, new Date(NOW)).startsWith('明天 08:00'), String(humanWhen(parseWhen('提醒我明天早上八点拿快递', new Date(NOW)).at, new Date(NOW))));
  check('13b "半小时后"解析成 +30 分钟', parseWhen('半小时后提醒我', new Date(NOW)).at === NOW + 30 * 60_000);
  check('13c 没有时间的话不猜', parseWhen('提醒我买点东西', new Date(NOW)) === null);

  const store = new MemoryStore({ store: new MapStore() });
  const book = new PromiseBook(store, () => NOW);
  const obs = new Observer({ store, promises: book, now: () => NOW });
  obs.observe({
    key: 'p:10001',
    personId: P,
    text: '记得提醒我明天早上八点拿快递',
    messages: [],
    role: 'replied',
    isOwner: true,
    now: NOW,
  });
  const [made] = book.openOnes(P);
  check('13d 建了 open 承诺', Boolean(made) && made.status === 'open');
  const tomorrow8 = parseWhen('明天早上八点', new Date(NOW)).at;
  check('13e dueAt 从原话算出来了', made.dueAt === tomorrow8, `${made.dueAt} vs ${tomorrow8}`);
  check('13f 记住了发回哪个会话', made.group === 'p:10001', String(made.group));

  // 到点但还没过 grace → 还在待履行池，不该被标 missed
  check('13g 到点时仍是 open', book.openOnes(P).length === 1);
  // 过了 grace 才由周期任务直发并标 missed
  check('13h 标 missed 之后不再进待履行池', store.markMissedOne(P, made.id)?.status === 'missed' && book.openOnes(P).length === 0);
  check('13i 已经 missed 的不会被再发一遍', store.markMissedOne(P, made.id) === null);
}

// ── 14 /提醒：只列欠着的，编号自成一套 ───────────────────────────
{
  const store = new MemoryStore({ store: new MapStore() });
  const book = new PromiseBook(store, () => NOW);
  store.addFacts(P, [{ type: 'preference', text: '爱喝冰美式', confidence: 'high', ts: NOW }]);
  book.open(P, { text: '拿快递', dueAt: NOW + 3600_000, group: 'p:1' });
  book.open(P, { text: '交房租', dueAt: NOW + 7200_000, group: 'p:1' });

  const ctx = (text) => ({
    text,
    key: 'p:1',
    kind: 'private',
    personId: P,
    isOwner: true,
    cfg: {},
    store,
    promises: book,
    selfName: '鱼',
    uptimeMs: 0,
    online: true,
  });

  const list = runCommand(ctx('/提醒'));
  check('14a /提醒 只列欠着的两件', list.text.includes('1. 拿快递') && list.text.includes('2. 交房租'), list.text);
  check('14b /提醒 不混进普通事实', !list.text.includes('冰美式'), list.text);

  const drop = runCommand(ctx('/提醒 2'));
  check('14c /提醒 2 勾掉第二件', drop.text.includes('交房租') && book.openOnes(P).length === 1, drop.text);
  check('14d 勾掉之后列表只剩一件', runCommand(ctx('/提醒')).text.includes('拿快递') && !runCommand(ctx('/提醒')).text.includes('交房租'));

  const bad = runCommand(ctx('/提醒 9'));
  check('14e 越界给提示不报错', bad.text.includes('一共 1 件'), bad.text);
  check('14f 没欠着时给说法', runCommand(ctx('/提醒 1')).text.includes('不做了'), '');
}

// ── 15 自然语言取消：只取消明确的当前会话提醒 ──────────────────────
{
  const store = new MemoryStore({ store: new MapStore() });
  const book = new PromiseBook(store, () => NOW);
  const obs = new Observer({ store, promises: book, now: () => NOW });
  const base = { key: 'p:10001', personId: P, messages: [], role: 'replied', isOwner: true, now: NOW };
  const target = book.open(P, { text: '喊我填一次性求职补贴', dueAt: NOW + 3600_000, group: 'p:10001' });
  const cancelled = obs.observe({ ...base, text: '别喊了' });
  const remaining = book.openOnes(P);
  check('15a “别喊了”取消当前唯一提醒', remaining.length === 0, `还剩 ${remaining.length} 条`);
  check('15b 取消结果进入日志返回值', cancelled.cancelled?.length === 1, JSON.stringify(cancelled));
  check('15c 取消后不再参与到期兜底', store.markMissedOne(P, target.id) === null);

  const other = book.open(P, { text: '拿快递', dueAt: NOW + 3600_000, group: 'p:10001' });
  obs.observe({ ...base, text: '别喊了', isOwner: false });
  check('15d 非拥有者不能取消', book.openOnes(P).some((x) => x.id === other.id));

  book.open(P, { text: '交房租', dueAt: NOW + 3600_000, group: 'p:10001' });
  const ambiguous = obs.observe({ ...base, text: '别提醒了' });
  check('15e 多条提醒且对象不明时不误删', book.openOnes(P).length === 2 && ambiguous.cancelled?.length === 0);
  const specific = obs.observe({ ...base, text: '快递不用提醒了' });
  check('15f 多条提醒下按内容取消一件', specific.cancelled?.length === 1 && book.openOnes(P).every((x) => x.text === '交房租'));
}

// ── 16 长期记忆：必须有对方原话证据，不能猜心理动机 ───────────────
{
  const runExtract = async (fact, transcript) => {
    const store = new MemoryStore({ store: new MapStore(), now: () => NOW });
    const extractor = new Extractor({
      store,
      selfName: '鱼',
      now: () => NOW,
      llm: { chat: async () => ({ text: JSON.stringify({ facts: [fact] }), finishReason: 'stop' }) },
    });
    const added = await extractor.run({ personId: P, personName: '小李', transcript });
    return { store, added };
  };
  const valid = await runExtract(
    { type: 'preference', text: '喜欢冰美式', confidence: 'high', evidence: '我喜欢冰美式' },
    '小李：我喜欢冰美式',
  );
  check('16a 有对方原话证据才写入', valid.added.length === 1 && valid.added[0].evidence === '我喜欢冰美式');

  const noEvidence = await runExtract(
    { type: 'preference', text: '喜欢冰美式', confidence: 'high' },
    '小李：我喜欢冰美式',
  );
  check('16b 缺证据不写入', noEvidence.added.length === 0);

  const selfEvidence = await runExtract(
    { type: 'preference', text: '喜欢冰美式', confidence: 'high', evidence: '我喜欢冰美式' },
    '(你)：我喜欢冰美式',
  );
  check('16c 模型自己的话不能当对方证据', selfEvidence.added.length === 0);

  const wrongEvidence = await runExtract(
    { type: 'preference', text: '喜欢冰美式', confidence: 'high', evidence: '我喜欢热可可' },
    '小李：我喜欢冰美式',
  );
  check('16d 编造证据不写入', wrongEvidence.added.length === 0);

  const motive = await runExtract(
    { type: 'preference', text: '喜欢用倒数施压，享受掌控节奏', confidence: 'mid', evidence: '3，2，1' },
    '小李：3，2，1',
  );
  check('16e 单次倒计时不能推出享受掌控', motive.added.length === 0);

  const prompt = rewritePrompt({
    selfName: '鱼', personName: '小李', profile: [],
    facts: [{ id: 'f1', personId: P, type: 'preference', text: '喜欢冰美式', confidence: 'high', ts: NOW, evidence: '我喜欢冰美式' }],
  });
  check('16f 收敛提示带原始证据', prompt.some((m) => m.content.includes('证据：我喜欢冰美式')));
}

// ── 17 画像相关性：纯@和别人的旧话题不能把习惯塞给当前说话人 ──
{
  const store = new MemoryStore({ store: new MapStore(), now: () => NOW });
  store.saveProfile(P, [
    { type: 'identity', text: '在校学生，常熬夜缺觉' },
    { type: 'preference', text: '喜欢冰美式' },
  ]);
  store.addFacts(P, [
    { type: 'event', text: '上次说过熬夜，昨晚只睡6小时', confidence: 'mid', ts: NOW - 10000, expiresAt: NOW + 10000 },
    { type: 'event', text: '已设置几个站点管理员', confidence: 'mid', ts: NOW - 9000, expiresAt: NOW + 10000 },
  ]);
  const scene = buildScene({
    key: 'g:9', role: 'at', now: NOW,
    messages: [
      { role: 'them', name: '别人', text: '我熬夜了', ts: NOW - 2000 },
      { role: 'them', name: '别人', text: '熬夜真难受', ts: NOW - 1000 },
    ],
  });
  const run = (text) => recall({ store, personId: P, scene, query: { key: 'g:9', personId: P, text, role: 'at', now: NOW } });
  check('17a 纯@不带画像', run('@鱼').profile.length === 0);
  check('17b 早上好不带旧熬夜画像', run('早上好').profile.length === 0);
  check('17c 当前问熬夜才带相关行', run('我熬夜吗').profile.map((l) => l.text).join('|') === '在校学生，常熬夜缺觉');
  check('17d 明确问我是谁才带完整画像', run('我是谁').profile.length === 2);
  check('17e 纯@也不按别人的话题捞旧事实', run('@鱼').facts.length === 0);
  check('17f 早上好不捞旧熬夜事实', run('早上好').facts.length === 0);
  check('17g 当前明确问熬夜才捞相关事实', run('我熬夜吗').facts.length === 1);
  const sleep = run('我一天睡几个小时');
  check('17h 问题量词“几个”不捞无关管理员事实', sleep.facts.length === 1 && sleep.facts[0].text.includes('6小时'));
}

// ── 18 只有和鱼的直接互动才产生长期记忆；旁观仍更新短期场景 ──
{
  const runRounds = async (roles) => {
    const store = new MemoryStore({ store: new MapStore(), now: () => NOW });
    const promises = new PromiseBook(store, () => NOW);
    let llmCalls = 0;
    const curator = new Curator({
      store, promises, selfName: '鱼', now: () => NOW,
      llm: { chat: async () => { llmCalls++; return { text: '{"facts":[]}', finishReason: 'stop' }; } },
    });
    let out;
    for (const [i, role] of roles.entries()) {
      out = curator.afterTurn({
        key: 'g:9', personId: P, personName: '小李', role, isOwner: true,
        text: i === 0 ? '提醒我明天拿快递' : '随便聊聊',
        messages: [{ role: 'them', name: '小李', text: '随便聊聊', ts: NOW }],
      });
    }
    await new Promise((resolve) => setImmediate(resolve));
    return { store, promises, llmCalls, out };
  };

  const bystander = await runRounds(Array(4).fill('bystander'));
  check('18a 旁观聊天不触发模型抽取', bystander.llmCalls === 0, `调用 ${bystander.llmCalls} 次`);
  check('18b 旁观聊天不写提醒或事实', bystander.promises.openOnes(P).length === 0 && bystander.store.facts(P).length === 0);
  check('18c 旁观仍保留短期场景', Boolean(bystander.out.scene));

  const mixed = await runRounds(['bystander', 'bystander', 'bystander', 'at']);
  check('18d 旁观轮次不累计进直接互动', mixed.llmCalls === 0, `调用 ${mixed.llmCalls} 次`);

  for (const role of ['at', 'replied', 'named']) {
    const direct = await runRounds(Array(4).fill(role));
    check(`18e ${role} 满4轮才抽取一次`, direct.llmCalls === 1, `调用 ${direct.llmCalls} 次`);
    check(`18f ${role} 允许主人直接立提醒`, direct.promises.openOnes(P).length === 1);
  }
}

console.log(failed ? `\n${failed} 项未通过` : '\n全部通过：召回按姿态、空段不诱导、承诺有生命周期');
process.exit(failed ? 1 : 0);
