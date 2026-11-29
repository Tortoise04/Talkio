/**
 * 命令：只有拥有者使得动。
 *
 * 与旧版的差别不是"多了几个命令"，是**看的东西换了**：
 * 旧 `/记忆` 念的是会话三档（印象/关系/承诺），新 `/记忆` 念的是真实注入的那四段
 * —— 画像、另外记着的、答应过的事、别碰的。**只念会被注进 prompt 的东西**，
 * 否则你在命令里看到的和鱼实际知道的不是一回事。
 *
 * 编号是"你看到的顺序"，`/忘 3` 删的就是第 3 行，不管它在 L1 还是 L2。
 */

import type { Config } from '../infra/config.ts';
import type { MemoryStore } from './memory/store.ts';
import type { PromiseBook } from './memory/promise.ts';
import type { Conversations } from './conversation.ts';
import type { Fact, PersonId, ProfileLine } from './memory/types.ts';

export const COMMAND_PREFIX = /^[/／]/;

export const isCommand = (text: string): boolean => COMMAND_PREFIX.test(text.trim());

/**
 * 绑定账号的能力，由 runtime 用 `IdentityResolver` + `MemoryStore` 拼出来。
 * core 不直接拿 resolver：命令层只需要"核销一个口令"和"把这个人挂上去"两件事。
 */
export type BindingPort = {
  /** 核销口令；无效/被锁给出原因 */
  consume: (code: string) => { ok: true; personId: PersonId } | { ok: false; reason: 'bad' | 'locked'; left?: number };
  /** 把当前说话的这条 identity 挂到 personId 上，并把旧人名的记忆搬过来 */
  bind: (personId: PersonId) => { previous: PersonId; moved: { facts: number; profile: number } };
  /** 解绑：回到一对一 */
  unbind: () => PersonId;
  /** 这个人挂了哪些渠道 */
  identitiesOf: (personId: PersonId) => { channel: string; externalId: string; displayName?: string }[];
};

/**
 * 认领：全新部署时把"谁是主人"定下来。
 *
 * 只有它能绕过拥有者闸门 —— 否则第一次运行没人有权限，`/认领` 也不响应，永远解不开。
 */
export type ClaimPort = {
  consume: (code: string) => { ok: true } | { ok: false; reason: 'bad' | 'locked'; left?: number };
  /** 认领成功：把当前这个人记成主人 */
  claim: () => PersonId;
  /** 还没有主人？ */
  needed: () => boolean;
};

export type CommandCtx = {
  text: string;
  key: string;
  kind: 'private' | 'group' | 'app';
  personId: PersonId;
  isOwner: boolean;
  cfg: Config;
  store: MemoryStore;
  promises: PromiseBook;
  conversations?: Conversations;
  selfName: string;
  uptimeMs: number;
  online: boolean;
  /** 绑定相关；没接就当作这套功能不存在（`/绑定` 会说不支持） */
  binding?: BindingPort;
  claim?: ClaimPort;
};

export type CommandResult = { handled: boolean; text: string };

/** 编号表里的一项：要么是画像行，要么是一条事实 */
type Entry =
  | { kind: 'line'; index: number; line: ProfileLine }
  | { kind: 'fact'; fact: Fact };

const HELP = [
  '我会这些（只有你使得动）：',
  '/记忆 我记着你什么；/忘 3 删掉第 3 条',
  '/提醒 我还欠你哪些事；/提醒 2 那条不用做了',
  '/编故事 猫 给你编个关于猫的（直接说"给我写个恐怖故事"也算）',
  '/reset 忘掉这段对话（记住的你还在）',
  '/状态 我活了多久、连没连上',
  '/认领 <码> 全新部署时定主人（只在还没有主人的时候有用）',
  '/帮助 就是这段',
].join('\n');

function normalize(text: string): { cmd: string; arg: string } {
  const body = text.replace(COMMAND_PREFIX, '').trim();
  const [raw = '', ...rest] = body.split(/\s+/);
  const known = [
    '帮助',
    'help',
    '认领',
    'claim',
    '记忆',
    '忘',
    '忘掉',
    '提醒',
    '承诺',
    '编故事',
    'reset',
    '清空',
    '状态',
  ];
  let cmd = raw;
  let arg = rest.join(' ');
  if (!known.includes(cmd)) {
    const hit = known.find((k) => raw.startsWith(k) && raw.length > k.length);
    if (hit) {
      cmd = hit;
      arg = `${raw.slice(hit.length)}${arg ? ` ${arg}` : ''}`.trim();
    }
  }
  return { cmd: cmd.toLowerCase(), arg };
}

