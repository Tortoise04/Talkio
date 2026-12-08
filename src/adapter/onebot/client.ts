import WebSocket from 'ws';
import { log } from '../../infra/log.ts';
import type { MessageEvent, MessageSegment, OneBotEvent } from './types.ts';

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
};

export type ClientOptions = {
  wsUrl: string;
  token?: string;
  /** 连上后拉一次登录信息 */
  onReady?: (info: LoginInfo) => void;
  onEvent?: (ev: OneBotEvent) => void;
};

export type LoginInfo = { user_id: number; nickname: string };

/**
 * OneBot v11 正向 WebSocket 客户端。
 * NapCat 那边开「WebSocket 服务器」，我们主动连过去，断线自动重连。
 */
export class OneBotClient {
  #opts: ClientOptions;
  #ws: WebSocket | null = null;
  #pending = new Map<string, Pending>();
  #seq = 0;
  #closed = false;
  #retry = 0;
  #ready = false;
  #selfId = 0;
  /** 退避重连的定时器。必须存句柄：手动点「启动」时得能把它清掉 */
  #reconnectTimer: NodeJS.Timeout | null = null;
  /** 每条连接一个号：号对不上的回调（旧连接）一律作废，既不派发也不再重连 */
  #gen = 0;

  constructor(opts: ClientOptions) {
    this.#opts = opts;
  }

  get selfId(): number {
    return this.#selfId;
  }

  get online(): boolean {
    return this.#ready && this.#ws?.readyState === WebSocket.OPEN;
  }

