/**
 * 把「明天 8 点」「半小时后」这类说法解析成时间戳。
 *
 * 整份搬自 Dyu `src/agent/when.ts`，一个字没改 —— 这类解析错得隐蔽
 * （跨月、跨年、「今天的点已经过了」），信任原实现，不要顺手"改进"。
 */

const CN_NUM: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12,
};

function cn2num(s: string): number | null {
  if (/^\d+$/.test(s)) return Number(s);
  return s in CN_NUM ? CN_NUM[s]! : null;
}

function atTime(base: Date, hour: number, minute = 0): Date {
  const d = new Date(base);
  d.setSeconds(0, 0);
  d.setHours(hour, minute, 0, 0);
  return d;
}

/** 2026-10-27 08:00 这种绝对时间 */
const ABS = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[\sT]+(\d{1,2})[:：](\d{2})/;

/** 明天 / 后天 8点 / 8点半 / 晚上九点 / 20:30 */
const REL_DAY = /(今天|明天|后天|大后天)?\s*(上午|下午|中午|晚上|凌晨|早上)?\s*([0-9]{1,2}|[一二两三四五六七八九十]{1,2})\s*[点時时:：]\s*([0-9]{1,2}|[一二三四五六七八九十]{1,2})?\s*分?/;

const IN_MIN = /(\d+)\s*分钟?\s*(?:后|之后|以后)/;
const IN_HOUR = /(\d+)\s*个?\s*小时\s*(?:后|之后|以后)/;
const IN_HALF = /半\s*个?\s*小时\s*(?:后|之后|以后)/;

export type ParsedWhen = { at: number; consumed: string };

/**
 * 从一句话里找时间。找到返回时间戳 + 被吃掉的那段原文（调用方把它从内容里删掉）。
 * 找不到返回 null —— 这时候别猜，直接问人家几点。
 */
export function parseWhen(text: string, now = new Date()): ParsedWhen | null {
  const abs = ABS.exec(text);
  if (abs) {
    const d = new Date(
      Number(abs[1]),
      Number(abs[2]) - 1,
      Number(abs[3]),
      Number(abs[4]),
      Number(abs[5]),
      0,
      0,
    );
    if (!Number.isNaN(d.getTime())) return { at: d.getTime(), consumed: abs[0] };
  }

  const min = IN_MIN.exec(text);
  if (min) return { at: now.getTime() + Number(min[1]) * 60_000, consumed: min[0] };

  if (IN_HALF.test(text)) {
    return { at: now.getTime() + 30 * 60_000, consumed: IN_HALF.exec(text)![0] };
  }

  const hour = IN_HOUR.exec(text);
  if (hour) return { at: now.getTime() + Number(hour[1]) * 3_600_000, consumed: hour[0] };

  const rel = REL_DAY.exec(text);
  if (rel) {
    const dayWord = rel[1] ?? '';
    const period = rel[2] ?? '';
    const h = cn2num(rel[3]!);
    const m = rel[4] ? (cn2num(rel[4]) ?? 0) : 0;
    if (h !== null && h <= 24) {
      let hour = h;
      if ((period === '下午' || period === '晚上' || period === '傍晚') && hour < 12) hour += 12;
      if (period === '中午' && hour < 11) hour += 12;
      let d = atTime(now, hour % 24, Math.min(m, 59));
      const shift = dayWord === '明天' ? 1 : dayWord === '后天' ? 2 : dayWord === '大后天' ? 3 : 0;
      if (shift) d = new Date(d.getTime() + shift * 86_400_000);
      else if (d.getTime() <= now.getTime()) d = new Date(d.getTime() + 86_400_000); // 今天的点已经过了 → 明天
      return { at: d.getTime(), consumed: rel[0] };
    }
  }

  return null;
}

export function humanWhen(ts: number, now = new Date()): string {
  const d = new Date(ts);
  const sameDay = d.toDateString() === now.toDateString();
  const hh = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (sameDay) return `今天 ${hh}`;
  const diff = Math.round((new Date(d.toDateString()).getTime() - new Date(now.toDateString()).getTime()) / 86_400_000);
  if (diff === 1) return `明天 ${hh}`;
  if (diff === 2) return `后天 ${hh}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}`;
}
