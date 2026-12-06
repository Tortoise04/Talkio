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
import { buildMessages } from '../src/core/prompt/build.ts';
import { historyBefore } from '../src/core/prompt/history.ts';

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

const msg = (i, role = 'them') => ({ role, name: '小李', text: `第${i}条`, ts: 1_700_000_000_000 + i, externalId: '30001' });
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
  // ── 7. 「同一句进两次」的根：history 必须按批次起点过滤掉本批 ──
  {
    const dir7 = path.join(dir, 'conv7');
    fs.mkdirSync(dir7, { recursive: true });
    const convs = new Conversations({ log: new AppendLog({ dir: dir7 }), maxStored: 20, windowSize: 30 });
    convs.get('p:7', 'private', '7', '小李');
    convs.record('p:7', msg(1));
    convs.record('p:7', msg(2));

    const incoming = { role: 'them', name: '小李', text: '出来玩', ts: 1_700_000_000_100, externalId: '30001' };
    convs.record('p:7', incoming); // #accept 同步记录：崩在合批窗口里也不丢
    // #process 同序：取窗口后切掉本批
    const history = historyBefore(convs.window('p:7'), [incoming]);

    ok('7 过滤后 history 里没有本轮那句', !history.some((m) => m.text === '出来玩'), JSON.stringify(history.map((m) => m.text)));
    ok('7 记完之后窗口里才有它', convs.window('p:7').some((m) => m.text === '出来玩'));

    const input = {
      persona: '名字：阿七',
      selfName: '阿七',
      now: new Date('2026-11-29T20:00:00+08:00'),
      isNight: false,
      chat: { key: 'p:7', kind: 'private', id: '7', name: '小李' },
      trigger: { name: '小李', text: '出来玩', atMe: false, mentionedName: false, answeredMe: false, burst: 1 },
    };
    const userOf = (h) =>
      buildMessages({ ...input, history: h })
        .filter((m) => m.role === 'user')
        .map((m) => (typeof m.content === 'string' ? m.content : ''))
        .join('\n');
    const countOf = (s) => s.split('出来玩').length - 1;

    ok('7 用过滤后的 history，prompt 里只出现一次', countOf(userOf(history)) === 1, `实际 ${countOf(userOf(history))} 次`);
    // 反证：把含本句的窗口传进去就会重复 —— 说明上一条断言真的抓得住
    ok('7 反证：含本句的窗口会重复两次', countOf(userOf(convs.window('p:7'))) === 2, `实际 ${countOf(userOf(convs.window('p:7')))} 次`);
  }
  // ── 8. 同毫秒不误伤：本批是窗口末尾连续的一段，整段切 ──
  {
    const dir8 = path.join(dir, 'conv8');
    fs.mkdirSync(dir8, { recursive: true });
    const convs = new Conversations({ log: new AppendLog({ dir: dir8 }), maxStored: 20, windowSize: 30 });
    convs.get('g:8', 'group', '8', '老群');
    const sameMs = 1_700_000_000_000;
    const img1 = { role: 'them', name: '甲', text: '[图片]', ts: sameMs, externalId: '11' };
    const img2 = { role: 'them', name: '甲', text: '[图片]', ts: sameMs, externalId: '11' };
    convs.record('g:8', img1);
    convs.record('g:8', img2);
    const h = historyBefore(convs.window('g:8'), [img2]);
    ok('8 同毫秒：更早那条没被误伤', h.length === 1 && h[0].text === '[图片]', JSON.stringify(h.map((m) => m.ts)));

    convs.record('g:8', { role: 'them', name: '乙', text: '打', ts: sameMs + 5, externalId: '12' });
    convs.record('g:8', { role: 'them', name: '丙', text: '来', ts: sameMs + 9, externalId: '13' });
    const batch = [
      { ts: sameMs + 5, externalId: '12', text: '打' },
      { ts: sameMs + 9, externalId: '13', text: '来' },
    ];
    const h2 = historyBefore(convs.window('g:8'), batch);
    ok('8 多条一批：整段切掉，只留更早的', h2.length === 2 && h2.every((m) => m.text === '[图片]'), JSON.stringify(h2.map((m) => m.text)));
    ok('8 批后追加的消息也切掉', !h2.some((m) => m.text === '打' || m.text === '来'));
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

if (failed) {
  console.error(`\n${failed} 条未通过`);
  process.exit(1);
}
console.log('\n全部通过：追加不丢、整理收敛、半行不炸、旧文件能读、写放大被压住');
