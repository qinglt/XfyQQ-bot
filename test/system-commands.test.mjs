// 系统指令测试：/sid /stats /zt /help 的解析、权限、渲染与入站路由。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Bridge } from '../src/bridge.js';
import {
  parseSystemCommand,
  isAdminOnlyCommand,
  isAdminMessage,
  hasAnyAdmin,
  normalizeAdminConfig,
  extractMentionedIds,
  resolveAdminTargets,
  formatSidReply,
  formatSessionStats,
  formatSessionKeyForDisplay,
  formatAdminChangeReply,
  collectServerStatus,
  formatServerStatus,
} from '../src/system-commands.js';

let passed = 0;
let failed = 0;
const pending = [];
function test(name, fn) {
  pending.push(async () => {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (error) { failed++; console.error('  ✗ ' + name, error); }
  });
}

const BASE_CONFIG = {
  qq: { wsUrl: 'ws://127.0.0.1:1', httpUrl: '', accessToken: '' },
  model: { provider: 'deepseek', model: 'deepseek-flash', apiKey: '', thinkingLevel: 'off', maxTokens: 512, baseUrl: 'https://api.deepseek.com' },
  persona: { systemPrompt: 'test' },
  memory: { enabled: true, maxRecords: 50, maxResults: 5, autoCaptureUtterance: true },
  allow: { private: ['100'], groups: ['200'], allowAllWhenEmpty: false },
  deny: { private: [], groups: [] },
  admin: { sessions: [], users: [] },
  tools: { enabled: false, sendWhitelist: [] },
  sendDelayMs: 0,
  ackMessage: '',
  maxTurnSeconds: 60,
  history: { maxMessages: 50 },
  internalPort: 0,
};

function makeBridge(overrides = {}) {
  const config = JSON.parse(JSON.stringify(BASE_CONFIG));
  Object.assign(config, overrides);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-cmd-'));
  const bridge = new Bridge({ config, rootDir: tmp });
  // /op /deop 会写回 config.json，测试环境在临时目录放一份配置
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
  const sent = [];
  bridge.bot = {
    connected: true,
    connectionState: 'connected',
    sendGroupMessage: async (gid, msg) => { sent.push({ kind: 'group', target: String(gid), text: msg }); },
    sendPrivateMessage: async (uid, msg) => { sent.push({ kind: 'private', target: String(uid), text: msg }); },
  };
  bridge.myQQId = '42';
  return { bridge, sent, tmp };
}

// ── 解析 ────────────────────────────────────────────────────────────────────

test('parseSystemCommand：基础与大小写', () => {
  assert.deepEqual(parseSystemCommand('/sid'), { name: 'sid', args: '' });
  assert.deepEqual(parseSystemCommand('  /STATS  '), { name: 'stats', args: '' });
  assert.deepEqual(parseSystemCommand('/zt'), { name: 'zt', args: '' });
  assert.deepEqual(parseSystemCommand('/help'), { name: 'help', args: '' });
  assert.deepEqual(parseSystemCommand('/op'), { name: 'op', args: '' });
  assert.deepEqual(parseSystemCommand('/deop g200 100'), { name: 'deop', args: 'g200 100' });
  assert.deepEqual(parseSystemCommand('/sid extra args'), { name: 'sid', args: 'extra args' });
});

test('parseSystemCommand：@ 与引用前缀、全角斜杠', () => {
  assert.equal(parseSystemCommand('[@42] /sid')?.name, 'sid');
  assert.equal(parseSystemCommand('[回复:123] [@42] /zt')?.name, 'zt');
  assert.equal(parseSystemCommand('@机器人 /stats')?.name, 'stats');
  assert.equal(parseSystemCommand('<@!bot123> /help')?.name, 'help');
  assert.equal(parseSystemCommand('／sid')?.name, 'sid');
});

