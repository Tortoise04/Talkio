/**
 * 生成回复：会话窗口 + 召回的记忆 → 提示词 → 模型 → 一句话。
 *
 * 这一步之前，记忆只是"存着"；从这里开始它才真正进模型。
 * 三件事按顺序固定，别调换：
 *   1. 取窗口（30 条）—— 短时上下文
 *   2. 召回（按姿态与话题）—— 长期记忆，且**只带这一轮用得上的**
 *   3. 组装（段内为空不出标题）—— 空段名会诱导模型照标题编
 */

import type { LlmPort, StickerSink, VisionPort } from './ports.ts';
import type { Incoming, ReplyTarget } from './types.ts';
import type { ChatKind } from './conversation.ts';
import type { PromptInput, StoredMsg } from './prompt/types.ts';
import type { Config } from '../infra/config.ts';
import type { Curator } from './memory/curator.ts';
import type { MemoryStore } from './memory/store.ts';
import type { PromiseBook } from './memory/promise.ts';
import type { RecallResult, RecallRole } from './memory/types.ts';
import { recall, renderMemory } from './memory/recall.ts';
import { buildScene } from './memory/scene.ts';
import { buildMessages } from './prompt/build.ts';
import { stripThink } from '../infra/llm.ts';
import { casualize, cleanText, splitBubbles, thinkSplit } from './humanize.ts';
import { storyRules } from './story.ts';
import {
  groundingFallback, localGroundingProblem, needsModelReview, recentCorrection, reviewGrounding,
} from './grounding.ts';
import type { GroundingContext } from './grounding.ts';

export type ReplyRole = RecallRole;

/** 这一轮算什么姿态。群聊里没点到我就是 bystander —— 一条事实都不带 */
export function roleOf(ev: Incoming, kind: ChatKind): ReplyRole {
  if (ev.atMe) return 'at';
  if (ev.answeredMe) return 'replied';
  if (ev.mentionedName) return 'named';
  return kind === 'group' ? 'bystander' : 'replied';
}

export type ReplierOptions = {
  cfg: Config;
  llm: LlmPort;
  /** 每次现读，用户可能刚改过 persona.md */
  persona: () => string;
  curator: Curator;
  store: MemoryStore;
  promises: PromiseBook;
  /** 表情库现有情绪（给模型看的白名单）。不给就不提表情 */
  stickerTags?: () => string[];
  /** 看图。不给就等于"看不见图" */
  vision?: VisionPort;
  /** 表情库写入口。不给就等于"存不了表情" */
  stickers?: StickerSink;
  /** 随机源。casualize / thinkSplit 的"偶尔"走它，测试要可复现就注进来 */
  rng?: () => number;
  /** 想记日志就传（core 不 import infra/log，免得依赖倒挂） */
  note?: (msg: string, level?: 'info' | 'warn' | 'ok') => void;
  now?: () => number;
};

export type ComposeInput = {
  ev: Incoming;
  kind: ChatKind;
  chatName: string;
  /** 会话窗口（已按 window 截好的） */
  history: StoredMsg[];
  isOwner: boolean;
  ownerHere: boolean;
  selfName: string;
  isNight: boolean;
  structuredText?: string;
  burst: number;
  groupName?: string;
  /** 这一轮是我自己开口（不经过 Gate，记忆按 proactive 收起） */
  proactive?: boolean;
  idleMinutes?: number;
  /** 强制姿态：主动开口时必须传 proactive，否则 roleOf 会当成本人回话 */
  forceRole?: ReplyRole;
  /** 群聊里主人点名要语音：这一轮必须在回复里写 [语音] */
  voiceMust?: boolean;
};

export type ComposeResult = {
  /** null = 模型选择不说话（[SKIP]） */
  text: string | null;
  /** 切好的气泡（text 非空时至少一条）。一次回多条就像真人 */
  bubbles: string[];
  /** 模型写了 [表情:开心] 里的那个词；没写就是 null */
  stickerTag: string | null;
  /** 模型写了 [语音]：想用说的。要不要真发由 runtime 按 voiceGate 判 */
  wantVoice: boolean;
  /** 这一轮注入的记忆字符数（可观测，用来定预算） */
  memoryChars: number;
  role: ReplyRole;
  memory: RecallResult;
};

