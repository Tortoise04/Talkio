/**
 * 召回：这一轮到底该把哪几条记忆交给模型。
 *
 * 这张表就是"降噪"的全部 —— 不是把 40 条全塞进去，而是按**姿态**决定能捞几类：
 *
 *   role       profile  facts        promises      taboos
 *   at（被@）   当前相关≤8  命中当前原话≤3  待履行       全部
 *   replied    当前相关≤8  命中当前原话≤3  待履行       全部
 *   named      当前相关≤8  命中当前原话≤2  待履行       全部
 *   bystander  ≤4      **0**        **0**         全部
 *   proactive  ≤3(仅身份/关系) **0**  仅临近到点      全部
 *
 * 两行 0 是故意的：群里别人聊天、我主动开口，都不该搬出记忆 ——
 * "莫名其妙说自己记得什么"就是从这两处来的。
 *
 * 预算软 700 / 硬 1000 字符。超了先砍 facts，再砍 profile，最后硬截断。
 */

import type { MemoryStore } from './store.ts';
import type { Fact, PersonId, ProfileLine, RecallQuery, RecallResult, Scene } from './types.ts';

const DEFAULT_SOFT = 700;
const DEFAULT_HARD = 1000;

/** 一条事实算多少字符（含 "- " 与换行） */
function factChars(f: Fact): number {
  return f.text.length + 3;
}

function lineChars(l: ProfileLine): number {
  return l.text.length + 3;
}

/** 话题词和这条事实有没有关系。字面相交就算 —— 宁可少捞，不要全塞 */
function related(text: string, terms: string[]): boolean {
  if (!terms.length) return false;
  const t = text.replace(/[\s\p{P}]/gu, '');
  return terms.some((term) => t.includes(term));
}

function queryTerms(text: string): string[] {
  const compact = text.replace(/@[^\s]+/g, '').replace(/[^\p{L}\p{N}]/gu, '');
  if (compact.length < 2) return [];
  const stop = new Set(['我们', '你们', '自己', '现在', '今天', '什么', '怎么', '一下', '一个', '这个', '那个', '就是', '还是', '因为', '所以', '知道', '没有', '真的', '几个', '多少', '多久', '一天']);
  const terms: string[] = [];
  for (let i = 0; i < compact.length - 1; i++) {
    const term = compact.slice(i, i + 2);
    if (!stop.has(term) && !terms.includes(term)) terms.push(term);
  }
  return terms.slice(0, 16);
}

function byType(list: ProfileLine[], types: ProfileLine['type'][]): ProfileLine[] {
  return list.filter((l) => types.includes(l.type));
}

export type RecallOptions = {
  store: MemoryStore;
  personId: PersonId;
  query: RecallQuery;
  scene: Scene;
  /** 到点在即的承诺（由 PromiseBook 算好传进来，recall 不碰时间逻辑） */
  dueSoon?: Fact[];
  dueNow?: Fact[];
};

