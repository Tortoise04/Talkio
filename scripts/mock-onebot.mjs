#!/usr/bin/env node
/**
 * 假协议端 + 假模型，用来在没有 QQ、没有 API key 的情况下把整条链路跑通。
 *
 *   node scripts/mock-onebot.mjs
 *
 * 它同时干三件事：
 *   1. 在 MOCK_WS_PORT（默认 3001）冒充 NapCat，收 OneBot 连接
 *   2. 在 MOCK_HTTP_PORT（默认 3002）冒充 OpenAI 兼容接口 /v1/chat/completions
 *   3. 在同一个 HTTP 端口提供注入接口，让你假装有人发消息
 *
 * 注入：
 *   curl -X POST localhost:3002/test/private -d '{"text":"在吗"}' -H 'content-type: application/json'
 *   curl -X POST localhost:3002/test/group   -d '{"text":"有人吗","at":true}' -H 'content-type: application/json'
 */

import http from 'node:http';
import { WebSocketServer } from 'ws';

const WS_PORT = Number(process.env.MOCK_WS_PORT || 3001);
const HTTP_PORT = Number(process.env.MOCK_HTTP_PORT || 3002);
const SELF_ID = 10001;
const SELF_NAME = '阿七';
const GROUP_ID = 20001;
const FRIEND_ID = 30001;

const sent = [];
let sock = null;
let seq = 0;

const replies = [
  '啊这|||你认真的？',
  '行吧 那就这样',
  '笑死 我刚还在想这个',
  '嗯 你说得对',
  '好家伙',
  '草 真的假的',
  '不知道诶 没试过',
  '在的在的 刚在看手机',
];

const wss = new WebSocketServer({ port: WS_PORT, host: '127.0.0.1' });

wss.on('connection', (ws) => {
  sock = ws;
  console.log(`[mock] 协议端已连接（ws://127.0.0.1:${WS_PORT}）`);
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg.action) return;
    const { action, params = {}, echo } = msg;
    let data = null;

    switch (action) {
      case 'get_login_info':
        data = { user_id: SELF_ID, nickname: SELF_NAME };
        break;
      case 'get_group_list':
        data = [{ group_id: GROUP_ID, group_name: '测试群' }];
        break;
      case 'send_private_msg':
      case 'send_group_msg': {
        const text = (params.message || [])
          .filter((s) => s.type === 'text')
          .map((s) => s.data.text)
          .join('');
        data = { message_id: ++seq };
        sent.push({ action, text, at: Date.now() });
        console.log(`[mock] ← 小号发出：${text}`);
        break;
      }
      case 'set_msg_emoji_like':
        data = {};
        console.log('[mock] ← 小号贴了个表情');
        break;
      default:
        data = {};
    }

    ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo }));
  });
  ws.on('close', () => {
    console.log('[mock] 协议端断开');
    if (sock === ws) sock = null;
  });
});

function push(ev) {
  if (!sock) {
    console.log('[mock] 没有客户端连着，先启动 npm start');
    return false;
  }
  sock.send(JSON.stringify(ev));
  return true;
}

let msgId = 5000;

function privateEvent(text, userId = FRIEND_ID, nickname = '小李') {
  return {
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    time: Math.floor(Date.now() / 1000),
    self_id: SELF_ID,
    message_id: ++msgId,
    user_id: userId,
    message: [{ type: 'text', data: { text } }],
    raw_message: text,
    sender: { user_id: userId, nickname },
  };
}

function groupEvent(text, { at = false, userId = FRIEND_ID + 1, name = '小王' } = {}) {
  const message = [];
  if (at) message.push({ type: 'at', data: { qq: String(SELF_ID), name: SELF_NAME } });
  message.push({ type: 'text', data: { text } });
  return {
    post_type: 'message',
    message_type: 'group',
    sub_type: 'normal',
    time: Math.floor(Date.now() / 1000),
    self_id: SELF_ID,
    message_id: ++msgId,
    group_id: GROUP_ID,
    user_id: userId,
    message,
    raw_message: text,
    sender: { user_id: userId, nickname: name, card: name },
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');

  const reply = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };

  if (url.pathname === '/v1/chat/completions') {
    const body = JSON.parse(raw || '{}');
    const sys = body.messages?.[0]?.content ?? '';
    const user = body.messages?.at(-1)?.content ?? '';
    let content = replies[Math.floor(Math.random() * replies.length)];
    if (sys.includes('维护聊天记忆')) content = '{"facts":["对方叫小李，做设计的"]}';
    else if (user.includes('[SKIP]')) content = content;
    // 模拟一点思考延迟
    await new Promise((r) => setTimeout(r, 350));
    console.log(`[mock] 模型回复：${content}`);
    return reply(200, {
      id: 'mock',
      object: 'chat.completion',
      model: body.model || 'mock',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 },
    });
  }

  if (url.pathname === '/test/private' && req.method === 'POST') {
    const { text = '在吗' } = JSON.parse(raw || '{}');
    push(privateEvent(text));
    return reply(200, { ok: true });
  }

  if (url.pathname === '/test/group' && req.method === 'POST') {
    const { text = '有人吗', at = false } = JSON.parse(raw || '{}');
    push(groupEvent(text, { at }));
    return reply(200, { ok: true });
  }

  if (url.pathname === '/test/sent') {
    return reply(200, { sent });
  }

  reply(404, { error: 'not found' });
});

server.listen(HTTP_PORT, '127.0.0.1', () => {
  console.log(`[mock] 假模型 + 注入接口 http://127.0.0.1:${HTTP_PORT}`);
  console.log('[mock] 注入一条私聊：');
  console.log(`       curl -X POST http://127.0.0.1:${HTTP_PORT}/test/private -H "content-type: application/json" -d "{\\"text\\":\\"在吗\\"}"`);
  console.log('[mock] 启动机器人：');
  console.log(`       LLM_BASE_URL=http://127.0.0.1:${HTTP_PORT}/v1 LLM_API_KEY=mock ONEBOT_WS_URL=ws://127.0.0.1:${WS_PORT} npm start`);
});
