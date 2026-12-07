#!/usr/bin/env node
/**
 * 「同一条消息只处理一次」的四条断言。
 *
 * 这里测的是 SeenLog 本身：它是 runtime 入口那道闸的唯一依据，
 * 闸要是按正文去重，"同一个人连着说两句一模一样的话"就会被吃掉。
 */

import { SeenLog } from '../src/core/dedupe.ts';

let failed = 0;
const check = (label, ok) => {
  console.log(`${ok ? '✓' : '✗'} ${label}`);
  if (!ok) failed++;
};

// 时间可以随时拨，验 TTL 不用等十分钟
let NOW = 1_000_000;
const clock = () => NOW;

{
  const log = new SeenLog(clock);
  check('1 第一次见到不算重复', log.seen('u1:100') === false);
  check('2 同一个 id 再来一次算重复', log.seen('u1:100') === true);
  check('3 同一个人换一条消息不算重复', log.seen('u1:101') === false);
  check('4 不同人同样的 id 互不影响', log.seen('u2:100') === false);
}

{
  const log = new SeenLog(clock);
  log.seen('u1:200');
  NOW += 10 * 60 * 1000; // 正好到 TTL
  check('5 过 TTL 之后同 id 重新放行', log.seen('u1:200') === false);
}

{
  const log = new SeenLog(clock, { cap: 4 });
  for (let i = 0; i < 6; i++) log.seen(`u1:${i}`);
  check('6 超过上限后只留 cap 条', log.size === 4);
  check('7 最老的被忘掉（所以会重新放行）', log.seen('u1:0') === false);
  check('8 最新的还记得', log.seen('u1:5') === true);
}

{
  // 正文不参与去重：两次不同的 message_id 就是两条消息
  const log = new SeenLog(clock);
  const a = log.seen('u1:300');
  const b = log.seen('u1:301');
  check('9 同一句话发两次（id 不同）两条都收', a === false && b === false);
}

console.log(failed ? `\n${failed} 项未通过` : '\n全部通过：重投递只处理一次，正文不参与去重');
process.exit(failed ? 1 : 0);
