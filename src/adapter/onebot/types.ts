/** OneBot v11 里我们需要用到的类型，够用就行，不做完整实现。 */

export type MessageSegment =
  | { type: 'text'; data: { text: string } }
  | { type: 'at'; data: { qq: string | number; name?: string } }
  | { type: 'face'; data: { id: string | number } }
  | { type: 'image'; data: { file: string; url?: string; summary?: string } }
  | { type: 'reply'; data: { id: string | number } }
  | { type: 'record'; data: { file: string } }
  | { type: string; data: Record<string, unknown> };

export type Sender = {
  user_id?: number;
  nickname?: string;
  card?: string;
  role?: string;
};

export type MessageEvent = {
  post_type: 'message';
  message_type: 'private' | 'group';
  sub_type: string;
  time: number;
  self_id: number;
  message_id: number;
  user_id: number;
  group_id?: number;
  message: MessageSegment[] | string;
  raw_message: string;
  font?: number;
  sender: Sender;
};

export type NoticeEvent = {
  post_type: 'notice';
  notice_type: string;
  self_id: number;
  [key: string]: unknown;
};

export type MetaEvent = {
  post_type: 'meta_event';
  meta_event_type: 'lifecycle' | 'heartbeat';
  self_id: number;
  [key: string]: unknown;
};

export type OneBotEvent = MessageEvent | NoticeEvent | MetaEvent | { post_type: string; [key: string]: unknown };

export function isMessageEvent(e: OneBotEvent): e is MessageEvent {
  return e.post_type === 'message' && ('message_type' in e);
}

export function isNoticeEvent(e: OneBotEvent): e is NoticeEvent {
  return e.post_type === 'notice' && ('notice_type' in e);
}

export function segments(e: MessageEvent): MessageSegment[] {
  return typeof e.message === 'string' ? [{ type: 'text', data: { text: e.message } }] : e.message;
}

/**
 * 把消息拍平成给人看的文本，@ 用 @昵称 表示，图片用 [图片]。
 * 协议端给的 at 段通常只有 QQ 号，nameOf 用来把号换成群名片；查不到就退回 @QQ。
 */
export function toPlainText(e: MessageEvent, nameOf?: (qq: string) => string | undefined): string {
  const parts: string[] = [];
  for (const seg of segments(e)) {
    if (seg.type === 'text') {
      parts.push(String((seg.data as { text?: string }).text ?? ''));
    } else if (seg.type === 'at') {
      const qq = String((seg.data as { qq?: string }).qq ?? '');
      const name = (seg.data as { name?: string }).name || nameOf?.(qq);
      parts.push(qq === 'all' ? '@全体成员' : `@${name || qq}`);
    } else if (seg.type === 'face') {
      parts.push('[表情]');
    } else if (seg.type === 'image') {
      parts.push('[图片]');
    } else if (seg.type === 'reply') {
      // 引用本身没有正文
    } else if (seg.type === 'mface' || seg.type === 'marketface') {
      parts.push('[表情包]');
    } else if (seg.type === 'record') {
      parts.push('[语音]');
    } else if (seg.type === 'video') {
      parts.push('[视频]');
    } else if (seg.type === 'file') {
      parts.push('[文件]');
    }
  }
  return parts.join('').trim();
}

export function hasAtMe(e: MessageEvent, selfId: number): boolean {
  return segments(e).some(
    (s) => s.type === 'at' && String((s.data as { qq?: string }).qq) === String(selfId),
  );
}

/** 这条消息 @ 了谁（去掉 @全体 和我自己）。用来判断"是不是在叫别人" */
export function atTargets(e: MessageEvent, selfId: number): string[] {
  const out: string[] = [];
  for (const s of segments(e)) {
    if (s.type !== 'at') continue;
    const qq = String((s.data as { qq?: string }).qq ?? '');
    if (!qq || qq === 'all' || qq === String(selfId)) continue;
    out.push(qq);
  }
  return out;
}

/** 消息 @ 了别人（不是我，也不是 @全体） */
export function hasAtOthers(e: MessageEvent, selfId: number): boolean {
  return atTargets(e, selfId).length > 0;
}

export function replyToId(e: MessageEvent): string | null {
  const hit = segments(e).find((s) => s.type === 'reply');
  return hit ? String((hit.data as { id?: string }).id ?? '') : null;
}

export type ImageSource = {
  url: string;
  file: string;
  subType: number;
  summary: string;
  /** 表情包 / 动图：这种不该被"看图描述"，只当情绪 */
  isSticker: boolean;
};

/** 一条消息里的图：url 可能空（NapCat 只给本地文件），所以 url / file 都留着 */
export function imageSources(e: MessageEvent): ImageSource[] {
  return segments(e)
    .filter((s) => s.type === 'image')
    .map((s) => {
      const d = (s.data ?? {}) as Record<string, unknown>;
      const file = String(d.file ?? '');
      const subType = Number(d.sub_type ?? 0);
      const summary = String(d.summary ?? '');
      return {
        url: String(d.url ?? ''),
        file,
        subType,
        summary,
        isSticker: subType === 1 || /\.gif$/i.test(file) || summary.includes('表情'),
      };
    })
    .filter((s) => s.url || s.file);
}

export function imagesIn(e: MessageEvent): string[] {
  return imageSources(e).map((s) => s.url || s.file);
}

export function textOf(segs: MessageSegment[]): string {
  return segs.map((s) => (s.type === 'text' ? String(s.data.text ?? '') : '')).join('');
}

export function textSegment(text: string): MessageSegment {
  return { type: 'text', data: { text } };
}
