/**
 * 身份解析：某渠道上的一个 id → 内部稳定的人。
 *
 * 默认一对一：没人绑定时 personId = `qq:10001`。
 * 只有显式绑定（App 生成 token → 在 QQ 发 /绑定 xxxx）才会把多个渠道 id 并到一个人身上。
 *
 * **不做自动推断**：同设备、同 IP、自述身份都不作为合并依据 ——
 * 误合并两个人的记忆不可恢复，比不合并糟得多。
 */

import type { KeyValueStore } from './ports.ts';
import type { ChannelId, Identity, PersonId } from './types.ts';

const FILE = 'identities';

export function defaultPersonId(channel: ChannelId, externalId: string): PersonId {
  return `${channel}:${externalId}`;
}

function idx(channel: ChannelId, externalId: string): string {
  return `${channel}:${externalId}`;
}

/**
 * 把 `behavior.owner` 解析成 personId 集合。
 *
 * 写 `10001` 等于 `qq:10001`（默认渠道），也可以直接写 `qq:…` / `app:me`。
 * 关键在于：拥有者是**人**，不是账号。一旦他把 QQ 和 App 绑在一起，
 * 两个渠道解析出同一个 personId，权限跟着人走 —— 这就是「一个唯一值」的用处。
 */
export function resolveOwnerPersons(
  owner: string,
  resolver: { resolve(channel: ChannelId, externalId: string): PersonId },
  defaultChannel: ChannelId = 'qq',
): Set<PersonId> {
  const set = new Set<PersonId>();
  for (const raw of String(owner ?? '').split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    const i = entry.indexOf(':');
    const channel = (i > 0 ? entry.slice(0, i) : defaultChannel) as ChannelId;
    const externalId = i > 0 ? entry.slice(i + 1) : entry;
    set.add(resolver.resolve(channel, externalId));
  }
  return set;
}

type FileShape = { identities: Identity[] };

export class IdentityResolver {
  #kv: KeyValueStore;
  /** `channel:externalId` → personId */
  #index = new Map<string, PersonId>();
  #all: Identity[] = [];

  constructor(kv: KeyValueStore) {
    this.#kv = kv;
    this.#load();
  }

  #load(): void {
    const data = this.#kv.read<FileShape>(FILE);
    this.#all = data?.identities ?? [];
    this.#index.clear();
    for (const id of this.#all) this.#index.set(idx(id.channel, id.externalId), id.personId);
  }

  #save(): void {
    this.#kv.write<FileShape>(FILE, { identities: this.#all });
  }

  /** 解析成 personId。没绑定过就返回默认的一对一 id（不落盘）。 */
  resolve(channel: ChannelId, externalId: string): PersonId {
    return this.#index.get(idx(channel, externalId)) ?? defaultPersonId(channel, externalId);
  }

  /**
   * 把某渠道的 id 挂到 personId 上。
   * 返回它原先属于谁 —— 若和新的不同，说明这次绑定合并了两个人，
   * 上层要负责把旧 personId 名下的记忆搬到新的名下（M4）。
   */
  bind(args: {
    channel: ChannelId;
    externalId: string;
    personId: PersonId;
    displayName?: string;
  }): { previous: PersonId; personId: PersonId } {
    const previous = this.resolve(args.channel, args.externalId);
    const existing = this.#all.find(
      (i) => i.channel === args.channel && i.externalId === args.externalId,
    );
    if (existing) {
      existing.personId = args.personId;
      existing.boundAt = Date.now();
      existing.source = 'manual';
      if (args.displayName) existing.displayName = args.displayName;
    } else {
      this.#all.push({
        personId: args.personId,
        channel: args.channel,
        externalId: args.externalId,
        displayName: args.displayName,
        boundAt: Date.now(),
        source: 'manual',
      });
    }
    this.#index.set(idx(args.channel, args.externalId), args.personId);
    this.#save();
    return { previous, personId: args.personId };
  }

  /** 解绑：这条 identity 回到一对一（记忆留在原 personId 名下，不搬走） */
  /**
   * 把 from 名下**所有**渠道改挂到 to。
   *
   * 为什么不是只改当前那一条：一个人可能同时挂着 QQ 和微信，两条都指向 from。
   * 绑定只搬当前那条，另一条就成了"人还在、记忆被搬空"的孤儿 —— 那条路径真的丢数据。
   */
  repoint(from: PersonId, to: PersonId): Identity[] {
    if (from === to) return [];
    const moved: Identity[] = [];
    for (const i of this.#all) {
      if (i.personId !== from) continue;
      i.personId = to;
      i.boundAt = Date.now();
      this.#index.set(idx(i.channel, i.externalId), to);
      moved.push(i);
    }
    if (moved.length) this.#save();
    return moved;
  }

  unbind(channel: ChannelId, externalId: string): PersonId {
    this.#all = this.#all.filter((i) => !(i.channel === channel && i.externalId === externalId));
    this.#index.delete(idx(channel, externalId));
    this.#save();
    return defaultPersonId(channel, externalId);
  }

  /** 这个人在这套系统里挂了哪些渠道 */
  identitiesOf(personId: PersonId): Identity[] {
    return this.#all.filter((i) => i.personId === personId);
  }

  /** 只用于调试与 App 的「我的绑定」页 */
  all(): Identity[] {
    return [...this.#all];
  }
}
