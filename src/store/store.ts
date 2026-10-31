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
};

export type RuntimeState = {
  paused: boolean;
  muted: Record<string, boolean>;
  notes: string;
};

const MEM_DIR = path.join(DATA_DIR, 'memory');
const STATE_PATH = path.join(DATA_DIR, 'state.json');

function safeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export class Store {
  chats = new Map<string, Chat>();
  state: RuntimeState = { paused: false, muted: {}, notes: '' };
  #timers = new Map<string, NodeJS.Timeout>();
  #maxStored: number;

  constructor(maxStored = 400) {
    this.#maxStored = maxStored;
    fs.mkdirSync(MEM_DIR, { recursive: true });
    this.#loadState();
    this.#loadChats();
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

  get(key: string, kind: ChatKind, id: string, name: string): Chat {
    let chat = this.chats.get(key);
    if (!chat) {
      chat = { key, kind, id, name, facts: [], messages: [], turns: 0, lastActive: 0, lastSpoke: 0 };
      this.chats.set(key, chat);
    }
    if (name && chat.name !== name) chat.name = name;
    return chat;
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
