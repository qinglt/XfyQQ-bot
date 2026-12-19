// 工程化回归：JSONC 注释保留写回、路由表拆分、出站策略模块。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Bridge, loadSystemPrompt } from '../src/bridge.js';
import {
  parseJsonc,
  stripJsonComments,
  patchJsoncText,
  writeConfigFile,
} from '../src/config-store.js';
import { findRoute, routeCount } from '../src/routes/index.js';
import { guardOutboundText, blockedRawOutbound, splitOutboundSegments } from '../src/outbound.js';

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

function makeBridgeWithConfig(configText) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-maint-'));
  fs.writeFileSync(path.join(tmp, 'config.json'), configText, 'utf8');
  const config = parseJsonc(configText);
  return { bridge: new Bridge({ config, rootDir: tmp }), tmp };
}

const COMMENTED_CONFIG = `{
  // 顶部说明注释
  "qq": { "provider": "onebot", "wsUrl": "ws://127.0.0.1:1" },
  "model": { "provider": "deepseek", "model": "deepseek-flash", "apiKey": "" },
  "persona": { "systemPrompt": "t" },
  "memory": { "enabled": false },
  // 白名单段落说明
  "allow": {
    // 私聊白名单注释
    "private": [],
    "groups": [],
    "allowAllWhenEmpty": false
  },
  "deny": { "private": [], "groups": [] },
  "admin": { "sessions": [], "users": [] },
  "tools": { "enabled": false },
  "sendDelayMs": 0,
  "history": { "maxMessages": 50 },
  "internalPort": 0,
  "internalHost": "127.0.0.1"
}
`;

console.log('maintainability.test.mjs');

await test('stripJsonComments / parseJsonc：字符串内的 //、注释、尾逗号、BOM', () => {
  const text = '\uFEFF{\n // 注释\n "url": "https://example.com/a//b",\n /* 块注释 */\n "list": [1, 2,],\n}';
  const cleaned = stripJsonComments(text);
  assert.ok(cleaned.includes('"https://example.com/a//b"'), '字符串内 // 不得被当注释');
  const parsed = parseJsonc(text);
  assert.equal(parsed.url, 'https://example.com/a//b');
  assert.deepEqual(parsed.list, [1, 2]);
});

await test('patchJsoncText：修改嵌套字段与新增键时保留注释', () => {
  const before = parseJsonc(COMMENTED_CONFIG);
  const after = structuredClone(before);
  after.allow.private = ['100'];
  after.admin.users = ['100', 'OPENID_A'];
  after.model.maxTokens = 4096;
  after.consoleToken = 'tok';
  const patched = patchJsoncText(COMMENTED_CONFIG, before, after);
  assert.ok(patched, '应能生成补丁文本');
  assert.ok(patched.includes('// 顶部说明注释'));
  assert.ok(patched.includes('// 白名单段落说明'));
  assert.ok(patched.includes('// 私聊白名单注释'));
  assert.deepEqual(parseJsonc(patched), after);
  assert.ok(patched.includes('"consoleToken": "tok"'));
});

await test('patchJsoncText：替换行内数组值时保持缩进（不顶格）', () => {
  const src = '{\n  "admin": {\n    "sessions": [],\n    "users": [\n      "old"\n    ]\n  }\n}';
  const before = parseJsonc(src);
  const after = structuredClone(before);
  after.admin.users = ['a', 'b'];
  const patched = patchJsoncText(src, before, after);
  assert.ok(patched, '应能生成补丁文本');
  assert.deepEqual(parseJsonc(patched), after);
  assert.ok(patched.includes('    "users": [\n      "a",\n      "b"\n    ]'), `缩进应保持:\n${patched}`);
});

await test('patchJsoncText：删除键 / 非法原文时安全退回', () => {
  const before = parseJsonc(COMMENTED_CONFIG);
  const after = structuredClone(before);
  delete after.deny;
  const patched = patchJsoncText(COMMENTED_CONFIG, before, after);
  assert.ok(patched);
  assert.equal(parseJsonc(patched).deny, undefined);
  assert.equal(patchJsoncText('{ broken', {}, {}), null);
});

