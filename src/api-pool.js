// API 池：关键词触发 → 调用外部 HTTP(S) 接口 → 解析响应 → 直接回复文本。
// 设计约束（第二版）：
// - 命中的规则直接回复，不进入 AI / 一代 / 二代仿真链路；调用或发送失败只记录，不回退 AI；
// - 支持文本 / 图片 / 图文（单条逻辑回复，不拆分多条文本）；图片地址仅支持 http/https，也支持接口直接返回二进制图片；
// - 支持「必须 @ 或私聊」与「命令前缀」触发控制；
// - 规则单独存 api-pool.json（不写 config.json），控制台增删改查即时生效；
// - 外呼统一走 safe-fetch（SSRF 逐跳校验 / 限额 / 超时），敏感请求头回显时打码。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeFetch } from './safe-fetch.js';

export const HEADER_MASK = '••••••';
const MASK_RE = /authorization|cookie|token|secret|api[-_]?key|access[-_]?key|auth|(^|[-_])(key|sign|sig)($|[-_])/i;
const MATCH_MODES = new Set(['contains', 'exact', 'prefix', 'regex', 'command']);
const SCOPE_TYPES = new Set(['all', 'groups', 'private']);
const PARSE_TYPES = new Set(['json', 'text', 'regex']);
const DATA_TYPES = new Set(['text', 'image', 'image_text']);
const MAX_IMAGE_URL_CHARS = 2000;
const MAX_REPLY_CHARS = 2000;
const MAX_LOGS = 50;
const MAX_TEXT_RESPONSE_BYTES = 256 * 1024;
// 接口直接返回图片（二进制）时的响应上限：官方富媒体直传 file_data 上限 5MB，这里留余量
const MAX_IMAGE_RESPONSE_BYTES = 4 * 1024 * 1024;

const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
};

function asString(v) { return typeof v === 'string' ? v : (v == null ? '' : String(v)); }

function normalizeKeywords(input) {
  const list = Array.isArray(input)
    ? input
    : asString(input).split(/[\n,，;；]+/);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const kw = asString(item).trim();
    if (!kw) continue;
    const key = kw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(kw.slice(0, 200));
    if (out.length >= 50) break;
  }
  return out;
}

function normalizeIdList(input) {
  const list = Array.isArray(input) ? input : asString(input).split(/[\n,，;；\s]+/);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const id = asString(item).trim().slice(0, 120);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 200) break;
  }
  return out;
}

function normalizePairs(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(input)) {
    const key = asString(rawKey).trim();
    if (!key || /[\r\n]/.test(key)) continue;
    let value = asString(rawValue).replace(/[\r\n]+/g, ' ').trim();
    if (value === HEADER_MASK) value = HEADER_MASK;
    if (value.length > 4000) value = value.slice(0, 4000);
    out[key.slice(0, 120)] = value;
    if (++count >= 50) break;
  }
  return out;
}

function isSensitiveKey(key) { return MASK_RE.test(asString(key)); }

/** 客户端回显时打码（保存时收到 HEADER_MASK 会沿用旧值）。 */
export function sanitizeRuleForClient(rule) {
  const copy = JSON.parse(JSON.stringify(rule));
  for (const field of ['headers', 'query']) {
    if (!copy[field]) continue;
    for (const key of Object.keys(copy[field])) {
      if (isSensitiveKey(key) && copy[field][key]) copy[field][key] = HEADER_MASK;
    }
  }
  return copy;
}

function mergeMasked(incoming, prev) {
  const out = normalizePairs(incoming);
  const old = prev && typeof prev === 'object' ? prev : {};
  for (const key of Object.keys(out)) {
    if (out[key] === HEADER_MASK) {
      if (old[key]) out[key] = old[key];
      else delete out[key];
    }
  }
  return out;
}

