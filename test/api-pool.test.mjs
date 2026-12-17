// API 池：规则校验/匹配/模板/解析/限频/持久化 + Bridge 消息拦截直出
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApiPool, normalizeRuleInput, sanitizeRuleForClient, matchRule, renderTemplate, getByPath, parseResponse, buildRequest, HEADER_MASK } from '../src/api-pool.js';
import { Bridge } from '../src/bridge.js';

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
      console.error(`    ${error?.stack ?? error}`);
    }
  };
  asyncs.push([name, wrapper()]);
}

console.log('api-pool.test.mjs');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-api-')), 'api-pool.json');
const fakeResponse = (body, status = 200) => ({ status, text: typeof body === 'string' ? body : JSON.stringify(body), contentType: 'application/json' });

test('规则校验：必填项与非法值', async () => {
  assert.throws(() => normalizeRuleInput({ keywords: ['a'], url: '' }), /URL 必填/);
  assert.throws(() => normalizeRuleInput({ keywords: ['a'], url: 'ftp://x' }), /http\/https/);
  assert.throws(() => normalizeRuleInput({ keywords: [], url: 'https://x.com' }), /关键词/);
  assert.throws(() => normalizeRuleInput({ keywords: ['['], url: 'https://x.com', matchMode: 'regex' }), /正则无效/);
  assert.throws(() => normalizeRuleInput({ keywords: ['a'], url: 'https://x.com', parseType: 'regex', parsePattern: '((' }), /解析正则无效/);
  assert.throws(() => normalizeRuleInput({ keywords: ['a'], url: 'https://x.com', dataType: 'video' }), /仅支持/);
  const rule = normalizeRuleInput({ keywords: '天气，运势\n天气', url: 'https://x.com/api', method: 'post', scopeType: 'groups', scopeIds: '1,2' });
  assert.deepEqual(rule.keywords, ['天气', '运势']);
  assert.equal(rule.method, 'POST');
  assert.equal(rule.scopeType, 'groups');
  assert.deepEqual(rule.scopeIds, ['1', '2']);
  assert.equal(rule.dataType, 'text');
  assert.equal(rule.requireAt, false);
  assert.equal(rule.fallthroughOnError, undefined);
  const imageRule = normalizeRuleInput({ keywords: ['图'], url: 'https://x.com', dataType: 'image', imagePath: 'data.image', requireAt: true });
  assert.equal(imageRule.dataType, 'image');
  assert.equal(imageRule.imagePath, 'data.image');
  assert.equal(imageRule.requireAt, true);
  assert.equal(imageRule.replyTemplate, '');
});

test('触发控制：必须 @/私聊、命令前缀', async () => {
  const atRule = normalizeRuleInput({ keywords: ['运势'], url: 'https://x.com', requireAt: true });
  assert.equal(matchRule(atRule, '运势', 'g1', { atMe: false }), null);
  assert.equal(matchRule(atRule, '运势', 'g1', {}), null);
  assert.equal(matchRule(atRule, '运势', 'g1', { atMe: true })?.keyword, '运势');
  assert.equal(matchRule(atRule, '运势', 'p1', {})?.keyword, '运势', '私聊天然满足 @ 条件');
  const freeRule = normalizeRuleInput({ keywords: ['运势'], url: 'https://x.com' });
  assert.equal(matchRule(freeRule, '运势', 'g1', { atMe: false })?.keyword, '运势');

  const cmd = normalizeRuleInput({ keywords: ['/天气'], url: 'https://x.com', matchMode: 'command' });
  const hit = matchRule(cmd, '  /天气 北京 朝阳 ', 'g1');
  assert.equal(hit?.keyword, '/天气');
  assert.equal(hit?.rest, '北京 朝阳');
  assert.equal(matchRule(cmd, '/天气', 'g1')?.rest, '');
  assert.equal(matchRule(cmd, '/天气预报', 'g1'), null, '关键词后必须空白或结束');
  assert.equal(matchRule(cmd, '查/天气 北京', 'g1'), null, '命令必须在开头');
  const en = normalizeRuleInput({ keywords: ['/Weather'], url: 'https://x.com', matchMode: 'command' });
  assert.equal(matchRule(en, '/weather beijing', 'p1')?.rest, 'beijing');
});

