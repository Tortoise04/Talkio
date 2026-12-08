/** 上下文真实性：当前说话人、代词、图片、否认与风险复核。 */
import assert from 'node:assert/strict';
import { loadConfig } from '../src/infra/config.ts';
import { mergeBatch } from '../src/core/batch.ts';
import { buildMessages } from '../src/core/prompt/build.ts';
import { Replier } from '../src/core/replier.ts';

const cfg = loadConfig();
let passed = 0;
let failed = 0;
const ok = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`✗ ${name}\n  ${err.stack}`);
  }
};
const incoming = (over = {}) => ({
  channel: 'qq', key: 'g:9', kind: 'group', externalId: 'a', name: '阿贝多',
  text: '@鱼', ts: 1_000, messageId: 1, atMe: true, answeredMe: false,
  mentionedName: false, images: [], hasImage: false, ...over,
});

console.log('输入归责');
await ok('纯@是当前呼叫，不继承同批别人的熬夜和图片', () => {
  const other = incoming({ externalId: 'other', name: '肘天鸽', text: '我熬夜了', atMe: false, images: [{ url: 'http://x/other.jpg' }], hasImage: true, messageId: 1 });
  const current = incoming({ messageId: 2 });
  const merged = mergeBatch([other, current]);
  assert.equal(merged.ev.externalId, 'a');
  assert.equal(merged.ev.name, '阿贝多');
  assert.equal(merged.ev.text, '@鱼');
  assert.deepEqual(merged.ev.images, []);
  assert.match(merged.structuredText, /肘天鸽：我熬夜了/);
  assert.match(merged.structuredText, /阿贝多：@鱼/);
});

await ok('直接呼叫不是最后一条时仍以直接呼叫者为准', () => {
  const direct = incoming({ text: '@鱼 我一天睡几个小时', messageId: 1 });
  const background = incoming({ externalId: 'other', name: '别人', text: '我睡了八小时', atMe: false, messageId: 2 });
  const merged = mergeBatch([direct, background]);
  assert.equal(merged.ev.externalId, 'a');
  assert.equal(merged.ev.text, '@鱼 我一天睡几个小时');
  assert.equal(merged.ev.atMe, true);
});

await ok('同一人的连续消息仍完整保留', () => {
  const merged = mergeBatch([
    incoming({ text: '等下', atMe: false, messageId: 1 }),
    incoming({ text: '@鱼 看这个', messageId: 2 }),
  ]);
  assert.equal(merged.ev.text, '等下\n@鱼 看这个');
});

console.log('\n提示词');
const prompt = (trigger, history = []) => buildMessages({
  persona: '你是鱼。', chat: { key: 'g:9', kind: 'group', id: '9', name: '测试群' },
  history, selfName: '鱼', now: new Date(1_000), isNight: false,
  trigger: { name: '阿贝多', text: '@鱼', atMe: true, mentionedName: false, answeredMe: false, burst: 1, ...trigger },
}).map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');

await ok('当前说话人的“我”与“你”被明确绑定', () => {
  const text = prompt({ text: '@鱼 我一天睡几个小时' });
  assert.match(text, /当前说话人.*阿贝多/);
  assert.match(text, /“我”.*阿贝多/);
  assert.match(text, /“你”.*鱼/);
});
await ok('纯@不携带行为事实', () => {
  assert.match(prompt({ text: '@鱼' }), /纯\s*@.*只是.*呼叫/);
});
await ok('本人否认进入当轮纠偏指令', () => {
  const text = prompt({ text: '不是我在熬', correction: '不是我在熬' }, [
    { role: 'me', name: '鱼', text: '你熬夜不好', ts: 900 },
  ]);
  assert.match(text, /本人.*纠正/);
  assert.match(text, /撤回|停止.*归因/);
});

console.log('\n回复真实性');
function makeReplier(route, vision) {
  const calls = { generate: 0, review: 0 };
  const llm = {
    chat: async (req) => {
      const system = String(req.messages[0]?.content ?? '');
      if (system.includes('【回复真实性复核】')) {
        calls.review++;
        return { text: JSON.stringify(await route.review?.(req) ?? { ok: true }), finishReason: 'stop' };
      }
      calls.generate++;
      const replies = Array.isArray(route.reply) ? route.reply : [route.reply];
      const text = replies.length > 1 ? replies.shift() : replies[0];
      return { text, finishReason: 'stop' };
    },
  };
  const replier = new Replier({
    cfg, llm, persona: () => '（测试人设）',
    curator: { scene: { get: () => undefined, refresh: () => {}, set: () => {}, clear: () => {} }, afterTurn: () => ({}) },
    store: { facts: () => [], alive: () => [], profile: () => ({ personId: 'x', lines: [], rewrittenAt: 0, version: 0 }), addFacts: () => {}, replaceFacts: () => {} },
    promises: { dueSoon: () => [], dueNow: () => [] },
    stickerTags: () => [], vision,
  });
  return { replier, calls };
}
const composeWith = async (route, over = {}, vision) => {
  const { replier, calls } = makeReplier(route, vision);
  const result = await replier.compose({
    ev: incoming(over.ev), kind: 'group', chatName: '测试群', history: over.history ?? [],
    isOwner: false, ownerHere: false, selfName: '鱼', isNight: false, burst: 1,
    structuredText: over.structuredText,
  });
  return { result, calls };
};