/** 校验并归一化一条规则；prev 为已有规则（编辑时保留 id/createdAt/hits 并承接打码字段）。 */
export function normalizeRuleInput(input, prev = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('规则格式不正确');
  const url = asString(input.url).trim();
  if (!url) throw new Error('URL 必填');
  let parsedUrl;
  try { parsedUrl = new URL(url); } catch { throw new Error('URL 格式不正确'); }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') throw new Error('URL 仅支持 http/https');
  const name = asString(input.name).trim().slice(0, 80) || parsedUrl.hostname;

  const method = asString(input.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
  const keywords = normalizeKeywords(input.keywords);
  if (keywords.length === 0) throw new Error('触发关键词至少填写一个');

  const matchMode = MATCH_MODES.has(input.matchMode) ? input.matchMode : 'contains';
  if (matchMode === 'regex') {
    for (const kw of keywords) {
      try { new RegExp(kw, 'i'); } catch (e) { throw new Error(`正则无效：${kw}（${e.message}）`); }
    }
  }

  const scopeType = SCOPE_TYPES.has(input.scopeType) ? input.scopeType : 'all';
  const scopeIds = scopeType === 'all' ? [] : normalizeIdList(input.scopeIds);

  const parseType = PARSE_TYPES.has(input.parseType) ? input.parseType : 'json';
  const parse = { type: parseType, path: asString(input.parsePath).trim().slice(0, 300), pattern: '', group: 0 };
  if (parseType === 'regex') {
    parse.pattern = asString(input.parsePattern).trim().slice(0, 500);
    if (!parse.pattern) throw new Error('解析表达式（正则）必填');
    try { new RegExp(parse.pattern, 'i'); } catch (e) { throw new Error(`解析正则无效：${e.message}`); }
    parse.group = clampInt(input.parseGroup, 0, 20, 1);
  }

  const dataType = asString(input.dataType || 'text').toLowerCase();
  if (!DATA_TYPES.has(dataType)) throw new Error('返回类型仅支持 text / image / image_text（文本 / 图片 / 图文）');
  const imagePath = asString(input.imagePath).trim().slice(0, 300);
  const requireAt = input.requireAt === true;
  const rawTemplate = asString(input.replyTemplate ?? '').trim()
    ? asString(input.replyTemplate)
    : (dataType === 'text' ? '{value}' : '');

  const headers = mergeMasked(input.headers, prev.headers);
  const query = mergeMasked(input.query, prev.query);

  const rule = {
    id: prev.id || '',
    name,
    enabled: input.enabled === undefined ? (prev.enabled !== false) : input.enabled !== false,
    url,
    method,
    headers,
    query,
    body: asString(input.body).slice(0, 8000),
    keywords,
    matchMode,
    scopeType,
    scopeIds,
    dataType,
    imagePath,
    requireAt,
    parseType: parse.type,
    parsePath: parse.path,
    parsePattern: parse.pattern,
    parseGroup: parse.group,
    replyTemplate: rawTemplate.slice(0, 2000),
    cooldownMs: clampInt(input.cooldownMs, 0, 3600000, 3000),
    maxPerMinute: clampInt(input.maxPerMinute, 0, 600, 5),
    createdAt: prev.createdAt || Date.now(),
    updatedAt: Date.now(),
    hits: Number(prev.hits) || 0,
  };
  return rule;
}

function scopeMatches(rule, sessionKey) {
  const key = asString(sessionKey);
  if (!key) return false;
  const isGroup = key.startsWith('g');
  if (rule.scopeType === 'groups' && !isGroup) return false;
  if (rule.scopeType === 'private' && isGroup) return false;
  const ids = Array.isArray(rule.scopeIds) ? rule.scopeIds.map(String) : [];
  if (ids.length > 0 && !ids.includes(key.slice(1))) return false;
  return true;
}

/**
 * 关键词匹配：按规则顺序，第一条命中的生效。
 * @returns {{rule: object, keyword: string, matchText: string, text: string, rest: string} | null}
 */
export function matchRule(rule, text, sessionKey, context = {}) {
  if (!rule || rule.enabled === false) return null;
  if (!scopeMatches(rule, sessionKey)) return null;
  // 必须 @ 机器人或私聊才触发：私聊天然满足；群聊要求消息确实 @ 了机器人
  if (rule.requireAt === true && asString(sessionKey).startsWith('g') && context.atMe !== true) return null;
  const raw = asString(text);
  if (!raw.trim()) return null;
  const lower = raw.toLowerCase();
  const mode = rule.matchMode || 'contains';
  for (const keyword of rule.keywords || []) {
    const kw = asString(keyword).trim();
    if (!kw) continue;
    if (mode === 'command') {
      // 命令前缀：消息（去首尾空白）以关键词开头，且关键词后必须紧跟空白或结束
      const trimmed = raw.trim();
      if (!trimmed.toLowerCase().startsWith(kw.toLowerCase())) continue;
      const after = trimmed.slice(kw.length);
      if (after && !/^\s/.test(after)) continue;
      return { rule, keyword: kw, matchText: kw, text: raw, rest: after.trim() };
    }
    if (mode === 'contains') {
      const idx = lower.indexOf(kw.toLowerCase());
      if (idx >= 0) return { rule, keyword: kw, matchText: kw, text: raw, rest: raw.slice(idx + kw.length).trim() };
    } else if (mode === 'exact') {
      if (lower === kw.toLowerCase()) return { rule, keyword: kw, matchText: kw, text: raw, rest: '' };
    } else if (mode === 'prefix') {
      if (lower.startsWith(kw.toLowerCase())) return { rule, keyword: kw, matchText: kw, text: raw, rest: raw.slice(kw.length).trim() };
    } else if (mode === 'regex') {
      let m = null;
      try { m = new RegExp(kw, 'i').exec(raw); } catch { m = null; }
      if (m) {
        const idx = m.index ?? 0;
        return { rule, keyword: kw, matchText: m[0], text: raw, rest: raw.slice(idx + m[0].length).trim() };
      }
    }
  }
  return null;
}

/** 模板替换：只替换 {word} 形态的占位符，未知占位符原样保留（避免破坏 JSON 正文）。 */
export function renderTemplate(template, vars, { encode = false, jsonEscape = false } = {}) {
  return asString(template).replace(/\{(\w+)\}/g, (whole, key) => {
    if (!Object.prototype.hasOwnProperty.call(vars, key)) return whole;
    let value = asString(vars[key]);
    if (jsonEscape) value = JSON.stringify(value).slice(1, -1);
    else if (encode) value = encodeURIComponent(value);
    return value;
  });
}

/** 安全取值：支持 `data.list[0].text`、`$.data.text`。 */
export function getByPath(value, pathExpr) {
  const expr = asString(pathExpr).trim().replace(/^\$\.?/, '');
  if (!expr) return value;
  const tokens = [];
  for (const part of expr.split('.')) {
    if (!part) continue;
    const re = /([^[\]]+)|\[(\d+)\]/g;
    let m;
    while ((m = re.exec(part))) {
      if (m[1] !== undefined) tokens.push(m[1]);
      else tokens.push(Number(m[2]));
    }
  }
  let cur = value;
  for (const token of tokens) {
    if (cur == null) return undefined;
    if (typeof token === 'number') {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[token];
    } else {
      cur = cur[token];
    }
  }
  return cur;
}

/** 根据魔数识别常见图片格式（接口只给 application/octet-stream 等时兜底）。 */
export function sniffImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return '';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  const head6 = buffer.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'image/bmp';
  return '';
}