test('匹配：contains / exact / prefix / regex 与范围', async () => {
  const r = normalizeRuleInput({ keywords: ['运势'], url: 'https://x.com', matchMode: 'contains' });
  assert.equal(matchRule(r, '今日运势 查询', 'g1')?.keyword, '运势');
  assert.equal(matchRule(r, '今日运势 查询', 'g1')?.rest, '查询');
  assert.equal(matchRule(r, 'hello', 'g1'), null);
  const exact = normalizeRuleInput({ keywords: ['运势'], url: 'https://x.com', matchMode: 'exact' });
  assert.equal(matchRule(exact, '运势', 'p1')?.rest, '');
  assert.equal(matchRule(exact, '运势好', 'p1'), null);
  const prefix = normalizeRuleInput({ keywords: ['查'], url: 'https://x.com', matchMode: 'prefix' });
  assert.equal(matchRule(prefix, '查天气 北京', 'g1')?.rest, '天气 北京');
  const regex = normalizeRuleInput({ keywords: ['天气\\s*(.+)'], url: 'https://x.com', matchMode: 'regex' });
  assert.equal(matchRule(regex, '今天天气 北京晴', 'g1')?.matchText, '天气 北京晴');
  const gOnly = normalizeRuleInput({ keywords: ['运势'], url: 'https://x.com', scopeType: 'groups' });
  assert.equal(matchRule(gOnly, '运势', 'g9')?.keyword, '运势');
  assert.equal(matchRule(gOnly, '运势', 'p9'), null);
  const limited = normalizeRuleInput({ keywords: ['运势'], url: 'https://x.com', scopeType: 'groups', scopeIds: '123' });
  assert.equal(matchRule(limited, '运势', 'g123')?.keyword, '运势');
  assert.equal(matchRule(limited, '运势', 'g999'), null);
  const disabled = { ...r, enabled: false };
  assert.equal(matchRule(disabled, '运势', 'g1'), null);
});

test('模板与请求组装：GET 查询编码 / POST JSON 转义', async () => {
  const vars = { text: '天气 "北京"', keyword: '天气', rest: ' "北京"', userId: '100', sender: '张三', sessionKey: 'g200' };
  assert.equal(renderTemplate('{keyword}：{rest}', vars), '天气： "北京"');
  assert.equal(renderTemplate('{"q":"{rest}"}', vars, { jsonEscape: true }), '{"q":" \\"北京\\""}');
  const getRule = normalizeRuleInput({
    keywords: ['天气'], url: 'https://api.example.com/w?q={rest}',
    query: { uid: '{userId}', token: 'sec' }, headers: { 'x-user': '{sender}', Host: 'evil' },
  });
  const req = buildRequest(getRule, vars);
  assert.match(req.url, /^https:\/\/api\.example\.com\/w\?q=/);
  assert.ok(req.url.includes(encodeURIComponent('"北京"')));
  assert.ok(req.url.includes('uid=100'));
  assert.equal(req.headers['x-user'], '张三');
  assert.equal(req.headers.Host, undefined);
  assert.equal(req.body, undefined);

  const postRule = normalizeRuleInput({
    keywords: ['天气'], url: 'https://api.example.com/w', method: 'POST', body: '{"msg":"{rest}","u":"{userId}"}',
  });
  const post = buildRequest(postRule, vars);
  assert.equal(post.method, 'POST');
  assert.equal(post.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(post.body), { msg: ' "北京"', u: '100' });
});

test('解析：JSON 路径 / 纯文本 / 正则', async () => {
  assert.equal(getByPath({ data: { list: [{ title: 'A' }] } }, 'data.list[0].title'), 'A');
  assert.equal(getByPath({ data: { text: 'ok' } }, '$.data.text'), 'ok');
  assert.deepEqual(getByPath({ a: 1 }, ''), { a: 1 });
  assert.equal(parseResponse({ parseType: 'json', parsePath: 'data.text' }, '{"data":{"text":"大吉"}}'), '大吉');
  assert.equal(parseResponse({ parseType: 'json', parsePath: 'data.n' }, '{"data":{"n":3}}'), '3');
  assert.equal(parseResponse({ parseType: 'text' }, '  纯文本  '), '纯文本');
  assert.equal(parseResponse({ parseType: 'regex', parsePattern: '结果[：:]\\s*(.+)', parseGroup: 1 }, 'xx结果：大吉大利'), '大吉大利');
  assert.throws(() => parseResponse({ parseType: 'json', parsePath: 'data.text' }, 'not json'), /合法 JSON/);
  assert.throws(() => parseResponse({ parseType: 'json', parsePath: 'data.missing' }, '{"data":{}}'), /未命中/);
  assert.throws(() => parseResponse({ parseType: 'regex', parsePattern: 'abc', parseGroup: 1 }, 'zzz'), /未匹配/);
});

