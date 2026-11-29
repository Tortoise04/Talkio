/**
 * 从可能夹着说明文字/代码块的模型输出里抠出 JSON。
 *
 * 抠不出就返回 null，绝不抛 —— 记忆抽取失败应该"这一轮没记住"，
 * 而不是把整轮对话搞挂。
 */
export function extractJson<T>(text: string): T | null {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}