const SKIP_RE = /^\s*\[?SKIP\]?\s*$/i;
/** 模型想发表情包：`[表情:开心]`。跟旧项目的 STICKER_TOKEN 同一个写法 */
/** 模型想用语音说：`[语音]`。旧项目同一个标记 */
const VOICE_TOKEN = /\[语音\]|[【]语音[】]/;
/** 模型想存表情：`[存表情]` 或 `[存表情:不高兴]`。跟旧项目同一个写法 */
const SAVE_TOKEN = /[\[［【〔]\s*存表情\s*[:：]?\s*([^\]］】〕]{0,12})\s*[\]］】〕]/g;
/** 嘴上说存了却没写标记 —— 替它真存一次，别让它撒谎 */
const SAID_SAVED = /存(起来|好|下|住)|保存/;
const STICKER_TOKEN = /[\[【]\s*表情\s*[:：]\s*([^\]】]{1,12})\s*[\]】]/g;

/** 只有进度/完成声明、没有交付内容的气泡。故事里的第三人称动作不走这个分支。 */
const EMPTY_ACTION_PREFIX = /^(?:好呀|好|行|嗯|呜|别|那|我|这就|在|正在|写|贴|发|做|弄|真的|真|快)/;
const EMPTY_ACTION_PATTERNS = [
  /(?:在|正在)(?:写|贴|发|做|弄)(?:呢|着|了|嘛|啦|哦|。|！|$)/,
  /(?:写|做|弄)(?:完|好)了/,
  /(?:我)?(?:这)?就(?:真|真的)?(?:写|贴|发|做|弄)(?:那个|这个|短|一|给|出|完|好|，|。|！|呢|嘛|啦|哦|了|$)/,
  /(?:我)?(?:先|马上|重新|再|真|真的)(?:在)?(?:写|贴|发|做|弄)(?:那个|这个|短|一|给|出|完|好|，|。|！|呢|嘛|啦|哦|了|$)/,
  /(?:我)?(?:贴|发|写)(?:出来|出去|上去|上来|完|好|了)(?:给你看|哦|了|嘛|啦|呀|。|！|$)/,
  /我(?:贴|发|写)我(?:贴|发|写)/,
  /我都说(?:贴|发|写)了/,
  /(?:贴|发|写)还不成/,
  /就差最后/,
];

function isEmptyActionClaim(text: string): boolean {
  const clean = text.trim();
  return clean.length <= 80 && EMPTY_ACTION_PREFIX.test(clean) && EMPTY_ACTION_PATTERNS.some((re) => re.test(clean));
}

function stripEmptyActionClaims(text: string): { text: string; blocked: number } {
  const kept: string[] = [];
  let blocked = 0;
  for (const part of text.split(/\|\|\||\r?\n/)) {
    if (!part.trim()) continue;
    if (isEmptyActionClaim(part)) blocked += 1;
    else kept.push(part);
  }
  return { text: kept.join('|||'), blocked };
}

function hasVisibleContent(text: string): boolean {
  return Boolean(
    text
      .replace(new RegExp(SAVE_TOKEN.source, 'g'), '')
      .replace(new RegExp(STICKER_TOKEN.source, 'g'), '')
      .replace(new RegExp(VOICE_TOKEN.source, 'g'), '')
      .trim(),
  );
}

export class Replier {
  #cfg: Config;
  #llm: LlmPort;
  #persona: () => string;
  #curator: Curator;
  #store: MemoryStore;
  #promises: PromiseBook;
  #now: () => number;
  #stickerTags?: () => string[];
  #vision?: VisionPort;
  #stickers?: StickerSink;
  #note?: (msg: string, level?: 'info' | 'warn' | 'ok') => void;
  #rng: () => number;
  /** 刚存过的那张：这个会话在 20 分钟内再提，是"想看"不是"再存一次" */
  #justSaved = new Map<string, { tag: string; at: number }>();

