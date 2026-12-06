/**
 * 出站翻译：core 的 Outgoing → OneBot 的 MessageSegment。
 *
 * 本地文件一律用 `file:///` 绝对路径（NapCat 自己读盘），不走 base64 ——
 * base64 会把一条消息撑到几 MB，还容易被协议端截断。
 *
 * 没实现的段**明确报错**，不悄悄吞掉：悄悄吞掉会让"鱼说了但没发出去"这种问题查一天。
 */

import type { Outgoing, ReplyTarget } from '../../core/types.ts';
import type { MessageSegment } from './types.ts';

export class UnsupportedOutgoing extends Error {
  readonly kind: Outgoing['type'];

  constructor(kind: Outgoing['type']) {
    super(`M2 还没实现 ${kind} 段（M4 接 stickers/voice 后补上）`);
    this.name = 'UnsupportedOutgoing';
    this.kind = kind;
  }
}

/** 本地路径 → OneBot 的 file:/// 形式（Windows 盘符也要带上） */
function fileUrl(abs: string): string {
  return `file:///${abs.replace(/\\/g, '/').replace(/^\//, '')}`;
}

export function toSegments(
  out: Outgoing[],
  resolveSticker?: (file: string) => string,
): MessageSegment[] {
  const segs: MessageSegment[] = [];
  for (const o of out) {
    switch (o.type) {
      case 'text':
        if (o.text) segs.push({ type: 'text', data: { text: o.text } });
        break;
      case 'image': {
        const f = o.ref.file || o.ref.url;
        if (!f) throw new UnsupportedOutgoing('image');
        segs.push({ type: 'image', data: { file: f.startsWith('http') ? f : fileUrl(f) } });
        break;
      }
      case 'sticker': {
        if (!resolveSticker) throw new UnsupportedOutgoing('sticker');
        segs.push({ type: 'image', data: { file: fileUrl(resolveSticker(o.file)) } });
        break;
      }
      case 'voice': {
        if (!o.file) throw new UnsupportedOutgoing('voice');
        segs.push({ type: 'record', data: { file: fileUrl(o.file) } });
        break;
      }
      case 'reply':
        segs.push({ type: 'reply', data: { id: Number(o.id) } });
        break;
      case 'poke':
        throw new UnsupportedOutgoing(o.type);
    }
  }
  return segs;
}

/** QQ 侧的地址：群消息发群号，私聊发 QQ 号。key 形如 g:123 / p:456 */
export function targetToId(target: ReplyTarget): { kind: 'group' | 'private'; id: string } {
  const [prefix, ...rest] = target.chatKey.split(':');
  return { kind: prefix === 'g' ? 'group' : 'private', id: rest.join(':') };
}