function fmtDue(at: number): string {
  const d = new Date(at);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? `今天 ${hh}:${mm}` : `${d.getMonth() + 1}-${d.getDate()} ${hh}:${mm}`;
}

/** 组装 `/记忆` 的正文，同时返回编号表（`/忘 n` 要用同一套顺序） */
function listMemory(store: MemoryStore, personId: PersonId): { text: string; entries: Entry[] } {
  const profile = store.profile(personId).lines;
  const alive = store.alive(personId, Date.now());
  const facts = alive.filter((f) => f.type !== 'promise' && f.type !== 'taboo');
  const promises = alive.filter((f) => f.type === 'promise' && f.status === 'open');
  const taboos = alive.filter((f) => f.type === 'taboo');

  const out: string[] = [];
  const entries: Entry[] = [];
  let n = 0;

  if (profile.length) {
    out.push('【他是谁】');
    profile.forEach((line, index) => {
      n++;
      entries.push({ kind: 'line', index, line });
      out.push(`${n}. ${line.text}`);
    });
  }
  if (facts.length) {
    out.push('', '【另外记着的】');
    for (const f of facts) {
      n++;
      entries.push({ kind: 'fact', fact: f });
      out.push(`${n}. ${f.text}`);
    }
  }
  if (promises.length) {
    out.push('', '【答应过的事】');
    for (const p of promises) {
      n++;
      entries.push({ kind: 'fact', fact: p });
      out.push(`${n}. ${p.text}${p.dueAt ? `（${fmtDue(p.dueAt)}）` : ''}`);
    }
  }
  if (taboos.length) {
    out.push('', '【别碰这些】');
    for (const t of taboos) {
      n++;
      entries.push({ kind: 'fact', fact: t });
      out.push(`${n}. ${t.text}`);
    }
  }

  if (!n) return { text: '我还没记住你什么。多聊几句就有了。', entries: [] };
  return { text: out.join('\n'), entries };
}

/**
 * 只列**还欠着的**（open），编号自成一套。
 *
 * 为什么不复用 `/记忆` 的编号：`/记忆` 是"我知道你什么"的全景，`/提醒 2`
 * 要删的是"第二件欠着的事"。两套编号混用，用户删错是早晚的事。
 */
function listPromises(
  promises: PromiseBook,
  personId: PersonId,
): { text: string; open: Fact[] } {
  const open = promises
    .openOnes(personId)
    .sort((a, b) => (a.dueAt ?? a.ts) - (b.dueAt ?? b.ts));
  if (!open.length) {
    return { text: '没欠你什么。说「记得提醒我…」我就会记下。', open };
  }
  const out = ['我欠你这些事：'];
  open.forEach((p, i) => {
    out.push(`${i + 1}. ${p.text}${p.dueAt ? `（${fmtDue(p.dueAt)}）` : '（没说时间）'}`);
  });
  out.push('', '说 /提醒 2 就把第 2 件勾掉。');
  return { text: out.join('\n'), open };
}

