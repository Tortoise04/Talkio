/**
 * 判定主体的领域类型。
 *
 * 这里不出现任何协议名词：没有 OneBot、没有 MessageSegment、没有 sub_type 语义。
 * 适配器负责把协议事件翻译成这些类型。
 *
 * 关于 `Incoming.userId`：它暂时还是 number（QQ 号的数值形式）。Gate 是冻结搬过来的，
 * 它的 owner 判断直接比这个值。等 M5 之后单独一轮把 owner 判断换成 personId，
 * 那时 userId 就可以彻底删掉。**别在 M2/M4 顺手改它** —— 会让搬迁对拍失去参照物。
 */

/** 渠道标识：以后可以有 app / wechat / feishu */
export type ChannelId = 'qq' | (string & {});

/**
 * 内部稳定的人 id。
 * 没人绑定时就是 `${channel}:${externalId}`（一对一），绑定后可能变成共享 id。
 * 记忆挂在它上面，不挂在 QQ 号上。
 */
export type PersonId = string;

/** 某渠道上的一个 id，指向某个人 */
export type Identity = {
  personId: PersonId;
  channel: ChannelId;
  externalId: string;
  displayName?: string;
  boundAt: number;
  /** manual = 用户用绑定码显式绑定；auto 目前不用（误合并不可恢复，不做自动推断） */
  source: 'manual' | 'auto';
};

/** 一张图或一个表情包。字段与协议端的 ImageSource 同形，适配器可以原样传。 */
export type MediaRef = {
  url: string;
  file: string;
  summary: string;
  /** 表情包 / 动图：这种不该被"看图描述"，只当情绪 */
  isSticker: boolean;
};

/** 进站的一条消息。判定与记忆只认这个结构。 */
export type Incoming = {
  /**
   * 会话标识，全进程唯一。内容由适配器决定 —— core 只当**不透明键**用
   * （内存缓存键 + 落盘文件名），不再从里面解析群/私聊。
   */
  key: string;
  /** 群聊还是私聊。由适配器给，core 不再靠 key 的首字母猜 */
  chatKind: 'private' | 'group';
  /** 会话自己的 id：群聊是群号，私聊是对方 id。落盘与主动搭话要用它 */
  chatId: string;
  channel: ChannelId;
  /** 该渠道下的原始发送者 id（字符串形式）。由适配器给。 */
  externalId: string;
  /** 由 core 的 identity.resolve() 填 —— 适配器不填这一项 */
  personId?: PersonId;
  /** 渠道内的消息 id。字符串：各家 id 空间不同，core 只当不透明值 */
  messageId: string;
  /** 协议端的数值 id，Gate 的 owner 判断在用。M5 之后由 personId 取代。 */
  userId: number;
  name: string;
  /**
   * 群名。群消息里 `name` 是"谁说的"，会话名得用这个 ——
   * 不分开的话，群名会跟着最后一个说话的人变（`conversations.get()` 会拿它覆盖会话名）。
   */
  chatName?: string;
  text: string;
  atMe: boolean;
  mentionedName: boolean;
  answeredMe: boolean;
  ts: number;
  /** 这次消息里带的图片 */
  images: MediaRef[];
  /** 对方发的是表情包 */
  hasSticker?: boolean;
};

/** 判定需要的会话信息。store 里的 Chat 结构上满足它，不需要继承或改造。 */
export type ChatRef = {
  key: string;
  kind: 'private' | 'group' | 'app';
  id: string;
  /** 上次开口的时间戳，0 表示还没说过 */
  lastSpoke: number;
};

/** 判定的输出。reason 是给人看的，对拍时逐字比对。 */
export type Decision = { reply: boolean; reason: string; score: number };

/** 回哪儿去。带渠道维度，否则 QQ 群 283171942 和飞书群 283171942 会撞车。 */
export type ReplyTarget = { channel: ChannelId; chatKey: string };

/** 出站的一段。替代 OneBot 的 MessageSegment —— 这是"判定与 QQ 分离"成立的分水岭。 */
export type Outgoing =
  | { type: 'text'; text: string }
  /** 网络图（对方发来的、要转发的） */
  | { type: 'image'; ref: MediaRef }
  /** 本地文件图：表情库里的那张，给的是库内文件名而不是绝对路径 */
  | { type: 'sticker'; file: string }
  /** 本地语音文件（mp3 绝对路径）。QQ 侧由 NapCat 转 silk */
  | { type: 'voice'; file: string; text?: string }
  | { type: 'poke'; userId: number }
  /** 引用回复：挂在消息最前面，指向被引的那条（群聊里"接话"用） */
  | { type: 'reply'; id: string };