export function recall(opts: RecallOptions): RecallResult {
  const { store, personId, query, scene } = opts;
  const now = query.now;
  const role = query.role;
  const soft = query.budgetSoft ?? DEFAULT_SOFT;
  const hard = query.budgetHard ?? DEFAULT_HARD;

  const alive = store.alive(personId, now);
  const profileAll = store.profile(personId).lines;
  const currentTerms = queryTerms(query.text);
  const picked: RecallResult['picked'] = [];

  // ── taboo：任何姿态都带（安全相关，不占配额、不限条数）──
  const taboos = alive.filter((f) => f.type === 'taboo');
  for (const t of taboos) picked.push({ id: t.id, type: 'taboo', why: 'taboo 全带' });

  // ── profile：主动/旁观保留原限额；直接消息只带当前问题真正相关的行 ──
  let profile: ProfileLine[];
  if (role === 'proactive') profile = byType(profileAll, ['identity', 'relation']).slice(0, 3);
  else if (role === 'bystander') profile = profileAll.slice(0, 4);
  else if (/我是谁|你认识我|我是什么样|我的画像|你记得我|你对我.*印象/.test(query.text)) {
    profile = profileAll.slice(0, 8);
  } else if (/^@[^\s]+\s*$/.test(query.text.trim())) {
    profile = [];
  } else {
    profile = profileAll.filter((line) => related(line.text, currentTerms)).slice(0, 8);
  }
  if (profile.length) picked.push({ id: 'profile', type: 'identity', why: `profile ${profile.length} 行` });

  // ── facts：被叫到才捞，且必须和眼下话题有关 ──
  const factCap = role === 'at' ? 3 : role === 'replied' ? 3 : role === 'named' ? 2 : 0;
  let facts: Fact[] = [];
  if (factCap > 0) {
    facts = alive
      .filter((f) => f.type !== 'taboo' && f.type !== 'promise')
      .filter((f) => related(f.text, currentTerms))
      .sort((a, b) => rankFact(b) - rankFact(a))
      .slice(0, factCap);
    for (const f of facts) picked.push({ id: f.id, type: f.type, why: `命中当前原话 ${currentTerms.join('/')}` });
  }

  // ── promise：待履行的才带；主动开口只带临到点的 ──
  let promises: Fact[] = [];
  if (role === 'bystander') {
    promises = [];
  } else if (role === 'proactive') {
    promises = (opts.dueNow ?? []).slice(0, 1);
  } else {
    const open = alive.filter((f) => f.type === 'promise' && f.status === 'open');
    const nowDue = opts.dueNow ?? [];
    const soon = opts.dueSoon ?? [];
    // 正点的排最前（必须说），其余待履行按到点时间排
    promises = [...nowDue, ...soon, ...open].filter(
      (f, i, arr) => arr.findIndex((x) => x.id === f.id) === i,
    );
    // 和话题无关的到点承诺也要带 —— 答应了就得提
    promises = promises.slice(0, 4);
    for (const p of promises) picked.push({ id: p.id, type: 'promise', why: p.status === 'open' ? '待履行' : '临近到点' });
  }

  // ── 预算：先砍 facts 尾巴，再砍 profile 尾巴，最后硬截断 ──
  let chars = sum(profile, facts, promises, taboos);
  while (chars > soft && facts.length) {
    facts.pop();
    chars = sum(profile, facts, promises, taboos);
  }
  while (chars > soft && profile.length > 3) {
    profile.pop();
    chars = sum(profile, facts, promises, taboos);
  }
  while (chars > hard && promises.length > 1) {
    promises.pop();
    chars = sum(profile, facts, promises, taboos);
  }

  return { profile, facts, promises, taboos, chars, picked };
}

function rankFact(f: Fact): number {
  const conf = f.confidence === 'high' ? 3 : f.confidence === 'mid' ? 2 : 1;
  return conf * 1000 + Math.min(999, (f.ts / 1e10) | 0);
}

function sum(p: ProfileLine[], f: Fact[], pr: Fact[], t: Fact[]): number {
  return (
    p.reduce((n, l) => n + lineChars(l), 0) +
    f.reduce((n, x) => n + factChars(x), 0) +
    pr.reduce((n, x) => n + factChars(x), 0) +
    t.reduce((n, x) => n + factChars(x), 0)
  );
}

/**
 * 渲染成 prompt 段。
 *
 * 两条铁律：
 * 1. **段内为空就整段不输出**。空段带个标题，等于在提示模型"这儿有东西"，
 *    它就会照着标题编 —— 上一版「你记得X的事」就是这种诱导。
 * 2. **段名不许叙事**。写成「我记着的你」「你隐约知道的」，模型会照着标题
 *    回一句「我记着呢」—— 标题是第一人称，它就接着第一人称说。段名只描述
 *    材料是什么，不描述"我记得"这件事。
 */
export function renderMemory(r: RecallResult): string[] {
  const out: string[] = [];

  if (r.profile.length) {
    out.push('【他是谁】');
    for (const l of r.profile) out.push(`- ${l.text}`);
  }
  if (r.facts.length) {
    out.push('【另外记着的】');
    for (const f of r.facts) out.push(`- ${f.text}${f.evidence ? `（原话：${f.evidence}）` : ''}`);
  }
  if (r.promises.length) {
    out.push('【答应过的事】');
    for (const p of r.promises) {
      const when = p.dueAt ? `（${fmtDue(p.dueAt, r) }）` : '';
      out.push(`- ${p.text}${when}`);
    }
    out.push('说到了就自然带出来，没提到的不用硬提。');
  }
  if (r.taboos.length) {
    out.push('【别碰这些】');
    for (const t of r.taboos) out.push(`- ${t.text}`);
  }
  return out;
}

function fmtDue(dueAt: number, _r: RecallResult): string {
  const d = new Date(dueAt);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  return sameDay ? `今天 ${hh}:${mm} 之前` : `${d.getMonth() + 1}-${d.getDate()} ${hh}:${mm} 之前`;
}