/** 判断响应是否为图片二进制：优先 Content-Type，否则按魔数嗅探。 */
export function detectImageMime(response, buffer) {
  const ct = asString(response?.contentType).split(';')[0].trim().toLowerCase();
  if (ct.startsWith('image/')) return ct;
  return sniffImageMime(buffer);
}

/** 解析接口响应文本，返回展示值（字符串）。 */
export function parseResponse(rule, rawText) {
  const raw = asString(rawText);
  const type = rule.parseType || 'json';
  if (type === 'text') {
    const out = raw.trim();
    if (!out) throw new Error('接口返回为空');
    return out;
  }
  if (type === 'regex') {
    let re;
    try { re = new RegExp(rule.parsePattern, 'i'); } catch (e) { throw new Error(`解析正则无效：${e.message}`); }
    const m = re.exec(raw);
    if (!m) throw new Error('解析正则未匹配到内容');
    const group = clampInt(rule.parseGroup, 0, 20, 1);
    const out = asString(m[group] ?? m[1] ?? m[0] ?? '').trim();
    if (!out) throw new Error('解析结果为空');
    return out;
  }
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('响应不是合法 JSON（可改用「纯文本」或「正则」解析）'); }
  const picked = getByPath(data, rule.parsePath);
  if (picked === undefined || picked === null) throw new Error(`JSON 路径未命中：${rule.parsePath || '（根）'}`);
  const out = typeof picked === 'string' ? picked : JSON.stringify(picked);
  if (!out.trim()) throw new Error('解析结果为空');
  return out;
}