  constructor(opts: ReplierOptions) {
    this.#cfg = opts.cfg;
    this.#llm = opts.llm;
    this.#persona = opts.persona;
    this.#curator = opts.curator;
    this.#store = opts.store;
    this.#promises = opts.promises;
    this.#now = opts.now ?? (() => Date.now());
    this.#stickerTags = opts.stickerTags;
    this.#vision = opts.vision;
    this.#stickers = opts.stickers;
    this.#note = opts.note;
    this.#rng = opts.rng ?? Math.random;
  }

  /**
   * 群里**没点它**的消息不看图：它本来就不该接这话，描述一遍既花钱又容易让它
   * 对着半张图瞎猜。私聊、被 @、回我上一条、叫到名字 —— 这几种才算"点了它"。
   */
  #addressedToMe(input: ComposeInput): boolean {
    if (input.kind === 'private') return true;
    const ev = input.ev;
    return Boolean(ev.atMe || ev.answeredMe || ev.mentionedName);
  }

  async #readImages(input: ComposeInput): Promise<NonNullable<PromptInput['images']> | undefined> {
    const refs = input.ev.images ?? [];
    if (!refs.length) return undefined;
    // 压根不用接的话，连"有张图"都不提 —— 提了它就忍不住要问"发的什么"
    if (!this.#addressedToMe(input)) return undefined;
    const saidText = Boolean(input.ev.text && input.ev.text !== '[图片]' && input.ev.text !== '[表情包]');
    if (!this.#vision) return { count: refs.length, stickers: 0, photos: refs.length, dataUrls: [], caption: null };
    try {
      const read = await this.#vision.describe(refs, { saidText });
      return {
        count: read.count,
        stickers: read.stickers,
        photos: read.photos,
        dataUrls: [],
        caption: read.caption,
      };
    } catch {
      this.#note?.('图片识别失败，本轮按没看处理', 'warn');
      return { count: refs.length, stickers: 0, photos: refs.length, dataUrls: [], caption: null };
    }
  }

  /**
   * 切气泡 → 改口吻 → 想一半先发一条。
   *
   * 两步都是**默认关**的开关：补语气词改的是人设味道，切两半改的是节奏，
   * 都不该由全局默认值替用户决定。story 不走这里（成段的东西切碎会很怪）。
   */
  #shape(text: string): string[] {
    const h = this.#cfg.behavior.humanize;
    const out = splitBubbles(cleanText(text, this.#cfg), this.#cfg)
      .map((b) => casualize(b, h.casualizeChance, this.#rng))
      .filter((b) => b.length > 0);
    return out.length === 1 ? thinkSplit(out[0]!, h.thinkSplitChance, this.#rng) : out;
  }

  /** 这个会话最近刚存过的标签（20 分钟内有效） */
  #recentSaved(key: string): string | null {
    const hit = this.#justSaved.get(key);
    if (!hit) return null;
    if (this.#now() - hit.at > 20 * 60_000) {
      this.#justSaved.delete(key);
      return null;
    }
    return hit.tag;
  }

  async compose(input: ComposeInput): Promise<ComposeResult> {
    const role = input.forceRole ?? roleOf(input.ev, input.kind);
    const now = this.#now();
    const personId = input.ev.personId ?? input.ev.externalId;

    // 情景：没缓存就用窗口重建一次（scene 不落盘，重启即丢，这里兜住）
    const scene =
      this.#curator.scene.get(input.ev.key, now) ??
      buildScene({
        key: input.ev.key,
        messages: input.history,
        role,
        now,
        knownNames: [input.selfName],
        isNight: input.isNight,
      });

    const budget = this.#cfg.behavior.memory.recallBudget;
    const memory = recall({
      store: this.#store,
      personId,
      scene,
      query: {
        key: input.ev.key,
        personId,
        text: input.ev.text,
        role,
        now,
        budgetSoft: budget.soft,
        budgetHard: budget.hard,
      },
      dueSoon: this.#promises.dueSoon(personId),
      dueNow: this.#promises.dueNow(personId),
    });

    // 看图：先让视觉模型把图讲清楚，再把描述当"我自己看到的"塞进 system。
    // 没接 vision 或没配视觉模型时，images 只报数量（build.ts 会说"图没加载出来"）。
    // 注意：**落盘**（capture）不在这里 —— 它必须在"收到消息"时做，
    // 因为「把这个存成表情」常常发生在这条消息压根不用回的时候。
    const images = await this.#readImages(input);
    const grounding: GroundingContext = {
      current: input.ev,
      history: input.history,
      structuredText: input.structuredText,
      memory: renderMemory(memory).join('\n'),
      image: images ?? {},
    };
    const correction = recentCorrection(grounding, input.ev.ts || now);

    const messages = buildMessages({
      persona: this.#persona(),
      chat: { key: input.ev.key, kind: input.kind, id: input.ev.key.slice(2), name: input.chatName },
      history: input.history,
      selfName: input.selfName,
      now: new Date(now),
      isNight: input.isNight,
      isOwner: input.isOwner,
      ownerHere: input.ownerHere,
      relationship: this.#cfg.relationship,
      memory,
      stickerTags: this.#stickerTags?.(),
      voiceMust: input.voiceMust,
      images,
      justSavedTag: this.#recentSaved(input.ev.key),
      trigger: {
        name: input.ev.name,
        text: input.ev.text,
        correction,
        atMe: Boolean(input.ev.atMe),
        atOthers: Boolean(input.ev.atOthers),
        mentionedName: Boolean(input.ev.mentionedName),
        answeredMe: Boolean(input.ev.answeredMe),
        burst: input.burst,
        groupName: input.groupName,
        structuredText: input.structuredText,
        proactive: input.proactive,
        idleMinutes: input.idleMinutes,
      },
    });

    let text = '';
    let reviewUsed = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this.#llm.chat({
        messages,
        temperature: this.#cfg.llm.temperature,
        maxTokens: this.#cfg.llm.maxTokens,
        retryOnTruncate: true,
      });
      const raw = stripThink(res.text);
      const cleaned = stripEmptyActionClaims(raw);
      if (cleaned.blocked) this.#note?.(`拦截 ${cleaned.blocked} 条无内容动作声明`, 'warn');
      if (cleaned.blocked && !hasVisibleContent(cleaned.text)) {
        if (attempt === 0) {
          messages.push(
            { role: 'assistant', content: raw },
            { role: 'user', content: '你刚才只说了进度或完成，没有交付内容。现在直接给出正文或回答；不要再声称正在做、已经做完、已经贴出或已经发送。做不到就只输出 [SKIP]。' },
          );
          continue;
        }
        text = '这次没弄出来';
        break;
      }

      text = cleaned.text;
      let problem = localGroundingProblem(grounding, text);
      if (!problem && !reviewUsed && needsModelReview(grounding, text, correction)) {
        reviewUsed = true;
        problem = await reviewGrounding(this.#llm, grounding, text, correction);
      }
      if (!problem) break;
      this.#note?.(`真实性拦截 ${problem.code}：${problem.reason}`, 'warn');
      if (problem.code === 'review_failed') {
        text = grounding.current.images.length > 0 && !grounding.image.caption
          ? '我没看'
          : groundingFallback(problem.code);
        break;
      }
      if (attempt === 0) {
        messages.push(
          { role: 'assistant', content: raw },
          { role: 'user', content: `刚才的回复有事实错误：${problem.reason}。只根据当前说话人的原话、实际图片识别结果和近期纠正重答；不知道或没看就直说，别猜测。` },
        );
        text = '';
        continue;
      }
      text = groundingFallback(problem.code);
    }
    if (SKIP_RE.test(text)) {
      return { text: null, bubbles: [], stickerTag: null, wantVoice: false, memoryChars: memory.chars, role, memory };
    }
    const wantVoice = VOICE_TOKEN.test(text);
    if (wantVoice) text = text.replace(new RegExp(VOICE_TOKEN.source, 'g'), '').trim();

    // 存表情：只有拥有者能触发。别人喊"存这个"一律不存，标记也一起摘掉 ——
    // 方括号漏到消息里比"没存"更难看
    if (SAVE_TOKEN.test(text)) {
      SAVE_TOKEN.lastIndex = 0;
      const hit = SAVE_TOKEN.exec(text);
      const tag = hit?.[1]?.trim() || undefined;
      text = text.replace(SAVE_TOKEN, '').trim();
      if (!input.ownerHere) {
        this.#note?.('不是拥有者要存表情，[存表情] 已忽略', 'warn');
      } else if (!this.#stickers) {
        this.#note?.('没接表情库，[存表情] 已忽略', 'warn');
      } else {
        const saved = await this.#stickers.save({ key: input.ev.key, tag });
        if (saved) this.#justSaved.set(input.ev.key, { tag: saved.tag, at: now });
      }
    } else if (input.ownerHere && SAID_SAVED.test(text) && this.#stickers) {
      // 兜底：它嘴上说"存好了"却没加标记，替它真存一次
      const saved = await this.#stickers.save({ key: input.ev.key });
      if (saved) {
        this.#justSaved.set(input.ev.key, { tag: saved.tag, at: now });
        this.#note?.(`（它没说标记，替它存了）${saved.file}`, 'ok');
      }
    }
    // 先摘 [表情:xx]：它不该出现在气泡文字里，也不该被"说到了就算做到"匹配到
    let stickerTag: string | null = null;
    text = text
      .replace(STICKER_TOKEN, (_all, tag: string) => {
        stickerTag = tag.trim();
        return '';
      })
      .trim();
    const bubbles = this.#shape(text);
    if (!bubbles.length) {
      // 只写了一个 [表情:xx] 也是回复：扔张图就走，比"什么都不发"更像人
      if (stickerTag) {
        return { text: '', bubbles: [], stickerTag, wantVoice, memoryChars: memory.chars, role, memory };
      }
      return { text: null, bubbles: [], stickerTag: null, wantVoice: false, memoryChars: memory.chars, role, memory };
    }
    return {
      text: bubbles.join('\n'),
      bubbles,
      stickerTag,
      wantVoice,
      memoryChars: memory.chars,
      role,
      memory,
    };
  }

  /**
   * 编一段故事。
   *
   * 和 compose 分开走，因为它的输入不是"回什么"，而是"演什么"：
   * 没有 SKIP（点它就是要看）、不带承诺、不带会话窗口里的对话内容，
   * 只带人设 + 画像（谁是谁、你俩什么关系）。
   */
  async composeStory(input: {
    ev: Incoming;
    kind: 'private' | 'group' | 'app';
    chatName: string;
    history: StoredMsg[];
    selfName: string;
    isNight: boolean;
    topic: string | null;
    style: string | null;
  }): Promise<{ text: string | null; bubbles: string[]; memoryChars: number }> {
    const now = this.#now();
    const personId = input.ev.personId ?? input.ev.externalId;
    const scene =
      this.#curator.scene.get(input.ev.key, now) ??
      buildScene({
        key: input.ev.key,
        messages: input.history,
        role: 'proactive',
        now,
        knownNames: [input.selfName],
        isNight: input.isNight,
      });

    const budget = this.#cfg.behavior.memory.recallBudget;
    const memory = recall({
      store: this.#store,
      personId,
      scene,
      query: {
        key: input.ev.key,
        personId,
        text: input.topic ?? '',
        role: 'proactive',
        now,
        budgetSoft: budget.soft,
        budgetHard: budget.hard,
      },
      dueSoon: [],
      dueNow: [],
    });

    const system = [
      this.#persona(),
      renderMemory(memory).join('\n'),
      storyRules({ selfName: input.selfName, topic: input.topic, style: input.style }),
    ]
      .filter(Boolean)
      .join('\n\n');

    const ask = input.topic ? `写一个关于${input.topic}的故事。` : '写一个短故事，写什么你定。';

    const res = await this.#llm.chat({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: ask },
      ],
      temperature: this.#cfg.llm.temperature,
      maxTokens: this.#cfg.llm.maxTokens,
      retryOnTruncate: true,
    });

    let text = stripThink(res.text).trim();
    text = text
      .replace(STICKER_TOKEN, '')
      .replace(new RegExp(VOICE_TOKEN.source, 'g'), '')
      .trim();
    const cleaned = stripEmptyActionClaims(text);
    if (cleaned.blocked) this.#note?.(`故事拦截 ${cleaned.blocked} 条无内容动作声明`, 'warn');
    text = cleaned.text.trim();
    const bubbles = text ? splitBubbles(text, this.#cfg) : [];
    return { text: text || null, bubbles, memoryChars: memory.chars };
  }

}