test('执行：GET/POST、错误状态、回复模板与长度截断', async () => {
  const calls = [];
  const pool = new ApiPool(tmpFile(), {
    fetchImpl: async (url, opts) => { calls.push({ url, opts }); return fakeResponse({ data: { text: '大吉' } }); },
  });
  const rule = pool.saveRule({ name: '运势', keywords: ['运势'], url: 'https://api.example.com/?q={rest}', parseType: 'json', parsePath: 'data.text', replyTemplate: '今日运势：{value}（{keyword}）' });
  const res = await pool.execute(pool.get(rule.id), { text: '运势 北京', keyword: '运势', rest: '北京' });
  assert.equal(res.reply, '今日运势：大吉（运势）');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.method, 'GET');
  assert.match(calls[0].url, /q=%E5%8C%97%E4%BA%AC/);

  const postRule = pool.saveRule({ name: 'p', keywords: ['p'], url: 'https://api.example.com/p', method: 'POST', body: '{"q":"{text}"}', parseType: 'text' });
  await pool.execute(pool.get(postRule.id), { text: 'a"b' });
  assert.equal(calls[1].opts.method, 'POST');
  assert.equal(calls[1].opts.body, '{"q":"a\\"b"}');

  const bad = new ApiPool(tmpFile(), { fetchImpl: async () => fakeResponse('err', 500) });
  const badRule = bad.saveRule({ keywords: ['x'], url: 'https://api.example.com/x', parseType: 'text' });
  await assert.rejects(() => bad.execute(bad.get(badRule.id), { text: 'x' }), /HTTP 500/);

  const long = new ApiPool(tmpFile(), { fetchImpl: async () => fakeResponse({ v: 'x'.repeat(3000) }) });
  const longRule = long.saveRule({ keywords: ['x'], url: 'https://api.example.com/x', parseType: 'json', parsePath: 'v' });
  const out = await long.execute(long.get(longRule.id), { text: 'x' });
  assert.equal(out.reply.length, 2001);
});

test('返回类型：图片 / 图文解析与地址校验', async () => {
  const make = (body, rule) => {
    const pool = new ApiPool(tmpFile(), { fetchImpl: async () => fakeResponse(body) });
    const saved = pool.saveRule({ name: 'img', keywords: ['图'], url: 'https://api.example.com/img', ...rule });
    return pool.execute(pool.get(saved.id), { text: '图 北京', rest: '北京' });
  };
  const img = await make({ data: { image: 'https://cdn.example.com/a.png?x=1' } }, { dataType: 'image', parseType: 'json', parsePath: 'data.image' });
  assert.equal(img.replyType, 'image');
  assert.equal(img.imageUrl, 'https://cdn.example.com/a.png?x=1');
  assert.equal(img.reply, '');
  const imgByPath = await make({ data: { image: 'https://cdn.example.com/b.png' } }, { dataType: 'image', imagePath: 'data.image', parseType: 'text' });
  assert.equal(imgByPath.imageUrl, 'https://cdn.example.com/b.png');

  const mixed = await make({ data: { image: 'https://cdn.example.com/c.png', text: '今日大吉' } }, {
    dataType: 'image_text', imagePath: 'data.image', parseType: 'json', parsePath: 'data.text', replyTemplate: '今日运势：{value}',
  });
  assert.equal(mixed.replyType, 'image_text');
  assert.equal(mixed.imageUrl, 'https://cdn.example.com/c.png');
  assert.equal(mixed.reply, '今日运势：今日大吉');
  assert.equal(mixed.text, '今日运势：今日大吉');

  // 图文且未填 imagePath：解析结果即图片地址；默认模板 {value} 不会把 URL 当文字重复发
  const mixedNoPath = await make({ url: 'https://cdn.example.com/d.png' }, { dataType: 'image_text', parseType: 'json', parsePath: 'url', replyTemplate: '{value}' });
  assert.equal(mixedNoPath.imageUrl, 'https://cdn.example.com/d.png');
  assert.equal(mixedNoPath.reply, '');
  const mixedCaption = await make({ url: 'https://cdn.example.com/e.png' }, { dataType: 'image_text', parseType: 'json', parsePath: 'url', replyTemplate: '每日一图' });
  assert.equal(mixedCaption.reply, '每日一图');

  await assert.rejects(() => make({ data: { image: 'ftp://cdn/a.png' } }, { dataType: 'image', parseType: 'json', parsePath: 'data.image' }), /http\/https/);
  await assert.rejects(() => make({ data: { image: 'javascript:alert(1)' } }, { dataType: 'image', parseType: 'json', parsePath: 'data.image' }), /http\/https/);
  await assert.rejects(() => make({ data: { text: '没有图片' } }, { dataType: 'image_text', parseType: 'json', parsePath: 'data.text', imagePath: 'data.image', replyTemplate: '{value}' }), /图片 JSON 路径未命中/);
  await assert.rejects(() => make('not json', { dataType: 'image', imagePath: 'data.image', parseType: 'text' }), /不是合法 JSON/);
});

