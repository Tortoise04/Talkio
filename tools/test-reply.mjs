/**
 * 回复形态的断言：切气泡、摘 [表情:xx]、摘 [语音]、只发图不说话。
 *
 * 这些是"鱼怎么说话"的形状问题，跟记忆无关，所以单独一个文件。
 * 全部零依赖（node:test 都不需要，直接断言 + 自己数）。
 */

import assert from 'node:assert';
import { loadConfig } from '../src/infra/config.ts';
import { splitBubbles } from '../src/core/humanize.ts';
import { Replier } from '../src/core/replier.ts';

const cfg = loadConfig();
let n = 0;
const ok = (name, fn) => {
  try {
    fn();
    n++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}\n    ${err.message}`);
    process.exitCode = 1;
  }
};

console.log('切气泡');

ok('a|||b 切两条', () => {
  assert.deepEqual(splitBubbles('第一条|||第二条', cfg), ['第一条', '第二条']);
});

ok('换行也切', () => {
  assert.deepEqual(splitBubbles('第一条\n第二条', cfg), ['第一条', '第二条']);
});

ok('|||| 不留下孤零零一根竖线', () => {
  const out = splitBubbles('这句话长了点||||短', cfg);
  assert.ok(!out.some((b) => b.startsWith('|') || b.endsWith('|')), `留了竖线：${JSON.stringify(out)}`);
});

ok('超过 maxBubbles 合并到最后一条', () => {
  const out = splitBubbles('一|||二|||三|||四|||五', cfg, 2);
  assert.equal(out.length, 2);
  assert.ok(out[1].includes('二'), '后面的应该并进最后一条');
});

ok('空串切出空数组', () => {
  assert.deepEqual(splitBubbles('   ', cfg), []);
});

// ── Replier：只看它怎么处理模型吐出来的那串字，不调真模型 ──
/** 顺手把最后一份 prompt 记下来：看图那几条断言要检查"描述有没有真的进 system" */
let seenPrompt = '';
const stub = (reply, onCall) => {
  const replies = Array.isArray(reply) ? [...reply] : [reply];
  return {
    chat: async (req) => {
      const isReview = String(req.messages[0]?.content ?? '').includes('【回复真实性复核】');
      if (isReview) return { text: '{"ok":true}', finishReason: 'stop' };
      seenPrompt = JSON.stringify(req.messages);
      onCall?.(req);
      const text = replies.length > 1 ? replies.shift() : replies[0];
      return { text, finishReason: 'stop' };
    },
  };
};

function makeReplier(reply, vision, extra = {}) {
  return new Replier({
    cfg,
    llm: stub(reply, extra.onCall),
    persona: () => '（测试人设）',
    curator: {
      scene: { get: () => undefined, refresh: () => {}, set: () => {}, clear: () => {} },
      afterTurn: () => ({}) ,
    },
    store: {
      facts: () => [],
      alive: () => [],
      profile: () => ({ personId: 'x', lines: [], rewrittenAt: 0, version: 0 }),
      addFacts: () => {},
      replaceFacts: () => {},
    },
    promises: extra.promises ?? {
      dueSoon: () => [],
      dueNow: () => [],
    },
    stickerTags: () => ['开心', '累'],
    vision,
    stickers: extra.stickers,
    note: extra.note,
  });
}

const compose = (reply, extra = {}, over = {}) =>
  makeReplier(reply, undefined, extra).compose({
    ev: {
      channel: 'qq',
      key: 'p:1',
      kind: 'private',
      externalId: '1',
      name: '小李',
      text: '在吗',
      ts: Date.now(),
      messageId: 1,
      atMe: false,
      answeredMe: false,
      mentionedName: false,
      images: [],
      hasImage: false,
    },
    kind: 'private',
    chatName: '小李',
    history: [],
    isOwner: false,
    ownerHere: false,
    selfName: '鱼',
    isNight: false,
    burst: 1,
    ...over,
  });

console.log('回复形态');

const r1 = await compose('笑死|||[表情:开心]');
ok('[表情:开心] 被摘出来，不进气泡文字', () => {
  assert.equal(r1.stickerTag, '开心');
  assert.deepEqual(r1.bubbles, ['笑死']);
});

const r2 = await compose('[表情:委屈]');
ok('只写一个表情也能算一条回复', () => {
  assert.equal(r2.text, '');
  assert.equal(r2.stickerTag, '委屈');
});

const r3 = await compose('我有点想你了呀[语音]');
ok('[语音] 被摘出来，wantVoice 为真', () => {
  assert.equal(r3.wantVoice, true);
  assert.ok(!r3.bubbles.join('').includes('语音'), '标记不该留在话里');
});

const r4 = await compose('[SKIP]');
ok('SKIP 就是不说话', () => {
  assert.equal(r4.text, null);
  assert.deepEqual(r4.bubbles, []);
});

const r5 = await compose('嗯|||好|||知道了');
ok('多条气泡按配置上限收口', () => {
  assert.ok(r5.bubbles.length >= 1 && r5.bubbles.length <= cfg.behavior.humanize.maxBubbles);
});

console.log('\n行动真实性');

let spokenCalls = 0;
const pending = { id: 'p1', type: 'promise', text: '拿快递', status: 'open', confidence: 'high', ts: 1 };
const mention = await compose('我跟你说了要拿快递', {
  promises: {
    dueSoon: () => [pending],
    dueNow: () => [pending],
    markSpoken: () => { spokenCalls++; },
  },
});
ok('回复碰巧提到承诺内容也不改变待办状态', () => {
  assert.equal(mention.text, '我跟你说了要拿快递');
  assert.equal(spokenCalls, 0);
  assert.equal(pending.status, 'open');
});

const originalEmptyClaims = [
  '好呀，我就写那个睡醒的版本', '在写呢在写呢', '写完了写完了，毛笔都放下了',
  '那我贴出来了哦', '嗯嗯在写了', '这就贴出来给你看', '呜…我先写短的一点点嘛',
  '我这就贴，一段一段来', '我这就贴，第一段来啦', '我这就贴出来', '真的在贴了',
  '别数了别数了，我贴还不成嘛', '呜…我贴我贴', '我这就贴', '别数了别数了，我真贴',
  '呜…别别别，我贴我贴，真的贴出来了', '呜…我都说贴了嘛', '我真的在贴了嘛',
  '呜…我这就贴，马上就贴', '我这就贴嘛', '我这就贴，真的', '我这就真贴，不磨蹭了',
];
const leakedClaims = [];
for (const claim of originalEmptyClaims) {
  const result = await compose(claim);
  if (result.text !== '这次没弄出来' || result.bubbles.includes(claim)) leakedClaims.push(claim);
}
ok('原事故 22 条空承诺：无正文时全部拦截', () => {
  assert.deepEqual(leakedClaims, []);
});

let retryCalls = 0;
const delivered = await compose(['在写呢在写呢', '从前有条鱼，今天把故事讲完了。'], {
  onCall: () => { retryCalls += 1; },
});
ok('只有进度声明时重试一次并直接交付正文', () => {
  assert.equal(retryCalls, 2);
  assert.deepEqual(delivered.bubbles, ['从前有条鱼，今天把故事讲完了']);
  assert.ok(seenPrompt.includes('直接给出正文或回答'));
});

const mixed = await compose('写完了写完了|||从前有条鱼，今天把故事讲完了。');
ok('完成声明和正文同时出现时，只保留正文', () => {
  assert.deepEqual(mixed.bubbles, ['从前有条鱼，今天把故事讲完了']);
});

const narrative = await compose('他贴出来一张告示，上面写着今天休息。');
ok('故事里的动作描写不误当空承诺', () => {
  assert.equal(narrative.text, '他贴出来一张告示，上面写着今天休息');
});

const emptyStory = await makeReplier('我这就贴出来').composeStory({
  ev: {
    channel: 'qq', key: 'p:1', kind: 'private', externalId: '1', name: '小李', text: '编故事',
    ts: Date.now(), messageId: 1, atMe: false, answeredMe: false, mentionedName: false, images: [], hasImage: false,
  },
  kind: 'private', chatName: '小李', history: [], selfName: '鱼', isNight: false, topic: null, style: null,
});
ok('故事路径也只认正文，不认“这就贴”', () => {
  assert.equal(emptyStory.text, null);
  assert.deepEqual(emptyStory.bubbles, []);
});

console.log('\n看图');

const evWith = (images, text = '[图片]') => ({
  channel: 'qq',
  key: 'p:1',
  kind: 'private',
  externalId: '1',
  name: '小李',
  text,
  ts: Date.now(),
  messageId: 1,
  atMe: false,
  answeredMe: false,
  mentionedName: false,
  images,
  hasImage: images.length > 0,
});

const composeWith = (reply, vision, images, text) =>
  makeReplier(reply, vision).compose({
    ev: evWith(images, text),
    kind: 'private',
    chatName: '小李',
    history: [],
    isOwner: false,
    ownerHere: true,
    selfName: '鱼',
    isNight: false,
    burst: 1,
    structuredText: undefined,
  });

const visionStub = (caption, photos = 1, stickers = 0) => ({
  enabled: true,
  describe: async () => ({ count: photos + stickers, stickers, photos, caption }),
});

await composeWith('看见了|||一只猫', visionStub('一只橘猫趴在键盘上，旁边写着"别吵"'), [{ url: 'http://x/1.jpg' }]);
ok('看清楚了就把描述交给模型，并且明说"你自己看到的"', () => {
  assert.ok(seenPrompt.includes('一只橘猫趴在键盘上'), '描述没进 prompt');
  assert.ok(seenPrompt.includes('这是你自己看到的东西'), '没告诉模型这是它自己看到的');
});

await composeWith('看不清', visionStub(null), [{ url: 'http://x/1.jpg' }]);
ok('没看到就明说看不到，不许猜', () => {
  assert.ok(seenPrompt.includes('没加载出来'), '没走"看不到"分支');
  assert.ok(!seenPrompt.includes('你看清楚了'), '不该说看清楚了');
});

await composeWith('哈哈', visionStub(null, 0, 1), [{ url: 'http://x/1.gif', isSticker: true }]);
ok('对方只发表情包：不解说，顺着情绪回', () => {
  assert.ok(seenPrompt.includes('别解说这个表情包'), '表情包被当内容了');
  assert.ok(seenPrompt.includes('对方只甩了个表情包'), '没识别成"只发表情包"');
});

await composeWith('嗯', undefined, [{ url: 'http://x/1.jpg' }]);
ok('没接看图时：知道有图，但不假装看见', () => {
  assert.ok(seenPrompt.includes('没加载出来'), '没接看图却没说不出来');
  assert.ok(!seenPrompt.includes('你看清楚了'), '不该说看清楚了');
});

// 群里没点它：判定本来就不该回，这时候连"有张图"都不该提，也不该花一次视觉调用
let describeCalls = 0;
const countingVision = {
  enabled: true,
  describe: async () => {
    describeCalls += 1;
    return { count: 1, stickers: 0, photos: 1, caption: '一只猫' };
  },
};

const composeGroup = (flags, vision, images) =>
  makeReplier('[SKIP]', vision).compose({
    ev: {
      ...evWith(images),
      key: 'g:9',
      kind: 'group',
      atMe: flags.atMe ?? false,
      answeredMe: flags.answeredMe ?? false,
      mentionedName: flags.mentionedName ?? false,
    },
    kind: 'group',
    chatName: '小群',
    history: [],
    isOwner: false,
    ownerHere: true,
    selfName: '鱼',
    isNight: false,
    burst: 1,
    structuredText: undefined,
  });

describeCalls = 0;
await composeGroup({}, countingVision, [{ url: 'http://x/9.jpg' }]);
ok('群里没点它：不看图、不调视觉、prompt 里也不提有图', () => {
  assert.equal(describeCalls, 0, '没点它却调了视觉模型');
  assert.ok(!seenPrompt.includes('对方发了'), '没点它却提了图');
  assert.ok(!seenPrompt.includes('一只猫'), '没点它却把描述塞进 prompt');
});

describeCalls = 0;
await composeGroup({ atMe: true }, countingVision, [{ url: 'http://x/9.jpg' }]);
ok('群里被 @：看图，描述进 prompt', () => {
  assert.equal(describeCalls, 1, '被 @ 却没看图');
  assert.ok(seenPrompt.includes('一只猫'), '被 @ 了描述没进 prompt');
});

describeCalls = 0;
await composeGroup({ mentionedName: true }, countingVision, [{ url: 'http://x/9.jpg' }]);
ok('群里叫到名字：也算点了它，看图', () => {
  assert.equal(describeCalls, 1, '叫到名字却没看图');
});

await composeWith('在的', visionStub('一只猫'), []);
ok('没有图就不提图', () => {
  assert.ok(!seenPrompt.includes('对方发了'), '没图却说了图');
});


// ── [存表情]：只有拥有者存、标记绝不漏进消息、存完下一轮别再存 ──
console.log('\n存表情');

function sinkSpy() {
  const calls = [];
  const sink = {
    save: async (input) => {
      calls.push(input);
      return { tag: '无语', file: 'x.gif' };
    },
  };
  return { calls, sink };
}

{
  const { calls, sink } = sinkSpy();
  const r = await compose('存好啦|||[存表情:无语]', { stickers: sink }, { ownerHere: true });
  ok('拥有者说存：真存了，且标签透过去', () => {
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tag, '无语');
    assert.equal(r.text, '存好啦');
    assert.ok(!r.text.includes('存表情'), '标记漏进消息了');
  });
}

{
  const { calls, sink } = sinkSpy();
  const notes = [];
  const r = await compose('好呀[存表情]', { stickers: sink, note: (m) => notes.push(m) }, { ownerHere: false });
  ok('非拥有者：不存，但标记也摘干净、记一条警告', () => {
    assert.equal(calls.length, 0);
    assert.ok(!r.text.includes('存表情'));
    assert.ok(notes.some((m) => m.includes('不是拥有者')));
  });
}

{
  const { calls, sink } = sinkSpy();
  const r = await compose('存好了[存表情]', { stickers: sink }, { ownerHere: true });
  ok('存完立刻不带标记：只存一次，不重复存', () => {
    assert.equal(calls.length, 1);
    assert.ok(!r.text.includes('存表情'));
  });
}

{
  const { calls, sink } = sinkSpy();
  await compose('行，存好了', { stickers: sink }, { ownerHere: true });
  ok('嘴上说存好了却没写标记：替它真存一次', () => {
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tag, undefined);
  });
}

{
  // 第一轮存过，第二轮同一个会话再聊：要带"这张已经存好了"
  const { sink } = sinkSpy();
  const conv = { key: 'p:9' };
  const ev = {
    channel: 'qq', key: 'p:9', kind: 'private', externalId: '9', name: '主人',
    text: '把这个存成表情', ts: Date.now(), messageId: 9,
    atMe: false, answeredMe: false, mentionedName: false, images: [], hasImage: false,
  };
  const inst = makeReplier('嗯[存表情]', undefined, { stickers: sink });
  await inst.compose({
    ev, kind: 'private', chatName: '主人', history: [], isOwner: true, ownerHere: true, selfName: '鱼', isNight: false, burst: 1,
  });
  // 第二轮他又发了一张图：这时才该提醒"上一张已经存好了"，别把新的也存了
  seenPrompt = '';
  await inst.compose({
    ev: { ...ev, text: '[图片]', images: [{ url: 'http://x/2.jpg' }], hasImage: true },
    kind: 'private', chatName: '主人', history: [],
    isOwner: true, ownerHere: true, selfName: '鱼', isNight: false, burst: 1,
  });
  ok('存完之后下一轮：prompt 里有"这张已经存好了"，叫它别再存', () => {
    assert.ok(seenPrompt.includes('这张已经存好了'), '没告诉它已经存过了');
    assert.ok(seenPrompt.includes('无语'), '库里标签没带进去');
  });
  void conv;
}

console.log(`\n共 ${n} 条断言通过`);
if (process.exitCode) {
  console.error('有断言未通过');
} else {
  console.log('全部通过：气泡切得对、标记摘得干净、只发表情也行、看图不瞎猜');
}
