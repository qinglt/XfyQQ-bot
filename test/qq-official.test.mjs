// QQ 官方机器人适配层测试：事件归一化、网关握手、被动/主动发送、引用映射，以及桥接层 OpenID 会话。
// 不连真实 QQ 平台：HTTP/WebSocket 用本地 mock，模型调用直接跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { Bridge } from '../src/bridge.js';
import { canonicalKey, keyOf } from '../src/social-v2.js';
import {
  QqOfficialClient,
  QQ_OFFICIAL_INTENTS,
  normalizeOfficialMessage,
  parseOfficialExt,
} from '../src/qq-official.js';

async function waitFor(fn, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitFor 超时');
}

function groupEvent({ id = 'ROBOT1.0_IN1', at = false, content = '大家好', extras = {} } = {}) {
  return {
    id,
    author: {
      id: 'USER_OPEN_1',
      member_openid: 'USER_OPEN_1',
      member_nickname: '小明',
      username: '小明',
      bot: false,
    },
    content,
    group_openid: 'GROUP_OPEN_1',
    message_type: 0,
    timestamp: '2026-07-21T10:00:00+08:00',
    message_scene: { source: 'default', ext: [`msg_idx=REFIDX_${id}`, 'auth_token=test'] },
    ...extras,
    ...(at ? { mentions: [{ member_openid: 'BOT_ID', is_you: true, scope: 'single' }] } : {}),
  };
}

/** 启动 mock 官方 HTTP + WebSocket 网关。 */
async function startOfficialFixture(t, { passiveGroupLimit = 5, allowActiveMessages = true } = {}) {
  const calls = [];
  const sends = [];
  const uploads = [];
  const clients = new Set();
  let seq = 0;
  let port = 0;
  let gatewayUrl = '';

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url ?? '/', 'http://localhost');
    calls.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization });
    const respond = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (url.pathname === '/app/getAppAccessToken') {
      respond(200, { access_token: 'TOKEN_1', expires_in: '7200' });
      return;
    }
    if (url.pathname === '/gateway') {
      respond(200, { url: gatewayUrl });
      return;
    }
    if (/^\/v2\/(groups|users)\/[^/]+\/files$/.test(url.pathname)) {
      uploads.push({ path: url.pathname, body, auth: req.headers.authorization });
      respond(200, { file_uuid: `FU_${uploads.length}`, file_info: `FILE_INFO_${uploads.length}`, ttl: 3600 });
      return;
    }
    if (/^\/v2\/(groups|users)\/[^/]+\/messages$/.test(url.pathname)) {
      sends.push({ path: url.pathname, body, auth: req.headers.authorization });
      respond(200, { id: `OUT_${sends.length}`, timestamp: '2026-07-21T10:01:00+08:00' });
      return;
    }
    respond(404, { code: 404, message: 'not found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  gatewayUrl = `ws://127.0.0.1:${port}/gateway`;
  const wss = new WebSocketServer({ server, path: '/gateway' });
  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    setTimeout(() => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45000 } }));
    }, 5);
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.op === 1) {
        ws.send(JSON.stringify({ op: 11 }));
      } else if (frame.op === 2) {
        calls.push({ method: 'WS', path: '/identify', frame });
        ws.send(JSON.stringify({
          op: 0,
          s: 1,
          t: 'READY',
          d: { session_id: 'SESSION_1', user: { id: 'BOT_ID', username: '官方测试机器人', bot: true } },
        }));
      } else if (frame.op === 6) {
        calls.push({ method: 'WS', path: '/resume', frame });
        ws.send(JSON.stringify({ op: 0, s: 2, t: 'RESUMED', d: '' }));
      }
    });
  });
  const dispatch = (type, data) => {
    seq++;
    for (const ws of clients) {
      if (ws.readyState === 1) ws.send(JSON.stringify({ op: 0, s: seq + 10, t: type, id: `EVT_${seq}`, d: data }));
    }
  };
  const client = new QqOfficialClient({
    appId: 'APP_ID',
    clientSecret: 'APP_SECRET',
    apiBase: `http://127.0.0.1:${port}`,
    intents: QQ_OFFICIAL_INTENTS,
    allowActiveMessages,
    passiveGroupLimit,
    reconnectMinMs: 50,
    reconnectMaxMs: 100,
  });
  t.after(async () => {
    client.close();
    for (const ws of clients) ws.terminate();
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  });
  return { client, calls, sends, uploads, dispatch, port };
}

