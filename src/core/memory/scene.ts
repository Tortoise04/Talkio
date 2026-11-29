/**
 * 情景（scene）：现在正在发生什么。
 *
 * 它不是第七类记忆，是**另一条时间轴** —— 内存里、每轮重建、不落盘。
 * 它存在的唯一理由：**没有它就只能按时间取最近 N 条**，那就是"全量注入"的根因。
 * 它是检索的 query：topicTerms 决定捞哪几条事实，role 决定能捞几类。
 *
 * 话题词用字二元组频次（不是分词、不是向量）：中文零依赖没有分词器，
 * 8 条窗口的语义又太弱，上 embedding 只会拖延迟。频次 ≥2 才留 ——
 * 这个阈值就是"闲聊时什么都不塞"的开关。
 */

import type { StoredMsg } from '../prompt/types.ts';
import type { RecallRole, Scene } from './types.ts';

/** 看最近几条来定话题。窗口越大越容易被无关的话带跑 */
const TOPIC_WINDOW = 8;
/** 频次低于这个数的词不算话题 */
const MIN_TERM_FREQ = 2;
const MAX_TERMS = 5;
/** 多久没说话算"冷场" */
const LULL_MS = 3 * 60 * 1000;
/** 情景多久没更新就作废（内存里，进程重启即丢） */
const SCENE_TTL_MS = 10 * 60 * 1000;

/** 这些词出现了也不代表话题。保持短小，别塞成词库 */
const STOPWORDS = new Set([
  '的了', '了吗', '了吗', '呢啊', '啊吧', '吧呀', '呀我', '我你', '你我', '他她', '她它',
  '这是', '是就', '就在', '在有', '有就', '就都', '都也', '也还', '还和', '和跟', '跟要',
  '要不', '不没', '没有', '有么', '那么', '这个', '那个', '一个', '什么', '怎么', '为什',
  '可以', '不是', '就是', '还是', '但是', '所以', '因为', '如果', '已经', '现在', '时候',
  '知道', '觉得', '感觉', '真的', '好像', '有点', '比较', '一样', '这样', '那样',
]);

function stripNoise(text: string, knownNames: string[]): string {
  let t = text;
  // 占位符：[图片] [表情包] [语音] —— 不剥的话「表情」「情包」会变成最高频话题
  t = t.replace(/\[[^\]]{0,12}\]/g, ' ');
  // @某人
  t = t.replace(/@\d+/g, ' ');
  // 熟人名字：不剥会把「丹恒的谛听」切成「丹恒/恒的/的谛」污染话题
  for (const n of knownNames) if (n) t = t.split(n).join(' ');
  return t;
}

function termsOf(texts: string[], knownNames: string[]): string[] {
  const freq = new Map<string, number>();
  for (const raw of texts) {
    const t = stripNoise(raw, knownNames).replace(/[\s\p{P}\p{S}]/gu, '');
    for (let i = 0; i < t.length - 1; i++) {
      const g = t.slice(i, i + 2);
      if (STOPWORDS.has(g)) continue;
      freq.set(g, (freq.get(g) ?? 0) + 1);
    }
  }
  return [...freq.entries()]
    .filter(([, n]) => n >= MIN_TERM_FREQ)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TERMS)
    .map(([g]) => g);
}

/** 纯函数：从一段历史里算情景。测试直接调这个，不用管缓存 */
export function buildScene(opts: {
  key: string;
  messages: StoredMsg[];
  role: RecallRole;
  now: number;
  knownNames?: string[];
  /** 到点在即的待办，由 promise 那边传进来 */
  pendingTasks?: { text: string; ts: number }[];
  isNight?: boolean;
  isWeekend?: boolean;
}): Scene {
  const known = opts.knownNames ?? [];
  const msgs = opts.messages.slice(-TOPIC_WINDOW);
  const last = opts.messages[opts.messages.length - 1];

  const themTexts = msgs.filter((m) => m.role === 'them').map((m) => m.text);
  const topicTerms = termsOf(themTexts, known);

  // 话题的"时间段"：连续同一批词的时间跨度。词变了就是换话题
  const topicAt = last?.ts ?? opts.now;
  const idleMs = last ? Math.max(0, opts.now - last.ts) : Number.MAX_SAFE_INTEGER;

  const openThreads: Scene['openThreads'] = [];
  // 他最后一句是问句，并且之后我没说话 → 这是个没答的问题
  if (last && last.role === 'them' && /[？?]\s*$/.test(last.text.trim())) {
    openThreads.push({ kind: 'question', from: last.name, text: last.text, ts: last.ts });
  }
  // 连着说了几句没人接
  let streak = 0;
  for (let i = opts.messages.length - 1; i >= 0; i--) {
    const m = opts.messages[i]!;
    if (m.role === 'them') streak++;
    else break;
  }
  if (streak >= 2) {
    const tail = opts.messages.slice(-streak);
    openThreads.push({
      kind: 'unanswered',
      from: tail[0]?.name,
      text: tail.map((m) => m.text).join(' / ').slice(0, 60),
      ts: tail[tail.length - 1]?.ts ?? opts.now,
    });
  }
  for (const t of opts.pendingTasks ?? []) {
    openThreads.push({ kind: 'pendingTask', text: t.text, ts: t.ts });
  }

  const phase: Scene['phase'] =
    idleMs > LULL_MS ? 'lull' : streak >= 2 ? 'flowing' : msgs.length <= 2 ? 'opening' : 'flowing';

  return {
    key: opts.key,
    topic: topicTerms.length ? topicTerms.join('、') : '',
    topicTerms,
    topicAt,
    phase,
    idleMs,
    openThreads,
    role: opts.role,
    isNight: opts.isNight ?? false,
    isWeekend: opts.isWeekend ?? false,
  };
}

/** 带缓存的情景：同一个会话短时间内重复调用不重算，但事实变了要能覆盖 */
export class SceneTracker {
  #scenes = new Map<string, Scene>();

  set(scene: Scene): void {
    this.#scenes.set(scene.key, scene);
  }

  get(key: string, now = Date.now()): Scene | null {
    const s = this.#scenes.get(key);
    if (!s) return null;
    if (now - s.topicAt > SCENE_TTL_MS) {
      this.#scenes.delete(key);
      return null;
    }
    return s;
  }

  /** 用最新历史重算并缓存 */
  refresh(opts: Parameters<typeof buildScene>[0]): Scene {
    const scene = buildScene(opts);
    this.set(scene);
    return scene;
  }

  clear(): void {
    this.#scenes.clear();
  }
}