test('parseSystemCommand：非系统指令不拦截', () => {
  assert.equal(parseSystemCommand('/sidxxx'), null);
  assert.equal(parseSystemCommand('/unknown'), null);
  assert.equal(parseSystemCommand('hello /sid'), null);
  assert.equal(parseSystemCommand('普通聊天'), null);
  assert.equal(parseSystemCommand(''), null);
  assert.equal(parseSystemCommand('/每日图 风景'), null);
});

// ── 管理员判定 ──────────────────────────────────────────────────────────────

test('isAdminMessage：sessions / users', () => {
  const config = { admin: { sessions: ['g200'], users: ['100'] } };
  assert.equal(isAdminMessage(config, 'g200', '999'), true);
  assert.equal(isAdminMessage(config, 'p999', '100'), true);
  assert.equal(isAdminMessage(config, 'g300', '999'), false);
  assert.equal(isAdminMessage({}, 'p100', '100'), false);
  assert.equal(isAdminOnlyCommand('op'), true);
  assert.equal(isAdminOnlyCommand('deop'), true);
  assert.equal(isAdminOnlyCommand('sid'), false);
});

test('normalizeAdminConfig / hasAnyAdmin', () => {
  assert.deepEqual(normalizeAdminConfig({ sessions: ['g200', 'g200', ' '], users: ['100', 100] }), { sessions: ['g200'], users: ['100'] });
  assert.deepEqual(normalizeAdminConfig(undefined), { sessions: [], users: [] });
  assert.equal(hasAnyAdmin({ admin: { sessions: [], users: [] } }), false);
  assert.equal(hasAnyAdmin({ admin: { sessions: ['g200'], users: [] } }), true);
});

test('resolveAdminTargets：必须带参数，仅支持 QQ 号/OpenID', () => {
  const empty = resolveAdminTargets({ action: 'op', args: '', message: {}, key: 'p100', senderId: '100' });
  assert.deepEqual(empty.targets, []);
  assert.equal(empty.explicit, false);

  const deopEmpty = resolveAdminTargets({ action: 'deop', args: '   ', message: {}, key: 'p100', senderId: '100' });
  assert.deepEqual(deopEmpty.targets, []);
  assert.equal(deopEmpty.explicit, false);

  const multi = resolveAdminTargets({ action: 'op', args: '123, OPENID_A，p300 g200 bad!!', message: {}, key: 'p100', senderId: '100' });
  assert.deepEqual(multi.targets, [
    { type: 'user', id: '123' },
    { type: 'user', id: 'OPENID_A' },
  ]);
  assert.deepEqual(multi.invalid, ['p300', 'g200', 'bad!!']);
  assert.equal(multi.explicit, true);
});

test('resolveAdminTargets：@ 文本只按 QQ 号解析，不读取消息 mentions', () => {
  const onebot = {
    raw: { message: [{ type: 'at', data: { qq: '42' } }, { type: 'at', data: { qq: '300' } }, { type: 'text', data: { text: ' /op' } }] },
  };
  const r1 = resolveAdminTargets({ action: 'op', args: '', message: onebot, key: 'g200', senderId: '100', excludeIds: ['42'] });
  assert.deepEqual(r1.targets, []);

  const official = { raw: { mentions: [{ member_openid: 'OPENID_A' }] } };
  const r2 = resolveAdminTargets({ action: 'op', args: '', message: official, key: 'g200', senderId: 'u1' });
  assert.deepEqual(r2.targets, []);

  const r3 = resolveAdminTargets({ action: 'op', args: '[@999] [CQ:at,qq=888] @777' });
  assert.deepEqual(r3.targets, [
    { type: 'user', id: '999' },
    { type: 'user', id: '888' },
    { type: 'user', id: '777' },
  ]);

  assert.deepEqual(extractMentionedIds(onebot, '', ['42']), ['300']);
});

