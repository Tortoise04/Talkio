/**
 * 控制台设置页背后的那张白名单。
 *
 * 为什么不给"整个 config 随便改"：config 里有口令、端口、归档和记忆的落地位置，
 * 页面能打开就能改的话，一条手滑的请求足以让实例起不来或者把 key 写坏。
 * 这里只列“改了有意义、而且能校验”的项，别的路径一律 400。
 *
 * 热生效的依据：runtime / llm / humanize 都是每次用到时现读 `cfg`，
 * 而控制台拿到的就是 runtime 持有的那一个对象（src/index.ts 传的是同一个 cfg），
 * 所以改字段立刻生效。只有三个在启动时被固化：
 *   - `behavior.memory.window` / `maxStoredMessages`：Conversations 在 src/index.ts:43 构造时传入
 *   - `console.port`：listen 时就定了
 * 这三项标 `restart`，页面上会写明“重启后生效”。
 *
 * 没放进来的：`behavior.style.bannedPhrases` —— grep 过 src/，没有任何代码读它，
 * 放上去会让人以为改了有用。
 */

import fs from 'node:fs';
import { CONFIG_PATH, type Config } from '../infra/config.ts';

export type SettingKind = 'bool' | 'number' | 'range' | 'time' | 'text' | 'list' | 'secret';

export type SettingSpec = {
  /** 点号路径，同时也是 POST 回来的标识 */
  path: string;
  label: string;
  group: string;
  kind: SettingKind;
  min?: number;
  max?: number;
  /** 单位，只用于显示 */
  unit?: string;
  /** 改完要重启才彻底生效 */
  restart?: boolean;
  hint?: string;
};

export const SETTINGS: SettingSpec[] = [
  // ---- 基本 ----
  { path: 'debug.dryRun', label: 'dryRun（只打日志不发消息）', group: '基本', kind: 'bool' },
  {
    path: 'behavior.names',
    label: '名字 / 称呼',
    group: '基本',
    kind: 'list',
    hint: '一行一个；被点到、被叫到都靠它识别',
  },
  {
    path: 'behavior.owner',
    label: '主人（谁能下指令）',
    group: '基本',
    kind: 'text',
    hint: '逗号分隔的 QQ 号；控制台里认领过的也在这个口径下生效',
  },
  { path: 'behavior.presence.sleepStart', label: '睡眠开始', group: '基本', kind: 'time', hint: '这段时间里不主动开口' },
  { path: 'behavior.presence.sleepEnd', label: '睡眠结束', group: '基本', kind: 'time' },
  { path: 'behavior.promise.enabled', label: '答应过的事要跟进', group: '基本', kind: 'bool' },
  { path: 'behavior.poke.enabled', label: '被戳了要反应', group: '基本', kind: 'bool' },

  // ---- 私聊 ----
  { path: 'behavior.private.replyChance', label: '回不回（概率）', group: '私聊', kind: 'number', min: 0, max: 1 },
  { path: 'behavior.private.maxPerMinute', label: '每分钟最多几句', group: '私聊', kind: 'number', min: 1, max: 60 },

  // ---- 群聊 ----
  { path: 'behavior.group.replyChance', label: '平时插话的概率', group: '群聊', kind: 'number', min: 0, max: 1, hint: '0 = 只在被点到/被叫名字时说话' },
  { path: 'behavior.group.nameMentionChance', label: '提到名字时接话的概率', group: '群聊', kind: 'number', min: 0, max: 1 },
  { path: 'behavior.group.atChance', label: '被 @ 时回应的概率', group: '群聊', kind: 'number', min: 0, max: 1 },
  {
    path: 'behavior.group.cooldownSeconds',
    label: '两次主动发言的间隔',
    group: '群聊',
    kind: 'range',
    min: 0,
    max: 86400,
    unit: '秒',
    hint: '随机落在这个区间里',
  },
  { path: 'behavior.group.maxPerTenMinutes', label: '十分钟上限', group: '群聊', kind: 'number', min: 0, max: 600, unit: '句' },
  { path: 'behavior.reply.quoteChance', label: '引用着回的概率', group: '群聊', kind: 'number', min: 0, max: 1 },

  // ---- 主动开口 ----
  { path: 'behavior.proactive.enabled', label: '会自己开口', group: '主动开口', kind: 'bool' },
  {
    path: 'behavior.proactive.gapMinutes',
    label: '隔多久可能开口',
    group: '主动开口',
    kind: 'range',
    min: 1,
    max: 10080,
    unit: '分钟',
  },

  // ---- 表现 ----
  { path: 'behavior.stickers.enabled', label: '发表情包', group: '表现', kind: 'bool' },
  { path: 'behavior.voice.enabled', label: '会发语音', group: '表现', kind: 'bool' },

  // ---- 需要重启 ----
  {
    path: 'llm.model', label: '模型', group: '模型 / 端口', kind: 'text',
    hint: '下一句就用新的；但 .env 里填了 LLM_MODEL 的话，那边每次启动都会盖掉这里',
  },
  { path: 'llm.baseUrl', label: 'API 地址', group: '模型 / 端口', kind: 'text', hint: '.env 里填了 LLM_BASE_URL 也会盖掉这里' },
  {
    path: 'llm.apiKey',
    label: 'API key',
    group: '模型 / 端口',
    kind: 'secret',
    hint: '页面上只显示掩码；没改就不会写盘',
  },
  {
    path: 'behavior.memory.window',
    label: '进 prompt 的条数',
    group: '模型 / 端口',
    kind: 'number',
    min: 1,
    max: 200,
    restart: true,
  },
  {
    path: 'behavior.memory.maxStoredMessages',
    label: '内存里留多少条',
    group: '模型 / 端口',
    kind: 'number',
    min: 50,
    max: 5000,
    restart: true,
    hint: '只影响重启后恢复多少、以及控制台能看到多少；更早的看归档',
  },
  { path: 'console.port', label: '控制台端口', group: '模型 / 端口', kind: 'number', min: 1024, max: 65535, restart: true },
];

