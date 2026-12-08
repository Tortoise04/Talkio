/**
 * 提示词的输入/输出类型。
 *
 * 关键点：这里的 `ChatView` / `StoredMsg` 是 **core 自己定义的最小视图**，
 * 不是 store 的类型。这样 prompt 搬进 core 之后不需要 import store，
 * M4 重构 Store 也不会把 core 带着一起改。
 */

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export type LlmMessage = { role: 'system' | 'user' | 'assistant'; content: string | ContentPart[] };

export type PromptChatKind = 'private' | 'group' | 'app';

/** 历史里的一条。与 store 的 StoredMessage 结构一致，这里是 core 的版本。 */
export type StoredMsg = {
  role: 'me' | 'them' | 'other';
  name: string;
  text: string;
  ts: number;
  /** 渠道内的发送者 id。同名同毫秒要认出是不是同一个人，就靠它 */
  externalId?: string;
};

/** 关系记忆的最小视图 */
export type RelationView = {
  name: string;
  alias?: string;
  note?: string;
};

/** 承诺记忆的最小视图 */
export type CommitmentView = {
  text: string;
};

/** 会话的最小视图：只放提示词真正用到的那几个字段 */
export type ChatView = {
  key: string;
  kind: PromptChatKind;
  id: string;
  name: string;
  relations?: RelationView[];
  commitments?: CommitmentView[];
};

/** 这一轮的触发信息 */
export type PromptTrigger = {
  name: string;
  text: string;
  /** 当前或近期本人明确否认，用来撤回上一轮错误归因。 */
  correction?: string;
  atMe: boolean;
  /** 这条消息 @ 了别人（不是我）。用来提醒模型别把别人的话当成问自己 */
  atOthers?: boolean;
  mentionedName: boolean;
  answeredMe: boolean;
  burst: number;
  groupName?: string;
  /** 这次不是回人，是你自己憋不住想开口 */
  proactive?: boolean;
  /** 距离上一句话过了多少分钟（主动搭话时用） */
  idleMinutes?: number;
  /** 群里多人各说各话时，给每条标上说话人的结构化文本 */
  structuredText?: string;
};

export type PromptInput = {
  persona: string;
  chat: ChatView;
  history: StoredMsg[];
  selfName: string;
  now: Date;
  isNight: boolean;
  /**
   * 说话的人是不是**拥有者**（有权限下指令的那个人）。
   *
   * 这只是权限判断，**不代表你俩多亲密** —— 亲密程度看 `relationship`。
   * 帮你妈部署一只，她说话 isOwner 也是 true，但关系是 family。
   */
  isOwner?: boolean;
  /** 这一轮（含 900ms 合批里的每一条）有没有拥有者在说话 */
  ownerHere?: boolean;
  /**
   * 你和拥有者是什么关系（恋人 / 家人 / 他养的 / 朋友 / 自定义）。
   * 只用来生成语气，不带任何权限。缺省当作 custom + mid。
   */
  relationship?: {
    kind: 'lover' | 'family' | 'pet' | 'friend' | 'custom';
    myNameForThem: string;
    theirNameForMe: string;
    intimacy: 'high' | 'mid' | 'low';
    note: string;
  };
  trigger: PromptTrigger;
  /** 表情库里现在能用的情绪词 */
  stickerTags?: string[];
  /** 眼前这个人的记忆 */
  /**
   * 这一轮从记忆里召回来的东西（由 `core/memory/recall.ts` 算好）。
   * 不传 = 这一轮不带任何长期记忆（bystander / proactive 就是这种）。
   * 注意：这里没有"全量事实"的说法 —— 要带什么由 recall 决定，不在这里挑。
   */
  memory?: import('../memory/types.ts').RecallResult;
  /** 刚存进库的那张图的标签 */
  justSavedTag?: string | null;
  /** 这次要回的消息里带的图 */
  images?: {
    dataUrls: string[];
    count: number;
    caption?: string | null;
    photos?: number;
    stickers?: number;
  };
  voiceAllowed?: boolean;
  voiceMust?: boolean;
  story?: {
    material: string;
    count: number;
    targetName?: string;
    askedCount: number;
    hint: string;
    styleLabel?: string;
  };
};
