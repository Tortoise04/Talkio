/**
 * 记忆的类型与坐标。
 *
 * 一条记忆**只有一个类型**。类型决定它什么时候会被用到，不决定它存在哪
 * （存哪是 store 的事，对象只是索引）。
 *
 * 六个类型：
 *   identity   他是谁（名字、身份、怎么称呼）
 *   relation   你俩什么关系（长期稳定）
 *   preference 他喜欢什么、讨厌什么、习惯什么
 *   event      发生过什么（有时效，会衰减）
 *   promise    你答应过要做的事（唯一有生命周期的）
 *   taboo      不能提的事（只说"别提"，不说"为什么"）
 *
 * 另有 scene（情景）—— 它不是第七类记忆，而是**另一条时间轴**：
 * 内存里、每轮重建、不落盘。它决定"现在该捞哪几条出来"。
 */

/** 内部的人，不是 QQ 号 */
export type PersonId = string;

export type FactType = 'identity' | 'relation' | 'preference' | 'event' | 'promise' | 'taboo';

export type Confidence = 'high' | 'mid' | 'low';

export type PromiseStatus = 'open' | 'spoken' | 'missed' | 'done' | 'dropped';

export type Fact = {
  id: string;
  type: FactType;
  personId: PersonId;
  /** 只在某个群里成立的事（比如"在 XX 群里老被叫老板"）。空 = 到哪儿都成立 */
  group?: string;
  /** 一条结论，不超过 30 字。**不是**聊天记录摘要 */
  text: string;
  confidence: Confidence;
  /** 从谁那儿知道的（第三人转述时用） */
  source?: PersonId;
  /** 对方原话里的连续证据摘录；模型自己的话不算证据 */
  evidence?: string;
  ts: number;
  /** 过期时间。event 类必填（默认 30 天），其余不填 */
  expiresAt?: number;
  /** 被哪条取代了（冲突消解时打的标记，不删原文） */
  supersededBy?: string;
  // ── 只有 promise 会用 ──
  status?: PromiseStatus;
  dueAt?: number;
  /** 他当时怎么说的（原文），用来兜住模型算错的时间 */
  saidAs?: string;
  spokenAt?: number;
};

/** 画像的一行。画像就是"这个人的结论集"，≤8 行 */
export type ProfileLine = { type: FactType; text: string };

export type Profile = {
  personId: PersonId;
  /** 按 type 固定顺序排列，读起来稳定，也让重写幂等 */
  lines: ProfileLine[];
  rewrittenAt: number;
  /** 每次重写 +1。和 buffer 的 id 一起算哈希，实现"输入没变就别重写" */
  version: number;
};

/** 这一轮你在跟谁、在哪、什么姿态 */
export type RecallRole = 'at' | 'replied' | 'named' | 'bystander' | 'proactive';

export type Scene = {
  key: string;
  /** 眼下在聊什么（人话，给日志看） */
  topic: string;
  /** 话题词，字二元组频次筛出来的。检索就是拿它去比 */
  topicTerms: string[];
  topicAt: number;
  phase: 'opening' | 'flowing' | 'lull' | 'interrupted';
  idleMs: number;
  /** 现在还没收尾的事：没答的问题、没接的话 */
  openThreads: { kind: 'question' | 'unanswered' | 'pendingTask'; from?: string; text: string; ts: number }[];
  role: RecallRole;
  isNight: boolean;
  isWeekend: boolean;
};

export type RecallQuery = {
  key: string;
  personId: PersonId;
  /** 这一轮对方说的话（拼好的） */
  text: string;
  role: RecallRole;
  now: number;
  /** 字符预算：软上限，超了先砍 facts 再砍 profile */
  budgetSoft?: number;
  budgetHard?: number;
};

export type RecallResult = {
  profile: ProfileLine[];
  facts: Fact[];
  promises: Fact[];
  taboos: Fact[];
  /** 实际用掉多少字符（可观测，用来定预算） */
  chars: number;
  /** 每条为什么被选中，写日志用 */
  picked: { id: string; type: FactType; why: string }[];
};
