// 本轮加固回归：请求体校验 / 停机保存 v2 / 控制台 Host 校验 / 缓存上限 /
// 账本轮转 / 图片并发下载 / 记忆 token 预计算缓存。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Bridge } from '../src/bridge.js';
import { fetchImagesForModel } from '../src/media.js';
import { SharedMemoryPool } from '../src/memory-pool.js';
import { resolvePublicHost } from '../src/safe-fetch.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error(`    ${error?.stack ?? error?.message ?? error}`);
  }
}

function makeBridge(overrides = {}) {
  const config = {
    qq: { wsUrl: 'ws://127.0.0.1:1', httpUrl: '', accessToken: '' },
    model: { provider: 'deepseek', model: 'deepseek-flash', apiKey: 'sk-test-123456789', baseUrl: 'https://api.deepseek.com', thinkingLevel: 'off', maxTokens: 256 },
    persona: { systemPrompt: 't', name: '小鱼' },
    memory: { enabled: true, maxRecords: 50, maxResults: 3 },
    socialV2: { enabled: true, mode: 'v2', limits: {} },
    socialV1: { enabled: false },
    allow: { private: ['100'], groups: ['200'], allowAllWhenEmpty: false },
    deny: { private: [], groups: [] },
    tools: { enabled: false },
    sendDelayMs: 0,
    history: { maxMessages: 50 },
    internalPort: 0,
    internalHost: '127.0.0.1',
    ...overrides,
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-hard-'));
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
  return { bridge: new Bridge({ config, rootDir: tmp }), tmp };
}

async function closeServer(bridge, tmp) {
  if (bridge.internalServer) {
    bridge.internalServer.closeAllConnections?.();
    await new Promise((resolve) => bridge.internalServer.close(resolve));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('hardening-fixes.test.mjs');

await test('非法 JSON / 非数组 users 不会清空白名单与管理员', async () => {
  const { bridge, tmp } = makeBridge({
    allow: { private: ['100'], groups: ['200'], allowAllWhenEmpty: false },
    admin: { sessions: [], users: ['100'] },
  });
  await bridge._startInternalHttp();
  try {
  const base = `http://127.0.0.1:${bridge.internalPort}`;

  // 非法 JSON → 400，配置保持原样
  const badJson = await fetch(`${base}/api/whitelist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"allow": {broken',
  });
  assert.equal(badJson.status, 400);
  assert.deepEqual(bridge.config.allow.groups, ['200']);
  assert.deepEqual(bridge.config.allow.private, ['100']);

  const badAdminJson = await fetch(`${base}/api/admin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{bad',
  });
  assert.equal(badAdminJson.status, 400);
  assert.deepEqual(bridge.config.admin.users, ['100']);

  // 字段缺失/类型错误 → 400，不做静默全清
  const missing = await fetch(`${base}/api/whitelist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ allow: { groups: ['200'] }, deny: { groups: [], private: [] } }),
  });
  assert.equal(missing.status, 400);
  assert.deepEqual(bridge.config.allow.groups, ['200']);

  const wrongType = await fetch(`${base}/api/whitelist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ allow: { groups: '200', private: [], allowAllWhenEmpty: false }, deny: { groups: [], private: [] } }),
  });
  assert.equal(wrongType.status, 400);
  assert.deepEqual(bridge.config.allow.groups, ['200']);

  const badUsers = await fetch(`${base}/api/admin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ users: '100' }),
  });
  assert.equal(badUsers.status, 400);
  assert.deepEqual(bridge.config.admin.users, ['100']);

  // 请求体过大 → 413
  const huge = await fetch(`${base}/api/whitelist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pad: 'x'.repeat(1024 * 1024 + 100) }),
  });
  assert.equal(huge.status, 413);
  assert.deepEqual(bridge.config.allow.groups, ['200']);

  // 合法保存仍生效
  const ok = await fetch(`${base}/api/whitelist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ allow: { groups: ['200', '201'], private: ['100'], allowAllWhenEmpty: false }, deny: { groups: [], private: [] } }),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(bridge.config.allow.groups, ['200', '201']);
  } finally {
    await closeServer(bridge, tmp);
  }
});

await test('stop() 会把 socialV2 状态落盘且不含 raw', async () => {
  const { bridge, tmp } = makeBridge();
  bridge.running = true;
  bridge.socialV2.pushIncoming('g200', {
    sender: '张三',
    userId: '100',
    text: '停机前消息',
    raw: { message: [{ type: 'text', data: { text: '停机前消息' } }], huge: 'x'.repeat(1000) },
  });
  await bridge.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'state', 'social-v2.json'), 'utf8'));
  const state = saved.conversations.g200;
  assert.ok(state, '应保存 g200 会话状态');
  assert.equal(state.recentMessages.length, 1);
  assert.equal(state.recentMessages[0].text, '停机前消息');
  assert.equal(state.recentMessages[0].raw, undefined, '持久化不应包含原始事件');
  assert.equal(state.unread[0].raw, undefined);
  fs.rmSync(tmp, { recursive: true, force: true });
});

await test('缓存 Map 有上限，LRU 淘汰最旧条目', async () => {
  const { bridge } = makeBridge();
  for (let i = 0; i < 2100; i++) {
    bridge._resolveSenderName({ groupId: '200', userId: String(i), senderName: `用户${i}`, text: 'x', raw: {} });
  }
  assert.ok(bridge._memberNameCache.size <= 2000, `memberNameCache 应有上限，实际 ${bridge._memberNameCache.size}`);
  assert.ok(!bridge._memberNameCache.has('200:0'), '最旧条目应被淘汰');
  assert.ok(bridge._memberNameCache.has('200:2099'), '最新条目应保留');

  for (let i = 0; i < 650; i++) {
    bridge._rememberRecentMessage(`g${i}`, { sender: 's', userId: '1', text: 't', images: [] }, { groupId: String(i) });
  }
  assert.ok(bridge._recentByKey.size <= 200, `recentByKey 应有上限，实际 ${bridge._recentByKey.size}`);
  assert.ok(bridge._knownGroups.size <= 500, `knownGroups 应有上限，实际 ${bridge._knownGroups.size}`);
});

await test('未放行会话不会创建 sessionRuntime', async () => {
  const { bridge, tmp } = makeBridge({ allow: { private: ['100'], groups: ['200'], allowAllWhenEmpty: false } });
  await bridge.handleIncoming({ groupId: '300', userId: '999', text: '陌生人消息', images: [], raw: {} });
  assert.equal(bridge.sessionRuntime.has('g300'), false);
  assert.equal(bridge.sessionRuntime.size, 0);
  fs.rmSync(tmp, { recursive: true, force: true });
});

await test('TokenLedger 明细文件达到阈值后轮转为 .1', async () => {
  const { bridge, tmp } = makeBridge();
  bridge.ledger.maxJsonlBytes = 300;
  for (let i = 0; i < 20; i++) {
    bridge.ledger.add('p100', { input: 10 + i, output: 5, cacheRead: 0 });
  }
  const jsonl = bridge.ledger.jsonlPath;
  const archived = `${jsonl}.1`;
  assert.ok(fs.existsSync(archived), '应生成轮转归档 .1');
  const currentSize = fs.statSync(jsonl).size;
  assert.ok(currentSize <= 600, `当前明细应受阈值约束，实际 ${currentSize}`);
  assert.ok(fs.statSync(archived).size <= 600, '归档不应无限增长');
  assert.equal(bridge.ledger.total.requests, 20, '轮转不影响累计账本');
  fs.rmSync(tmp, { recursive: true, force: true });
});

await test('fetchImagesForModel 并发下载且整体耗时接近单次超时', async () => {
  let active = 0;
  let peak = 0;
  const fetchImpl = async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 40));
    active--;
    return { status: 200, headers: {}, buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), truncated: false };
  };
  const start = Date.now();
  const out = await fetchImagesForModel(['https://a.example/1.jpg', 'https://a.example/2.jpg', 'https://a.example/3.jpg'], { fetchImpl });
  const elapsed = Date.now() - start;
  assert.equal(out.length, 3);
  assert.equal(peak, 3, '三张图应并发下载');
  assert.ok(elapsed < 110, `并发总耗时应远小于串行 120ms，实际 ${elapsed}ms`);
});

await test('SharedMemoryPool 检索复用来预计算 token 集合', () => {
  const pool = new SharedMemoryPool();
  pool.store('用户喜欢喝乌龙茶', { namespace: 'n' });
  pool.retrieve('乌龙茶', { namespace: 'n' });
  const record = pool.records[0];
  const cached = pool._tokenCache.get(record);
  assert.ok(cached instanceof Set);
  assert.ok(cached.has('乌龙'));
  pool.retrieve('喜欢', { namespace: 'n' });
  assert.equal(pool._tokenCache.get(record), cached, '重复检索应复用同一 token 集合');
});

await test('resolvePublicHost 返回可固定连接的地址并拒绝内网', async () => {
  const ok = await resolvePublicHost('8.8.8.8');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.addresses, ['8.8.8.8']);
  const bad = await resolvePublicHost('127.0.0.1');
  assert.equal(bad.ok, false);
});

console.log(`\n${passed} 通过, ${failed} 失败`);
process.exitCode = failed > 0 ? 1 : 0;