test('接口直接返回二进制图片：图片/图文/魔数识别/文本提示', async () => {
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(64, 1)]);
  const imageFetch = async () => ({
    status: 200, contentType: 'image/png', buffer: png, text: png.toString('utf8'), truncated: false,
  });
  const pool = new ApiPool(tmpFile(), { fetchImpl: imageFetch });
  const saved = pool.saveRule({ name: '直出图', keywords: ['/图'], url: 'https://api.example.com/pic', dataType: 'image' });
  const out = await pool.execute(pool.get(saved.id), {});
  assert.equal(out.replyType, 'image');
  assert.equal(out.imageInline, true);
  assert.equal(out.imageMime, 'image/png');
  assert.equal(out.imageBytes, png.length);
  assert.equal(out.imageUrl, 'data:image/png;base64,' + png.toString('base64'));
  assert.equal(out.value, '');
  assert.equal(out.reply, '');

  // 未给 Content-Type 时按 PNG 魔数识别
  const sniff = new ApiPool(tmpFile(), { fetchImpl: async () => ({ status: 200, contentType: 'application/octet-stream', buffer: png, truncated: false }) });
  sniff.saveRule({ name: '嗅探', keywords: ['/图'], url: 'https://api.example.com/pic', dataType: 'image' });
  const sniffOut = await sniff.execute(sniff.rules[0], {});
  assert.equal(sniffOut.imageMime, 'image/png');
  assert.equal(sniffOut.imageUrl.startsWith('data:image/png;base64,'), true);

  // 图文 + 静态说明模板；含 {value} 的模板因无文字可解析被丢弃
  const staticMixed = await pool.test({ name: '图文', keywords: ['/图'], url: 'https://api.example.com/pic', dataType: 'image_text', replyTemplate: '每日一图' }, { text: '/图' });
  assert.equal(staticMixed.replyType, 'image_text');
  assert.equal(staticMixed.reply, '每日一图');
  assert.equal(staticMixed.imageInline, true);
  assert.equal(staticMixed.imageUrl, '', '测试结果不回传巨大的 data URL');
  const dynamicMixed = await pool.test({ name: '图文', keywords: ['/图'], url: 'https://api.example.com/pic', dataType: 'image_text', replyTemplate: '图：{value}' }, { text: '/图' });
  assert.equal(dynamicMixed.replyType, 'image');
  assert.equal(dynamicMixed.reply, '');

  // 返回类型仍为文本：给出明确提示而不是 JSON 解析错误
  const textRule = pool.saveRule({ name: '文本', keywords: ['/文'], url: 'https://api.example.com/t', parseType: 'json', dataType: 'text' });
  await assert.rejects(() => pool.execute(pool.get(textRule.id), {}), /接口直接返回图片（image\/png）/);

  // JPEG 魔数 + 截断保护
  const jpeg = Buffer.from('ffd8ffe000104a464946', 'hex');
  let receivedOpts;
  const jpegPool = new ApiPool(tmpFile(), { fetchImpl: async (url, opts) => { receivedOpts = opts; return { status: 200, contentType: 'application/octet-stream', buffer: jpeg, truncated: false }; } });
  jpegPool.saveRule({ name: 'jpg', keywords: ['/jpg'], url: 'https://api.example.com/jpg', dataType: 'image' });
  const jpgOut = await jpegPool.execute(jpegPool.rules[0], {});
  assert.equal(jpgOut.imageMime, 'image/jpeg');
  assert.equal(receivedOpts.rawBuffer, true);
  assert.equal(receivedOpts.maxBytes, 4 * 1024 * 1024);

  const big = new ApiPool(tmpFile(), { fetchImpl: async () => ({ status: 200, contentType: 'image/png', buffer: png, truncated: true }) });
  big.saveRule({ name: '大图', keywords: ['/图'], url: 'https://api.example.com/pic', dataType: 'image' });
  await assert.rejects(() => big.execute(big.rules[0], {}), /图片响应过大/);
});

test('持久化与打码：保存/列表/编辑保留旧密钥/删除', async () => {
  const file = tmpFile();
  const pool = new ApiPool(file);
  const saved = pool.saveRule({
    name: '天气', keywords: ['天气'], url: 'https://api.example.com/w',
    headers: { Authorization: 'Bearer super-secret-token', 'X-Trace': '1' },
    query: { key: 'q-secret-key' },
  });
  assert.equal(saved.headers.Authorization, HEADER_MASK);
  assert.equal(saved.headers['X-Trace'], '1');
  assert.equal(saved.query.key, HEADER_MASK);
  const rawOnDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rawOnDisk.rules[0].headers.Authorization, 'Bearer super-secret-token');

  // 重新加载并原样回传打码值（编辑其他字段）——旧密钥必须保留
  const pool2 = new ApiPool(file);
  const edited = pool2.saveRule({ ...pool2.list()[0], name: '天气2' });
  assert.equal(edited.name, '天气2');
  assert.equal(edited.headers.Authorization, HEADER_MASK);
  const raw2 = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw2.rules[0].headers.Authorization, 'Bearer super-secret-token');
  assert.equal(raw2.rules[0].query.key, 'q-secret-key');

  const toggled = pool2.toggle(edited.id);
  assert.equal(toggled.enabled, false);
  assert.equal(pool2.list()[0].enabled, false);
  pool2.toggle(edited.id);
  assert.equal(pool2.list()[0].enabled, true);
  pool2.deleteRule(edited.id);
  assert.equal(pool2.list().length, 0);
  assert.equal(new ApiPool(file).list().length, 0);
});

