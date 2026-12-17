// QQ 官方机器人（QQ 开放平台）客户端：Access Token + WebSocket 网关 + OpenAPI 消息发送。
//
// 只实现当前桥接需要的子集：
//   - WebSocket 网关：Hello / Identify / Heartbeat / Resume / Reconnect
//   - 群 @、群全量消息、单聊消息的入站归一化
//   - 群/单聊文本发送（被动回复优先，必要时主动消息），引用回复，msg_seq 去重
//   - 入站重复事件去重（官方明确可能重复推送同一消息）
//   - 不支持的 OneBot 能力通过 capabilities 暴露，由 bridge 降级
//
// 不引入第三方依赖：使用 Node 22 全局 WebSocket / fetch。官方 Node SDK 也可以替换这一层。

const GLOBAL_WS = globalThis.WebSocket;
const DEFAULT_API_BASE = 'https://api.bot.qq.com';
export const QQ_OFFICIAL_INTENTS = 1 << 25; // GROUP_AND_C2C_EVENT
const PASSIVE_TTL_MS = 59 * 60 * 1000; // 官方 60 分钟，留 1 分钟安全边界
const PASSIVE_GROUP_LIMIT = 5;
const PASSIVE_C2C_LIMIT = 4;

/** 官方 OpenAPI 错误（保留 code，便于区分 token/权限/被动回复过期）。 */
export class OfficialApiError extends Error {
  constructor(message, { status = 0, code = 0, body = null } = {}) {
    super(message);
    this.name = 'OfficialApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

function assertGlobalWebSocket() {
  if (typeof GLOBAL_WS !== 'function') {
    throw new Error('globalThis.WebSocket 不可用：需要 Node.js >= 22');
  }
}

/** message_scene.ext 是 ["msg_idx=...", "ref_msg_idx=...", "auth_token=..."]。 */
export function parseOfficialExt(ext) {
  const out = {};
  if (!Array.isArray(ext)) return out;
  for (const item of ext) {
    const text = String(item ?? '');
    const eq = text.indexOf('=');
    if (eq > 0) out[text.slice(0, eq)] = text.slice(eq + 1);
  }
  return out;
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  const text = String(value ?? '').trim();
  if (!text) return 0;
  const numeric = Number(text);
  if (Number.isFinite(numeric) && numeric > 0) {
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

function collectElementText(elements, depth = 0) {
  if (!Array.isArray(elements) || depth > 3) return '';
  const parts = [];
  for (const element of elements) {
    if (!element || typeof element !== 'object') continue;
    if (typeof element.content === 'string' && element.content.trim()) {
      parts.push(element.content.trim());
    }
    if (Array.isArray(element.msg_elements)) {
      const nested = collectElementText(element.msg_elements, depth + 1);
      if (nested) parts.push(nested);
    }
  }
  return parts.join('\n');
}

function renderMentions(content, mentions) {
  const names = new Map();
  const mentionList = Array.isArray(mentions) ? mentions : [];
  for (const mention of mentionList) {
    const id = mention?.member_openid || mention?.id;
    if (!id) continue;
    names.set(String(id), String(mention.member_nickname || mention.username || id));
  }
  return String(content ?? '').replace(/<@!?([^>\s]+)>/g, (whole, rawId) => {
    const id = String(rawId);
    if (id === 'all') return '@全体成员';
    return `@${names.get(id) || id}`;
  });
}

function isImageAttachment(attachment) {
  const type = String(attachment?.content_type ?? '').toLowerCase();
  return type.startsWith('image/') || type === 'image';
}

/**
 * 把官方事件 d 归一化为桥接内部消息。
 * 返回 null 表示不是聊天消息事件。
 */
export function normalizeOfficialMessage(eventType, data) {
  if (!data || typeof data !== 'object') return null;
  const type = String(eventType ?? '');
  const isGroup = type === 'GROUP_AT_MESSAGE_CREATE' || type === 'GROUP_MESSAGE_CREATE';
  const isPrivate = type === 'C2C_MESSAGE_CREATE';
  if (!isGroup && !isPrivate) return null;

  const author = data.author && typeof data.author === 'object' ? data.author : {};
  const mentions = Array.isArray(data.mentions) ? data.mentions : [];
  const sceneExt = parseOfficialExt(data.message_scene?.ext);
  const images = [];
  const extra = [];
  for (const raw of Array.isArray(data.attachments) ? data.attachments : []) {
    if (!raw || typeof raw !== 'object') continue;
    if (isImageAttachment(raw) && raw.url) {
      images.push({
        url: String(raw.url),
        file: raw.filename ? String(raw.filename) : undefined,
        summary: raw.content_type ? String(raw.content_type) : undefined,
      });
      continue;
    }
    const contentType = String(raw.content_type ?? '').toLowerCase();
    if (contentType === 'voice' || contentType.startsWith('audio/')) {
      const asr = String(raw.asr_refer_text ?? '').trim();
      extra.push(asr ? `[语音] ${asr}` : '[语音]');
    } else if (contentType.startsWith('video/')) {
      extra.push('[视频]');
    } else if (contentType === 'file') {
      extra.push(`[文件${raw.filename ? `: ${raw.filename}` : ''}]`);
    } else {
      extra.push(`[附件${raw.filename ? `: ${raw.filename}` : ''}]`);
    }
  }

  const messageType = Number(data.message_type ?? 0);
  let text = renderMentions(data.content, mentions).trim();
  let quote;
  let forwardText = '';
  if (messageType === 103) {
    const quoted = collectElementText(data.msg_elements);
    if (quoted) {
      quote = { isMe: null, author: '', text: quoted.slice(0, 1000) };
    }
  } else if (messageType === 102) {
    const record = collectElementText(data.msg_elements);
    if (record) forwardText = `[聊天记录] ${record.slice(0, 4000)}`;
  } else if (!text) {
    const elementText = collectElementText(data.msg_elements);
    if (elementText) forwardText = elementText.slice(0, 4000);
  }

  if (!text && data.ark_data && typeof data.ark_data === 'object') {
    const fields = data.ark_data.fields && typeof data.ark_data.fields === 'object' ? data.ark_data.fields : {};
    const bits = [
      data.ark_data.prompt,
      fields.title,
      fields.desc,
      fields.jump_url,
      fields.source,
    ].filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim());
    if (bits.length) {
      text = `[卡片消息] ${[...new Set(bits)].join(' | ')}`.slice(0, 2000);
    }
  }
  if (extra.length) text = [text, ...extra].filter(Boolean).join('\n');

  // @全体成员（含 QQ 给 scope=all 标的 is_you=true）不算真正 @ 到机器人；
  // GROUP_AT_MESSAGE_CREATE 若消息里带 @全体也不当作直呼机器人。
  const mentionsAll = mentions.some((m) => m?.scope === 'all') || /<@all>/.test(String(data.content ?? ''));
  const mentionsMe = mentions.some((m) => m?.is_you === true && m?.scope !== 'all');
  const mentionedMe = mentionsMe || (type === 'GROUP_AT_MESSAGE_CREATE' && !mentionsAll);
  const memberOpenId = author.member_openid || author.id || author.user_openid || '';
  const userOpenId = isPrivate
    ? (author.user_openid || author.id || '')
    : memberOpenId;
  const senderName = String(
    isGroup
      ? (author.member_nickname || author.username || '')
      : (author.username || '')
  ).trim();

  return {
    groupId: isGroup ? String(data.group_openid ?? '') : null,
    userId: String(userOpenId ?? ''),
    senderName,
    text,
    images,
    messageId: String(data.id ?? ''),
    quote,
    quoteRef: sceneExt.msg_idx ? String(sceneExt.msg_idx) : '',
    forwardText,
    atMe: isGroup ? !!mentionedMe : false,
    isPoke: false,
    fromSelf: author.bot === true,
    eventTime: parseTimestamp(data.timestamp),
    eventType: type,
    raw: data,
  };
}

function passiveLimitError(error) {
  // 被动回复过期 / 次数超限 / 同 msg_id+msg_seq 重复：可以尝试降级为主动消息。
  const code = Number(error?.code ?? 0);
  return code === 304103 || code === 40034005 || code === 40034128
    || code === 40034024 || code === 40054005;
}

/**
 * QQ 官方机器人客户端。
 *
 * 事件（与 OneBotClient 对齐，另加 senderName/atMe/quote 等归一化字段）：
 *   onGroupMessage(message) / onPrivateMessage(message)
 *   onNotice({ type, raw }) / onOpen / onClose / onError(error) / onSelfId(id)
 */
export class QqOfficialClient {
  constructor({
    appId,
    clientSecret,
    apiBase = DEFAULT_API_BASE,
    intents = QQ_OFFICIAL_INTENTS,
    allowActiveMessages = true,
    passiveGroupLimit = PASSIVE_GROUP_LIMIT,
    passiveC2cLimit = PASSIVE_C2C_LIMIT,
    reconnectMinMs = 1000,
    reconnectMaxMs = 30000,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = GLOBAL_WS,
    now = Date.now,
    logger = console,
  } = {}) {
    if (!appId) throw new Error('QQ 官方机器人 appId 未配置（config.qq.official.appId）');
    if (!clientSecret) throw new Error('QQ 官方机器人 clientSecret 未配置（config.qq.official.clientSecret 或环境变量）');
    if (typeof fetchImpl !== 'function') throw new Error('fetch 不可用：需要 Node.js >= 22');
    if (typeof WebSocketImpl !== 'function') throw new Error('WebSocket 不可用：需要 Node.js >= 22');
    this.protocol = 'official';
    this.appId = String(appId);
    this.clientSecret = String(clientSecret);
    this.apiBase = String(apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
    this.intents = Number.isFinite(Number(intents)) ? Number(intents) : QQ_OFFICIAL_INTENTS;
    this.allowActiveMessages = allowActiveMessages !== false;
    this.passiveGroupLimit = Math.max(1, Number(passiveGroupLimit) || PASSIVE_GROUP_LIMIT);
    this.passiveC2cLimit = Math.max(1, Number(passiveC2cLimit) || PASSIVE_C2C_LIMIT);
    this.reconnectMinMs = Math.max(100, Number(reconnectMinMs) || 1000);
    this.reconnectMaxMs = Math.max(this.reconnectMinMs, Number(reconnectMaxMs) || 30000);
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.logger = logger;

    this.ws = null;
    this.closedByUser = false;
    this._opening = false;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.handlers = {};
    this.token = '';
    this.tokenExpiresAt = 0;
    this._tokenPromise = null;
    this.sessionId = '';
    this.seq = null;
    this._requireIdentify = false;
    this.heartbeatTimer = null;
    this.heartbeatInterval = 0;
    this.lastFrameAt = 0;
    this.lastHeartbeatAckAt = 0;
    this.selfId = '';
    this.selfName = '';
    this.connected = false;
    this.connectionState = 'connecting';
    this.lastError = '';
    this.lastErrorAt = 0;
    this.lastConnectAt = 0;
    this.watchdogKills = 0;
    this._seenEvents = new Map();
    this._inboundByConversation = new Map();
    this._quoteRefs = new Map();

    this.capabilities = Object.freeze({
      provider: 'official',
      groupHistory: false, // 无官方群历史接口；bridge 用本地缓存
      groupList: false, // 无官方群列表接口；bridge 用本地已知群
      groupMembers: false, // 无官方群成员列表接口；bridge 用本地已知成员
      forwardLookup: false, // 转发内容在入站事件里展开
      quoteLookup: false, // 引用内容在入站事件里给出
      poke: false,
      passiveReply: true,
      activeMessages: this.allowActiveMessages,
      stringMessageIds: true,
    });
  }

  on(event, fn) {
    this.handlers[event] = fn;
    return this;
  }

  _emit(event, ...args) {
    const fn = this.handlers[event];
    if (!fn) return;
    try {
      fn(...args);
    } catch (error) {
      this.logger.error?.(`[qq-official] ${event} 处理器异常:`, error?.message ?? error);
    }
  }

  // ── access_token ──────────────────────────────────────────────────────────

  async getAccessToken({ force = false } = {}) {
    const now = this.now();
    if (!force && this.token && now < this.tokenExpiresAt) return this.token;
    if (this._tokenPromise) return this._tokenPromise;
    this._tokenPromise = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('获取 access_token 超时')), 15000);
      try {
        const response = await this.fetchImpl(`${this.apiBase}/app/getAppAccessToken`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ appId: this.appId, clientSecret: this.clientSecret }),
          signal: controller.signal,
        });
        const text = await response.text();
        let data = {};
        try { data = text ? JSON.parse(text) : {}; } catch { /* 非 JSON */ }
        if (!response.ok || (data.code && Number(data.code) !== 0) || !data.access_token) {
          const message = data?.message || (data?.code ? `code=${data.code}` : `HTTP ${response.status}`);
          throw new OfficialApiError(`获取 access_token 失败: ${message}`, {
            status: response.status,
            code: Number(data?.code) || 0,
            body: data,
          });
        }
        const expiresIn = Number(data.expires_in);
        const seconds = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 7200;
        this.token = String(data.access_token);
        this.tokenExpiresAt = now + Math.max(30, seconds - 60) * 1000;
        this._emit('onToken', this.token); // bridge 用它更新脱敏名单
        return this.token;
      } catch (error) {
        if (error instanceof OfficialApiError) throw error;
        throw new OfficialApiError(`获取 access_token 失败: ${error?.message ?? error}`, { status: 0 });
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => { this._tokenPromise = null; });
    return this._tokenPromise;
  }

  async _api(method, path, body, { timeoutMs = 15000, retryAuth = true } = {}) {
    const token = await this.getAccessToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs);
    try {
      const headers = { Authorization: `QQBot ${token}` };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const response = await this.fetchImpl(`${this.apiBase}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch { /* 非 JSON */ }
      if (retryAuth && (response.status === 401 || [11241, 11244].includes(Number(data?.code)))) {
        this.token = '';
        this.tokenExpiresAt = 0;
        return await this._api(method, path, body, { timeoutMs, retryAuth: false });
      }
      if (!response.ok || (data?.code && Number(data.code) !== 0)) {
        const message = data?.message || (data?.code ? `code=${data.code}` : `HTTP ${response.status}`);
        throw new OfficialApiError(`QQ 官方接口 ${method} ${path} 失败: ${message}`, {
          status: response.status,
          code: Number(data?.code) || 0,
          body: data,
        });
      }
      return data;
    } catch (error) {
      if (error instanceof OfficialApiError) throw error;
      if (controller.signal.aborted) {
        throw new OfficialApiError(`QQ 官方接口 ${method} ${path} 超时`, { status: 0 });
      }
      throw new OfficialApiError(`QQ 官方接口 ${method} ${path} 请求失败: ${error?.message ?? error}`, { status: 0 });
    } finally {
      clearTimeout(timer);
    }
  }

  // ── WebSocket 网关 ────────────────────────────────────────────────────────

  connect() {
    this.closedByUser = false;
    void this._open();
  }

  async _open() {
    if (this.closedByUser || this._opening) return;
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;
    this._opening = true;
    try {
      // 网关地址和鉴权 token 都通过 HTTPS 获取，失败后走统一重连退避。
      const gateway = await this._api('GET', '/gateway', undefined, { timeoutMs: 10000 });
      const url = String(gateway?.url ?? '');
      if (!url) throw new OfficialApiError('网关接口未返回 url', { status: 0 });
      if (this.closedByUser) return;
      this._connectWs(url);
    } catch (error) {
      this.lastError = error?.message ?? String(error);
      this.lastErrorAt = this.now();
      this.connectionState = /appid|secret|clientSecret|未验证|invalid/i.test(this.lastError)
        ? 'auth-failed'
        : 'protocol-down';
      this.logger.error?.(`[qq-official] 连接失败: ${this.lastError}`);
      this._emit('onError', error instanceof Error ? error : new Error(String(error)));
      this._scheduleReconnect();
    } finally {
      this._opening = false;
    }
  }

  _connectWs(url) {
    let ws;
    try {
      ws = new this.WebSocketImpl(url);
    } catch (error) {
      this.lastError = error?.message ?? String(error);
      this.lastErrorAt = this.now();
      this.connectionState = 'protocol-down';
      this._emit('onError', error instanceof Error ? error : new Error(String(error)));
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.wsUrl = url;
    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.logger.log?.('[qq-official] WebSocket 已连接，等待 Hello/READY');
    });
    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      let frame;
      try {
        const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
        frame = JSON.parse(raw);
      } catch {
        this.logger.warn?.('[qq-official] 丢弃非 JSON 帧');
        return;
      }
      this._handleFrame(frame, ws);
    });
    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      this._handleClose(event);
    });
    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      if (!this.connected && this.connectionState !== 'auth-failed') {
        this.connectionState = 'protocol-down';
      }
      this.lastError = 'QQ 官方网关 WebSocket 错误';
      this.lastErrorAt = this.now();
      this.logger.error?.('[qq-official] WebSocket 错误');
      this._emit('onError', new Error(this.lastError));
    });
  }

  _handleFrame(frame, ws) {
    this.lastFrameAt = this.now();
    if (!frame || typeof frame !== 'object') return;
    const op = Number(frame.op);
    if (op === 10) {
      this.heartbeatInterval = Math.max(1000, Number(frame.d?.heartbeat_interval) || 45000);
      this._startHeartbeat();
      void this._sendAuth(ws).catch((error) => {
        if (this.ws !== ws) return;
        this.lastError = error?.message ?? String(error);
        this.lastErrorAt = this.now();
        this.logger.error?.(`[qq-official] 网关鉴权失败: ${this.lastError}`);
        this._emit('onError', error instanceof Error ? error : new Error(String(error)));
        this._dropSocket();
      });
      return;
    }
    if (op === 11) {
      this.lastHeartbeatAckAt = this.now();
      return;
    }
    if (op === 1) {
      // 服务端主动要求心跳
      this._sendFrame({ op: 1, d: this.seq });
      return;
    }
    if (op === 7) {
      this.logger.warn?.('[qq-official] 网关要求重连（op=7）');
      this._dropSocket();
      return;
    }
    if (op === 9) {
      this.logger.warn?.('[qq-official] 会话失效（op=9），将重新 Identify');
      this.sessionId = '';
      this.seq = null;
      this._requireIdentify = true;
      this._dropSocket();
      return;
    }
    if (op !== 0) return;
    if (Number.isFinite(Number(frame.s))) this.seq = Number(frame.s);
    const type = String(frame.t ?? '');
    const data = frame.d;
    if (type === 'READY') {
      this.sessionId = String(data?.session_id ?? '');
      this.selfId = String(data?.user?.id ?? '');
      this.selfName = String(data?.user?.username ?? '');
      this.connected = true;
      this.connectionState = 'connected';
      this.reconnectAttempt = 0;
      this.lastError = '';
      this.lastConnectAt = this.now();
      this._requireIdentify = false;
      this.logger.log?.(`[qq-official] READY: ${this.selfName || this.appId}${this.selfId ? ` (${this.selfId})` : ''}`);
      this._emit('onSelfId', this.selfId);
      this._emit('onOpen');
      return;
    }
    if (type === 'RESUMED') {
      this.connected = true;
      this.connectionState = 'connected';
      this._requireIdentify = false;
      this.logger.log?.('[qq-official] 会话已恢复（RESUMED）');
      this._emit('onOpen');
      return;
    }
    if (type === 'GROUP_AT_MESSAGE_CREATE' || type === 'GROUP_MESSAGE_CREATE' || type === 'C2C_MESSAGE_CREATE') {
      this._handleMessageEvent(type, data, frame);
      return;
    }
    this._emit('onNotice', { type, raw: data });
  }

  async _sendAuth(ws) {
    const token = await this.getAccessToken();
    if (this.ws !== ws || ws.readyState !== 1) return;
    if (this.sessionId && !this._requireIdentify) {
      this._sendFrame({
        op: 6,
        d: { token: `QQBot ${token}`, session_id: this.sessionId, seq: this.seq ?? 0 },
      });
    } else {
      this._sendFrame({
        op: 2,
        d: {
          token: `QQBot ${token}`,
          intents: this.intents,
          shard: [0, 1],
          properties: {
            $os: process.platform,
            $browser: 'xfyqq-bot',
            $device: 'xfyqq-bot',
          },
        },
      });
    }
  }

  _sendFrame(frame) {
    try {
      if (this.ws && this.ws.readyState === 1) {
        this.ws.send(JSON.stringify(frame));
        return true;
      }
    } catch (error) {
      this.logger.warn?.(`[qq-official] 发送帧失败: ${error?.message ?? error}`);
    }
    return false;
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this.lastHeartbeatAckAt = this.now();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== 1) { this._stopHeartbeat(); return; }
      const now = this.now();
      if (this.lastFrameAt && now - this.lastFrameAt > this.heartbeatInterval * 3 + 30000) {
        this.watchdogKills++;
        this.logger.warn?.(`[qq-official] 看门狗：${Math.round((now - this.lastFrameAt) / 1000)}s 无入站帧，主动重连（第 ${this.watchdogKills} 次）`);
        this.connectionState = 'reconnecting';
        this._dropSocket();
        return;
      }
      this._sendFrame({ op: 1, d: this.seq });
    }, this.heartbeatInterval);
    this.heartbeatTimer.unref?.();
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  _dropSocket() {
    const ws = this.ws;
    this.connected = false;
    this._stopHeartbeat();
    try { ws?.close(); } catch { /* 已关闭 */ }
  }

  _handleClose(event) {
    this.ws = null;
    this.connected = false;
    this._stopHeartbeat();
    const code = Number(event?.code ?? 0);
    const reason = String(event?.reason ?? '');
    const wasConnected = this.connectionState === 'connected';
    // 4001-4007 / 4010-4014：会话无法恢复，重新 Identify。
    if ([4001, 4002, 4003, 4004, 4005, 4006, 4007, 4010, 4011, 4012, 4013, 4014].includes(code)) {
      this.sessionId = '';
      this.seq = null;
      this._requireIdentify = true;
    }
    if (wasConnected) {
      this.connectionState = 'reconnecting';
      this.logger.warn?.(`[qq-official] 连接关闭 code=${code}${reason ? ` reason=${reason}` : ''}`);
    }
    this._emit('onClose');
    if ([4914, 4915].includes(code)) {
      this.lastError = code === 4914
        ? 'QQ 机器人已下架，只允许连接沙箱环境'
        : 'QQ 机器人已封禁，无法连接';
      this.lastErrorAt = this.now();
      this.connectionState = 'auth-failed';
      this.logger.error?.(`[qq-official] ${this.lastError}`);
      return;
    }
    if (!this.closedByUser) this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this.closedByUser || this.reconnectTimer) return;
    this.reconnectAttempt++;
    const base = Math.min(this.reconnectMaxMs, this.reconnectMinMs * 2 ** Math.min(6, this.reconnectAttempt - 1));
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    if (this.connectionState !== 'auth-failed') this.connectionState = 'reconnecting';
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedByUser) void this._open();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  _handleMessageEvent(type, data, frame) {
    // 同一消息可能被重复推送，甚至同时以 GROUP_AT_MESSAGE_CREATE / GROUP_MESSAGE_CREATE
    // 两个事件名出现；按“会话 + 消息 id”去重比按事件类型更安全，也能跨会话隔离。
    const conversationId = data?.group_openid ?? data?.author?.user_openid ?? data?.author?.member_openid ?? '';
    const messageId = String(data?.id ?? frame?.id ?? '');
    const dedupeKey = (conversationId || messageId) ? `${String(conversationId)}:${messageId}` : '';
    if (dedupeKey) {
      if (this._seenEvents.has(dedupeKey)) return;
      this._seenEvents.set(dedupeKey, this.now());
      if (this._seenEvents.size > 3000) {
        const cutoff = this.now() - 10 * 60 * 1000;
        for (const [key, at] of this._seenEvents) {
          if (this._seenEvents.size <= 2000) break;
          if (at < cutoff) this._seenEvents.delete(key);
        }
        // 极端情况下（10 分钟 3000 条以上）截掉最早的一批
        while (this._seenEvents.size > 3000) {
          const first = this._seenEvents.keys().next().value;
          this._seenEvents.delete(first);
        }
      }
    }
    const message = normalizeOfficialMessage(type, data);
    if (!message) return;
    if (!message.fromSelf) this._rememberInbound(message);
    if (message.groupId) this._emit('onGroupMessage', message);
    else this._emit('onPrivateMessage', message);
  }

  _rememberInbound(message) {
    const convKey = message.groupId ? `g${message.groupId}` : `p${message.userId}`;
    const now = this.now();
    let bucket = this._inboundByConversation.get(convKey);
    if (!bucket) {
      bucket = [];
      this._inboundByConversation.set(convKey, bucket);
    }
    // 清理超过 60 分钟的旧记录
    while (bucket.length && now - bucket[0].at > PASSIVE_TTL_MS) bucket.shift();
    bucket.push({
      messageId: message.messageId,
      quoteRef: message.quoteRef || '',
      at: now,
      updates: 0,
    });
    if (bucket.length > 30) bucket.splice(0, bucket.length - 30);
    if (message.messageId && message.quoteRef) {
      this._quoteRefs.set(message.messageId, message.quoteRef);
      if (this._quoteRefs.size > 3000) {
        const first = this._quoteRefs.keys().next().value;
        this._quoteRefs.delete(first);
      }
    }
  }

  _pickPassive(convKey, preferredMessageId = '') {
    const bucket = this._inboundByConversation.get(convKey) || [];
    const now = this.now();
    const limit = convKey.startsWith('g') ? this.passiveGroupLimit : this.passiveC2cLimit;
    while (bucket.length && now - bucket[0].at > PASSIVE_TTL_MS) bucket.shift();
    if (preferredMessageId) {
      const preferred = bucket.find((entry) => entry.messageId === String(preferredMessageId));
      if (preferred && preferred.updates < limit) return preferred;
    }
    for (let i = bucket.length - 1; i >= 0; i--) {
      if (bucket[i].updates < limit) return bucket[i];
    }
    return null;
  }

  // ── 兼容 getLoginInfo（bridge 的 _refreshIdentity 使用）───────────────────

  async getLoginInfo() {
    if (!this.selfId) throw new Error('QQ 官方机器人尚未 READY');
    return { user_id: this.selfId, nickname: this.selfName, appId: this.appId };
  }

  // ── 发送 ──────────────────────────────────────────────────────────────────

  /**
   * 统一文本发送。
   * @param {object} args
   * @param {'group'|'private'} args.scene
   * @param {string} args.targetId - group_openid / user_openid
   * @param {string} args.text
   * @param {string} [args.quoteMessageId] - 要引用的消息（桥接传入的 messageId）
   * @param {boolean} [args.passive=true] - 优先使用被动回复
   * @returns {Promise<object>} 官方发送接口响应
   */
  async sendText({ scene, targetId, text, quoteMessageId = '', passive = true } = {}) {
    const content = String(text ?? '');
    if (!content) throw new Error('发送内容为空');
    return this._sendPayload({ scene, targetId, payload: { msg_type: 0, content }, quoteMessageId, passive });
  }

  /**
   * 发送富媒体图片：先上传拿 file_info，再以 msg_type=7 发送。
   * 图文（caption 非空）时在图片后补一条文本消息——官方单条消息不能混排图文。
   */
  async sendImage({ scene, targetId, imageUrl, caption = '', quoteMessageId = '', passive = true } = {}) {
    const url = String(imageUrl ?? '').trim();
    if (!url) throw new Error('图片地址为空');
    const dataMatch = url.match(/^data:image\/[a-z0-9.+-]+;base64,([a-z0-9+/=\s]+)$/i);
    if (!dataMatch && !/^https?:\/\//i.test(url)) throw new Error('图片地址仅支持 http/https 或 data:image');
    if (!targetId) throw new Error('发送目标为空');
    const isGroup = scene === 'group';
    const scope = isGroup ? 'groups' : 'users';
    const uploadPath = `/v2/${scope}/${encodeURIComponent(String(targetId))}/files`;
    // URL 上传：平台会下载并转存；二进制图片用 file_data 直传（官方直传上限 5MB）
    // srv_send_msg=false 仅返回 file_info，不占用主动消息频次
    let uploadBody;
    if (dataMatch) {
      const base64 = dataMatch[1].replace(/\s+/g, '');
      if (Buffer.from(base64, 'base64').length > 5 * 1024 * 1024) throw new Error('图片超过 5MB，官方通道无法直传');
      uploadBody = { file_type: 1, file_data: base64, srv_send_msg: false };
    } else {
      uploadBody = { file_type: 1, url, srv_send_msg: false };
    }
    const uploaded = await this._api('POST', uploadPath, uploadBody, { timeoutMs: 20000 });
    const fileInfo = String(uploaded?.file_info ?? '');
    if (!fileInfo) throw new OfficialApiError('上传图片成功但未返回 file_info', { status: 0 });
    const result = await this._sendPayload({
      scene,
      targetId,
      payload: { msg_type: 7, media: { file_info: fileInfo } },
      quoteMessageId,
      passive,
    });
    const text = String(caption ?? '').trim();
    if (text) {
      try {
        await this.sendText({ scene, targetId, text, quoteMessageId, passive });
      } catch (error) {
        this.logger.warn?.(`[qq-official] 图文消息的文字部分发送失败（图片已发送）: ${error?.message ?? error}`);
      }
    }
    return result;
  }

  /** 文本 / 富媒体共用的发送路径：优先被动回复，受限时按配置降级主动消息。 */
  async _sendPayload({ scene, targetId, payload, quoteMessageId = '', passive = true } = {}) {
    if (!targetId) throw new Error('发送目标为空');
    const isGroup = scene === 'group';
    const convKey = `${isGroup ? 'g' : 'p'}${String(targetId)}`;
    const quoteRef = this._resolveQuoteRef(quoteMessageId);
    const passiveEntry = passive ? this._pickPassive(convKey, quoteMessageId) : null;
    const path = isGroup
      ? `/v2/groups/${encodeURIComponent(String(targetId))}/messages`
      : `/v2/users/${encodeURIComponent(String(targetId))}/messages`;
    const withQuote = (body) => {
      if (quoteRef) body.message_reference = { message_id: quoteRef };
      return body;
    };

    if (passiveEntry) {
      const seq = passiveEntry.updates + 1;
      passiveEntry.updates = seq; // 先占号，并发发送也不会撞 msg_seq
      const body = withQuote({ ...payload, msg_id: passiveEntry.messageId, msg_seq: seq });
      try {
        const result = await this._api('POST', path, body);
        this._rememberOwnMessage(result);
        return result;
      } catch (error) {
        if (this.allowActiveMessages && passiveLimitError(error)) {
          passiveEntry.updates = Math.max(passiveEntry.updates, this.passiveLimitFor(convKey));
          const activeBody = withQuote({ ...payload });
          const result = await this._api('POST', path, activeBody);
          this._rememberOwnMessage(result);
          return result;
        }
        throw error;
      }
    }

    if (!this.allowActiveMessages) {
      throw new OfficialApiError('当前没有可用的被动回复窗口，且主动消息已禁用', { status: 0 });
    }
    const body = withQuote({ ...payload });
    const result = await this._api('POST', path, body);
    this._rememberOwnMessage(result);
    return result;
  }

  passiveLimitFor(convKey) {
    return convKey.startsWith('g') ? this.passiveGroupLimit : this.passiveC2cLimit;
  }

  _resolveQuoteRef(messageId) {
    const id = String(messageId ?? '').trim();
    if (!id) return '';
    if (id.startsWith('REFIDX_') || id.startsWith('TMP_')) return id;
    return this._quoteRefs.get(id) || '';
  }

  _rememberOwnMessage(result) {
    const ref = result?.ext_info?.ref_idx;
    const id = result?.id;
    if (id && ref) {
      this._quoteRefs.set(String(id), String(ref));
      if (this._quoteRefs.size > 3000) {
        const first = this._quoteRefs.keys().next().value;
        this._quoteRefs.delete(first);
      }
    }
  }

  // 兼容旧调用形态（目前 bridge 官方模式走 sendText；保留以便脚本直接使用）
  async sendGroupMessage(groupId, content, options = {}) {
    return this.sendText({ scene: 'group', targetId: String(groupId), text: extractText(content), ...options });
  }

  async sendPrivateMessage(userId, content, options = {}) {
    return this.sendText({ scene: 'private', targetId: String(userId), text: extractText(content), ...options });
  }

  close() {
    this.closedByUser = true;
    this._stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try { this.ws?.close(); } catch { /* 已关闭 */ }
    this.ws = null;
    this.connected = false;
  }
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((seg) => seg?.type === 'text')
      .map((seg) => String(seg?.data?.text ?? ''))
      .join('');
  }
  return String(content ?? '');
}