test('官方事件归一化：群 @、群全量、单聊、引用与图片', () => {
  assert.deepEqual(parseOfficialExt(['msg_idx=REFIDX_A', 'auth_token=x']), {
    msg_idx: 'REFIDX_A',
    auth_token: 'x',
  });

  const at = normalizeOfficialMessage('GROUP_AT_MESSAGE_CREATE', groupEvent({
    id: 'AT_1',
    at: true,
    content: ' 在吗 ',
    extras: {
      attachments: [{
        content_type: 'image/png',
        url: 'https://multimedia.nt.qq.com.cn/download?x=1',
        filename: 'a.png',
      }],
    },
  }));
  assert.equal(at.groupId, 'GROUP_OPEN_1');
  assert.equal(at.userId, 'USER_OPEN_1');
  assert.equal(at.senderName, '小明');
  assert.equal(at.text, '在吗');
  assert.equal(at.atMe, true);
  assert.equal(at.messageId, 'AT_1');
  assert.equal(at.quoteRef, 'REFIDX_AT_1');
  assert.equal(at.images.length, 1);
  assert.equal(at.images[0].url, 'https://multimedia.nt.qq.com.cn/download?x=1');
  assert.equal(at.eventTime, Date.parse('2026-07-21T10:00:00+08:00'));

  const full = normalizeOfficialMessage('GROUP_MESSAGE_CREATE', groupEvent({
    id: 'G_2',
    content: '大家 <@USER_OPEN_2> 好，<@all>',
    extras: {
      mentions: [
        { member_openid: 'USER_OPEN_2', member_nickname: '小红', scope: 'single' },
        { scope: 'all', is_you: false },
      ],
    },
  }));
  assert.equal(full.atMe, false, '@全体成员不算真正 @机器人');
  assert.ok(full.text.includes('@小红'));
  assert.ok(full.text.includes('@全体成员'));

  // 实测 @全体成员 时 QQ 也会标 is_you=true 且 scope='all'；即使事件名是 GROUP_AT_MESSAGE_CREATE 也不算直呼
  const atAllOnly = normalizeOfficialMessage('GROUP_AT_MESSAGE_CREATE', groupEvent({
    id: 'AT_ALL',
    content: ' /来碗鸡汤',
    extras: { mentions: [{ member_openid: 'USER_OPEN_1', scope: 'all', is_you: true }] },
  }));
  assert.equal(atAllOnly.atMe, false, '官方 @全体（is_you=true + scope=all）不算 @机器人');
  assert.equal(atAllOnly.text, '/来碗鸡汤');

  const atDirect = normalizeOfficialMessage('GROUP_AT_MESSAGE_CREATE', groupEvent({
    id: 'AT_DIRECT',
    content: ' /来碗鸡汤',
    extras: { mentions: [{ member_openid: 'OTHER', scope: 'single', is_you: true }] },
  }));
  assert.equal(atDirect.atMe, true, '真正 @机器人 仍算');

  const plain = normalizeOfficialMessage('GROUP_MESSAGE_CREATE', groupEvent({ id: 'G_3', content: '普通群聊' }));
  assert.equal(plain.atMe, false);

  const c2c = normalizeOfficialMessage('C2C_MESSAGE_CREATE', {
    id: 'C_1',
    author: { id: 'USER_OPEN_1', user_openid: 'USER_OPEN_1', username: '小明', bot: false },
    content: '私聊你好',
    message_type: 0,
    timestamp: '2026-07-21T10:00:00+08:00',
    message_scene: { ext: ['msg_idx=REFIDX_C1'] },
  });
  assert.equal(c2c.groupId, null);
  assert.equal(c2c.userId, 'USER_OPEN_1');
  assert.equal(c2c.senderName, '小明');
  assert.equal(c2c.atMe, false);

  const quoted = normalizeOfficialMessage('GROUP_MESSAGE_CREATE', groupEvent({
    id: 'G_4',
    content: '这个呢',
    extras: {
      message_type: 103,
      msg_elements: [{ content: '被引用的内容' }],
      message_scene: { ext: ['msg_idx=REFIDX_G4', 'ref_msg_idx=REFIDX_OLD'] },
    },
  }));
  assert.equal(quoted.quote.text, '被引用的内容');
  assert.equal(quoted.quoteRef, 'REFIDX_G4');
});