  connect(): void {
    // 幂等：已经连着、或者正在连，就别再开第二条。
    // 以前没有这层判断 —— 控制台点一次「启动」、再加上断线退避的定时器到点，
    // 会并存三条连接，协议端把每条群消息往三条上都推一遍：一条消息回三次、归档记三份。
    if (this.#ws && (this.#ws.readyState === WebSocket.CONNECTING || this.#ws.readyState === WebSocket.OPEN)) {
      log.think('已经连着协议端，忽略重复 connect()');
      return;
    }
    this.#closed = false;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    const url = this.#opts.token
      ? `${this.#opts.wsUrl}${this.#opts.wsUrl.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(this.#opts.token)}`
      : this.#opts.wsUrl;

    let ws: WebSocket;
    try {
      ws = new WebSocket(url, { handshakeTimeout: 10_000 });
    } catch (err) {
      log.error(`WebSocket 地址不合法：${url}`, err);
      return;
    }
    this.#ws = ws;
    const gen = ++this.#gen;

    ws.on('open', async () => {
      if (gen !== this.#gen) return;
      this.#retry = 0;
      log.ok(`已连上协议端 ${url}`);
      try {
        const info = await this.call<LoginInfo>('get_login_info', {}, 8000);
        this.#selfId = Number(info.user_id) || 0;
        this.#ready = true;
        this.#opts.onReady?.(info);
      } catch (err) {
        this.#ready = true;
        log.warn(`get_login_info 失败，继续跑：${(err as Error).message}`);
      }
    });

    ws.on('message', (raw) => {
      if (gen !== this.#gen) return;
      this.#onMessage(raw.toString());
    });

    ws.on('close', (code) => {
      if (gen !== this.#gen) return;
      if (this.#ws === ws) this.#ws = null;
      this.#ready = false;
      for (const [echo, p] of this.#pending) {
        clearTimeout(p.timer);
        p.reject(new Error('连接已断开'));
        this.#pending.delete(echo);
      }
      if (this.#closed) return;
      const wait = Math.min(30_000, 1000 * 2 ** Math.min(this.#retry++, 5));
      log.warn(`协议端断开（code ${code}），${Math.round(wait / 1000)}s 后重连`);
      this.#reconnectTimer = setTimeout(() => {
        this.#reconnectTimer = null;
        this.connect();
      }, wait);
    });

    ws.on('error', (err) => {
      const msg = (err as Error).message || String(err);
      // 首次连不上很常见（NapCat 还没起），降噪
      if (this.#retry <= 1) log.warn(`协议端连接失败：${msg}`);
    });
  }

  close(): void {
    this.#closed = true;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    // 让这条连接的回调全部作废：它既不该再派发消息，也不该再排重连
    this.#gen++;
    this.#ws?.close();
  }

  #onMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const data = parsed as { echo?: string; post_type?: string; status?: string; retcode?: number };

    if (data.echo && this.#pending.has(data.echo)) {
      const p = this.#pending.get(data.echo)!;
      this.#pending.delete(data.echo);
      clearTimeout(p.timer);
      if (data.status === 'failed' || (data.retcode ?? 0) !== 0) {
        p.reject(new Error(`API 失败 retcode=${data.retcode}`));
      } else {
        p.resolve(parsed);
      }
      return;
    }

    if (data.post_type) {
      this.#opts.onEvent?.(parsed as OneBotEvent);
    }
  }

  /** 调 OneBot API，返回 data 字段本身 */
  call<T = unknown>(action: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`未连接到协议端，无法调用 ${action}`));
        return;
      }
      const echo = `d${++this.#seq}`;
      const timer = setTimeout(() => {
        this.#pending.delete(echo);
        reject(new Error(`${action} 超时（${timeoutMs}ms）`));
      }, timeoutMs);

      this.#pending.set(echo, {
        resolve: (v) => resolve((v as { data?: T }).data as T),
        reject,
        timer,
      });
      this.#ws.send(JSON.stringify({ action, params, echo }));
    });
  }

  async sendPrivate(userId: number | string, message: MessageSegment[]): Promise<number> {
    const r = await this.call<{ message_id?: number }>('send_private_msg', {
      user_id: Number(userId),
      message,
    });
    return Number(r?.message_id ?? 0);
  }

  async sendGroup(groupId: number | string, message: MessageSegment[]): Promise<number> {
    const r = await this.call<{ message_id?: number }>('send_group_msg', {
      group_id: Number(groupId),
      message,
    });
    return Number(r?.message_id ?? 0);
  }

  /** NapCat/LLOneBot 扩展：给消息贴表情回应 */
  async emojiLike(messageId: number, code = '128'): Promise<boolean> {
    try {
      await this.call('set_msg_emoji_like', { message_id: messageId, emoji_id: code }, 6000);
      return true;
    } catch {
      return false;
    }
  }

  /** 让 NapCat 把图片落到本地，返回本地路径（拿不到就是 null） */
  async getImage(file: string): Promise<{ path: string; file: string } | null> {
    try {
      const r = await this.call<{ file?: string }>('get_image', { file }, 20_000);
      return r?.file ? { path: r.file, file } : null;
    } catch {
      return null;
    }
  }

  /** 取一条历史消息：引用回复某条带图消息要存图时，用它拿被引用那条 */
  async getMsg(messageId: number): Promise<MessageEvent | null> {
    try {
      return await this.call<MessageEvent>('get_msg', { message_id: messageId }, 8000);
    } catch {
      return null;
    }
  }

  /** 戳一戳：私聊戳对方，群聊里指定戳谁 */
  async sendPoke(userId: number | string, groupId?: number | string): Promise<boolean> {
    const attempts: Array<{ action: string; params: Record<string, unknown> }> = groupId
      ? [
          { action: 'group_poke', params: { group_id: Number(groupId), user_id: Number(userId) } },
          { action: 'send_poke', params: { group_id: Number(groupId), user_id: Number(userId) } },
        ]
      : [
          { action: 'friend_poke', params: { user_id: Number(userId) } },
          { action: 'send_poke', params: { user_id: Number(userId) } },
        ];
    for (const a of attempts) {
      try {
        await this.call(a.action, a.params, 6000);
        return true;
      } catch {
        /* 换个写法再试 */
      }
    }
    return false;
  }

  /** 好友列表（NapCat 会把登录号自己也放进去，用来拿最新昵称） */
  async getFriendList(): Promise<Array<{ user_id: number; nickname?: string; remark?: string }>> {
    try {
      return await this.call<Array<{ user_id: number; nickname?: string; remark?: string }>>('get_friend_list', {}, 15_000);
    } catch {
      return [];
    }
  }

  async getGroupList(): Promise<Array<{ group_id: number; group_name: string }>> {
    try {
      return await this.call<Array<{ group_id: number; group_name: string }>>('get_group_list', {}, 15_000);
    } catch {
      return [];
    }
  }

  /** 群成员名片/昵称：@ 段里只有 QQ 号，靠它把号换成名字 */
  async getGroupMemberInfo(
    groupId: number | string,
    userId: number | string,
  ): Promise<{ card?: string; nickname?: string } | null> {
    try {
      return await this.call<{ card?: string; nickname?: string }>(
        'get_group_member_info',
        { group_id: Number(groupId), user_id: Number(userId), no_cache: false },
        8000,
      );
    } catch {
      return null;
    }
  }
}