test('formatAdminChangeReply：无参数用法、无变化与移除后无管理员', () => {
  const usage = formatAdminChangeReply({ action: 'op', explicit: false });
  assert.ok(usage.includes('用法：/op <QQ号或OpenID>'));
  assert.ok(usage.includes('只能设置用户为管理员'));

  const present = formatAdminChangeReply({
    action: 'op', explicit: true, present: [{ type: 'user', id: '100' }],
    after: { sessions: [], users: ['100'] },
  });
  assert.ok(present.includes('未添加任何管理员'));
  assert.ok(present.includes('已是管理员（跳过）：用户 100'));

  const removed = formatAdminChangeReply({
    action: 'deop', explicit: true, removed: [{ type: 'user', id: '100' }],
    after: { sessions: [], users: [] },
  });
  assert.ok(removed.includes('已移除管理员：用户 100'));
  assert.ok(removed.includes('当前管理员：0 个用户'));
  assert.ok(removed.includes('当前已无管理员'));
});

// ── 渲染 ────────────────────────────────────────────────────────────────────

test('formatSidReply：群聊与私聊只保留会话/成员信息，不含配置提示行', () => {
  const group = formatSidReply({ key: 'g200', message: { groupId: '200', userId: '100' }, isAdmin: true });
  const groupLines = group.split('\n');
  assert.equal(groupLines.length, 5);
  assert.ok(group.includes('当前会话 ID：g200'));
  assert.ok(group.includes('群号：200'));
  assert.ok(group.includes('管理员权限：是'));
  assert.ok(!group.includes('白名单配置'));
  assert.ok(!group.includes('管理员配置'));
  assert.ok(!group.includes('/op'));

  const priv = formatSidReply({ key: 'p100', message: { groupId: null, userId: '100' }, isAdmin: false });
  const privLines = priv.split('\n');
  assert.equal(privLines.length, 3);
  assert.ok(priv.includes('当前会话 ID：p100'));
  assert.ok(priv.includes('QQ 号：100'));
  assert.ok(priv.includes('管理员权限：否'));
  assert.ok(!priv.includes('白名单配置'));
  assert.ok(!priv.includes('管理员配置'));

  // 官方机器人发送者标识是 OpenID，不标成 QQ
  const official = formatSidReply({ key: 'pOPENID_A', message: { groupId: null, userId: 'OPENID_A' }, isAdmin: true, provider: 'official' });
  assert.ok(official.includes('OpenID：OPENID_A'));
  assert.ok(!official.includes('QQ 号'));
  const officialGroup = formatSidReply({ key: 'gGID', message: { groupId: 'GID', userId: 'OPENID_A' }, isAdmin: true, provider: 'official' });
  assert.ok(officialGroup.includes('发送者 OpenID：OPENID_A'));
});

test('formatSessionStats：无记录与有记录', () => {
  const { bridge } = makeBridge();
  const empty = formatSessionStats({ key: 'p100', ledger: bridge.ledger });
  assert.ok(empty.includes('暂无调用记录'));

  bridge.ledger.add('p100', { input: 1200, output: 300, cacheRead: 400 });
  bridge.ledger.add('p100', { input: 800, output: 200, cacheRead: 100 });
  bridge.ledger.add('p999', { input: 9999, output: 9999, cacheRead: 0 });
  const text = formatSessionStats({ key: 'p100', ledger: bridge.ledger, model: 'deepseek / deepseek-flash' });
  assert.ok(text.includes('本会话 Token 用量统计（p100）'));
  assert.ok(!text.includes('deepseek / deepseek-flash'), '首行不再显示模型名称');
  assert.ok(text.includes('请求次数：2'));
  assert.ok(text.includes('未命中输入：2,000'));
  assert.ok(text.includes('缓存命中：500'));
  assert.ok(text.includes('输出：500'));
  assert.ok(text.includes('总计：3,000 tokens'));
  assert.ok(text.includes('今日：2 次'));
  assert.ok(!text.includes('9999'));
});

