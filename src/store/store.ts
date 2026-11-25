import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.ts';

export type ChatKind = 'private' | 'group';

export type StoredMessage = {
  role: 'me' | 'them' | 'other';
  name: string;
  text: string;
  ts: number;
  /** 群聊里用来区分不同说话人 */
  userId?: number;
};

/** 关系记忆：只记高频互动的人，按 userId 唯一 */
export type RelationFact = {
  userId: number;
  /** 群里当前显示的名字 */
  name: string;
  /** 对方希望被怎么称呼（没说过就留空） */
  alias?: string;
  /** 一句话关系：是谁、怎么认识的、聊什么 */
  note?: string;
  ts: number;
};

/** 承诺记忆：我自己明确答应过、还没确认做完的事 */
export type Commitment = {
  text: string;
  ts: number;
};

export type Chat = {
  key: string;
  kind: ChatKind;
  id: string;
  name: string;
  /** 长期记忆：关于这个人 / 这个群的稳定事实 */
  facts: string[];
  messages: StoredMessage[];
  turns: number;
  lastActive: number;
  /** 自己最后一次在该会话发言的时间，用于群聊冷却 */
  lastSpoke: number;
  /** 主动搭话后没人理，连着说了几条（对方一说话就清零） */
  unanswered?: number;
  /** 关系记忆：只装高频互动的那些人 */
  relations?: RelationFact[];
  /** 承诺记忆：我答应过、还没确认做到的事 */
  commitments?: Commitment[];
};

/**
 * 按人存的记忆：一个人一份文件，只记他跟鱼之间发生过什么。
 * 长期不互动（lastSpokeAt 超期且期间没写过新事实）就整份删掉。
 */
/** 一条关于某人的事实。kind 区分「跟鱼之间真发生过」和「群里的旧资料」；source 记双写时听谁说的 */
export type PersonFact = {
  text: string;
  ts: number;
  kind?: 'interaction' | 'background';
  source?: string;
};

export type PersonMemory = {
  uin: number;
  /** 最后一次见到的昵称 */
  name: string;
  facts: PersonFact[];
  /** 这个人最后一次在鱼面前说话的时间（没说过话就是 0） */
  lastSpokeAt: number;
  /** 最后一次往这份记忆里写事实的时间 */
  lastUpdated: number;
};

export type RuntimeState = {
  paused: boolean;
  muted: Record<string, boolean>;
  notes: string;
};

const MEM_DIR = path.join(DATA_DIR, 'memory');
const PEOPLE_DIR = path.join(MEM_DIR, 'people');
const STATE_PATH = path.join(DATA_DIR, 'state.json');

function safeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export class Store {
  chats = new Map<string, Chat>();
  /** 按人存的长期记忆，uin -> 记忆 */
  people = new Map<number, PersonMemory>();
  #personSavedAt = new Map<number, number>();
  state: RuntimeState = { paused: false, muted: {}, notes: '' };
  #timers = new Map<string, NodeJS.Timeout>();
  #maxStored: number;

  constructor(maxStored = 400) {
    this.#maxStored = maxStored;
    fs.mkdirSync(MEM_DIR, { recursive: true });
    fs.mkdirSync(PEOPLE_DIR, { recursive: true });
    this.#loadState();
    this.#loadChats();
    this.#loadPeople();
  }

  #loadState(): void {
    try {
      if (fs.existsSync(STATE_PATH)) {
        this.state = { paused: false, muted: {}, notes: '', ...JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) };
      }
    } catch {
      /* 坏文件就用默认值 */
    }
  }

  saveState(): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify(this.state, null, 2), 'utf8');
  }

  #loadChats(): void {
    for (const file of fs.readdirSync(MEM_DIR)) {
      if (!file.endsWith('.json')) continue;
      try {
        const chat = JSON.parse(fs.readFileSync(path.join(MEM_DIR, file), 'utf8')) as Chat;
        if (chat?.key) this.chats.set(chat.key, chat);
      } catch {
        /* 单个坏文件跳过 */
      }
    }
  }

  #loadPeople(): void {
    for (const file of fs.readdirSync(PEOPLE_DIR)) {
      if (!file.endsWith('.json')) continue;
      try {
        const p = JSON.parse(fs.readFileSync(path.join(PEOPLE_DIR, file), 'utf8')) as PersonMemory;
        if (Number.isFinite(p?.uin) && p.uin > 0) {
          this.people.set(p.uin, p);
          this.#personSavedAt.set(p.uin, p.lastSpokeAt || 0);
        }
      } catch {
        /* 单个坏文件跳过 */
      }
    }
  }

  #personPath(uin: number): string {
    return path.join(PEOPLE_DIR, `p_${uin}.json`);
  }

  #savePerson(p: PersonMemory): void {
    try {
      fs.writeFileSync(this.#personPath(p.uin), JSON.stringify(p, null, 2), 'utf8');
    } catch {
      /* 写盘失败不影响聊天 */
    }
  }

  /** 拿这个人的记忆，没有就建一份空的（不落盘，等真写进事实再存） */
  person(uin: number, name = ''): PersonMemory {
    const u = Number(uin);
    let p = this.people.get(u);
    if (!p) {
      p = { uin: u, name, facts: [], lastSpokeAt: 0, lastUpdated: 0 };
      this.people.set(u, p);
    }
    if (name && p.name !== name) p.name = name;
    return p;
  }

  /** 他刚说了句话：更新最后出现时间和昵称；每 10 分钟最多落一次盘，保住 30 天清理的判据 */
  touchPerson(uin: number, name = '', ts = Date.now()): void {
    if (!Number.isFinite(Number(uin)) || Number(uin) <= 0) return;
    const u = Number(uin);
    const p = this.person(u, name);
    p.lastSpokeAt = Math.max(p.lastSpokeAt, ts);
    if (name) p.name = name;
    const savedAt = this.#personSavedAt.get(u) ?? 0;
    if (ts - savedAt >= 10 * 60 * 1000) {
      this.#personSavedAt.set(u, ts);
      this.#savePerson(p);
    }
  }

  /** 往这个人的记忆里追加事实（去重、按时间淘汰最旧的），返回写入条数。字符串 = 互动事实 */
  addPersonFacts(uin: number, name: string, texts: (string | PersonFact)[], max = 12): number {
    const now = Date.now();
    const clean: PersonFact[] = [];
    for (const t of texts) {
      const f: PersonFact = typeof t === 'string' ? { text: t.trim(), ts: now, kind: 'interaction' } : { ...t, text: t.text.trim() };
      if (f.text) clean.push(f);
    }
    if (!clean.length) return 0;
    const p = this.person(Number(uin), name);
    const exists = new Set(p.facts.map((f) => f.text));
    let added = 0;
    for (const f of clean) {
      if (exists.has(f.text)) continue;
      // 近似重复（同一件事换种说法）也跳过：字二元组重合度 ≥ 0.55 视为重复
      if (p.facts.some((old) => bigramSim(old.text, f.text) >= 0.55)) continue;
      p.facts.push(f);
      exists.add(f.text);
      added++;
    }
    if (p.facts.length > max) p.facts = p.facts.slice(-max);
    if (added) {
      p.lastUpdated = now;
      this.#savePerson(p);
    }
    return added;
  }

  /** 这个人记过的事（完整卡片，给提示词分层用） */
  personFactCards(uin: number, max = 12): PersonFact[] {
    const p = this.people.get(Number(uin));
    if (!p) return [];
    return p.facts.slice(-max);
  }

  /** 这个人现在记住的事（给提示词用，按新旧取最后几条） */
  personFacts(uin: number, max = 12): string[] {
    const p = this.people.get(Number(uin));
    if (!p) return [];
    return p.facts.slice(-max).map((f) => f.text);
  }

  /** 清理长期不互动的人：太久没说话、且期间也没写过新事实，整份删掉 */
  prunePeople(retentionDays: number, now = Date.now()): number[] {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return [];
    const cutoff = now - retentionDays * 24 * 3600 * 1000;
    const removed: number[] = [];
    for (const [uin, p] of [...this.people]) {
      const alive = Math.max(p.lastSpokeAt, p.lastUpdated);
      if (alive >= cutoff) continue;
      removed.push(uin);
      this.people.delete(uin);
      try {
        fs.rmSync(this.#personPath(uin), { force: true });
      } catch {
        /* 删不掉就留着 */
      }
    }
    return removed;
  }

  get(key: string, kind: ChatKind, id: string, name: string): Chat {    let chat = this.chats.get(key);
    if (!chat) {
      chat = {
        key, kind, id, name, facts: [], relations: [], commitments: [],
        messages: [], turns: 0, lastActive: 0, lastSpoke: 0,
      };
      this.chats.set(key, chat);
    }
    if (name && chat.name !== name) chat.name = name;
    return chat;
  }

  /** 最近这些消息里，谁在说话（用来判断"高频互动的人"） */
  speakers(key: string, min = 5): { userId: number; name: string; count: number }[] {
    const chat = this.chats.get(key);
    if (!chat) return [];
    const map = new Map<number, { userId: number; name: string; count: number }>();
    for (const m of chat.messages) {
      if (m.role !== 'them' || !m.userId) continue;
      const e = map.get(m.userId) ?? { userId: m.userId, name: m.name, count: 0 };
      e.count += 1;
      if (m.name) e.name = m.name;
      map.set(m.userId, e);
    }
    return [...map.values()].filter((e) => e.count >= min).sort((a, b) => b.count - a.count);
  }

  /** 记一个人的关系（同一个人只留最新一条），最多 15 个 */
  upsertRelation(key: string, r: Omit<RelationFact, 'ts'>): void {
    const chat = this.chats.get(key);
    if (!chat) return;
    const list = (chat.relations ??= []);
    const prev = list.find((x) => x.userId === r.userId);
    const next: RelationFact = {
      userId: r.userId,
      name: r.name || prev?.name || String(r.userId),
      alias: (r.alias ?? prev?.alias ?? '').trim() || undefined,
      note: (r.note ?? prev?.note ?? '').trim() || undefined,
      ts: Date.now(),
    };
    const rest = list.filter((x) => x.userId !== r.userId);
    chat.relations = [...rest, next].sort((a, b) => a.ts - b.ts).slice(-15);
    this.scheduleSave(key);
  }

  /** 记一条承诺，同样的内容只留一条，最多 10 条 */
  addCommitment(key: string, text: string): void {
    const chat = this.chats.get(key);
    if (!chat) return;
    const t = text.trim();
    if (!t) return;
    const list = (chat.commitments ??= []).filter((c) => c.text !== t);
    list.push({ text: t, ts: Date.now() });
    chat.commitments = list.slice(-10);
    this.scheduleSave(key);
  }

  /** 往记忆里加一条事实（比如"这张表情包已经存好了"），下一句起模型就能看到 */
  addFact(key: string, fact: string): void {
    const chat = this.chats.get(key);
    if (!chat) return;
    const t = fact.trim();
    if (!t || chat.facts.includes(t)) return;
    chat.facts.push(t);
    if (chat.facts.length > 40) chat.facts.splice(0, chat.facts.length - 40);
    this.scheduleSave(key);
  }

  record(key: string, msg: StoredMessage): Chat {
    const chat = this.chats.get(key);
    if (!chat) throw new Error(`未知会话 ${key}`);
    chat.messages.push(msg);
    if (chat.messages.length > this.#maxStored) {
      chat.messages.splice(0, chat.messages.length - this.#maxStored);
    }
    chat.lastActive = msg.ts;
    this.scheduleSave(key);
    return chat;
  }

  recent(key: string, n: number): StoredMessage[] {
    const chat = this.chats.get(key);
    return chat ? chat.messages.slice(-n) : [];
  }

  scheduleSave(key: string, delay = 1500): void {
    const old = this.#timers.get(key);
    if (old) clearTimeout(old);
    this.#timers.set(
      key,
      setTimeout(() => {
        this.#timers.delete(key);
        this.save(key);
      }, delay),
    );
  }

  save(key: string): void {
    const chat = this.chats.get(key);
    if (!chat) return;
    try {
      fs.writeFileSync(path.join(MEM_DIR, `${safeKey(key)}.json`), JSON.stringify(chat), 'utf8');
    } catch (err) {
      console.error('写记忆失败', err);
    }
  }

  saveAll(): void {
    for (const key of this.chats.keys()) {
      const t = this.#timers.get(key);
      if (t) clearTimeout(t);
      this.#timers.delete(key);
      this.save(key);
    }
    this.saveState();
  }

  isMuted(key: string): boolean {
    return Boolean(this.state.muted[key]) || this.state.paused;
  }
}

/** 两段中文的相似度：字二元组 Jaccard，用来压掉「同一件事换种说法」 */
function bigramSim(a: string, b: string): number {
  const grams = (s: string): Set<string> => {
    const out = new Set<string>();
    const t = s.replace(/[\s，。！？、,.!?"'「」『』（）()：:；;…—-]/g, '');
    for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
    if (!out.size && t) out.add(t);
    return out;
  };
  const A = grams(a);
  const B = grams(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit++;
  return hit / (A.size + B.size - hit);
}