export function runCommand(ctx: CommandCtx): CommandResult {
  const { cmd, arg } = normalize(ctx.text);

  // 认领是唯一能绕过拥有者闸门的命令：第一次运行时还没有主人，
  // 要是它也走闸门，就永远没人能认领（`/绑定` 同理，绑不成就更没主人）。
  if ((cmd === '认领' || cmd === 'claim') && ctx.claim) {
    const port = ctx.claim;
    if (!arg.trim()) {
      return {
        handled: true,
        text: port.needed()
          ? '还没有主人。去控制台点「认领」拿一个 6 位码，发 /认领 <码>'
          : '已经有主人了，不用再认领。要换人就在控制台改，或者 npm run claim -- --list',
      };
    }
    const hit = port.consume(arg);
    if (!hit.ok && hit.reason === 'locked') return { handled: true, text: `试太多次了，${hit.left ?? 10} 分钟后再来。` };
    if (!hit.ok) return { handled: true, text: '这个认领码不对、或者过期了。去控制台重新生成一个。' };
    const personId = port.claim();
    return {
      handled: true,
      text: `认下了。从现在起，${personId} 是我的主人 —— 记着你的东西、也只听你的。`,
    };
  }

  // 不是拥有者：整条当没看见。绝不回"你没权限"——那等于告诉别人这里有个特权入口
  if (!ctx.isOwner) return { handled: true, text: '' };

  switch (cmd) {
    case '帮助':
    case 'help':
      return { handled: true, text: HELP };

    case '记忆': {
      const { text } = listMemory(ctx.store, ctx.personId);
      return { handled: true, text };
    }

    case '忘':
    case '忘掉': {
      const { entries } = listMemory(ctx.store, ctx.personId);
      const idx = Number(arg) - 1;
      if (!Number.isInteger(idx) || idx < 0 || idx >= entries.length) {
        return {
          handled: true,
          text: entries.length ? `要忘第几条？现在一共 ${entries.length} 条` : '我还没记住你什么',
        };
      }
      const hit = entries[idx]!;
      if (hit.kind === 'line') {
        const rest = ctx.store.profile(ctx.personId).lines.filter((_, i) => i !== hit.index);
        ctx.store.saveProfile(ctx.personId, rest);
        return { handled: true, text: `忘了：${hit.line.text}` };
      }
      ctx.store.removeFact(ctx.personId, hit.fact.id);
      return { handled: true, text: `忘了：${hit.fact.text}` };
    }

    case '提醒':
    case '承诺': {
      const { text, open } = listPromises(ctx.promises, ctx.personId);
      if (!arg.trim()) return { handled: true, text };
      const idx = Number(arg.trim()) - 1;
      if (!Number.isInteger(idx) || idx < 0 || idx >= open.length) {
        return { handled: true, text: `要勾掉第几条？现在一共 ${open.length} 件` };
      }
      const hit = open[idx]!;
      ctx.promises.drop(ctx.personId, hit.id);
      return { handled: true, text: `行，那件事不做了：${hit.text}` };
    }

    case 'reset':
    case '清空': {
      ctx.conversations?.clear(ctx.key);
      return { handled: true, text: '清好了，刚聊的我不记得了（记过的事还在）' };
    }

    case '绑定': {
      if (!ctx.binding) return { handled: true, text: '这套还没接绑定。' };
      const code = arg.trim();
      if (!code) {
        return { handled: true, text: '用法：/绑定 <口令>。口令在 App 里点"绑定 QQ"生成，10 分钟内有效。' };
      }
      const hit = ctx.binding.consume(code);
      if (!hit.ok && hit.reason === 'locked') {
        return { handled: true, text: `试太多次了，${hit.left ?? 10} 分钟后再来。` };
      }
      if (!hit.ok) {
        return { handled: true, text: '这个口令不对、或者已经用过了。回 App 重新生成一个。' };
      }
      const { previous, moved } = ctx.binding.bind(hit.personId);
      const tail: string[] = [];
      if (moved.facts || moved.profile) {
        tail.push(`把你的 ${moved.profile} 行印象、${moved.facts} 条事搬过来了`);
      }
      if (previous === hit.personId) {
        return { handled: true, text: ['绑好了，这个账号本来就挂在你名下。', ...tail].join('\n') };
      }
      return {
        handled: true,
        text: ['绑好了。以后不管你在哪个渠道说话，我记的都是同一个人。', ...tail].join('\n'),
      };
    }

    case '解绑': {
      if (!ctx.binding) return { handled: true, text: '这套还没接绑定。' };
      const back = ctx.binding.unbind();
      return {
        handled: true,
        text: [
          `解开了，这个账号回到单独一份（${back}）。`,
          '记过的事两边都还看得见，以后各记各的。',
        ].join('\n'),
      };
    }

    case '我的绑定':
    case '绑定列表': {
      if (!ctx.binding) return { handled: true, text: '这套还没接绑定。' };
      const list = ctx.binding.identitiesOf(ctx.personId);
      if (!list.length) {
        return { handled: true, text: '现在只有这个账号。在 App 里生成口令，然后发 /绑定 <口令> 就能把别的渠道接上。' };
      }
      return {
        handled: true,
        text: ['挂在你名下的账号：', ...list.map((i) => `- ${i.channel}：${i.displayName || i.externalId}`)].join('\n'),
      };
    }

    case '状态': {
      const mins = Math.round(ctx.uptimeMs / 60_000);
      const profile = ctx.store.profile(ctx.personId).lines.length;
      const facts = ctx.store.alive(ctx.personId, Date.now()).length;
      return {
        handled: true,
        text: [
          `我活了 ${mins >= 60 ? `${Math.floor(mins / 60)} 小时 ${mins % 60} 分钟` : `${mins} 分钟`}`,
          `协议端：${ctx.online ? '连着' : '断着'}`,
          `记着你：画像 ${profile} 行、事实 ${facts} 条`,
        ].join('\n'),
      };
    }

    default:
      return { handled: false, text: '' };
  }
}
