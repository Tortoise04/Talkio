/**
 * 绑定审计：`data/tenants/<id>/bind_log.jsonl`，只增不改。
 *
 * 为什么要留：绑定会搬记忆、会改主人身份，都是不可逆的。
 * 事后发现"绑错了人"时，至少能回答"谁在什么时候把哪些身份并到了谁"。
 */

import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BindLogEntry } from '../core/runtime.ts';

export function appendBindLog(dir: string, entry: BindLogEntry): void {
  try {
    appendFileSync(join(dir, 'bind_log.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // 审计失败不该拖垮绑定本身
  }
}