test('formatSessionStats：长会话 ID 用省略号截断', () => {
  const longKey = 'p364B772196CD8EEC3994D461E41E46A7';
  assert.equal(formatSessionKeyForDisplay('p100'), 'p100');
  assert.equal(formatSessionKeyForDisplay(longKey), 'p364B77219……');
});

test('formatServerStatus：包含开机/运行时长、主机、负载、内存、磁盘、温度、会话，不含已移除项', () => {
  const info = collectServerStatus({
    stateDir: os.tmpdir(),
    config: { model: { provider: 'deepseek', model: 'deepseek-flash' } },
    provider: 'onebot',
    connected: true,
    connectionState: 'connected',
    myQQId: '123456',
    sessions: 3,
    busy: 1,
  });
  const text = formatServerStatus({
    ...info,
    disk: info.disk ?? { used: 1024 ** 3, total: 2 * 1024 ** 3, pct: 50 },
    temperatureC: Number.isFinite(info.temperatureC) ? info.temperatureC : 42.5,
  });
  const lines = text.split('\n');
  assert.equal(lines[0].startsWith('开机时长：'), true);
  assert.equal(lines[1].startsWith('运行时长：'), true);
  assert.ok(lines.some((l) => l.startsWith('主机：') && !l.includes('Node ')));
  assert.ok(lines.some((l) => l.startsWith('CPU：') || l.startsWith('内存：')));
  assert.ok(lines.some((l) => l.startsWith('内存：') && !l.includes('系统') && !l.includes('进程')));
  assert.ok(lines.some((l) => l.startsWith('磁盘：') && !l.includes('已用')));
  assert.ok(lines.some((l) => l.startsWith('温度：')));
  assert.ok(text.endsWith('会话：3 个（运行中 1）'));
  assert.ok(!lines.some((l) => l.startsWith('服务器状态')));
  assert.ok(!text.includes('QQ：'));
  assert.ok(!text.includes('模型：'));
  assert.ok(!text.includes('[object Object]'));
});

// ── 入站路由 ────────────────────────────────────────────────────────────────

test('handleIncoming：未放行群 @机器人 /sid 仍回复且不进入未读与仿真', async () => {
  const { bridge, sent } = makeBridge();
  let enqueued = 0;
  bridge._enqueueTurn = () => enqueued++;
  await bridge.handleIncoming({
    groupId: '300', userId: '999', text: '[@42] /sid', images: [], raw: {},
  });
  assert.equal(enqueued, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'group');
  assert.equal(sent[0].target, '300');
  assert.ok(String(sent[0].text).includes('当前会话 ID：g300'));
  assert.equal(bridge._runtimeFor('g300').unread.length, 0);
  assert.equal(bridge.socialV2.has('g300'), false);
});

test('handleIncoming：未放行群 @机器人 /zt 静默忽略（不回复）', async () => {
  const { bridge, sent } = makeBridge();
  await bridge.handleIncoming({ groupId: '300', userId: '999', text: '[@42] /zt', images: [], raw: {} });
  assert.equal(sent.length, 0);
});

test('handleIncoming：群聊系统指令未 @机器人不生效；@别人或 @全体 也不算', async () => {
  const { bridge, sent } = makeBridge({ admin: { sessions: [], users: ['100'] } });
  for (const text of ['/sid', '/stats', '/op 300', '/deop 100', '[@999] /sid', '[@all] /sid']) {
    await bridge.handleIncoming({ groupId: '200', userId: '100', text, images: [], raw: {} });
  }
  assert.equal(sent.length, 0);
  assert.deepEqual(bridge.config.admin.users, ['100']);
  // 私聊不需要 @：不受影响
  await bridge.handleIncoming({ groupId: null, userId: '100', text: '/sid', images: [], raw: {} });
  assert.equal(sent.length, 1);
  assert.ok(String(sent[0].text).includes('当前会话 ID：p100'));
});

