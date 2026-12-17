// 人格切换回归测试：列出 roles/ 下人格、切换热生效、拒绝非法路径。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Bridge } from '../src/bridge.js';
import { derivePersonaName, loadSystemPrompt } from '../src/prompt.js';

let passed = 0;
let failed = 0;
const asyncs = [];

function test(name, fn) {
  const wrapper = async () => {
    try {
      await fn();
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (error) {
      failed++;
      console.error(`  ✗ ${name}`);
      console.error(`    ${error?.message ?? error}`);
    }
  };
  asyncs.push([name, wrapper()]);
}

console.log('persona-switch.test.mjs');

const MOCK_MODEL = { provider: 'deepseek', model: 'deepseek-flash', thinkingLevel: 'off', maxTokens: 256 };

function makeMockStreamFn(scratch) {
  return (model, context) => {
    const systemMsg = context.messages.find((m) => m.role === 'system');
    const systemText = typeof systemMsg?.content === 'string' ? systemMsg.content : JSON.stringify(systemMsg?.content ?? '');
    scratch.push(systemText);
    const finalMessage = {
      role: 'assistant', content: [{ type: 'text', text: '好的' }], api: 'openai-completions', provider: 'deepseek', model: model.id,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop', timestamp: Date.now(),
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'start', partial: { role: 'assistant', content: [], api: 'openai-completions', provider: 'deepseek', model: model.id, usage: {}, stopReason: 'pending', timestamp: Date.now() } };
        yield { type: 'done', reason: 'stop', message: finalMessage };
      },
      result: async () => finalMessage,
    };
  };
}

function makeBridge(overrides = {}) {
  const config = {
    qq: { wsUrl: 'ws://127.0.0.1:1', httpUrl: '', accessToken: '' },
    model: { ...MOCK_MODEL, apiKey: 'sk-x', baseUrl: 'https://api.deepseek.com' },
    persona: { systemPrompt: '', systemPromptFile: 'roles/default.md' },
    memory: { enabled: false },
    socialV2: { enabled: false },
    socialV1: { enabled: false },
    allow: { private: [], groups: [] },
    deny: { private: [], groups: [] },
    tools: { enabled: false },
    sendDelayMs: 0,
    history: { maxMessages: 50 },
    internalPort: 0,
    internalHost: '127.0.0.1',
    ...overrides,
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-pswitch-'));
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(config), 'utf8');
  return { bridge: new Bridge({ config, rootDir: tmp }), tmp };
}

function writeRoles(tmp, files) {
  fs.mkdirSync(path.join(tmp, 'roles'), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(tmp, 'roles', name), content, 'utf8');
  }
}

