import type { ImageSource } from '../onebot/types.ts';
import type { Config } from '../config.ts';
import type { Chat } from '../store/store.ts';

export type Incoming = {
  key: string;
  messageId: number;
  userId: number;
  name: string;
  text: string;
  atMe: boolean;
  mentionedName: boolean;
  answeredMe: boolean;
  ts: number;
  /** 这次消息里带的图片 */
  images: ImageSource[];
  /** 对方发的是表情包（QQ 的"动画表情"，sub_type=1） */
  hasSticker?: boolean;
  /** 这条消息是引用回复时，被引用那条的消息 id（存图时取被引用那张，而不是会话最新图） */
  replyToMessageId?: number;
  /** 这条消息里 @ 的其他人（不含自己、不含 @全体成员）：编故事时"根据 @谁 写"就认这个 */
  atTargets?: number[];
};

export type Decision = { reply: boolean; reason: string; score: number };

const QUESTIONISH = /[?？]|吗|呢|怎么|为什么|咋|如何|能不能|是不是|有没有|要不要|在哪|几点/;

export class Gate {
  #sends = new Map<string, number[]>();

  noteSend(key: string): void {
    const now = Date.now();
    const arr = (this.#sends.get(key) ?? []).filter((t) => now - t < 10 * 60_000);
    arr.push(now);
    this.#sends.set(key, arr);
  }

  #count(key: string, windowMs: number): number {
    const now = Date.now();
    return (this.#sends.get(key) ?? []).filter((t) => now - t < windowMs).length;
  }

  decide(args: {
    cfg: Config;
    chat: Chat;
    msg: Incoming;
    isNight: boolean;
    selfName: string;
  }): Decision {
    const { cfg, chat, msg, isNight } = args;
    const b = cfg.behavior;
    const no = (reason: string): Decision => ({ reply: false, reason, score: 0 });

    if (msg.userId === 0) return no('无发送者');
    if (chat.kind === 'private') {
      if (cfg.allow.friends !== 'all' && !cfg.allow.friends.includes(chat.id)) return no('不在允许的私聊列表');
    } else {
      if (cfg.allow.groups !== 'all' && !cfg.allow.groups.includes(chat.id)) return no('不在允许的群列表');
      if (!msg.atMe && !msg.mentionedName && !msg.answeredMe && Math.random() < 0.6) {
        // 群里大部分消息本来就该略过，先随机筛掉，省一次判断
        return no('群里没点到你');
      }
    }

    if (chat.kind === 'private') {
      const perMin = this.#count(msg.key, 60_000);
      if (perMin >= b.private.maxPerMinute) return no('私聊频率超限');
      let p = b.private.replyChance;
      if (isNight) p *= 0.55;
      if (Math.random() > p) return no('私聊随机略过');
      return { reply: true, reason: isNight ? '私聊·深夜' : '私聊', score: p };
    }

    // ── 群聊 ──
    const inTen = this.#count(msg.key, 10 * 60_000);
    if (inTen >= b.group.maxPerTenMinutes) return no('十分钟发言超限');

    const lastSpoke = chat.lastSpoke;
    const sinceSpoke = Date.now() - lastSpoke;
    const cd = b.group.cooldownSeconds;
    const cooldownMs = (cd[0] + Math.random() * (cd[1] - cd[0])) * 1000;
    const cooling = lastSpoke > 0 && sinceSpoke < cooldownMs;

    if (msg.atMe) {
      const p = isNight ? b.group.atChance * b.presence.sleepMentionChance : b.group.atChance;
      return Math.random() < p
        ? { reply: true, reason: '群人@我', score: 1 }
        : no('群人@我但随机没回');
    }

    if (cooling) return no(`群聊冷却中（${Math.round((cooldownMs - sinceSpoke) / 1000)}s）`);

    if (msg.answeredMe) {
      return { reply: true, reason: '群聊·回我上一条', score: 0.9 };
    }

    if (msg.mentionedName) {
      const p = isNight ? b.group.nameMentionChance * 0.6 : b.group.nameMentionChance;
      return Math.random() < p
        ? { reply: true, reason: '群聊·叫到名字', score: p }
        : no('叫到名字但随机没接');
    }

    let p = b.group.replyChance;
    // 主人在群里说话：明显更想接，但不会像被 @ 那样必回
    const isOwner = !!b.owner && String(msg.userId) === String(b.owner);
    if (isOwner) p = Math.max(p, 0.45);
    if (QUESTIONISH.test(msg.text)) p += 0.06;
    if (msg.text.length < 3) p *= 0.4;
    if (isNight) p *= 0.4;
    if (Math.random() < p) {
      return { reply: true, reason: isOwner ? '群聊·主人在说话' : '群聊·随机插话', score: p };
    }
    return no('群聊·这次不想说话');
  }
}