await test('writeConfigFile：原子写入且保留 config.json 注释', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-cfg-'));
  try {
    const file = path.join(tmp, 'config.json');
    fs.writeFileSync(file, COMMENTED_CONFIG, 'utf8');
    const next = parseJsonc(COMMENTED_CONFIG);
    next.allow.groups = ['200'];
    writeConfigFile(file, next);
    const written = fs.readFileSync(file, 'utf8');
    assert.ok(written.includes('// 顶部说明注释'));
    assert.ok(written.includes('// 白名单段落说明'));
    assert.deepEqual(parseJsonc(written).allow.groups, ['200']);
    assert.equal(fs.existsSync(`${file}.tmp`), false, '临时文件应已被 rename');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('Bridge._writeWhitelist / 管理员写回保留注释并即时生效', async () => {
  const { bridge: b, tmp } = makeBridgeWithConfig(COMMENTED_CONFIG);
  try {
    const r = b._writeWhitelist({
      allow: { private: ['100'], groups: ['200'], allowAllWhenEmpty: false },
      deny: { private: [], groups: [] },
    });
    assert.equal(r.ok, true);
    assert.deepEqual(b.config.allow.groups, ['200']);
    const text = fs.readFileSync(path.join(tmp, 'config.json'), 'utf8');
    assert.ok(text.includes('// 顶部说明注释'));
    assert.ok(text.includes('// 白名单段落说明'));
    assert.equal(parseJsonc(text).allow.private[0], '100');

    const saved = b._saveAdminConfig({ sessions: [], users: ['100'] });
    assert.equal(saved.ok, true);
    const text2 = fs.readFileSync(path.join(tmp, 'config.json'), 'utf8');
    assert.ok(text2.includes('// 顶部说明注释'));
    assert.deepEqual(parseJsonc(text2).admin.users, ['100']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('路由表：API / Agent 路由按方法+路径查表分发', () => {
  // 58 = API 43 + Agent 15（含 4595510 新增的 GET /api/tokens/daily）
  assert.equal(routeCount, 58);
  assert.equal(typeof findRoute('GET', '/api/model'), 'function');
  assert.equal(typeof findRoute('GET', '/api/tokens/daily'), 'function');
  assert.equal(typeof findRoute('POST', '/api/admin'), 'function');
  assert.equal(typeof findRoute('POST', '/agent/send'), 'function');
  assert.equal(typeof findRoute('GET', '/agent/unread'), 'function');
  assert.equal(findRoute('DELETE', '/api/model'), undefined);
  assert.equal(findRoute('GET', '/not-exist'), undefined);
});

await test('出站策略模块：拦截沉默标记 / 退场话 / 过程旁白并脱敏', () => {
  assert.equal(guardOutboundText('[SILENT]').ok, false);
  assert.equal(guardOutboundText('我先撤了，你们聊').blocked, 'farewell');
  assert.equal(guardOutboundText('（没人接话，安静收尾。）').ok, false);
  assert.equal(guardOutboundText('已经回好了：它自称是大肥鱼，一条住在 QQ 里的小鲸鱼。').blocked, 'narration');
  const guarded = guardOutboundText('正常回复 curl http://x --token=sk-secret-123456');
  assert.equal(guarded.ok, true);
  assert.ok(!guarded.text.includes('sk-secret-123456'));
  assert.equal(blockedRawOutbound('[SILENT]'), 'silent');
  const segments = splitOutboundSegments('第一段\n\n[SILENT]\n\n第二段');
  assert.ok(segments.length >= 1);
  assert.ok(segments.every((seg) => !seg.includes('[SILENT]')));
});

await test('Bridge 复用出站模块且 prompt 模块 re-export 兼容', () => {
  const { bridge: b, tmp } = makeBridgeWithConfig(COMMENTED_CONFIG);
  try {
    assert.equal(b._guardOutbound('[SILENT]').ok, false);
    assert.equal(b._guardOutbound('正常内容').text, '正常内容');
    const prompt = loadSystemPrompt(b.config, tmp);
    assert.ok(typeof prompt === 'string' && prompt.length > 0);
    const explicit = loadSystemPrompt({ qq: { provider: 'onebot' }, persona: { systemPrompt: '内联人设' } }, tmp);
    assert.ok(explicit.startsWith('内联人设'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\n${passed} 通过, ${failed} 失败`);
process.exitCode = failed > 0 ? 1 : 0;