test('限频与冷却：按规则+会话独立计数，冷却期与每分钟上限', async () => {
  let now = 1_000_000;
  const pool = new ApiPool(tmpFile(), { now: () => now, fetchImpl: async () => fakeResponse({ v: 'ok' }) });
  const rule = pool.saveRule({ name: 'r', keywords: ['运势'], url: 'https://api.example.com/x', parseType: 'json', parsePath: 'v', cooldownMs: 5000, maxPerMinute: 2 });
  const call = (sessionKey) => pool.dispatch({ text: '运势', sessionKey, sender: 'u', userId: '1' });
  let r = await call('g1');
  assert.equal(r.status, 'ok');
  r = await call('g1');
  assert.equal(r.status, 'throttled'); // 冷却中
  assert.equal(r.handled, true);
  r = await call('g2');
  assert.equal(r.status, 'ok'); // 其他会话互不影响
  now += 6000;
  r = await call('g1');
  assert.equal(r.status, 'ok');
  now += 6000; // 冷却已过，但 60s 内已 2 次（达到每分钟上限）
  r = await call('g1');
  assert.equal(r.status, 'throttled');
  now += 60_000;
  r = await call('g1');
  assert.equal(r.status, 'ok');
  const logs = pool.logs.map((l) => l.status);
  assert.ok(logs.includes('throttled'));
  assert.equal(pool.get(rule.id).hits, 4);
});

test('dispatch：命中后出错不回退 AI，记录错误且不发生 AI 链路', async () => {
  const pool = new ApiPool(tmpFile(), { fetchImpl: async () => { throw new Error('boom'); } });
  const rule = pool.saveRule({ name: 'a', keywords: ['a'], url: 'https://api.example.com/a', parseType: 'text' });
  const r = await pool.dispatch({ text: 'a', sessionKey: 'g1' });
  assert.equal(r.handled, true, '命中后失败也视为已处理，不回退 AI');
  assert.equal(r.status, 'error');
  assert.ok(pool.logs.some((l) => l.status === 'error' && /boom/.test(l.error)));
  assert.equal(pool.get(rule.id).hits, 0);

  // 必须 @/私聊：未 @ 的群消息不命中，交给后续链路（handled=false）
  const atPool = new ApiPool(tmpFile(), { fetchImpl: async () => fakeResponse({ data: { text: 'ok' } }) });
  atPool.saveRule({ name: 'at', keywords: ['运势'], url: 'https://api.example.com/a', parseType: 'json', parsePath: 'data.text', requireAt: true });
  const noAt = await atPool.dispatch({ text: '运势', sessionKey: 'g1', atMe: false });
  assert.equal(noAt.handled, false);
  const withAt = await atPool.dispatch({ text: '运势', sessionKey: 'g1', atMe: true });
  assert.equal(withAt.handled, true);
  assert.equal(withAt.status, 'ok');
});

