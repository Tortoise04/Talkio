import type { Incoming } from './types.ts';

export type MergedBatch = {
  ev: Incoming;
  structuredText: string;
  multiSpeaker: boolean;
};

/** 直接呼叫优先于最后一条背景消息；图片只属于被接起的那条消息。 */
export function mergeBatch(batch: Incoming[]): MergedBatch {
  const last = batch[batch.length - 1];
  const primary = batch.findLast((b) => b.atMe || b.answeredMe || b.mentionedName) ?? last;
  const text = batch.filter((b) => b.externalId === primary.externalId).map((b) => b.text).join('\n');
  return {
    ev: { ...primary, text },
    structuredText: batch
      .map((b) => `${b.name}：${b.text}${b === primary ? '（当前要接的消息）' : ''}`)
      .join('\n'),
    multiSpeaker: new Set(batch.map((b) => b.externalId)).size > 1,
  };
}