test('handleIncoming：群聊系统指令可通过 OneBot at 消息段 @机器人', async () => {
  const { bridge, sent } = makeBridge({ admin: { sessions: [], users: ['100'] } });
  await bridge.handleIncoming({
    groupId: '200', userId: '100', text: '/zt', images: [],
    raw: { message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: ' /zt' } }] },
  });
  assert.equal(sent.length, 1);
  assert.ok(String(sent[0].text).includes('开机时长：'));
});

test('handleIncoming：白名单内非管理员 @机器人 /zt 提示无权限', async () => {
  const { bridge, sent } = makeBridge();
  await bridge.handleIncoming({ groupId: '200', userId: '100', text: '[@42] /zt', images: [], raw: {} });
  assert.equal(sent.length, 1);
  assert.ok(String(sent[0].text).includes('需要管理员权限'));
});

test('handleIncoming：管理员 @机器人 /zt 与 /stats 返回结果，且不触发 AI 回合', async () => {
  const { bridge, sent } = makeBridge({ admin: { sessions: [], users: ['100'] } });
  let enqueued = 0;
  bridge._enqueueTurn = () => enqueued++;
  bridge.ledger.add('g200', { input: 100, output: 50, cacheRead: 20 });
  await bridge.handleIncoming({ groupId: '200', userId: '100', text: '[@42] /zt', images: [], raw: {} });
  assert.ok(String(sent[0].text).includes('开机时长：'));
  // 绕过同一会话的回复冷却，验证下一条指令
  bridge._commandReplyAt.clear();
  await bridge.handleIncoming({ groupId: '200', userId: '100', text: '[@42] [回复:1] /stats', images: [], raw: {} });
  assert.equal(sent.length, 2);
  assert.ok(String(sent[1].text).includes('请求次数：1'));
  assert.ok(String(sent[1].text).includes('总计：170 tokens'));
  assert.equal(enqueued, 0);
  assert.equal(bridge.socialV2.has('g200'), false);
});

test('handleIncoming：私聊 /help 与未知斜杠命令回退原链路', async () => {
  const { bridge, sent } = makeBridge();
  await bridge.handleIncoming({ groupId: null, userId: '100', text: '/help', images: [], raw: {} });
  assert.equal(sent.length, 1);
  assert.ok(String(sent[0].text).includes('/sid'));
  assert.equal(bridge._runtimeFor('p100').unread.length, 0);

  let enqueued = null;
  bridge._enqueueTurn = (key, message, text) => { enqueued = { key, text }; };
  await bridge.handleIncoming({ groupId: null, userId: '100', text: '/每日图 风景', images: [], raw: {} });
  assert.equal(enqueued?.key, 'p100');
  assert.ok(enqueued.text.includes('/每日图 风景'));
});

test('handleIncoming：同会话指令回复限频', async () => {
  const { bridge, sent } = makeBridge();
  await bridge.handleIncoming({ groupId: '200', userId: '100', text: '[@42] /sid', images: [], raw: {} });
  await bridge.handleIncoming({ groupId: '200', userId: '100', text: '[@42] /help', images: [], raw: {} });
  assert.equal(sent.length, 1);
});

// ── /op、/deop ──────────────────────────────────────────────────────────────

test('handleIncoming：管理员列表为空时白名单私聊 /op <自己的QQ号> 认领首个管理员并落盘', async () => {
  const { bridge, sent, tmp } = makeBridge();
  assert.equal(hasAnyAdmin(bridge.config), false);
  await bridge.handleIncoming({ groupId: null, userId: '100', text: '/op 100', images: [], raw: {} });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'private');
  assert.ok(String(sent[0].text).includes('已添加管理员：用户 100'));
  assert.deepEqual(bridge.config.admin.users, ['100']);
  const raw = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
  assert.deepEqual(raw.admin.users, ['100']);
  assert.deepEqual(raw.admin.sessions, []);
  // 认领后立即拥有管理权限
  bridge._commandReplyAt.clear();
  await bridge.handleIncoming({ groupId: null, userId: '100', text: '/zt', images: [], raw: {} });
  assert.ok(String(sent[1].text).includes('开机时长：'));
});