test('Bridge 集成：命中后直出文本、不进入未读/AI；token 已脱敏登记', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-api-br-'));
  fs.mkdirSync(path.join(tmp, 'roles'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'roles', 'default.md'), '测试');
  const ruleFile = path.join(tmp, 'api-pool.json');
  fs.writeFileSync(ruleFile, JSON.stringify({ version: 1, rules: [{
    id: 'api_test', name: '运势', enabled: true, url: 'https://api.example.com/fortune?q={rest}', method: 'GET',
    headers: { Authorization: 'Bearer api-super-secret-token' }, query: {}, body: '',
    keywords: ['运势'], matchMode: 'contains', scopeType: 'all', scopeIds: [],
    dataType: 'text', parseType: 'json', parsePath: 'data.text', parsePattern: '', parseGroup: 1,
    replyTemplate: '今日：{value}', cooldownMs: 0, maxPerMinute: 0, fallthroughOnError: false,
  }] }));
  const config = {
    qq: { wsUrl: 'ws://127.0.0.1:1', httpUrl: '', accessToken: '' },
    model: { provider: 'deepseek', model: 'deepseek-flash', apiKey: 'sk-x', baseUrl: 'https://api.deepseek.com' },
    persona: { systemPrompt: '', systemPromptFile: 'roles/default.md' },
    memory: { enabled: false },
    socialV2: { enabled: false },
    socialV1: { enabled: false },
    allow: { private: [], groups: ['200'] },
    deny: { private: [], groups: [] },
    tools: { enabled: false },
    sendDelayMs: 0,
    maxTurnSeconds: 300,
    history: { maxMessages: 120, summarize: true },
    internalPort: 0, internalHost: '127.0.0.1',
  };
  const sent = [];
  const bot = {
    protocol: 'onebot',
    async sendGroupMessage(groupId, message) { sent.push({ groupId, message }); },
    async sendPrivateMessage(userId, message) { sent.push({ userId, message }); },
  };
  const bridge = new Bridge({ config, rootDir: tmp, deps: { bot } });
  assert.ok(bridge.knownTokens.has('api-super-secret-token'));
  bridge.running = true;
  let fetched = null;
  bridge.apiPool.fetchImpl = async (url, opts) => {
    fetched = { url, opts };
    // 响应里故意包含 API Key，验证出站前被精确脱敏
    return fakeResponse({ data: { text: '大吉 api-super-secret-token' } });
  };
  await bridge.handleIncoming({ groupId: '200', userId: '100', senderName: '张三', text: '今日运势 北京', messageId: 'm1', images: [], raw: {} });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].groupId, '200');
  assert.equal(sent[0].message, '今日：大吉 [已脱敏]');
  assert.equal(fetched.opts.headers.Authorization, 'Bearer api-super-secret-token');
  assert.match(fetched.url, /q=%E5%8C%97%E4%BA%AC/);
  // 命中消息不写入未读队列（不会投喂给 AI / 仿真）
  const runtime = bridge._runtimeFor('g200');
  assert.equal(runtime.unread.length, 0);
  assert.equal(bridge.apiPool.logs[0].status, 'ok');

  // 未命中关键词 → 不调用 API、正常继续原链路（进入未读队列）
  bridge.apiPool.fetchImpl = async () => { throw new Error('should not be called'); };
  await bridge.handleIncoming({ groupId: '200', userId: '100', senderName: '张三', text: '随便聊聊', messageId: 'm2', images: [], raw: {} });
  assert.equal(sent.length, 1);
  assert.equal(bridge._runtimeFor('g200').unread.length, 1);
});

