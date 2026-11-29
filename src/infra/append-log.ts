/**
 * 会话缓冲的落盘实现：追加一行，偶尔整理。
 *
 * 一个会话一个文件 `<dir>/<safeKey>.jsonl`，每行是一段 JSON：
 *   {"t":"msg","v":{role,name,text,ts,userId}}     一条消息
 *   {"t":"meta","v":{kind,id,name,turns,lastActive,lastSpoke,unanswered}}
 *
 * 为什么不是整份 json：整份写回是"新增 176 字节、重写 70 KB"（400 条会话实测）。
 * 追加只有 176 字节，写放大从 400 倍降到 1 倍，顺带让同步软件只搬增量。
 *
 * 兼容旧数据：`<dir>/<safeKey>.json` 还在、`.jsonl` 还没有时，读的时候顺手转成
 * jsonl（旧文件不删，留着当备份）。这样不跑迁移脚本也不会丢会话。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ConversationLog, ConvLine, ConvLoaded } from '../core/ports.ts';

export type AppendLogOptions = {
  dir: string;
  /** 整理后回调（日志用） */
  onCompact?: (safeKey: string, messages: number) => void;
};

/** `.jsonl` 的扩展名。旧版是 `.json` */
const EXT = '.jsonl';
const LEGACY_EXT = '.json';

function empty(kind: string, id: string, name: string): ConvLoaded {
  return {
    kind,
    id,
    name,
    turns: 0,
    lastActive: 0,
    lastSpoke: 0,
    unanswered: 0,
    messages: [],
  };
}

/** 一行一行解析，坏的（多半是断电时写了半行）跳过，不连累整个文件 */
function parseLines(text: string): ConvLine[] {
  const out: ConvLine[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as ConvLine;
      if (obj && (obj.t === 'msg' || obj.t === 'meta') && obj.v) out.push(obj);
    } catch {
      // 半行 / 手改坏的：丢掉
    }
  }
  return out;
}

export class AppendLog implements ConversationLog {
  #dir: string;
  #onCompact?: (safeKey: string, messages: number) => void;

  constructor(opts: AppendLogOptions) {
    this.#dir = opts.dir;
    this.#onCompact = opts.onCompact;
  }

  #file(safeKey: string): string {
    return path.join(this.#dir, safeKey + EXT);
  }

  #legacyFile(safeKey: string): string {
    return path.join(this.#dir, safeKey + LEGACY_EXT);
  }

  load(safeKey: string): ConvLoaded | null {
    const file = this.#file(safeKey);
    if (fs.existsSync(file)) return this.#readLines(file);

    // 旧版整份 json：读出来顺手转成 jsonl（旧文件留着）
    const legacy = this.#legacyFile(safeKey);
    if (fs.existsSync(legacy)) {
      try {
        const obj = JSON.parse(fs.readFileSync(legacy, 'utf8')) as Partial<ConvLoaded>;
        const conv: ConvLoaded = {
          ...empty(String(obj.kind ?? ''), String(obj.id ?? ''), String(obj.name ?? '')),
          ...obj,
          messages: Array.isArray(obj.messages) ? obj.messages : [],
        } as ConvLoaded;
        this.compact(safeKey, conv);
        return conv;
      } catch {
        return null;
      }
    }
    return null;
  }

  #readLines(file: string): ConvLoaded {
    const lines = parseLines(fs.readFileSync(file, 'utf8'));
    let conv = empty('', '', '');
    const messages: ConvLoaded['messages'] = [];
    for (const line of lines) {
      if (line.t === 'msg') messages.push(line.v);
      else conv = { ...conv, ...line.v };
    }
    return { ...conv, messages };
  }

  append(safeKey: string, line: ConvLine): void {
    fs.mkdirSync(this.#dir, { recursive: true });
    fs.appendFileSync(this.#file(safeKey), JSON.stringify(line) + '\n');
  }

  compact(safeKey: string, conv: ConvLoaded): void {
    fs.mkdirSync(this.#dir, { recursive: true });
    const file = this.#file(safeKey);
    const tmp = file + '.tmp';
    const meta: ConvLine = {
      t: 'meta',
      v: {
        kind: conv.kind,
        id: conv.id,
        name: conv.name,
        turns: conv.turns,
        lastActive: conv.lastActive,
        lastSpoke: conv.lastSpoke,
        unanswered: conv.unanswered,
      },
    };
    const body = conv.messages.map((m) => JSON.stringify({ t: 'msg', v: m } satisfies ConvLine));
    fs.writeFileSync(tmp, [JSON.stringify(meta), ...body].join('\n') + '\n');
    fs.renameSync(tmp, file); // 原子替换：断电最多留下 .tmp
    this.#onCompact?.(safeKey, conv.messages.length);
  }

  names(): string[] {
    if (!fs.existsSync(this.#dir)) return [];
    const out = new Set<string>();
    for (const f of fs.readdirSync(this.#dir)) {
      if (f.endsWith(EXT)) out.add(f.slice(0, -EXT.length));
      else if (f.endsWith(LEGACY_EXT)) out.add(f.slice(0, -LEGACY_EXT.length));
    }
    return [...out];
  }
}