await ok('“我一天睡几个小时”不能回成“我吗”', async () => {
  const { result } = await composeWith(
    { reply: ['我吗？我一天到晚都在睡', '你一般睡多久呀'] },
    { ev: { text: '@鱼 我一天睡几个小时' } },
  );
  assert.equal(result.text, '你一般睡多久呀');
});

await ok('纯@错接别人熬夜时，模型复核否决并重试一次', async () => {
  const { result, calls } = await composeWith({
    reply: ['阿贝多又熬夜了吧', '怎么啦'],
    review: () => ({ ok: false, reason: '把别人的熬夜归给当前说话人' }),
  }, { structuredText: '肘天鸽：我熬夜了\n阿贝多：@鱼' });
  assert.equal(result.text, '怎么啦');
  assert.equal(calls.generate, 2);
  assert.equal(calls.review, 1);
});

await ok('本人否认后仍重复归因会被拦下', async () => {
  const { result } = await composeWith({
    reply: ['你都说不是自己熬了嘛，那还熬？', '哦，我刚接错人了'],
    review: () => ({ ok: false, reason: '本人已否认，仍继续归因' }),
  }, { ev: { text: '@鱼 不是我在熬' }, history: [
    { role: 'them', name: '肘天鸽', text: '我熬夜了', ts: 800 },
    { role: 'me', name: '鱼', text: '阿贝多熬夜不好', ts: 900 },
  ] });
  assert.equal(result.text, '哦，我刚接错人了');
});

await ok('没有读取图片却说图里八小时，本地拦截并诚实改答', async () => {
  const { result } = await composeWith({ reply: ['看你那些图图才八小时呀', '我没看'] });
  assert.equal(result.text, '我没看');
});

await ok('同批别人的图不进入当前消息，也不调视觉', async () => {
  let describes = 0;
  const other = incoming({ externalId: 'other', name: '别人', text: '看图', atMe: false, images: [{ url: 'http://x/other.jpg' }], hasImage: true });
  const current = incoming({ messageId: 2 });
  const merged = mergeBatch([other, current]);
  const { result } = await composeWith({ reply: '我没看' }, { ev: merged.ev, structuredText: merged.structuredText }, {
    enabled: true,
    describe: async () => { describes++; return { count: 1, stickers: 0, photos: 1, caption: '别人的图' }; },
  });
  assert.equal(describes, 0);
  assert.equal(result.text, '我没看');
});

await ok('当前@消息自己的图仍正常调用视觉', async () => {
  let describes = 0;
  const { result } = await composeWith({ reply: '图里是一只猫' }, {
    ev: { text: '@鱼 看这只猫', images: [{ url: 'http://x/cat.jpg' }], hasImage: true },
  }, {
    enabled: true,
    describe: async () => { describes++; return { count: 1, stickers: 0, photos: 1, caption: '一只猫' }; },
  });
  assert.equal(describes, 1);
  assert.equal(result.text, '图里是一只猫');
});

await ok('视觉识别抛错时仍回复，并拦截编图', async () => {
  const { result } = await composeWith({ reply: ['图里是一只猫', '我没看'] }, {
    ev: { text: '@鱼 看图', images: [{ url: 'http://x/cat.jpg' }], hasImage: true },
  }, {
    enabled: true,
    describe: async () => { throw new Error('vision down'); },
  });
  assert.equal(result.text, '我没看');
});

await ok('普通有内容的闲聊不追加模型复核', async () => {
  const { result, calls } = await composeWith({ reply: '是挺好' }, { ev: { text: '今天天气不错', atMe: false } });
  assert.equal(result.text, '是挺好');
  assert.equal(calls.generate, 1);
  assert.equal(calls.review, 0);
});

await ok('当前有图但复核异常，明确说没看', async () => {
  const { result } = await composeWith({
    reply: '我收到了', review: () => { throw new Error('review down'); },
  }, { ev: { text: '@鱼 看图', images: [{ url: 'http://x/cat.jpg' }], hasImage: true } });
  assert.equal(result.text, '我没看');
});

await ok('高风险复核异常时不把猜测直接发出', async () => {
  const { result } = await composeWith({
    reply: '阿贝多肯定又熬夜了', review: () => { throw new Error('review down'); },
  });
  assert.equal(result.text, '这个我不知道');
});

console.log(`\n${passed} 条通过，${failed} 条失败`);
if (failed) process.exitCode = 1;
