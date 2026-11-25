import type { Config } from '../config.ts';
import type { Store } from '../store/store.ts';
import type { Reminders } from './reminders.ts';
import { humanWhen, parseWhen } from './when.ts';
import { listStickers, deleteSticker } from './stickers.ts';
import { voiceStatus } from './voice.ts';

export type CommandCtx = {
  text: string;
  key: string;
  kind: 'private' | 'group';
  chatId: string;
  isOwner: boolean;
  store: Store;
  cfg: Config;
  reminders: Reminders;
  selfName: string;
  uptimeMs: number;
  stickerCount: number;
  online: boolean;
};

export const COMMAND_PREFIX = /^[/／]/;

/** 大部分指令回一句话就够了；要发语音的那种就多带一个 voice */
export type CommandResult = { text: string; voice?: string };

const HELP = [
  '我会这些（只有你使唤得动）：',
  '/reset 清空这段对话（记忆留着）',
  '/记忆 看看我记得你什么；/忘 编号 删一条',
  '/提醒 明天8点 吃药 —— 到点我叫你；/提醒列表、/提醒删 1',
  '/表情 看看表情库；/删表情 列出来选删',
  '/语音 晚安 —— 让我用语音说这句（不带内容就报状态）',
  '不想打斜杠也行：直接说「发条语音」/「说给我听」，我就真发一条（不看时间）',
  '/状态 看看我活了多久、连没连上',
  '/暂停 、/继续 —— 我闭嘴或开口',
].join('\n');

function normalize(text: string): { cmd: string; arg: string } {
  const body = text.replace(COMMAND_PREFIX, '').trim();
  const [rawCmd = '', ...rest] = body.split(/\s+/);
  // 允许「提醒明天8点吃药」这种不带空格的写法
  const known = ['reset', '清空', '记忆', '忘', '忘掉', '提醒', '提醒列表', '提醒删', '表情', '删表情', '删图', '语音', '状态', '暂停', '继续', '帮助', 'help'];
  let cmd = rawCmd;
  let arg = rest.join(' ');
  if (!known.includes(cmd)) {
    const hit = known.find((k) => rawCmd.startsWith(k) && rawCmd.length > k.length);
    if (hit) {
      cmd = hit;
      arg = `${rawCmd.slice(hit.length)}${arg ? ` ${arg}` : ''}`.trim();
    }
  }
  return { cmd: cmd.toLowerCase(), arg };
}

/** 消息是不是在使唤我（以 / 或 ／ 开头） */
export function isCommand(text: string): boolean {
  return COMMAND_PREFIX.test(text.trim());
}

