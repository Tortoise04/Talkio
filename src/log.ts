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