/** 取图片地址并校验：仅允许 http/https，长度有上限。 */
export function extractImageUrl(rule, rawText, fallbackValue) {
  let candidate;
  if (rule.imagePath) {
    let data;
    try { data = JSON.parse(asString(rawText)); } catch { throw new Error('响应不是合法 JSON，无法按图片路径提取'); }
    const picked = getByPath(data, rule.imagePath);
    if (picked === undefined || picked === null || asString(picked).trim() === '') {
      throw new Error(`图片 JSON 路径未命中：${rule.imagePath}`);
    }
    candidate = asString(picked).trim();
  } else {
    candidate = asString(fallbackValue).trim();
  }
  if (!candidate) throw new Error('图片地址为空');
  if (candidate.length > MAX_IMAGE_URL_CHARS) throw new Error('图片地址过长');
  let parsed;
  try { parsed = new URL(candidate); } catch { throw new Error('图片地址格式不正确'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('图片地址仅支持 http/https');
  return candidate;
}

/** 组装请求（供执行与测试复用）。 */
export function buildRequest(rule, vars = {}) {
  const url = new URL(renderTemplate(rule.url, vars, { encode: true }));
  const query = rule.query && typeof rule.query === 'object' ? rule.query : {};
  for (const [key, value] of Object.entries(query)) {
    const renderedKey = renderTemplate(key, vars, { encode: false });
    const renderedValue = renderTemplate(value, vars, { encode: false });
    url.searchParams.append(renderedKey, renderedValue);
  }
  const headers = {};
  for (const [key, value] of Object.entries(rule.headers && typeof rule.headers === 'object' ? rule.headers : {})) {
    const k = asString(key).replace(/[\r\n]/g, '').trim();
    if (!k) continue;
    const lower = k.toLowerCase();
    if (['host', 'connection', 'content-length', 'transfer-encoding'].includes(lower)) continue;
    headers[k] = renderTemplate(value, vars, { encode: false }).replace(/[\r\n]/g, ' ').slice(0, 4000);
  }
  let method = rule.method === 'POST' ? 'POST' : 'GET';
  let body;
  if (method === 'POST') {
    const tpl = asString(rule.body);
    body = tpl ? renderTemplate(tpl, vars, { jsonEscape: true }) : '';
    if (body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      const trimmed = body.trim();
      headers['content-type'] = (trimmed.startsWith('{') || trimmed.startsWith('[')) ? 'application/json' : 'text/plain; charset=utf-8';
    }
  }
  return { url: url.toString(), method, headers, body };
}

function formatCaption(rule, parsed, vars) {
  const tpl = asString(rule.replyTemplate);
  if (!tpl.trim()) return '';
  const out = renderTemplate(tpl, { ...vars, value: parsed }).trim();
  return out.length > MAX_REPLY_CHARS ? `${out.slice(0, MAX_REPLY_CHARS)}…` : out;
}

function formatReply(rule, parsed, vars) {
  if (!asString(rule.replyTemplate).trim()) throw new Error('回复模板为空');
  const out = formatCaption(rule, parsed, vars);
  if (!out) throw new Error('回复内容为空（检查回复模板）');
  return out;
}

function normalizeVars(input = {}) {
  return {
    text: asString(input.text),
    keyword: asString(input.keyword),
    matchText: asString(input.matchText ?? input.keyword),
    rest: asString(input.rest),
    sender: asString(input.sender),
    userId: asString(input.userId),
    groupId: asString(input.groupId),
    sessionKey: asString(input.sessionKey),
    messageId: asString(input.messageId),
  };
}

export class ApiPool {
  constructor(filePath, { fetchImpl = safeFetch, now = Date.now, logger = console } = {}) {
    this.filePath = filePath;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.logger = logger;
    this.rules = [];
    this.logs = [];
    /** 限频计数：`${ruleId}:${sessionKey}` -> 命中的时间戳数组 */
    this._hits = new Map();
    this.load();
  }

  load() {
    this.rules = [];
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.rules) ? raw.rules : []);
      for (const item of list) {
        try {
          const rule = normalizeRuleInput(item, item);
          rule.id = asString(item.id) || this._newId();
          this.rules.push(rule);
        } catch (error) {
          this.logger.warn?.(`[api-pool] 忽略无效规则：${error?.message ?? error}`);
        }
      }
    } catch (error) {
      this.logger.warn?.(`[api-pool] 读取 ${this.filePath} 失败：${error?.message ?? error}`);
    }
  }

  _save() {
    const tmp = `${this.filePath}.tmp`;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, rules: this.rules }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  _newId() {
    return `api_${crypto.randomBytes(5).toString('hex')}`;
  }

  list() { return this.rules.map(sanitizeRuleForClient); }

  get(id) { return this.rules.find((r) => r.id === id) || null; }

  addLog(entry) {
    this.logs.unshift({ at: this.now(), ...entry });
    if (this.logs.length > MAX_LOGS) this.logs.length = MAX_LOGS;
  }

  saveRule(input) {
    const prev = input && input.id ? this.get(String(input.id)) : null;
    const rule = normalizeRuleInput(input, prev || {});
    if (prev) {
      rule.id = prev.id;
      const idx = this.rules.indexOf(prev);
      this.rules[idx] = rule;
    } else {
      rule.id = this._newId();
      this.rules.push(rule);
    }
    this._save();
    return sanitizeRuleForClient(rule);
  }

  toggle(id, enabled) {
    const rule = this.get(String(id ?? ''));
    if (!rule) throw new Error('规则不存在');
    rule.enabled = enabled === undefined ? !rule.enabled : enabled === true;
    rule.updatedAt = this.now();
    this._save();
    return sanitizeRuleForClient(rule);
  }

  deleteRule(id) {
    const rule = this.get(String(id ?? ''));
    if (!rule) throw new Error('规则不存在');
    this.rules = this.rules.filter((r) => r !== rule);
    this._save();
    return true;
  }

  match(text, sessionKey, context = {}) {
    for (const rule of this.rules) {
      const hit = matchRule(rule, text, sessionKey, context);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * 冷却与限频检查：按「规则 + 会话」独立计数。
   * @returns {{ok: boolean, retryAfterMs?: number, reason?: string}}
   */
  checkRate(rule, sessionKey, now = this.now()) {
    const key = `${rule.id}:${sessionKey}`;
    const windowStart = now - 60_000;
    const list = (this._hits.get(key) || []).filter((t) => t > windowStart);
    if (list.length) this._hits.set(key, list);
    else this._hits.delete(key);
    const last = list.length ? list[list.length - 1] : 0;
    if (rule.cooldownMs > 0 && last && now - last < rule.cooldownMs) {
      return { ok: false, reason: 'cooldown', retryAfterMs: rule.cooldownMs - (now - last) };
    }
    if (rule.maxPerMinute > 0 && list.length >= rule.maxPerMinute) {
      return { ok: false, reason: 'rate-limit', retryAfterMs: 60_000 - (now - list[0]) };
    }
    return { ok: true };
  }

  consumeRate(rule, sessionKey, now = this.now()) {
    const key = `${rule.id}:${sessionKey}`;
    const list = this._hits.get(key) || [];
    list.push(now);
    this._hits.set(key, list.slice(-300));
    if (this._hits.size > 2000) {
      const cutoff = now - 60_000;
      for (const [k, v] of this._hits) {
        if (this._hits.size <= 1500) break;
        if (!v.some((t) => t > cutoff)) this._hits.delete(k);
      }
    }
  }

  /** 调用外部接口并解析/格式化回复。 */
  async execute(rule, inputVars = {}, { timeoutMs = 8000 } = {}) {
    const started = this.now();
    const vars = normalizeVars(inputVars);
    const req = buildRequest(rule, vars);
    const dataType = DATA_TYPES.has(rule.dataType) ? rule.dataType : 'text';
    const response = await this.fetchImpl(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      timeoutMs,
      maxBytes: dataType === 'text' ? MAX_TEXT_RESPONSE_BYTES : MAX_IMAGE_RESPONSE_BYTES,
      maxRedirects: 3,
      // 需要原始字节以识别「接口直接返回图片」的二进制响应
      rawBuffer: true,
    });
    if (!response || typeof response.status !== 'number') throw new Error('接口无响应');
    if (response.status < 200 || response.status >= 300) throw new Error(`接口返回 HTTP ${response.status}`);
    const elapsedMs = Math.max(0, this.now() - started);
    const responseBuffer = Buffer.isBuffer(response.buffer) ? response.buffer : null;
    const binaryMime = responseBuffer && responseBuffer.length > 0 ? detectImageMime(response, responseBuffer) : '';
    if (dataType === 'text' && binaryMime) {
      throw new Error(`接口直接返回图片（${binaryMime}），请把「返回类型」改为「图片」或「图文」`);
    }
    if (dataType !== 'text' && binaryMime) {
      if (response.truncated) throw new Error(`图片响应过大（超过 ${Math.round(MAX_IMAGE_RESPONSE_BYTES / 1024 / 1024)}MB）`);
      const imageUrl = `data:${binaryMime};base64,${responseBuffer.toString('base64')}`;
      // 接口直接返回图片时没有文字可解析；图文仅保留不依赖 {value} 的静态说明
      const tpl = asString(rule.replyTemplate).trim();
      const caption = dataType === 'image_text' && tpl && !/\{value\}/.test(tpl)
        ? formatCaption(rule, '', vars)
        : '';
      return {
        status: response.status,
        contentType: response.contentType || '',
        raw: `[binary ${binaryMime}, ${responseBuffer.length} bytes]`,
        value: '',
        imageMime: binaryMime,
        imageBytes: responseBuffer.length,
        imageInline: true,
        reply: caption,
        replyType: caption ? 'image_text' : 'image',
        imageUrl,
        text: caption,
        elapsedMs,
      };
    }
    if (dataType === 'image') {
      // 图片：填了 imagePath 就直接从原始 JSON 取地址；否则沿用解析结果作为图片地址
      let imageUrl;
      let parsed;
      if (rule.imagePath) {
        imageUrl = extractImageUrl(rule, response.text, '');
        parsed = imageUrl;
      } else {
        parsed = parseResponse(rule, response.text);
        imageUrl = extractImageUrl(rule, response.text, parsed);
      }
      return {
        status: response.status, contentType: response.contentType || '', raw: response.text,
        value: parsed, reply: '', replyType: 'image', imageUrl, text: '', elapsedMs,
      };
    }
    const parsed = parseResponse(rule, response.text);
    if (dataType === 'image_text') {
      const imageUrl = extractImageUrl(rule, response.text, parsed);
      let caption = formatCaption(rule, parsed, vars);
      // 未配置图片路径时 parsed 就是图片地址；默认模板 {value} 会重复发一遍 URL，丢弃封面说明
      if (!rule.imagePath && caption === imageUrl) caption = '';
      return {
        status: response.status, contentType: response.contentType || '', raw: response.text,
        value: parsed, reply: caption, replyType: 'image_text', imageUrl, text: caption, elapsedMs,
      };
    }
    const reply = formatReply(rule, parsed, vars);
    return {
      status: response.status, contentType: response.contentType || '', raw: response.text,
      value: parsed, reply, replyType: 'text', imageUrl: '', text: reply, elapsedMs,
    };
  }

  /**
   * 消息入口调用：匹配 → 限频 → 调用 → 记录日志。
   * @returns {Promise<{handled: boolean, status?: string, rule?: object, reply?: string, error?: string}>}
   */
  async dispatch({ text, sessionKey, sender, userId, groupId, messageId, atMe }) {
    const hit = this.match(text, sessionKey, { atMe });
    if (!hit) return { handled: false };
    const rule = hit.rule;
    const now = this.now();
    const rate = this.checkRate(rule, sessionKey, now);
    if (!rate.ok) {
      this.addLog({ ruleId: rule.id, ruleName: rule.name, sessionKey, keyword: hit.keyword, status: 'throttled', error: rate.reason });
      return { handled: true, status: 'throttled', rule };
    }
    this.consumeRate(rule, sessionKey, now);
    const vars = {
      text: hit.text,
      keyword: hit.keyword,
      matchText: hit.matchText,
      rest: hit.rest,
      sender,
      userId,
      groupId,
      sessionKey,
      messageId,
    };
    try {
      const result = await this.execute(rule, vars);
      rule.hits = (Number(rule.hits) || 0) + 1;
      rule.lastHitAt = this.now();
      try { this._save(); } catch { /* 统计写盘失败不影响回复 */ }
      this.addLog({ ruleId: rule.id, ruleName: rule.name, sessionKey, keyword: hit.keyword, status: 'ok', ms: result.elapsedMs });
      return {
        handled: true, status: 'ok', rule, reply: result.reply, replyType: result.replyType,
        imageUrl: result.imageUrl, imageInline: result.imageInline === true,
        imageMime: result.imageMime, imageBytes: result.imageBytes,
        text: result.text, keyword: hit.keyword, value: result.value,
      };
    } catch (error) {
      const message = String(error?.message ?? error);
      this.addLog({ ruleId: rule.id, ruleName: rule.name, sessionKey, keyword: hit.keyword, status: 'error', error: message });
      // 第二版：失败就失败，不再回退 AI（消息视为已处理）
      return { handled: true, status: 'error', rule, error: message, keyword: hit.keyword };
    }
  }

  /** 控制台测试：可传草稿规则（带 id 时承接旧规则里打码的请求头）。 */
  async test(input, vars = {}) {
    const prev = input && input.id ? this.get(String(input.id)) : null;
    const rule = normalizeRuleInput(input, prev || {});
    if (prev) rule.id = prev.id;
    const base = normalizeVars(vars);
    const probe = matchRule({ ...rule, enabled: true, scopeType: 'all', scopeIds: [] }, base.text, base.sessionKey || 'p0', { atMe: true });
    const mergedVars = {
      ...base,
      keyword: base.keyword || probe?.keyword || rule.keywords[0] || '',
      matchText: base.matchText || probe?.matchText || probe?.keyword || rule.keywords[0] || '',
      rest: base.rest || probe?.rest || '',
    };
    const result = await this.execute(rule, mergedVars, { timeoutMs: 10000 });
    const inline = result.imageInline === true;
    return {
      ok: true, status: result.status, replyType: result.replyType, value: result.value,
      reply: result.reply,
      // 二进制图片的 data URL 很长，不原样回传控制台
      imageUrl: inline ? '' : result.imageUrl,
      imageInline: inline, imageMime: result.imageMime, imageBytes: result.imageBytes,
      text: result.text, elapsedMs: result.elapsedMs,
    };
  }
}
