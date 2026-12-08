/**
 * 闸门：一条消息到底要不要回。
 *
 * 它不生成任何内容 —— 只回答「吵不吵」这一个问题。
 * 记忆、prompt、LLM 都在它之后。
 *
 * 搬迁纪律：判定逻辑与原 `src/agent/decide.ts` 逐行一致，唯一改动是
 * 把 6 处 Math.random() 换成可注入的 rng —— 否则同一份回放跑两遍结果都不同，
 * 搬迁对拍（M3）就没有参照物。
 */

import type { Config } from '../infra/config.ts';
import type { ChatRef, Decision, Incoming } from './types.ts';

const QUESTIONISH = /[?？]|吗|呢|怎么|为什么|咋|如何|能不能|是不是|有没有|要不要|在哪|几点/;

export class Gate {
  #sends = new Map<string, number[]>();
  #rng: () => number;

  /** rng 只在测试/对拍时替换，线上默认 Math.random */
  constructor(rng: () => number = Math.random) {
    this.#rng = rng;
  }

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
    chat: ChatRef;
    msg: Incoming;
    isNight: boolean;
    selfName: string;
    /**
     * 说话的人是不是拥有者 —— 由调用方按 personId 判好再传进来。
     *
     * 为什么不在闸门里自己判：`behavior.owner` 写的是逗号串，闸门里那次整串比较
     * 永远为 false（旧 decide.ts:107 就带着这个 bug，搬迁时按纪律冻结没动）。
     * 现在「谁是拥有者」只有一处说了算 —— 身份层解析出的 personId，
     * 绑定了几个渠道也是同一个人。不传就退回旧行为，保证搬迁对拍逐字不变。
     */
    ownerSpeaking?: boolean;
  }): Decision {
    const { cfg, chat, msg, isNight } = args;
    const b = cfg.behavior;
    const no = (reason: string): Decision => ({ reply: false, reason, score: 0 });

    if (!msg.externalId) return no('无发送者');
    if (chat.kind === 'private') {
      if (cfg.allow.friends !== 'all' && !cfg.allow.friends.includes(chat.id)) return no('不在允许的私聊列表');
    } else {
      if (cfg.allow.groups !== 'all' && !cfg.allow.groups.includes(chat.id)) return no('不在允许的群列表');
      // 这条 @ 的是别人：是在叫别人，不是在叫我。别拿别人的话当问自己。
      // 放在随机略过之前，免得一半概率先记成「群里没点到你」，日志看不出真正原因。
      if (msg.atOthers && !msg.atMe && !msg.answeredMe && !msg.mentionedName) return no('群里在@别人');
      if (!msg.atMe && !msg.mentionedName && !msg.answeredMe && this.#rng() < 0.6) {
        // 群里大部分消息本来就该略过，先随机筛掉，省一次判断
        return no('群里没点到你');
      }
    }

    if (chat.kind === 'private') {
      const perMin = this.#count(msg.key, 60_000);
      if (perMin >= b.private.maxPerMinute) return no('私聊频率超限');
      let p = b.private.replyChance;
      if (isNight) p *= 0.55;
      if (this.#rng() > p) return no('私聊随机略过');
      return { reply: true, reason: isNight ? '私聊·深夜' : '私聊', score: p };
    }

    // ── 群聊 ──
    const inTen = this.#count(msg.key, 10 * 60_000);
    if (inTen >= b.group.maxPerTenMinutes) return no('十分钟发言超限');

    const lastSpoke = chat.lastSpoke;
    const sinceSpoke = Date.now() - lastSpoke;
    const cd = b.group.cooldownSeconds;
    const cooldownMs = (cd[0] + this.#rng() * (cd[1] - cd[0])) * 1000;
    const cooling = lastSpoke > 0 && sinceSpoke < cooldownMs;

    if (msg.atMe) {
      const p = isNight ? b.group.atChance * b.presence.sleepMentionChance : b.group.atChance;
      return this.#rng() < p
        ? { reply: true, reason: '群人@我', score: 1 }
        : no('群人@我但随机没回');
    }

    if (cooling) return no(`群聊冷却中（${Math.round((cooldownMs - sinceSpoke) / 1000)}s）`);

    if (msg.answeredMe) {
      return { reply: true, reason: '群聊·回我上一条', score: 0.9 };
    }

    if (msg.mentionedName) {
      const p = isNight ? b.group.nameMentionChance * 0.6 : b.group.nameMentionChance;
      return this.#rng() < p
        ? { reply: true, reason: '群聊·叫到名字', score: p }
        : no('叫到名字但随机没接');
    }

    let p = b.group.replyChance;
    // 主人在群里说话：明显更想接，但不会像被 @ 那样必回
    const isOwner =
      args.ownerSpeaking ?? (!!b.owner && msg.externalId === String(b.owner));
    if (isOwner) p = Math.max(p, 0.45);
    if (QUESTIONISH.test(msg.text)) p += 0.06;
    if (msg.text.length < 3) p *= 0.4;
    if (isNight) p *= 0.4;
    if (this.#rng() < p) {
      return { reply: true, reason: isOwner ? '群聊·主人在说话' : '群聊·随机插话', score: p };
    }
    return no('群聊·这次不想说话');
  }
}