async function call(bridge, pathname, { method = 'GET', body } = {}) {
  const response = await fetch(`http://127.0.0.1:${bridge.internalPort}${pathname}`, {
    method,
    headers: { 'x-console-token': bridge.internalToken, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

async function closeBridge(bridge) {
  bridge.internalServer?.closeAllConnections?.();
  if (bridge.internalServer) await new Promise((resolve) => bridge.internalServer.close(resolve));
}

await test('derivePersonaName：标题前缀 / 普通标题 / frontmatter / 文件名兜底', () => {
  assert.equal(derivePersonaName('# 群友人设：大肥鱼\n正文'), '大肥鱼');
  assert.equal(derivePersonaName('# 愤怒的思想家\n正文'), '愤怒的思想家');
  assert.equal(derivePersonaName('---\nname: 鲸鱼娘\n---\n正文', 'x.md'), '鲸鱼娘');
  assert.equal(derivePersonaName('只有正文', 'custom-role.md'), 'custom-role');
});

await test('GET /api/personas 列出 roles/ 下人格并标记当前生效', async () => {
  const { bridge, tmp } = makeBridge();
  writeRoles(tmp, {
    'default.md': '# 群友人设：愤怒的思想家\n内容A',
    'dafeiyu.md': '# 群友人设：大肥鱼\n内容B',
  });
  await bridge._startInternalHttp();
  const r = await call(bridge, '/api/personas');
  assert.equal(r.status, 200);
  assert.equal(r.data.active, 'roles/default.md');
  assert.equal(r.data.personas.length, 2);
  const byFile = Object.fromEntries(r.data.personas.map((p) => [p.file, p]));
  assert.equal(byFile['roles/default.md'].active, true);
  assert.equal(byFile['roles/default.md'].size > 0, true);
  assert.equal(byFile['roles/dafeiyu.md'].active, false);
  assert.equal('name' in byFile['roles/dafeiyu.md'], false, '列表接口不读文件内容，不返回人格名');
  await closeBridge(bridge);
  fs.rmSync(tmp, { recursive: true, force: true });
});

await test('POST /api/personas/switch 切换配置落盘、名称同步且已存在会话热生效', async () => {
  const { bridge, tmp } = makeBridge({ persona: { systemPrompt: '旧的内联人设', systemPromptFile: 'roles/default.md', name: '旧名' } });
  writeRoles(tmp, {
    'default.md': '# 群友人设：愤怒的思想家\n你是愤怒的思想家。',
    'dafeiyu.md': '# 群友人设：大肥鱼\n你是大肥鱼，住在 QQ 里的蓝色小鲸鱼娘。',
  });
  bridge.wakeScheduler = { myName: '旧名' };
  await bridge._startInternalHttp();
  const scratch = [];
  const { SessionManager } = await import('../src/pi-host.js');
  bridge.sessionManager = new SessionManager({
    sessionsDir: path.join(tmp, 'sessions'),
    modelConfig: { ...MOCK_MODEL, apiKey: 'sk-x' },
    systemPrompt: loadSystemPrompt(bridge.config, bridge.rootDir),
    maxMessages: 50,
    streamFn: makeMockStreamFn(scratch),
  });
  const agentA = await bridge.sessionManager.get('g400');
  await agentA.prompt('第一轮');
  assert.ok(scratch[scratch.length - 1].includes('旧的内联人设'), '切换前 inline 人设优先');

  const r = await call(bridge, '/api/personas/switch', { method: 'POST', body: { file: 'roles/dafeiyu.md' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.file, 'roles/dafeiyu.md');
  assert.equal(r.data.name, '大肥鱼');

  // config.json 落盘：文件切换、inline 清空、name 同步
  const raw = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
  assert.equal(raw.persona.systemPromptFile, 'roles/dafeiyu.md');
  assert.equal(raw.persona.systemPrompt, '');
  assert.equal(raw.persona.name, '大肥鱼');
  // 运行态同步
  assert.equal(bridge.config.persona.systemPromptFile, 'roles/dafeiyu.md');
  assert.equal(bridge.config.persona.systemPrompt, '');
  assert.equal(bridge.config.persona.name, '大肥鱼');
  assert.equal(bridge.wakeScheduler.myName, '大肥鱼');

  // 已存在会话热生效
  const agentB = await bridge.sessionManager.get('g400');
  await agentB.prompt('第二轮');
  assert.ok(scratch[scratch.length - 1].includes('大肥鱼'), '切换后模型应看到新人格');

  const list = await call(bridge, '/api/personas');
  assert.equal(list.data.active, 'roles/dafeiyu.md');
  assert.equal(list.data.name, '大肥鱼');
  assert.equal(list.data.personas.find((p) => p.file === 'roles/dafeiyu.md').active, true);
  await closeBridge(bridge);
  fs.rmSync(tmp, { recursive: true, force: true });
});

await test('POST /api/personas/switch 拒绝路径穿越、非 md、不存在与空文件', async () => {
  const { bridge, tmp } = makeBridge();
  writeRoles(tmp, {
    'default.md': '# 群友人设：默认\n默认内容',
    'empty.md': '   \n',
    'note.txt': 'not markdown',
  });
  await bridge._startInternalHttp();
  const before = fs.readFileSync(path.join(tmp, 'config.json'), 'utf8');
  const cases = ['../config.json', 'roles/../config.json', path.join(tmp, 'config.json'), 'roles/nope.md', 'roles/empty.md', 'roles/note.txt', ''];
  for (const file of cases) {
    const r = await call(bridge, '/api/personas/switch', { method: 'POST', body: { file } });
    assert.equal(r.status, 400, `应拒绝 ${JSON.stringify(file)}，实际 ${r.status}`);
    assert.equal(r.data.ok, false);
  }
  assert.equal(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'), before, '拒绝时不应改动 config.json');
  assert.equal(bridge.config.persona.systemPromptFile, 'roles/default.md');
  await closeBridge(bridge);
  fs.rmSync(tmp, { recursive: true, force: true });
});

for (const [, promise] of asyncs) {
  await promise;
}

console.log(`\n${passed} 通过, ${failed} 失败`);
process.exitCode = failed > 0 ? 1 : 0;