const SPEC_BY_PATH = new Map(SETTINGS.map((s) => [s.path, s]));

export type SettingView = SettingSpec & { value: unknown; masked?: boolean };

function readPath(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]), obj);
}

function writePath(obj: unknown, path: string, value: unknown): void {
  const keys = path.split('.');
  const last = keys.pop()!;
  const target = keys.reduce<Record<string, unknown>>((o, k) => o[k] as Record<string, unknown>, obj as Record<string, unknown>);
  target[last] = value;
}

/** `sk-de153c…b3f4`：够认出是哪把 key，又不会把整串抄到浏览器历史/截图里 */
function mask(s: string): string {
  if (!s) return '';
  if (s.length <= 12) return `${s.slice(0, 2)}…${s.slice(-2)}`;
  return `${s.slice(0, 7)}…${s.slice(-4)}`;
}

export function view(cfg: Config): SettingView[] {
  return SETTINGS.map((spec) => {
    const raw = readPath(cfg, spec.path);
    if (spec.kind === 'secret') {
      return { ...spec, value: mask(String(raw ?? '')), masked: true };
    }
    return { ...spec, value: raw ?? null };
  });
}

export function configPath(): string {
  return CONFIG_PATH;
}

export type ApplyResult = { ok: true; path: string; value: unknown; restart: boolean } | { ok: false; error: string };

function asList(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw.map((x) => String(x)) : String(raw ?? '').split(/[\n,，]/);
  return items.map((s) => s.trim()).filter(Boolean);
}

function asNumber(spec: SettingSpec, raw: unknown): number {
  const n = Number(typeof raw === 'string' ? raw.trim() : raw);
  if (!Number.isFinite(n)) throw new Error('要一个数字');
  if (spec.min !== undefined && n < spec.min) throw new Error(`不能小于 ${spec.min}`);
  if (spec.max !== undefined && n > spec.max) throw new Error(`不能大于 ${spec.max}`);
  return n;
}

/**
 * 只把这一项写进 config.json，**不**用 saveConfig(cfg)。
 *
 * 为什么：控制台手里的 cfg 是 `deepMerge(DEFAULTS, 文件)` 又被 `.env` 覆盖过的
 * 合并结果（src/infra/config.ts:599-648）。把整个对象写回去，等于替用户
 * 补齐所有默认值、把 .env 里的 LLM_MODEL 烘进文件、还打乱他手写的键序 ——
 * 第一次实现就踩了这个坑，把 `model: deepseek-flash` 写成了 .env 的 `deepseek-chat`。
 * 现在改一项就只动这一项：读原文、改一个点、写回，其余字节保持原样。
 */
/**
 * 保持用户自己的排版：JSON.stringify 会把 `["a", "b"]` 撑成多行，
 * 改一个开关就让整份文件看起来被重写过。这里把「元素都是简单值、且一行放得下」
 * 的数组压回一行 —— 对当前 config.json 实测能逐字节还原他手写的样子。
 */
function compactArrays(json: string): string {
  return json.replace(/\[\n\s+([^[\]{}]+?)\n\s+\]/g, (whole, body: string) => {
    const one = `[${body
      .split(/,\n\s+/)
      .map((s) => s.trim())
      .join(', ')}]`;
    return one.length <= 76 ? one : whole;
  });
}

function persist(path: string, value: unknown): void {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`config.json 读不懂（${(e as Error).message}），先修好它再改设置`);
  }
  writePath(raw, path, value);
  fs.writeFileSync(CONFIG_PATH, `${compactArrays(JSON.stringify(raw, null, 2))}\n`, 'utf8');
}

export function apply(cfg: Config, path: string, raw: unknown): ApplyResult {
  const spec = SPEC_BY_PATH.get(String(path));
  if (!spec) return { ok: false, error: `没有这一项：${path}` };

  let value: unknown;
  try {
    switch (spec.kind) {
      case 'bool':
        if (typeof raw !== 'boolean') throw new Error('要 true 或 false');
        value = raw;
        break;
      case 'number':
        value = asNumber(spec, raw);
        break;
      case 'range': {
        const arr = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,\s-]+/).filter(Boolean);
        if (arr.length !== 2) throw new Error('要两个数（下限、上限）');
        const a = asNumber(spec, arr[0]);
        const b = asNumber(spec, arr[1]);
        if (a > b) throw new Error('下限不能大于上限');
        value = [a, b];
        break;
      }
      case 'time': {
        const s = String(raw ?? '').trim();
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw new Error('要 24 小时制的 HH:MM');
        value = s;
        break;
      }
      case 'list': {
        const list = asList(raw);
        if (!list.length) throw new Error('不能是空的');
        value = list;
        break;
      }
      case 'text': {
        const s = String(raw ?? '').trim();
        if (s.length > 2000) throw new Error('太长了');
        value = s;
        break;
      }
      case 'secret': {
        const s = String(raw ?? '').trim();
        // 页面上显示的是掩码：原样提交回来 = 用户没动它，别把掩码写进配置
        if (!s || s.includes('…')) throw new Error('没改动就不写盘；要换 key 请贴完整的一串');
        value = s;
        break;
      }
    }
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }

  try {
    persist(spec.path, value);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  // 文件写成功了再改内存里的那一份：runtime 现读 cfg，所以立刻生效
  writePath(cfg, spec.path, value);
  return { ok: true, path: spec.path, value: spec.kind === 'secret' ? mask(String(value)) : value, restart: !!spec.restart };
}