test('Bridge 集成：图片/图文回复（OneBot 图文消息段、官方 sendImage）与必须 @', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-api-img-'));
  fs.mkdirSync(path.join(tmp, 'roles'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'roles', 'default.md'), '测试');
  const ruleFile = path.join(tmp, 'api-pool.json');
  fs.writeFileSync(ruleFile, JSON.stringify({ version: 1, rules: [{
    id: 'api_img', name: '每日图', enabled: true, url: 'https://api.example.com/img?q={rest}', method: 'GET',
    headers: {}, query: {}, body: '', keywords: ['/每日图'], matchMode: 'command',
    scopeType: 'all', scopeIds: [], requireAt: true, dataType: 'image_text', imagePath: 'data.image',
    parseType: 'json', parsePath: 'data.text', parsePattern: '', parseGroup: 1,
    replyTemplate: '今日：{value}', cooldownMs: 0, maxPerMinute: 0,
  }] }));
  const config = {
    qq: { wsUrl: 'ws://127.0.0.1:1', httpUrl: '', accessToken: '' },
    model: { provider: 'deepseek', model: 'deepseek-flash', apiKey: 'sk-x', baseUrl: 'https://api.deepseek.com' },
    persona: { systemPrompt: '', systemPromptFile: 'roles/default.md' },
    memory: { enabled: false }, socialV2: { enabled: false }, socialV1: { enabled: false },
    allow: { private: [], groups: ['200'] }, deny: { private: [], groups: [] }, tools: { enabled: false },
    sendDelayMs: 0, maxTurnSeconds: 300, history: { maxMessages: 120, summarize: true },
    internalPort: 0, internalHost: '127.0.0.1',
  };
  const sent = [];
  let fetchCount = 0;
  const bot = {
    protocol: 'onebot',
    async sendGroupMessage(groupId, message) { sent.push({ groupId, message }); },
    async sendPrivateMessage(userId, message) { sent.push({ userId, message }); },
  };
  const bridge = new Bridge({ config, rootDir: tmp, deps: { bot } });
  bridge.running = true;
  bridge.apiPool.fetchImpl = async () => {
    fetchCount++;
    return fakeResponse({ data: { image: 'https://cdn.example.com/day.png', text: '晴' } });
  };

  // 群聊未 @：不命中 API 规则、不调用接口
  await bridge.handleIncoming({ groupId: '200', userId: '100', senderName: '张三', text: '/每日图 风景', messageId: 'm1', images: [], raw: {} });
  assert.equal(fetchCount, 0);
  assert.equal(sent.length, 0);

  // OneBot 只 @全体：不算 @ 机器人，不触发「必须 @」规则，也不会进入普通响应
  await bridge.handleIncoming({
    groupId: '200', userId: '100', senderName: '张三', text: '/每日图 风景', messageId: 'm1all', images: [],
    raw: { message: [{ type: 'at', data: { qq: 'all' } }, { type: 'text', data: { text: ' /每日图 风景' } }] },
  });
  assert.equal(fetchCount, 0);
  assert.equal(sent.length, 0);

  // 群聊 @ 后命中：OneBot 单条消息段（文字 + 图片）
  await bridge.handleIncoming({ groupId: '200', userId: '100', senderName: '张三', text: '/每日图 风景', messageId: 'm2', atMe: true, images: [], raw: {} });
  assert.equal(fetchCount, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].message, [
    { type: 'text', data: { text: '今日：晴' } },
    { type: 'image', data: { file: 'https://cdn.example.com/day.png' } },
  ]);

  // 官方通道：调用 sendImage(imageUrl, caption)
  const officialSent = [];
  const officialBot = {
    protocol: 'official',
    sendText: async () => ({ id: 'OUT_T' }),
    sendImage: async (args) => { officialSent.push(args); return { id: 'OUT_I' }; },
  };
  const bridge2 = new Bridge({ config, rootDir: tmp, deps: { bot: officialBot } });
  bridge2.running = true;
  bridge2.apiPool.fetchImpl = bridge.apiPool.fetchImpl;

  // 「必须 @ 机器人」严格判定：@全体 / @其他成员不算，只有真正 @ 机器人才算
  bridge.myQQId = '999';
  const onebotAt = (qq) => ({ groupId: '200', text: '/每日图 风景', raw: { message: [{ type: 'at', data: { qq } }, { type: 'text', data: { text: ' /每日图 风景' } }] } });
  assert.equal(bridge._isDirectBotMention(onebotAt('all')), false, 'OneBot @全体不算 @机器人');
  assert.equal(bridge._isDirectBotMention(onebotAt('888')), false, 'OneBot @其他成员不算 @机器人');
  assert.equal(bridge._isDirectBotMention(onebotAt('999')), true, 'OneBot 真正 @机器人算');
  assert.equal(bridge2._isDirectBotMention({ groupId: '200', atMe: true, raw: { content: '<@all> /每日图 风景', mentions: [{ scope: 'all' }] } }), false, '官方 @全体不算 @机器人');
  assert.equal(bridge2._isDirectBotMention({ groupId: '200', atMe: true, raw: { content: '/每日图 风景', mentions: [{ scope: 'all', is_you: true }] } }), false, '官方 @全体 is_you=true + scope=all 不算 @机器人');
  assert.equal(bridge2._isDirectBotMention({ groupId: '200', atMe: true, raw: { content: '/每日图 风景', mentions: [{ scope: 'single', is_you: true }] } }), true, '官方 is_you 算 @机器人');

  // 官方 @全体 消息：不调用 API、不发送
  await bridge2.handleIncoming({
    groupId: '200', userId: '100', senderName: '张三', text: '/每日图 风景', messageId: 'm3all', atMe: false, images: [],
    raw: { content: '/每日图 风景', mentions: [{ scope: 'all', is_you: true }] },
  });
  assert.equal(fetchCount, 1, '官方 @全体 不触发必须 @ 的 API 规则');
  assert.equal(officialSent.length, 0);

  await bridge2.handleIncoming({ groupId: '200', userId: '100', senderName: '张三', text: '/每日图 风景', messageId: 'm3', atMe: true, images: [], raw: {} });
  assert.equal(officialSent.length, 1);
  assert.equal(officialSent[0].scene, 'group');
  assert.equal(officialSent[0].targetId, '200');
  assert.equal(officialSent[0].imageUrl, 'https://cdn.example.com/day.png');
  assert.equal(officialSent[0].caption, '今日：晴');
  assert.equal(officialSent[0].passive, true);
});

