/**
 * 入站翻译：OneBot 的 MessageEvent → core 的 Incoming。
 *
 * 这是整条链路里最容易出错的一环 —— `atMe` / `mentionedName` / `answeredMe` 是 Gate 的输入，
 * 翻错了不会报错，只会让鱼**变吵或变哑**。所以 M3 必须用真实回放对拍，不能只靠 mock。
 *
 * 逐行对照黄金用例 `tools/replay/inbound-cases.mjs`，逻辑不变。
 */

import type { ChannelId, Incoming } from '../../core/types.ts';
import type { MessageEvent } from './types.ts';
import { atTargets, hasAtMe, imageSources, replyToId, toPlainText } from './types.ts';

export type InboundDeps = {
  channel: ChannelId;
  /** 当前登录的号。事件里带 self_id 时优先用它，登录信息还没回来也不至于漏判 */
  selfId: () => number;
  /** 我的各种名字：QQ 昵称 + config.behavior.names */
  selfNames: () => string[];
  /** 这条消息引用的 id 是不是我自己发过的 */
  isOwnSent: (key: string, id: number) => boolean;
  /** 群号 → 群名。适配器缓存着，没缓存到就返回 undefined（宁可不改名，也不要拿说话人的昵称顶上去） */
  groupName?: (groupId: number) => string | undefined;
  /** 群号 + QQ → 群名片/昵称。适配器缓存着，未命中返回 undefined（先显示 @QQ，下一轮补齐） */
  memberName?: (groupId: number, qq: string) => string | undefined;
  /** 未命中时让适配器后台补拉一次，补上后下一条消息就能显示名字 */
  fetchMemberName?: (groupId: number, qq: string) => void;
};

/** 翻译一条消息。返回 null 表示这条不归我们管（自己的消息、非私聊/群聊、空消息）。 */
export function toIncoming(ev: MessageEvent, deps: InboundDeps): Incoming | null {
  const selfId = Number(ev.self_id) || deps.selfId();
  if (!selfId) return null;
  if (Number(ev.user_id) === selfId) return null;
  if (ev.message_type !== 'private' && ev.message_type !== 'group') return null;

  const kind = ev.message_type;
  const id = String(kind === 'group' ? ev.group_id : ev.user_id);
  const key = `${kind === 'group' ? 'g' : 'p'}:${id}`;
  const groupId = kind === 'group' ? Number(ev.group_id) : 0;

  const text = toPlainText(ev, groupId ? (qq) => deps.memberName?.(groupId, qq) : undefined);
  const images = imageSources(ev);
  const hasImage = Array.isArray(ev.message) && ev.message.some((s) => s.type === 'image');
  if (!text && !hasImage) return null;

  const senderName = (ev.sender.card || ev.sender.nickname || String(ev.user_id)).trim();

  const atMe = hasAtMe(ev, selfId);
  const atOthers = groupId > 0 && atTargets(ev, selfId).length > 0;
  if (atOthers && groupId > 0 && deps.fetchMemberName) {
    for (const qq of atTargets(ev, selfId)) deps.fetchMemberName(groupId, qq);
  }
  const replyId = replyToId(ev);
  const answeredMe = replyId ? deps.isOwnSent(key, Number(replyId)) : false;
  const myNames = deps.selfNames().map((n) => n.trim()).filter(Boolean);
  const mentionedName = myNames.some((n) => text.includes(n));

  const hasStickerImage = images.some((i) => i.isSticker);
  const displayText = text || (hasStickerImage ? '[表情包]' : '[图片]');

  return {
    key,
    chatKind: kind,
    chatId: id,
    channel: deps.channel,
    externalId: String(ev.user_id),
    messageId: String(ev.message_id),
    name: senderName,
    chatName: kind === 'group' ? deps.groupName?.(Number(ev.group_id)) : undefined,
    text: displayText,
    atMe,
    atOthers,
    mentionedName,
    answeredMe,
    ts: Date.now(),
    images,
    hasSticker: images.some((i) => i.isSticker),
  };
}