test('官方客户端：token 获取、Identify、事件去重、被动回复与引用', async (t) => {
  const { client, calls, sends, dispatch } = await startOfficialFixture(t);
  const opened = [];
  const messages = [];
  client.on('onOpen', () => opened.push(1));
  client.on('onGroupMessage', (message) => messages.push(message));
  client.connect();
  await waitFor(() => opened.length > 0);

  const identify = calls.find((call) => call.method === 'WS' && call.path === '/identify');
  assert.equal(identify.frame.op, 2);
  assert.equal(identify.frame.d.token, 'QQBot TOKEN_1');
  assert.equal(identify.frame.d.intents, 1 << 25);
  assert.deepEqual(identify.frame.d.shard, [0, 1]);
  assert.equal(calls.filter((call) => call.path === '/app/getAppAccessToken').length, 1);
  assert.equal(calls.find((call) => call.path === '/gateway').auth, 'QQBot TOKEN_1');

  const event = groupEvent({ id: 'IN_1', at: true, content: '在吗' });
  dispatch('GROUP_AT_MESSAGE_CREATE', event);
  dispatch('GROUP_AT_MESSAGE_CREATE', event); // 官方可能重复推送同一消息
  await waitFor(() => messages.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(messages.length, 1, '重复推送只处理一次');
  assert.equal(messages[0].atMe, true);

  await client.sendText({
    scene: 'group',
    targetId: 'GROUP_OPEN_1',
    text: '在的',
    quoteMessageId: 'IN_1',
  });
  await client.sendText({ scene: 'group', targetId: 'GROUP_OPEN_1', text: '再说一句' });
  assert.equal(sends.length, 2);
  assert.equal(sends[0].auth, 'QQBot TOKEN_1');
  assert.equal(sends[0].path, '/v2/groups/GROUP_OPEN_1/messages');
  assert.equal(sends[0].body.msg_type, 0);
  assert.equal(sends[0].body.content, '在的');
  assert.equal(sends[0].body.msg_id, 'IN_1');
  assert.equal(sends[0].body.msg_seq, 1);
  assert.equal(sends[0].body.message_reference.message_id, 'REFIDX_IN_1');
  assert.equal(sends[1].body.msg_id, 'IN_1');
  assert.equal(sends[1].body.msg_seq, 2);

  await client.sendText({ scene: 'private', targetId: 'USER_OPEN_1', text: '私聊回复' });
  assert.equal(sends[2].path, '/v2/users/USER_OPEN_1/messages');
  assert.equal(sends[2].body.msg_id, undefined, '没有该单聊的入站记录时走主动消息');
});

test('官方客户端：图片/图文发送走富媒体上传 + msg_type=7', async (t) => {
  const { client, uploads, sends, dispatch } = await startOfficialFixture(t);
  const opened = [];
  client.on('onOpen', () => opened.push(1));
  client.connect();
  await waitFor(() => opened.length > 0);
  dispatch('GROUP_AT_MESSAGE_CREATE', groupEvent({ id: 'IN_IMG', at: true }));
  await waitFor(() => (client._inboundByConversation.get('gGROUP_OPEN_1') ?? []).length > 0);

  await client.sendImage({
    scene: 'group',
    targetId: 'GROUP_OPEN_1',
    imageUrl: 'https://cdn.example.com/a.png?x=1',
    caption: '今日运势',
    quoteMessageId: 'IN_IMG',
  });
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].path, '/v2/groups/GROUP_OPEN_1/files');
  assert.equal(uploads[0].auth, 'QQBot TOKEN_1');
  assert.deepEqual(uploads[0].body, { file_type: 1, url: 'https://cdn.example.com/a.png?x=1', srv_send_msg: false });
  assert.equal(sends.length, 2);
  assert.equal(sends[0].body.msg_type, 7);
  assert.deepEqual(sends[0].body.media, { file_info: 'FILE_INFO_1' });
  assert.equal(sends[0].body.msg_id, 'IN_IMG');
  assert.equal(sends[0].body.msg_seq, 1);
  assert.equal(sends[0].body.message_reference.message_id, 'REFIDX_IN_IMG');
  assert.equal(sends[1].body.msg_type, 0);
  assert.equal(sends[1].body.content, '今日运势');
  assert.equal(sends[1].body.msg_id, 'IN_IMG');
  assert.equal(sends[1].body.msg_seq, 2);

  // 单聊图片：上传端点走 /v2/users；无 caption 只发一条富媒体消息
  await client.sendImage({
    scene: 'private',
    targetId: 'USER_OPEN_1',
    imageUrl: 'https://cdn.example.com/b.png',
  });
  assert.equal(uploads[1].path, '/v2/users/USER_OPEN_1/files');
  assert.equal(sends.length, 3);
  assert.equal(sends[2].path, '/v2/users/USER_OPEN_1/messages');
  assert.equal(sends[2].body.msg_type, 7);

  await assert.rejects(() => client.sendImage({ scene: 'group', targetId: 'GROUP_OPEN_1', imageUrl: 'ftp://x/a.png' }), /http\/https/);

  // 二进制图片（data URL）：改走 file_data 直传，不传 url
  await client.sendImage({
    scene: 'group',
    targetId: 'GROUP_OPEN_1',
    imageUrl: 'data:image/png;base64,iVBORw0KGgo=',
  });
  assert.equal(uploads.length, 3);
  assert.deepEqual(uploads[2].body, { file_type: 1, file_data: 'iVBORw0KGgo=', srv_send_msg: false });
  assert.equal(sends.length, 4);
  assert.equal(sends[3].body.msg_type, 7);

  // 超过 5MB 的二进制图片在本地直接拒绝
  const huge = 'data:image/png;base64,' + Buffer.alloc(5 * 1024 * 1024 + 10, 1).toString('base64');
  await assert.rejects(() => client.sendImage({ scene: 'group', targetId: 'GROUP_OPEN_1', imageUrl: huge }), /5MB/);
});

