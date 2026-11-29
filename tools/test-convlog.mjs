/**
 * 会话持久化断言（AppendLog + Conversations）。
 *
 * 六条，覆盖"改了持久化之后不会悄悄丢消息"这件事：
 *   1. 追加 → 读回，消息和元信息一条不差
 *   2. 整理（compact）后行数收敛，窗口仍是最后 N 条
 *   3. 半行（断电写了半截）被跳过，不连累整个文件
 *   4. 只有旧版 .json 时能读，并顺手转成 .jsonl
 *   5. Conversations 层面的写放大：100 条消息之后文件行数仍被压在上限附近
 *   6. /reset 之后读回是空的
 */

import fs from 'node:fs';
import path from 'node:path';
import { AppendLog } from '../src/infra/append-log.ts';
import { Conversations } from '../src/core/conversation.ts';

let failed = 0;
function ok(name, cond, extra = '') {
  if (cond) console.log(`✓ ${name}`);
  else {
    failed++;
    console.error(`✗ ${name}${extra ? '：' + extra : ''}`);
  }
}

const dir = path.join('.tmp', `test-convlog-${Date.now()}`);
fs.mkdirSync(dir, { recursive: true });

const msg = (i, role = 'them') => ({ role, name: '小李', text: `第${i}条`, ts: 1_700_000_000_000 + i, userId: 30001 });
const lines = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').length;

try {
  // ── 1. 追加 → 读回 ──
  {
    const log = new AppendLog({ dir });
    log.append('p_1', { t: 'meta', v: { kind: 'private', id: '1', name: '小李', turns: 2, lastActive: 5, lastSpoke: 4, unanswered: 0 } });
    log.append('p_1', { t: 'msg', v: msg(1) });
    log.append('p_1', { t: 'msg', v: msg(2, 'me') });
    const got = log.load('p_1');
    ok('1 追加→读回：消息条数', got?.messages.length === 2, JSON.stringify(got?.messages.length));
    ok('1 追加→读回：元信息', got?.name === '小李' && got?.turns === 2 && got?.lastSpoke === 4, JSON.stringify(got && { n: got.name, t: got.turns }));
  }

  // ── 2. 整理后行数收敛，窗口是最后 N 条 ──
  {
    const log = new AppendLog({ dir });
    const many = Array.from({ length: 30 }, (_, i) => msg(i));
    log.compact('p_2', { kind: 'group', id: '2', name: '群', turns: 30, lastActive: 30, lastSpoke: 0, unanswered: 1, messages: many });
    const file = path.join(dir, 'p_2.jsonl');
    ok('2 整理后行数 = 1 meta + N 消息', lines(file) === 31, String(lines(file)));
    const got = log.load('p_2');
    ok('2 整理后顺序不乱', got?.messages[29]?.text === '第29条', got?.messages[29]?.text);
    ok('2 整理后元信息还在', got?.kind === 'group' && got?.unanswered === 1);
  }

  // ── 3. 半行被跳过 ──
  {
    const file = path.join(dir, 'p_3.jsonl');
    fs.writeFileSync(file, JSON.stringify({ t: 'msg', v: msg(1) }) + '\n{"t":"msg","v":{"text":"半');
    const got = new AppendLog({ dir }).load('p_3');
    ok('3 半行被跳过', got?.messages.length === 1 && got.messages[0].text === '第1条', JSON.stringify(got?.messages.length));
  }

  // ── 4. 旧版 .json 懒迁移 ──
  {
    const legacy = path.join(dir, 'p_4.json');
    fs.writeFileSync(
      legacy,
      JSON.stringify({ key: 'p:4', kind: 'private', id: '4', name: '老李', messages: [msg(1), msg(2)], turns: 2, lastActive: 2, lastSpoke: 0, unanswered: 0 }),
    );
    const got = new AppendLog({ dir }).load('p_4');
    ok('4 旧 .json 能读出来', got?.messages.length === 2 && got?.name === '老李');
    ok('4 顺手生成了 .jsonl', fs.existsSync(path.join(dir, 'p_4.jsonl')));
    ok('4 旧文件没被删', fs.existsSync(legacy));
  }

  // ── 5. Conversations：写放大被压住 ──
  {
    const dir5 = path.join(dir, 'conv');
    fs.mkdirSync(dir5, { recursive: true });
    const log = new AppendLog({ dir: dir5 });
    const convs = new Conversations({ log, maxStored: 10, windowSize: 3 });
    convs.get('p:5', 'private', '5', '小李');
    for (let i = 0; i < 100; i++) convs.record('p:5', msg(i));
    const file = path.join(dir5, 'p_5.jsonl');
    const n = lines(file);
    ok('5 100 条消息后文件行数被收住', n <= 22, `实际 ${n} 行（上限 1+10，允许一次整理前的余量）`);
    const win = convs.window('p:5');
    ok('5 窗口是最后 3 条', win.length === 3 && win[2].text === '第99条', JSON.stringify(win.map((m) => m.text)));
    // 重新开一个实例模拟重启
    const again = new Conversations({ log: new AppendLog({ dir: dir5 }), maxStored: 10, windowSize: 3 });
    const back = again.get('p:5', 'private', '5', '小李');
    ok('5 重启后历史还在', back.messages.length === 10 && back.messages[9].text === '第99条', String(back.messages.length));
  }

  // ── 6. reset 之后是空的 ──
  {
    const dir6 = path.join(dir, 'conv6');
    fs.mkdirSync(dir6, { recursive: true });
    const convs = new Conversations({ log: new AppendLog({ dir: dir6 }), maxStored: 10 });
    convs.get('p:6', 'private', '6', '小李');
    convs.record('p:6', msg(1));
    convs.clear('p:6');
    const again = new Conversations({ log: new AppendLog({ dir: dir6 }), maxStored: 10 });
    ok('6 /reset 后读回为空', again.get('p:6', 'private', '6', '小李').messages.length === 0);
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

if (failed) {
  console.error(`\n${failed} 条未通过`);
  process.exit(1);
}
console.log('\n全部通过：追加不丢、整理收敛、半行不炸、旧文件能读、写放大被压住');
