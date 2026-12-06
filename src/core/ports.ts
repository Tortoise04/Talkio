/**
 * 端口：core 与外界之间的全部接口。
 *
 * 一个进程可以注册多个入站端口（QQ、App、以后的微信/飞书），
 * core 完全不知道区别 —— 它只看到 Incoming。
 */

import type { ChannelId, Incoming, MediaRef, Outgoing, ReplyTarget } from './types.ts';
import type { StoredMsg } from './prompt/types.ts';

/** 入口：任何渠道把消息翻译成 Incoming 后推给 core */
export interface InboundPort {
  readonly channel: ChannelId;
  /** 注册回调。适配器在连接建立后调用一次。 */
  onMessage(fn: (ev: Incoming) => void): void;
  /** 注册「登录成功」，用于日志与 selfId */
  onReady(fn: (self: { selfId: number; nickname: string }) => void): void;
  readonly selfId: number;
  readonly online: boolean;
}

/** 出口：core 把 Outgoing 交给它，它负责翻成协议段并真的发出去 */
export interface OutboundPort {
  readonly channel: ChannelId;
  /** 返回该渠道的消息 id；发不出去返回 null */
  send(target: ReplyTarget, out: Outgoing[]): Promise<string | null>;
  /** 表情回应 */
  react(target: ReplyTarget, messageId: string, code?: string): Promise<boolean>;
}

/**
 * 持久化端口：core 不许碰 node:fs（由 tools/check-layers.mjs 强制），
 * 所以凡是要落盘的东西都从这里过。infra 提供实现。
 */
export interface KeyValueStore {
  read<T>(name: string): T | null;
  write<T>(name: string, value: T): void;
  /** 可选：列出已存的键。文件式的实现能给，内存式的给不了 —— 兜底靠索引文件 */
  names?(): string[];
}

/**
 * L0 归档。core 不许碰 fs，所以这里只留一个"追加一行"的口子。
 * 实现见 `src/infra/archive.ts`（只增不删，行格式冻结）。
 */
export interface ArchiveSink {
  append(
    key: string,
    m: { ts: number; externalId?: string; name: string; text: string },
  ): void;
}

/**
 * 模型调用。core 只认这个口子，具体是哪家 API 由 infra 决定
 * （实现见 `src/infra/llm.ts`）。
 */
export interface LlmPort {
  chat(req: {
    messages: import('./prompt/types.ts').LlmMessage[];
    temperature?: number;
    maxTokens?: number;
    retryOnTruncate?: boolean;
  }): Promise<{ text: string; usage?: Record<string, number>; truncated?: boolean }>;
}

/**
 * 看图。core 只知道"这几张图里是什么"，不知道图是从 URL 下的还是本地文件。
 *
 * 返回 null 的 caption 表示「没看到」—— 调用方必须按"图没加载出来"处理，
 * 不许猜图里有什么（猜错比说看不见更糟）。
 */
export interface VisionPort {
  readonly enabled: boolean;
  describe(refs: MediaRef[], opts: { saidText: boolean; key?: string }): Promise<VisionRead>;
  /** 只把图留一份在本机（不描述）。配不配视觉模型都要能留。 */
  capture?(refs: MediaRef[], key: string): Promise<void>;
}

export type VisionRead = {
  count: number;
  stickers: number;
  photos: number;
  /** 视觉模型给的描述；null = 没看到 */
  caption: string | null;
};

/**
 * 表情库的写入口。
 *
 * core 只知道「把刚发来的那张图存起来，标签叫这个」，不知道它是文件、还是存在哪。
 * `tag` 不给就让实现自己想办法定（视觉模型认情绪），认不出也别瞎标。
 */
export interface StickerSink {
  save(input: { key: string; tag?: string }): Promise<{ tag: string; file: string } | null>;
}

/**
 * 会话缓冲的落盘端口。
 *
 * 为什么不是 KeyValueStore：会话是**只会往后长**的数据，整份写回去等于
 * 每来一条消息重写 400 条（实测 70 KB → 176 字节的写放大）。
 * 这里只给"追加一行"和"偶尔整理一次"两个动作。
 */
export type ConvMeta = {
  kind: string;
  id: string;
  name: string;
  turns: number;
  lastActive: number;
  lastSpoke: number;
  unanswered: number;
};

/** 一行日志：一条消息，或一次元信息更新 */
export type ConvLine = { t: 'msg'; v: StoredMsg } | { t: 'meta'; v: ConvMeta };

/** 读出来的完整会话 */
export type ConvLoaded = ConvMeta & { messages: StoredMsg[] };

export interface ConversationLog {
  /** 没有这个会话返回 null */
  load(safeKey: string): ConvLoaded | null;
  /** 追加一行（同步落盘，不防抖） */
  append(safeKey: string, line: ConvLine): void;
  /** 整理：把整个会话重写成干净的若干行 */
  compact(safeKey: string, conv: ConvLoaded): void;
  names(): string[];
}