export function runCommand(ctx: CommandCtx): string | CommandResult {
  const { cmd, arg } = normalize(ctx.text);

  if (!ctx.isOwner) {
    // 别人使唤我，就当没看见（但提醒列表之类也绝不回）
    return '';
  }

  switch (cmd) {
    case '帮助':
    case 'help':
      return HELP;

    case 'reset':
    case '清空': {
      const chat = ctx.store.chats.get(ctx.key);
      if (chat) {
        chat.messages = [];
        chat.turns = 0;
        ctx.store.scheduleSave(ctx.key, 100);
      }
      return '清好了，刚聊的我不记得了（记过的事还在）';
    }

    case '记忆': {
      const chat = ctx.store.chats.get(ctx.key);
      const facts = chat?.facts ?? [];
      const rels = chat?.relations ?? [];
      const cmts = chat?.commitments ?? [];
      if (!facts.length && !rels.length && !cmts.length) return '这段对话里我还没记住什么';
      const out: string[] = [];
      if (facts.length) out.push('【记得的事】', ...facts.map((f, i) => `${i + 1}. ${f}`));
      if (rels.length) {
        out.push('', '【熟悉的人】');
        out.push(...rels.map((r) => `· ${r.name}(${r.userId})${r.alias ? ` 叫「${r.alias}」` : ''}${r.note ? `：${r.note}` : ''}`));
      }
      if (cmts.length) {
        out.push('', '【答应过的事】');
        out.push(...cmts.map((c) => `· ${c.text}`));
      }
      return out.join('\n');
    }

    case '忘':
    case '忘掉': {
      const chat = ctx.store.chats.get(ctx.key);
      const idx = Number(arg) - 1;
      if (!chat || !Number.isInteger(idx) || idx < 0 || idx >= chat.facts.length) {
        return `要忘第几条？现在一共 ${chat?.facts.length ?? 0} 条`;
      }
      const [gone] = chat.facts.splice(idx, 1);
      ctx.store.scheduleSave(ctx.key, 100);
      return `忘了：${gone}`;
    }

    case '提醒': {
      const parsed = parseWhen(arg);
      if (!parsed) return '什么时候？说个时间，比如「明天8点」或者「半小时后」';
      const text = arg.replace(parsed.consumed, '').replace(/^[\s,，、:：]+/, '').trim();
      if (!text) return '提醒你做什么？';
      if (parsed.at <= Date.now() + 5_000) return '这个时间已经过了';
      ctx.reminders.add({ key: ctx.key, kind: ctx.kind, chatId: ctx.chatId, text, at: parsed.at });
      return `好，${humanWhen(parsed.at)} 我叫你：${text}`;
    }

    case '提醒列表': {
      const list = ctx.reminders.list(ctx.key);
      if (!list.length) return '没有等着提醒的事';
      return ['还记着这些：', ...list.map((r, i) => `${i + 1}. ${humanWhen(r.at)} ${r.text}`)].join('\n');
    }

    case '提醒删': {
      const gone = ctx.reminders.remove(arg, ctx.key);
      return gone ? `不管了：${humanWhen(gone.at)} ${gone.text}` : '没找到这条提醒，发 /提醒列表 看看编号';
    }

    case '表情':
      return ctx.stickerCount ? `表情库里有 ${ctx.stickerCount} 张，想发就叫我「发个表情」` : '表情库是空的';

    case '语音': {
      const said = arg.trim();
      // 不带内容 = 问"能不能用"，把引擎状态报出来，方便排查 key 填对没有
      if (!said) {
        const st = voiceStatus(ctx.cfg);
        return [
          st.ready ? '语音是通的' : '语音还不能用',
          st.note,
          '用法：/语音 晚安，早点睡',
        ].join('\n');
      }
      return { text: '', voice: said };
    }

    case '删表情':
    case '删图': {
      const all = listStickers(ctx.cfg);
      // 优先列自己存的（主人给的），没有就列全部
      const mine = all.filter((s) => s.pack === 'inbox');
      const list = mine.length ? mine : all;
      if (!list.length) return '表情库是空的';
      const idx = Number(arg) - 1;
      if (arg && Number.isInteger(idx) && idx >= 0 && idx < list.length) {
        const target = list[idx]!;
        const ok = deleteSticker(ctx.cfg, target.file);
        return ok ? `删了：${target.file}` : '删失败，文件可能不在了';
      }
      return ['要删第几个？发 /删表情 编号', ...list.slice(0, 20).map((s, i) => `${i + 1}. ${s.file} ${(s.tags || []).join('/')}`)].join('\n');
    }

    case '状态': {
      const h = Math.floor(ctx.uptimeMs / 3_600_000);
      const m = Math.floor((ctx.uptimeMs % 3_600_000) / 60_000);
      const chats = ctx.store.chats.size;
      return [
        `我这边：跑了 ${h ? `${h}小时` : ''}${m}分钟`,
        ctx.online ? '协议端在线' : '协议端没连上',
        `记着 ${chats} 个会话、${ctx.stickerCount} 张表情`,
      ].join('\n');
    }

    case '暂停':
      ctx.store.state.paused = true;
      ctx.store.saveState();
      return '好，我先闭嘴';

    case '继续':
      ctx.store.state.paused = false;
      ctx.store.saveState();
      return '回来了';

    default:
      return HELP;
  }
}