test('handleIncoming：无参数 /op /deop 不生效；空管理员时私聊 /op 他人不能认领', async () => {
  const { bridge, sent } = makeBridge();
  await bridge.handleIncoming({ groupId: null, userId: '100', text: '/op', images: [], raw: {} });
  assert.ok(String(sent[0].text).includes('需要管理员权限'));
  assert.ok(String(sent[0].text).includes('/op 100'));
  assert.deepEqual(bridge.config.admin.users, []);

  bridge._commandReplyAt.clear();
  await bridge.handleIncoming({ groupId: null, userId: '100', text: '/op 300', images: [], raw: {} });
  assert.ok(String(sent[1].text).includes('需要管理员权限'));
  assert.deepEqual(bridge.config.admin.users, []);
});

test('handleIncoming：已有管理员时非管理员 /op 被拒绝', async () => {
  const { bridge, sent } = makeBridge({ admin: { sessions: [], users: ['100'] } });
  await bridge.handleIncoming({ groupId: '200', userId: '999', text: '[@42] /op 999', images: [], raw: {} });
  assert.equal(sent.length, 1);
  assert.ok(String(sent[0].text).includes('需要管理员权限'));
  assert.deepEqual(bridge.config.admin.users, ['100']);
});

test('handleIncoming：未放行会话 /op 静默忽略', async () => {
  const { bridge, sent } = makeBridge();
  await bridge.handleIncoming({ groupId: '300', userId: '999', text: '[@42] /op 999', images: [], raw: {} });
  assert.equal(sent.length, 0);
  assert.deepEqual(bridge.config.admin.users, []);
});

test('handleIncoming：管理员 /op 只添加用户（QQ号/OpenID），拒绝会话 ID 且不改动 sessions', async () => {
  const { bridge, sent, tmp } = makeBridge({ admin: { sessions: [], users: ['100'] } });
  await bridge.handleIncoming({
    groupId: '200', userId: '100',
    text: '[@42] /op 300 OPENID_A g300 p200 bad!!',
    images: [],
    raw: {},
  });
  const text = String(sent[0].text);
  assert.ok(text.includes('管理员配置已更新'));
  assert.ok(text.includes('用户 300'));
  assert.ok(text.includes('用户 OPENID_A'));
  assert.ok(text.includes('无效目标（跳过）：g300、p200、bad!!'));
  assert.deepEqual(bridge.config.admin.users, ['100', '300', 'OPENID_A']);
  assert.deepEqual(bridge.config.admin.sessions, []);
  const raw = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
  assert.deepEqual(raw.admin.users, ['100', '300', 'OPENID_A']);
  assert.deepEqual(raw.admin.sessions, []);
});

test('handleIncoming：管理员 /op 重复添加提示已是管理员', async () => {
  const { bridge, sent } = makeBridge({ admin: { sessions: [], users: ['100'] } });
  await bridge.handleIncoming({ groupId: null, userId: '100', text: '/op 100', images: [], raw: {} });
  assert.equal(sent.length, 1);
  assert.ok(String(sent[0].text).includes('已是管理员（跳过）：用户 100'));
});

