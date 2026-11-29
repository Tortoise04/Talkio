#!/usr/bin/env node
/**
 * 把 config.ts 里的 DEFAULTS 导出成 config.example.json（进 git，全占位）。
 *
 *   node tools/gen-config-example.mjs
 *
 * 用途：分发。别人拉走代码后 `cp config.example.json config.json` 再填自己的
 * API Key / 主人 QQ 号 / 群号，而不是拿到一份带着你私人数据的配置。
 * 改完 DEFAULTS 就重跑一次，别手改这个 json。
 */

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS, ROOT } from '../src/infra/config.ts';

const out = path.join(ROOT, 'config.example.json');
const copy = structuredClone(DEFAULTS);
// console.host 是 access 算出来的，不给人手写的机会，样例里就别放了
delete copy.console.host;

// 挡一层：真要有私货漏进 DEFAULTS，这里直接把跑出来的东西挡住
const mustBeEmpty = [
  ['behavior.owner', copy.behavior.owner],
  ['behavior.ownerName', copy.behavior.ownerName],
  ['llm.apiKey', copy.llm.apiKey],
  ['onebot.token', copy.onebot.token],
  ['console.token', copy.console.token],
];
for (const [field, value] of mustBeEmpty) {
  if (value) {
    console.error(`✗ ${field} 在 DEFAULTS 里不是空的，先从源码里清掉再生成样例`);
    process.exit(1);
  }
}

fs.writeFileSync(out, `${JSON.stringify(copy, null, 2)}\n`, 'utf8');
console.log(`✓ ${path.relative(ROOT, out)}（${Object.keys(copy).length} 个顶层字段）`);
