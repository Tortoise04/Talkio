import type { StoredMsg } from './types.ts';

/** 一批入站消息的最小特征（够用来在窗口里认人） */
export type BatchMark = { ts: number; externalId: string; text: string };

/**
 * 取「本轮之前」的会话窗口。
 *
 * 记录发生在 #accept（同步落盘，崩了也不丢），所以取窗口时本批已经在里面了。
 * 这里把它切掉，否则模型会看到同一句两遍 —— 一次在聊天记录正文，一次在
 * 「这轮要回的那句」。
 *
 * 为什么不按 `ts < 本批第一条` 过滤：同一毫秒到达的两条消息 ts 相同，
 * 会把更早那条一起误伤（真实样本：群里连发两张图，前一张就消失了）。
 * 本批在窗口末尾是连续的一段，从后往前认出本批最后一条，整段切掉更准 ——
 * 顺带切掉 batch 之后才追加的非聊天记录（暂停期消息等）。
 */
export function historyBefore(win: StoredMsg[], batch: BatchMark[]): StoredMsg[] {
  if (!batch.length) return win;
  const tail = batch[batch.length - 1]!;
  for (let i = win.length - 1; i >= 0; i--) {
    const m = win[i]!;
    if (m.role === 'them' && m.ts === tail.ts && m.externalId === tail.externalId && m.text === tail.text) {
      const head = i + 1 - batch.length;
      if (head >= 0) return win.slice(0, head);
      break;
    }
  }
  // 认不出来（窗口被裁掉了本批）就退回时间过滤：宁可少一条，不要重复
  return win.filter((m) => m.ts < batch[0]!.ts);
}