test('handleIncoming：/deop 必须带参数；移除最后一个用户后提示无管理员', async () => {
  const { bridge, sent, tmp } = makeBridge({ admin: { sessions: [], users: ['100'] } });
  await bridge.handleIncoming({ groupId: '200', userId: '100', text: '[@42] /deop', images: [], raw: {} });
  assert.ok(String(sent[0].text).includes('用法：/deop <QQ号或OpenID>'));
  assert.deepEqual(bridge.config.admin, { sessions: [], users: ['100'] });

  bridge._commandReplyAt.clear();
  await bridge.handleIncoming({ groupId: '200', userId: '100', text: '[@42] /deop 100', images: [], raw: {} });
  const text = String(sent[1].text);
  assert.ok(text.includes('已移除管理员：用户 100'));
  assert.ok(text.includes('当前已无管理员'));
  assert.deepEqual(bridge.config.admin, { sessions: [], users: [] });
  const raw = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
  assert.deepEqual(raw.admin, { sessions: [], users: [] });
  // 已被移除，再发管理指令不再放行
  bridge._commandReplyAt.clear();
  await bridge.handleIncoming({ groupId: '200', userId: '100', text: '[@42] /deop 100', images: [], raw: {} });
  assert.ok(String(sent[2].text).includes('需要管理员权限'));
});

test('handleIncoming：/deop 指定目标只移除对应用户，会忽略会话 ID', async () => {
  const { bridge, sent } = makeBridge({ admin: { sessions: [], users: ['100', '300'] } });
  await bridge.handleIncoming({ groupId: '200', userId: '100', text: '[@42] /deop 300 g200 999', images: [], raw: {} });
  const text = String(sent[0].text);
  assert.ok(text.includes('已移除管理员：用户 300'));
  assert.ok(text.includes('不是管理员（跳过）：用户 999'));
  assert.ok(text.includes('无效目标（跳过）：g200'));
  assert.deepEqual(bridge.config.admin.users, ['100']);
  assert.deepEqual(bridge.config.admin.sessions, []);
});

test('handleIncoming：管理员配置写盘失败时不改运行态', async () => {
  const { bridge, sent } = makeBridge({ admin: { sessions: [], users: ['100'] } });
  bridge._writeConfigFile = () => { throw new Error('磁盘满'); };
  await bridge.handleIncoming({ groupId: null, userId: '100', text: '/op 300', images: [], raw: {} });
  const text = String(sent[0].text);
  assert.ok(text.includes('保存管理员配置失败：磁盘满'));
  assert.ok(text.includes('未做任何修改'));
  assert.deepEqual(bridge.config.admin.users, ['100']);
});

test('handleIncoming：官方机器人指令回复走被动回复但不引用原消息', async () => {
  const { bridge } = makeBridge();
  const calls = [];
  bridge.bot = {
    connected: true,
    connectionState: 'connected',
    sendText: async (args) => { calls.push(args); },
  };
  await bridge.handleIncoming({
    groupId: '300', userId: '999', text: '/sid', images: [], raw: {}, messageId: 'MSG-1', atMe: true,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].passive, true);
  assert.equal('quoteMessageId' in calls[0], false);
  assert.equal(calls[0].scene, 'group');
  assert.equal(calls[0].targetId, '300');
});

test('handleIncoming：官方机器人 /op 拒绝 QQ 号并提示用 OpenID，/deop 可清理旧 QQ 号', async () => {
  const officialQq = { ...BASE_CONFIG.qq, provider: 'official' };
  const { bridge, sent } = makeBridge({ qq: officialQq, admin: { sessions: [], users: ['100'] } });
  assert.equal(bridge._qqProvider(), 'official');

  await bridge.handleIncoming({ groupId: null, userId: '100', text: '/op 878879452', images: [], raw: {} });
  assert.equal(sent.length, 1);
  assert.ok(String(sent[0].text).includes('官方机器人不提供 QQ 号'));
  assert.ok(String(sent[0].text).includes('/sid'));
  assert.deepEqual(bridge.config.admin.users, ['100'], '未写入无效 QQ 号');

  // 已有旧 QQ 号条目允许 /deop 清理
  bridge.config.admin.users = ['100', '878879452'];
  bridge._commandReplyAt.clear();
  await bridge.handleIncoming({ groupId: null, userId: '100', text: '/deop 878879452', images: [], raw: {} });
  assert.equal(sent.length, 2);
  assert.deepEqual(bridge.config.admin.users, ['100']);
});

for (const run of pending) await run();
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