test('官方客户端：被动次数用尽后降级主动消息，禁用主动消息时明确失败', async (t) => {
  const { client, sends, dispatch, calls } = await startOfficialFixture(t, { passiveGroupLimit: 1 });
  const opened = [];
  client.on('onOpen', () => opened.push(1));
  client.connect();
  await waitFor(() => opened.length > 0);
  dispatch('GROUP_AT_MESSAGE_CREATE', groupEvent({ id: 'IN_LIMIT', at: true }));
  await waitFor(() => (client._inboundByConversation.get('gGROUP_OPEN_1') ?? []).length > 0);

  await client.sendText({ scene: 'group', targetId: 'GROUP_OPEN_1', text: '第一条' });
  await client.sendText({ scene: 'group', targetId: 'GROUP_OPEN_1', text: '第二条' });
  assert.equal(sends[0].body.msg_id, 'IN_LIMIT');
  assert.equal(sends[0].body.msg_seq, 1);
  assert.equal(sends[1].body.msg_id, undefined);
  assert.equal(sends[1].body.msg_seq, undefined);
  assert.equal(sends[1].body.content, '第二条');
  assert.ok(calls.some((call) => call.path === '/gateway'));

  // 禁用主动消息时，没有被动窗口就必须报错，而不是静默丢消息
  const second = await startOfficialFixture(t, { passiveGroupLimit: 1, allowActiveMessages: false });
  const opened2 = [];
  second.client.on('onOpen', () => opened2.push(1));
  second.client.connect();
  await waitFor(() => opened2.length > 0);
  second.dispatch('GROUP_AT_MESSAGE_CREATE', groupEvent({ id: 'IN_NOACTIVE', at: true }));
  await waitFor(() => (second.client._inboundByConversation.get('gGROUP_OPEN_1') ?? []).length > 0);
  await second.client.sendText({ scene: 'group', targetId: 'GROUP_OPEN_1', text: '第一条' });
  await assert.rejects(
    () => second.client.sendText({ scene: 'group', targetId: 'GROUP_OPEN_1', text: '第二条' }),
    /主动消息已禁用/,
  );
});

