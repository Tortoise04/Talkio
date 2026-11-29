import fs from 'node:fs';

const COLORS: Record<string, string> = {
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  reset: '\x1b[0m',
};

const useColor = process.env.NO_COLOR === undefined;

function paint(color: string, text: string): string {
  return useColor ? `${COLORS[color] ?? ''}${text}${COLORS.reset}` : text;
}

function stamp(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/**
 * 崩溃取证：直接 `writeSync(2)`，**别用 console.log**。
 *
 * console 写的是管道，进程直接死的时候缓冲区还没刷出来 —— 日志里就会出现
 * "code=1 但一个字的栈都没有"。这里同步写，死之前一定落盘。
 */
export function crashLog(kind: string, err?: unknown, extra?: string): void {
  const head = `${stamp()} [崩溃取证] ${kind}${extra ? `｜${extra}` : ''}`;
  let detail = '';
  if (err instanceof Error) {
    detail = err.stack || `${err.name}: ${err.message}`;
  } else if (err !== undefined) {
    try {
      detail = typeof err === 'string' ? err : JSON.stringify(err);
    } catch {
      detail = String(err);
    }
  }
  try {
    fs.writeSync(2, detail ? `${head}\n${detail}\n` : `${head}\n`);
  } catch {
    // 连 stderr 都写不了就真没办法了
  }
}

export const log = {
  info: (msg: string, ...rest: unknown[]) =>
    console.log(paint('dim', stamp()), paint('cyan', '·'), msg, ...rest),
  ok: (msg: string) => console.log(paint('dim', stamp()), paint('green', '✓'), msg),
  warn: (msg: string) => console.log(paint('dim', stamp()), paint('yellow', '!'), msg),
  error: (msg: string, err?: unknown) =>
    console.error(paint('dim', stamp()), paint('red', '✗'), msg, err ?? ''),
  chat: (who: string, text: string) =>
    console.log(paint('dim', stamp()), paint('magenta', who), text),
  sent: (text: string) => console.log(paint('dim', stamp()), paint('green', '→'), text),
  think: (msg: string) => console.log(paint('dim', stamp()), paint('blue', '…'), paint('dim', msg)),
};
