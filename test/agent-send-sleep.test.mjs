// 回归：/agent/send 与 /agent/burst 的发送间隔 sleep 必须可用
// （路由拆分后 agent.js 未引入 sleep，导致消息已发出却返回「发送失败: sleep is not defined」，
//   模型误以为失败而重复重发同一内容——日志里表现为机器人反复说话）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Bridge } from '../src/bridge.js';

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
    console.error(`    ${error?.message ?? error}`);
  }
}

console.log('agent-send-sleep.test.mjs');

function makeBridge(configOverrides = {}) {
  const config = {
    qq: { wsUrl: 'ws://127.0.0.1:1', httpUrl: '', accessToken: '' },
    model: { provider: 'deepseek', model: 'deepseek-flash', apiKey: 'sk-test-123456789', baseUrl: 'https://api.deepseek.com' },
    persona: { systemPrompt: 't', name: '小鱼' },
    socialV2: { enabled: true, mode: 'v2', limits: { maxSendPerMinute: 30, maxSendPerHour: 120 } },
    allow: { private: ['100'], groups: ['200'], allowAllWhenEmpty: false },
    deny: { private: [], groups: [] },
    tools: { enabled: false },
    sendDelayMs: 1,
    history: { maxMessages: 50 },
    internalPort: 0,
    internalHost: '127.0.0.1',
    ...configOverrides,
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-sleep-'));
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(config), 'utf8');
  const bridge = new Bridge({ config, rootDir: tmp });
  const sent = [];
  bridge.bot = {
    protocol: 'onebot',
    sendText: async ({ text }) => { sent.push(text); },
    sendGroupMessage: async (_id, text) => { sent.push(typeof text === 'string' ? text : text); },
    sendPrivateMessage: async (_id, text) => { sent.push(text); },
  };
  return { bridge, tmp, sent };
}

async function call(bridge, pathname, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(`http://127.0.0.1:${bridge.internalPort}${pathname}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
  return { status: response.status, data, text };
}

await test('/agent/send：sendDelayMs>0 时不报 sleep is not defined，且成功发送', async () => {
  const { bridge, tmp, sent } = makeBridge({ sendDelayMs: 5 });
  await bridge._startInternalHttp();
  try {
    const r = await call(bridge, '/agent/send', {
      method: 'POST',
      headers: { 'x-console-token': bridge.internalToken, 'x-agent-call': '1', 'x-qq-session': 'p100' },
      body: { messages: '你好' },
    });
    assert.equal(r.status, 200, `期望 200，实际 ${r.status}: ${r.text}`);
    assert.equal(sent.length, 1);
    assert.equal(sent[0], '你好');
  } finally {
    if (bridge.internalServer) await new Promise((resolve) => bridge.internalServer.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('/agent/burst：条间间隔 sleep 可用并全部发出', async () => {
  const { bridge, tmp, sent } = makeBridge({ sendDelayMs: 0 });
  await bridge._startInternalHttp();
  try {
    const r = await call(bridge, '/agent/burst', {
      method: 'POST',
      headers: { 'x-console-token': bridge.internalToken, 'x-agent-call': '1', 'x-qq-session': 'p100' },
      body: { messages: ['一', '二'], gapMode: 'fixed' },
    });
    assert.equal(r.status, 200, `期望 200，实际 ${r.status}: ${r.text}`);
    assert.deepEqual(sent, ['一', '二']);
  } finally {
    if (bridge.internalServer) await new Promise((resolve) => bridge.internalServer.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\n${passed} 通过, ${failed} 失败`);
process.exitCode = failed > 0 ? 1 : 0;
