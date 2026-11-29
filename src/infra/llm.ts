/**
 * 模型调用（infra 层，core 通过 `LlmPort` 用它）。
 *
 * 从 Dyu `src/agent/llm.ts` 搬来的**只有文本调用**：chat / stripThink / extractJson。
 * 看图（visionChat / loadImage / sniffImage）和语音留给 M4c —— 它们要 sharp，
 * 现在搬进来只会让这一批的验证面变大。
 *
 * 两条从旧项目带过来的教训，别改：
 *   1. `reasoning_content` 绝不当作回复。旧项目干过这事，整段英文推理泄漏到群里
 *   2. `finish_reason=length` 是"预算不够"而不是"不想说话"。半截话不能当成功，
 *      要么加预算重试，要么让上层知道
 */

import type { LlmMessage } from '../core/prompt/types.ts';
import type { Config } from './config.ts';
import { log } from './log.ts';

export type LlmResult = {
  text: string;
  ms: number;
  usage?: Record<string, number>;
  /** 正文被 finish_reason=length 截断（可能非空） */
  truncated?: boolean;
};

export class LlmError extends Error {
  /** 正文被 max_tokens 截断（思考把预算吃光了）—— 这种要加预算重试，原样重试没用 */
  truncated = false;
}

type Endpoint = { baseUrl: string; apiKey: string; model: string };

function endpointOf(cfg: Config): Endpoint {
  return { baseUrl: cfg.llm.baseUrl, apiKey: cfg.llm.apiKey, model: cfg.llm.model };
}

/** 推理模型的思考块，别当正文 */
export function stripThink(text: string): string {
  return text
    .replace(/<think[\s>][\s\S]*?<\/think>/gi, '')
    .replace(/^\s*<\/think>/i, '')
    .replace(/<\/think>/gi, '')
    .trim();
}

/** JSON 抠取只有一份实现，在 core/json.ts（这里转出去，调用方不用记两个路径） */
export { extractJson } from '../core/json.ts';

async function postChat(
  cfg: Config,
  ep: Endpoint,
  messages: LlmMessage[],
  opts: { temperature?: number; maxTokens?: number } = {},
): Promise<LlmResult> {
  const started = Date.now();
  const url = `${ep.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const body: Record<string, unknown> = {
    model: ep.model,
    messages,
    temperature: opts.temperature ?? cfg.llm.temperature,
    top_p: cfg.llm.topP,
    max_tokens: opts.maxTokens ?? cfg.llm.maxTokens,
    stream: false,
    presence_penalty: 0.25,
    frequency_penalty: 0.35,
    ...cfg.llm.extraBody,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(ep.apiKey ? { authorization: `Bearer ${ep.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const raw = await res.text();
    if (!res.ok) throw new LlmError(`HTTP ${res.status}: ${raw.slice(0, 300)}`);

    const json = JSON.parse(raw) as {
      choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
      usage?: Record<string, number>;
    };
    const choice = json.choices?.[0];
    const text = stripThink(choice?.message?.content ?? '');
    const truncated = choice?.finish_reason === 'length';
    if (!text) {
      if (truncated) {
        const err = new LlmError(
          `思考把 max_tokens 吃光了（${json.usage?.completion_tokens ?? '?'} token）`,
        );
        err.truncated = true;
        throw err;
      }
      throw new LlmError('模型返回空内容（仅有思考过程，无正文）');
    }
    return { text, ms: Date.now() - started, usage: json.usage, truncated };
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw new LlmError('请求超时（60s）');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 带一次重试的调用。失败抛错，由上层决定这一轮怎么办 */
export async function chat(
  cfg: Config,
  messages: LlmMessage[],
  opts: { temperature?: number; maxTokens?: number; retryOnTruncate?: boolean } = {},
): Promise<LlmResult> {
  const ep = endpointOf(cfg);
  const base = opts.maxTokens ?? cfg.llm.maxTokens;
  const bigger = Math.min(Math.max(base * 2, base + 400), 2000);

  let res: LlmResult;
  try {
    res = await postChat(cfg, ep, messages, opts);
  } catch (err) {
    const trunc = err instanceof LlmError && err.truncated;
    log.warn(
      trunc
        ? `模型调用失败，重试一次（预算 ${base} → ${bigger}）：${(err as Error).message}`
        : `模型调用失败，重试一次：${(err as Error).message}`,
    );
    await new Promise((r) => setTimeout(r, 1200));
    return await postChat(cfg, ep, messages, trunc ? { ...opts, maxTokens: bigger } : opts);
  }

  if (res.truncated && opts.retryOnTruncate) {
    log.warn(`输出被截断（${res.text.length} 字），加预算重试（${base} → ${bigger}）`);
    await new Promise((r) => setTimeout(r, 1200));
    try {
      return await postChat(cfg, ep, messages, { ...opts, maxTokens: bigger });
    } catch (err) {
      log.warn(`截断重试失败，改用原输出：${(err as Error).message}`);
      return res;
    }
  }
  return res;
}