test('Bridge 集成：接口直出二进制图片（OneBot base64:// 消息段、官方 data URL）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-api-bin-'));
  fs.mkdirSync(path.join(tmp, 'roles'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'roles', 'default.md'), '测试');
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(32, 2)]);
  const rule = {
    id: 'api_bin', name: '直出图', enabled: true, url: 'https://api.example.com/bin', method: 'GET',
    headers: {}, query: {}, body: '', keywords: ['/直出图'], matchMode: 'command',
    scopeType: 'all', scopeIds: [], dataType: 'image', parseType: 'json',
    replyTemplate: '', cooldownMs: 0, maxPerMinute: 0,
  };
  fs.writeFileSync(path.join(tmp, 'api-pool.json'), JSON.stringify({ version: 1, rules: [rule] }));
  const config = {
    qq: { wsUrl: 'ws://127.0.0.1:1', httpUrl: '', accessToken: '' },
    model: { provider: 'deepseek', model: 'deepseek-flash', apiKey: 'sk-x', baseUrl: 'https://api.deepseek.com' },
    persona: { systemPrompt: '', systemPromptFile: 'roles/default.md' },
    memory: { enabled: false }, socialV2: { enabled: false }, socialV1: { enabled: false },
    allow: { private: [], groups: ['200'] }, deny: { private: [], groups: [] }, tools: { enabled: false },
    sendDelayMs: 0, maxTurnSeconds: 300, history: { maxMessages: 120, summarize: true },
    internalPort: 0, internalHost: '127.0.0.1',
  };
  const binFetch = async () => ({ status: 200, contentType: 'image/png', buffer: png, truncated: false });
  const sent = [];
  const onebotBot = {
    protocol: 'onebot',
    async sendGroupMessage(groupId, message) { sent.push({ groupId, message }); },
    async sendPrivateMessage(userId, message) { sent.push({ userId, message }); },
  };
  const bridge = new Bridge({ config, rootDir: tmp, deps: { bot: onebotBot } });
  bridge.running = true;
  bridge.apiPool.fetchImpl = binFetch;
  await bridge.handleIncoming({ groupId: '200', userId: '100', senderName: '张三', text: '/直出图', messageId: 'm1', images: [], raw: {} });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].message, [
    { type: 'image', data: { file: 'base64://' + png.toString('base64') } },
  ]);

  const officialSent = [];
  const officialBot = {
    protocol: 'official',
    sendText: async () => ({ id: 'OUT_T' }),
    sendImage: async (args) => { officialSent.push(args); return { id: 'OUT_I' }; },
  };
  const bridge2 = new Bridge({ config, rootDir: tmp, deps: { bot: officialBot } });
  bridge2.running = true;
  bridge2.apiPool.fetchImpl = binFetch;
  await bridge2.handleIncoming({ groupId: '200', userId: '100', senderName: '张三', text: '/直出图', messageId: 'm2', images: [], raw: {} });
  assert.equal(officialSent.length, 1);
  assert.equal(officialSent[0].imageUrl, 'data:image/png;base64,' + png.toString('base64'));
  assert.equal(officialSent[0].caption, '');
});

test('Bridge HTTP 接口：CRUD / 测试 / 掩码回显', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-api-http-'));
  fs.mkdirSync(path.join(tmp, 'roles'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'roles', 'default.md'), '测试');
  const config = {
    qq: { wsUrl: 'ws://127.0.0.1:1', httpUrl: '', accessToken: '' },
    model: { provider: 'deepseek', model: 'deepseek-flash', apiKey: 'sk-x', baseUrl: 'https://api.deepseek.com' },
    persona: { systemPrompt: '', systemPromptFile: 'roles/default.md' },
    memory: { enabled: false }, socialV2: { enabled: false }, socialV1: { enabled: false },
    allow: { private: [], groups: [] }, deny: { private: [], groups: [] }, tools: { enabled: false },
    history: { maxMessages: 120, summarize: true }, internalPort: 0, internalHost: '127.0.0.1',
  };
  const bridge = new Bridge({ config, rootDir: tmp });
  await bridge._startInternalHttp();
  const base = `http://127.0.0.1:${bridge.internalPort}`;
  const post = async (p, body) => {
    const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  let r = await fetch(base + '/api/apipool').then((x) => x.json());
  assert.deepEqual(r.rules, []);
  let saved = await post('/api/apipool/save', { rule: {
    name: '天气', keywords: '天气', url: 'https://api.example.com/w?q={text}', parseType: 'json', parsePath: 'data.text',
    headers: { Authorization: 'Bearer abcdefghijk' },
  } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.rule.headers.Authorization, HEADER_MASK);
  const id = saved.body.rule.id;
  assert.ok(bridge.knownTokens.has('abcdefghijk'));

  // 测试端点：替换 fetchImpl 避免外网
  bridge.apiPool.fetchImpl = async () => fakeResponse({ data: { text: '晴' } });
  const tested = await post('/api/apipool/test', { id, text: '天气 北京' });
  assert.equal(tested.status, 200);
  assert.equal(tested.body.reply, '晴');

  const bad = await post('/api/apipool/save', { rule: { name: 'x', keywords: [], url: 'https://a.com' } });
  assert.equal(bad.status, 400);

  r = await post('/api/apipool/toggle', { id, enabled: false });
  assert.equal(r.body.rule.enabled, false);
  r = await post('/api/apipool/delete', { id });
  assert.equal(r.body.rules.length, 0);
  await new Promise((res) => bridge.internalServer.close(res));
  bridge.running = false;
});

await Promise.all(asyncs.map(([, p]) => p));
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
