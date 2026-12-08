/**
 * 入站翻译的用例集：OneBot 原始事件 → 期望的 Incoming。
 *
 * 为什么要有这一层：`atMe` / `mentionedName` / `answeredMe` 是 Gate 的输入，
 * 翻译错了**不会报错**，只会让鱼莫名变吵或变哑。对拍时只比对 Decision 是查不出原因的，
 * 所以先把翻译本身钉死成黄金用例，再看下游。
 *
 * 期望值是按入站翻译契约手工推演写的，不是从实现里抄的。
 */

export const SELF_ID = 10001;
export const SELF_NAME = '阿七';
export const SELF_NAMES = ['阿七', '鱼鱼'];
/** 我在 g:20001 里发过这两条，用来测 answeredMe */
export const OWN_SENT = { 'g:20001': [555] };

const base = {
  post_type: 'message',
  self_id: SELF_ID,
  time: 1794758418,
  message_id: 1000,
};

/** 群消息 */
function g(segs, over = {}) {
  return {
    ...base,
    message_type: 'group',
    group_id: 20001,
    user_id: 30002,
    sender: { card: '小王', nickname: 'wang' },
    message: segs,
    ...over,
  };
}

/** 私聊消息 */
function p(segs, over = {}) {
  return {
    ...base,
    message_type: 'private',
    user_id: 30001,
    sender: { card: '', nickname: '小李' },
    message: segs,
    ...over,
  };
}

const t = (text) => ({ type: 'text', data: { text } });
const at = (qq, name = '') => ({ type: 'at', data: { qq: String(qq), name } });
const img = (over = {}) => ({ type: 'image', data: { file: 'abc.image', url: 'http://x/1', sub_type: 0, ...over } });
const reply = (id) => ({ type: 'reply', data: { id: String(id) } });

export const CASES = [
  {
    name: '私聊·纯文本',
    event: p([t('在吗')]),
    expect: { key: 'p:30001', text: '在吗', atMe: false, mentionedName: false, answeredMe: false, images: 0, hasSticker: false },
  },
  { name: '私聊·空文本段', event: p([t('')]), expect: { drop: true } },
  { name: '私聊·空段数组', event: p([]), expect: { drop: true } },
  {
    name: '群·@我',
    event: g([at(SELF_ID, SELF_NAME), t('有人吗')]),
    expect: { key: 'g:20001', text: '@阿七有人吗', atMe: true, atOthers: false },
  },
  {
    name: '群·@全体',
    event: g([at('all', '全体成员'), t('开会')]),
    expect: { text: '@全体成员开会', atMe: false, atOthers: false },
  },
  {
    name: '群·@别人',
    event: g([at(99999, '张三'), t('你好')]),
    expect: { text: '@张三你好', atMe: false, atOthers: true },
  },
  {
    name: '群·@别人（at 段没有 name，靠群名片补）',
    event: g([at(99999), t('你好')]),
    expect: { text: '@张三你好', atMe: false, atOthers: true },
  },
  {
    name: '群·@我和别人',
    event: g([at(SELF_ID, SELF_NAME), at(88888, '李四'), t('来')]),
    expect: { atMe: true, atOthers: true },
  },
  {
    name: '群·回复我的消息',
    event: g([reply(555), t('这啥')]),
    expect: { answeredMe: true, text: '这啥', atMe: false, atOthers: false },
  },
  {
    name: '群·回复别人的消息',
    event: g([reply(777), t('这啥')]),
    expect: { answeredMe: false },
  },
  {
    name: '群·叫到名字（没@）',
    event: g([t('阿七你在吗')]),
    expect: { mentionedName: true, atMe: false, atOthers: false },
  },
  {
    name: '群·叫的是另一个名字',
    event: g([t('鱼鱼出来')]),
    expect: { mentionedName: true, atMe: false, atOthers: false },
  },
  {
    name: '群·只发图片',
    event: g([img()]),
    expect: { text: '[图片]', images: 1, hasSticker: false },
  },
  {
    name: '群·表情包（sub_type=1）',
    event: g([img({ sub_type: 1 })]),
    expect: { text: '[图片]', images: 1, hasSticker: true },
  },
  { name: '群·marketface', event: g([{ type: 'mface', data: { summary: '[动画表情]' } }]), expect: { text: '[表情包]', images: 0 } },
  { name: '群·语音', event: g([{ type: 'record', data: { file: 'a.amr' } }]), expect: { text: '[语音]', images: 0 } },
  {
    name: '群·文字加图片',
    event: g([t('看图'), img()]),
    expect: { text: '看图[图片]', images: 1 },
  },
  {
    name: '群·只有@没有文字',
    event: g([at(SELF_ID, SELF_NAME)]),
    expect: { text: '@阿七', atMe: true },
  },
  {
    name: '群·名片为空时用昵称',
    event: g([t('嗯')], { sender: { card: '', nickname: 'wang' } }),
    expect: { name: 'wang' },
  },
  { name: '丢弃·自己发的', event: g([t('我说的')], { user_id: SELF_ID }), expect: { drop: true } },
  { name: '丢弃·非私聊群聊', event: g([t('频道消息')], { message_type: 'guild' }), expect: { drop: true } },
  { name: '丢弃·发送事件不是 message', event: { ...g([t('我发的')]), post_type: 'message_sent' }, expect: { drop: true } },
];