test('会话 key / OpenID：social-v2 与桥接层不再要求纯数字', async (t) => {
  assert.equal(canonicalKey('gGROUP_OPEN_1'), 'gGROUP_OPEN_1');
  assert.equal(canonicalKey('pUSER_OPEN_1'), 'pUSER_OPEN_1');
  assert.equal(canonicalKey('group:GROUP_OPEN_1'), 'gGROUP_OPEN_1');
  assert.equal(keyOf('group', 'GROUP_OPEN_1'), 'gGROUP_OPEN_1');
  assert.equal(keyOf('private', 'USER_OPEN_1'), 'pUSER_OPEN_1');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-official-bridge-'));
  const config = {
    qq: { provider: 'official', official: { appId: 'APP_ID', clientSecret: 'APP_SECRET' } },
    model: { provider: 'deepseek', model: 'deepseek-flash', apiKey: '', baseUrl: 'https://api.deepseek.com' },
    persona: { systemPrompt: 't', name: '小助手' },
    memory: { enabled: false },
    socialV2: { enabled: true, mode: 'v2', limits: {} },
    socialV1: { enabled: false },
    allow: { groups: ['GROUP_OPEN_1'], private: ['USER_OPEN_1'], allowAllWhenEmpty: false },
    deny: { groups: [], private: [] },
    tools: { enabled: false },
    history: { maxMessages: 50 },
    sendDelayMs: 0,
    internalHost: '127.0.0.1',
    internalPort: 0,
  };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
  const sent = [];
  const bot = {
    protocol: 'official',
    capabilities: { provider: 'official', groupHistory: false, groupList: false, groupMembers: false, forwardLookup: false },
    on() { return this; },
    connect() {},
    close() {},
    getLoginInfo: async () => ({ user_id: 'BOT_ID', nickname: '官方测试机器人' }),
    sendText: async (args) => { sent.push(args); return { id: 'OUT' }; },
  };
  const bridge = new Bridge({ config, rootDir: root, deps: { bot } });
  bridge.running = false;
  t.after(async () => {
    if (bridge.internalServer) {
      bridge.internalServer.closeAllConnections?.();
      await new Promise((resolve) => bridge.internalServer.close(resolve));
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const message = {
    groupId: 'GROUP_OPEN_1',
    userId: 'USER_OPEN_1',
    senderName: '小明',
    text: '你好',
    images: [],
    messageId: 'IN_1',
    quoteRef: 'REFIDX_IN_1',
    atMe: true,
    isPoke: false,
    fromSelf: false,
    eventTime: Date.now(),
    raw: {},
  };
  await bridge.handleIncoming(message);
  assert.equal(bridge._qqProvider(), 'official');
  assert.equal(bridge.socialV2.has('gGROUP_OPEN_1'), true);
  const state = bridge.socialV2.get('gGROUP_OPEN_1');
  assert.equal(state.unread[0].messageId, 'IN_1');
  assert.equal(state.unread[0].atMe, true);
  assert.equal(state.unread[0].quoteRef, 'REFIDX_IN_1');

  await bridge._sendToSession('gGROUP_OPEN_1', '收到');
  await bridge._sendToSession('gGROUP_OPEN_1', '引用回复', 'IN_1');
  assert.deepEqual(sent[0], {
    scene: 'group',
    targetId: 'GROUP_OPEN_1',
    text: '收到',
    quoteMessageId: '',
    passive: true,
  });
  assert.equal(sent[1].quoteMessageId, 'REFIDX_IN_1');

  await bridge._startInternalHttp();
  const base = `http://127.0.0.1:${bridge.internalPort}`;
  const agentHeaders = {
    'x-console-token': bridge.internalToken,
    'x-agent-call': '1',
    'x-qq-session': 'gGROUP_OPEN_1',
  };

  const whitelist = await fetch(`${base}/api/whitelist`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      allow: { groups: ['GROUP_OPEN_1', 'AbC-123'], private: ['USER_OPEN_1'], allowAllWhenEmpty: false },
      deny: { groups: [], private: [] },
    }),
  });
  assert.equal(whitelist.status, 200);
  assert.deepEqual(bridge.config.allow.groups, ['GROUP_OPEN_1', 'AbC-123']);

  const historyRes = await fetch(`${base}/agent/history?count=10`, { headers: agentHeaders });
  const history = await historyRes.json();
  assert.equal(history.messages.length, 1);
  assert.equal(history.messages[0].text, '你好');
  assert.equal(history.messages[0].messageId, 'IN_1');

  const groupsRes = await fetch(`${base}/agent/groups`, { headers: agentHeaders });
  const groups = await groupsRes.json();
  assert.equal(groups.local, true);
  assert.ok(groups.groups.some((g) => g.groupId === 'GROUP_OPEN_1'));

  const membersRes = await fetch(`${base}/agent/members`, { headers: agentHeaders });
  const members = await membersRes.json();
  assert.equal(members.members[0].userId, 'USER_OPEN_1');
  assert.equal(members.members[0].nickname, '小明');

  const forwardRes = await fetch(`${base}/agent/forward?id=x`, { headers: agentHeaders });
  assert.equal(forwardRes.status, 400);

  bridge._qqTools = [
    { name: 'qq_get_forward_msg', execute: async () => ({}) },
    { name: 'qq_send_message', execute: async () => ({}) },
  ];
  bridge._webTools = [];
  bridge._toolsReady = Promise.resolve();
  const tools = await bridge._buildTools('gGROUP_OPEN_1');
  assert.equal(tools.some((tool) => tool.name === 'qq_get_forward_msg'), false);
  assert.equal(tools.some((tool) => tool.name === 'qq_send_message'), true);
});

test('未指定 provider 时默认保持 OneBot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-onebot-default-'));
  const bridge = new Bridge({
    config: {
      qq: { wsUrl: 'ws://127.0.0.1:1', httpUrl: '', accessToken: '' },
      model: { provider: 'deepseek', model: 'deepseek-flash' },
      persona: { systemPrompt: 't' },
      memory: { enabled: false },
    },
    rootDir: root,
  });
  assert.equal(bridge._qqProvider(), 'onebot');
  fs.rmSync(root, { recursive: true, force: true });
});
