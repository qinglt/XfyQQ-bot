// XfyQQ-bot 主桥：natcat shell（OneBot v11）↔ pi agent。
//
// 数据流：
//   QQ 消息 → OneBotClient 事件 → 会话准入（白名单）→ 每会话串行队列 → SessionAgent.prompt()
//   agent 事件 → onTextDelta（攒文本）→ onRunComplete → sendToQQ（mdToPlain + 分条 + 限速）
//
// 安全边界：
//   - 白名单/黑名单在收发两侧都生效；群聊里只响应 @ 或白名单放行的会话
//   - MCP 发送工具回调内部 HTTP（internalToken + x-agent-call 头），发送前再过一次会话白名单
//   - 所有出站文本过脱敏双闸门（SENSITIVE_RE 启发式 + KNOWN_AGENT_TOKENS 精确名单）
//   - 发送类工具调用会被自动跳过该回合的重复自动转发（防止模型已发过、桥接再发一遍）
//   - 单实例锁 state/bridge.lock（双实例会抢消息，第二个实例 exit 2）
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { OneBotClient, parseMessageSegments } from './onebot.js';
import { QqOfficialClient } from './qq-official.js';
import { SharedMemoryPool } from './memory-pool.js';
import { SessionManager, SessionAgent } from './pi-host.js';
import { connectMcpTools } from './mcp/wrap.js';
import { createKnownTokens, redactAll } from './sensitive.js';
import { mdToPlain } from './md-to-plain.js';
import { extractForwardIds, formatForwardMessages, renderForwardBlock, sanitizeForwardId } from './forward.js';
import { fetchImagesForModel, persistImage } from './media.js';
import { resolvePriceTable, normalizeUsage, isPeakAt, ratesAt, costOfBuckets } from './model-prices.js';
import { ApiPool } from './api-pool.js';
import { SocialV2Store, canonicalKey as canonicalKeyForV2, tierOfReason, WAKE_TIER } from './social-v2.js';
import { WakeScheduler } from './wake-scheduler.js';
import { readConfigFile, writeConfigFile } from './config-store.js';
import { clampInt } from './util.js';
import { loadSystemPrompt } from './prompt.js';
import { isAuthorizedRequest, sendJson as sendJsonRes } from './http-utils.js';
import { findRoute, handleStatic } from './routes/index.js';
import { guardOutboundText, blockedRawOutbound, splitOutboundSegments } from './outbound.js';
import {
  parseSystemCommand,
  isAdminOnlyCommand,
  isAdminMessage,
  hasAnyAdmin,
  normalizeAdminConfig,
  resolveAdminTargets,
  formatSidReply,
  formatHelpReply,
  formatSessionStats,
  formatAdminChangeReply,
  collectServerStatus,
  formatServerStatus,
} from './system-commands.js';
import {
  SocialV1Store,
  isSilentMarker,
  stripSilentMarkers,
  isFarewellPhrase,
  isMustReplyText,
  isDirectedAtAi,
  planSocialTimeline,
} from './social-v1.js';

export { loadSystemPrompt };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// 内存缓存上限：避免长期运行时 Map 随会话/成员/引用无限增长（Map 按插入序淘汰最旧）。
const CACHE_LIMITS = Object.freeze({
  quote: 2000,
  memberName: 2000,
  recentKeys: 200,
  knownGroups: 500,
});

function boundedMapSet(map, key, value, max) {
  if (!map) return;
  if (map.has(key)) map.delete(key); // 刷新为最新
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function boundedMapGet(map, key) {
  if (!map || !map.has(key)) return undefined;
  const value = map.get(key);
  map.delete(key); // LRU：命中后移到末尾
  map.set(key, value);
  return value;
}

function safeTokenEqual(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}
/** 同一会话系统指令回复最小间隔（防刷屏，也避免消费官方被动回复次数） */
const COMMAND_REPLY_COOLDOWN_MS = 1000;

// ── 配置加载 ─────────────────────────────────────────────────────────────────

/**
 * 相对时间格式化：「刚刚 / N 分钟前 / N 小时前 / N 天前」。
 * 模型必须知道每条消息**分别**多旧，不能只有一句整体时间。
 * @param {number} ts 时间戳（毫秒）
 * @param {number} [now]
 * @returns {string}
 */
export function formatAge(ts, now = Date.now()) {
  if (!ts || !Number.isFinite(ts)) return '时间未知';
  const ms = now - ts;
  if (ms < 0) return '刚刚';
  const min = Math.floor(ms / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

/** 绝对时刻（HH:MM 或 MM-DD HH:MM）。 */
function formatClock(ts) {
  if (!ts || !Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay = new Date().toDateString() === d.toDateString();
  return sameDay ? `${hh}:${mm}` : `${String(d.getMonth() + 1).padStart(2, '0')}-${d.getDate()} ${hh}:${mm}`;
}

function loadConfig() {
  const configPath = process.env.QQ_BRIDGE_CONFIG ?? path.join(ROOT, 'config.json');
  if (!fs.existsSync(configPath)) {
    console.error(`缺少配置文件 ${configPath}。复制 config.example.jsonc 为 config.json 后编辑。`);
    process.exit(1);
  }
  const config = readConfigFile(configPath);
  // 收敛越界值
  config.sendDelayMs = clampInt(config.sendDelayMs ?? 800, 0, 60000);
  config.maxTurnSeconds = clampInt(config.maxTurnSeconds ?? 900, 30, 3600); // 默认 900s：容纳睡前观察（wait 5min×2 轮）
  config.ackMessage = String(config.ackMessage ?? '');
  config.trigger = { replyAlways: config.trigger?.replyAlways === true };
  config.history = {
    maxMessages: clampInt(config.history?.maxMessages ?? 120, 20, 1000),
    summarize: config.history?.summarize !== false,
  };
  config.memory = {
    enabled: config.memory?.enabled !== false,
    maxRecords: clampInt(config.memory?.maxRecords ?? 300, 10, 5000),
    maxResults: clampInt(config.memory?.maxResults ?? 5, 1, 20),
    autoCaptureUtterance: config.memory?.autoCaptureUtterance !== false,
  };
  // 图片处理开关：false = 完全不下载/不落盘/不发给模型（模型不支持视觉时设 false）
  config.media = { images: config.media?.images !== false };
  // 默认 OneBot，保持旧配置兼容；只有显式写 official 才启用官方机器人适配器。
  config.qq = { ...(config.qq ?? {}) };
  config.qq.provider = String(config.qq.provider ?? 'onebot').toLowerCase() === 'official' ? 'official' : 'onebot';
  return config;
}

// ── 会话准入 ─────────────────────────────────────────────────────────────────

/**
 * 接话引导词（没有问号但明显在接着谁说话）：。
 * 老实现要求必须以问号结尾，于是「然后呢」「继续说」这类典型接话全部漏判。
 */
const CONTINUATION_CUE_RE = /(然后呢|接着说|继续说|继续吧|说吧|说啊|还有呢|接下来呢|所以呢|那然后呢|怎么说呢|干嘛呢|对吧|不对吧|是不是啊|然后$)/;

function sessionKeyOf(message) {
  return message.groupId ? `g${message.groupId}` : `p${message.userId}`;
}

/** 会话 key：OneBot 数字 ID 与官方 OpenID 都允许（OpenID 为不透明字符串）。 */
function isValidSessionKey(key) {
  return /^[gp][A-Za-z0-9_-]+$/.test(String(key ?? ''));
}

function isAllowed(config, message) {
  const deny = message.groupId ? config.deny?.groups ?? [] : config.deny?.private ?? [];
  const denySet = new Set(deny.map(String));
  if (denySet.has(message.groupId ?? message.userId)) return false;

  const allow = message.groupId ? config.allow?.groups ?? [] : config.allow?.private ?? [];
  if (allow.length === 0) return config.allow?.allowAllWhenEmpty === true;
  return new Set(allow.map(String)).has(message.groupId ?? message.userId);
}

// ── token 账本 ───────────────────────────────────────────────────────────────

class TokenLedger {
  constructor(statePath, { priceTable = null, modelName = '' } = {}) {
    this.statePath = statePath;
    this.priceTable = priceTable ?? resolvePriceTable(null);
    this.modelName = modelName;
    this.total = { input: 0, output: 0, cacheRead: 0, requests: 0, cost: 0 };
    this.bySession = {}; // key -> { input, output, cacheRead, requests, cost }
    /** 按轮明细（JSONL 追加，内存为投影） */
    this.turns = [];
    this.jsonlPath = statePath.replace(/\.json$/, '.jsonl');
    // 明细文件达到阈值后轮转为 .1（只保留一份旧文件，磁盘上限约为 2 倍阈值）
    this.maxJsonlBytes = 2 * 1024 * 1024;
    this._jsonlBytes = 0;
    try { this._jsonlBytes = fs.statSync(this.jsonlPath).size; } catch { /* 尚无明细 */ }
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (parsed?.total) this.total = parsed.total;
      if (parsed?.bySession) this.bySession = parsed.bySession;
    } catch {
      // 首次运行
    }
    try {
      const raw = fs.readFileSync(this.jsonlPath, 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          this.turns.push(JSON.parse(line));
        } catch {
          // 坏行忽略
        }
      }
      if (this.turns.length > 5000) this.turns = this.turns.slice(-5000);
    } catch {
      // 无明细
    }
  }

  add(sessionKey, usage) {
    const add = (bucket) => {
      bucket.input += usage.input;
      bucket.output += usage.output;
      bucket.cacheRead += usage.cacheRead;
      bucket.requests += 1;
    };
    add(this.total);
    this.bySession[sessionKey] ??= { input: 0, output: 0, cacheRead: 0, requests: 0, cost: 0 };
    add(this.bySession[sessionKey]);

    // 价目折算（DeepSeek 峰谷）：input=未命中桶、cacheRead=命中桶
    const at = Date.now();
    const buckets = normalizeUsage({ inputTokens: usage.input, cacheReadTokens: usage.cacheRead, cacheWriteTokens: 0, outputTokens: usage.output });
    const rates = ratesAt(this.modelName, at, this.priceTable);
    const cost = costOfBuckets(buckets, rates);
    this.total.cost = (this.total.cost ?? 0) + cost.total;
    this.bySession[sessionKey].cost = (this.bySession[sessionKey].cost ?? 0) + cost.total;

    // 按轮明细
    const turn = { t: at, key: sessionKey, tier: rates.tier, ...usage, cost: cost.total };
    this.turns.push(turn);
    if (this.turns.length > 5000) this.turns = this.turns.slice(-5000);
    const line = `${JSON.stringify(turn)}\n`;
    const lineBytes = Buffer.byteLength(line);
    try {
      if (this._jsonlBytes > 0 && this._jsonlBytes + lineBytes > this.maxJsonlBytes) {
        try { fs.renameSync(this.jsonlPath, `${this.jsonlPath}.1`); } catch { /* 轮转失败则继续追加 */ }
        this._jsonlBytes = 0;
      }
      fs.appendFileSync(this.jsonlPath, line, 'utf8');
      this._jsonlBytes += lineBytes;
    } catch {
      // 明细写失败不影响主账本
    }
  }

  /** 控制台 summary：按会话汇总 + 总量（含峰谷金额字段位，P2 价目表接入后填充 cost）。 */
  summary({ limit = 200 } = {}) {
    const conversations = Object.entries(this.bySession)
      .map(([key, s]) => ({
        key,
        ...s,
        totalTokens: s.input + s.output,
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, Math.max(1, Math.min(500, Number(limit) || 200)));
    const totalTokens = this.total.input + this.total.output;
    return {
      ok: true,
      generatedAt: Date.now(),
      priceVersion: this.priceTable.version,
      currency: this.priceTable.currency,
      symbol: this.priceTable.symbol,
      nowTier: isPeakAt(Date.now(), this.priceTable) ? 'peak' : 'off',
      totals: { ...this.total, totalTokens },
      conversations,
    };
  }

  /** 走势桶（控制台 SVG 图消费）。 */
  series({ hours = 24, maxBuckets = 48 } = {}) {
    const windowMs = Math.max(1, Math.min(24 * 90, Number(hours) || 24)) * 3600 * 1000;
    const maxB = Math.max(6, Math.min(120, Number(maxBuckets) || 48));
    const bucketMs = Math.max(5 * 60 * 1000, Math.ceil(windowMs / maxB));
    const now = Date.now();
    const buckets = new Map();
    for (const turn of this.turns) {
      const age = now - turn.t;
      if (age < 0 || age > windowMs) continue;
      const bucketStart = Math.floor(turn.t / bucketMs) * bucketMs;
      const b = buckets.get(bucketStart) ?? { t: bucketStart, tokens: 0, cost: 0 };
      b.tokens += (turn.input ?? 0) + (turn.output ?? 0);
      // turn.cost 是数字（add() 里已折算），不是 {total} 对象
      b.cost += Number(turn.cost) || 0;
      buckets.set(bucketStart, b);
    }
    const series = [...buckets.values()].sort((a, b) => a.t - b.t);
    return { ok: true, bucketMs, windowMs, buckets: series };
  }

  /**
   * 按自然日（本地时区）汇总最近 N 天用量。
   * 区间内无用量的日期也会返回零值行（便于趋势/缺口观察），按日期升序。
   */
  daily({ days = 7 } = {}) {
    const span = Math.max(1, Math.min(180, Number(days) || 7));
    const now = new Date();
    const keyOf = (ts) => {
      const d = new Date(ts);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const map = new Map();
    for (let i = 0; i < span; i++) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (span - 1) + i);
      const date = keyOf(d.getTime());
      map.set(date, { date, input: 0, cacheRead: 0, output: 0, totalTokens: 0, requests: 0, cost: 0 });
    }
    const rows = map;
    for (const turn of this.turns) {
      if (!turn || typeof turn.t !== 'number') continue;
      const row = rows.get(keyOf(turn.t));
      if (!row) continue;
      const input = Number(turn.input) || 0;
      const output = Number(turn.output) || 0;
      row.input += input;
      row.cacheRead += Number(turn.cacheRead) || 0;
      row.output += output;
      row.totalTokens += input + output;
      row.requests += 1;
      row.cost += Number(turn.cost) || 0;
    }
    const list = [...rows.values()];
    return { ok: true, days: list, from: list[0]?.date ?? '', to: list[list.length - 1]?.date ?? '' };
  }

  flush() {
    try {
      const tmp = `${this.statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ total: this.total, bySession: this.bySession }), 'utf8');
      fs.renameSync(tmp, this.statePath);
    } catch (error) {
      console.warn('[ledger] 保存失败:', error?.message ?? error);
    }
  }
}

// ── 单实例锁 ─────────────────────────────────────────────────────────────────

/**
 * 获取单实例锁；返回 false 表示已有实例在跑（进程应 exit 2）。
 * 锁文件存 PID + 时间戳；PID 已死则自动接管（崩溃残留自愈）。
 */
export function acquireInstanceLock(stateDir, { internalPort = null } = {}) {
  const lockPath = path.join(stateDir, 'bridge.lock');
  // 本进程已持有锁（同进程二次调用）直接判占
  if (acquireInstanceLock._held) {
    return { ok: false, pid: process.pid, lockPath };
  }
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    const m = raw.match(/^(\d+)\|(\d+)$/);
    if (m) {
      const pid = Number(m[1]);
      if (pid !== process.pid && pidAlive(pid)) {
        return { ok: false, pid, lockPath };
      }
      if (pid === process.pid) {
        return { ok: false, pid, lockPath };
      }
    }
  } catch {
    // 无锁文件，继续
  }
  try {
    fs.writeFileSync(lockPath, `${process.pid}|${Date.now()}\n`, { flag: 'w' });
    acquireInstanceLock._held = true;
    return { ok: true, lockPath };
  } catch (error) {
    return { ok: false, pid: null, lockPath, error: error?.message };
  }
}

/** 释放本进程的锁持有标记（测试用；生产走 releaseInstanceLock）。 */
export function _resetInstanceLockForTest() {
  acquireInstanceLock._held = false;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM'; // EPERM = 进程存在但无权发信号
  }
}

function releaseInstanceLock(stateDir) {
  try {
    const lockPath = path.join(stateDir, 'bridge.lock');
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (raw.startsWith(`${process.pid}|`)) fs.rmSync(lockPath, { force: true });
  } catch {
    // 无锁
  }
}

/** 当前生效的 config.json 路径（测试/部署可经 rootDir 或 env 覆盖）——见 Bridge._configPath。 */

// ── 主桥 ─────────────────────────────────────────────────────────────────────

export class Bridge {
  constructor({ config, rootDir = ROOT, deps = {} }) {
    this.config = config;
    this.rootDir = rootDir;
    this.stateDir = path.join(rootDir, 'state');
    fs.mkdirSync(this.stateDir, { recursive: true });
    fs.mkdirSync(path.join(this.stateDir, 'sessions'), { recursive: true });

    // 图片处理开关收敛（构造器内做，保证测试/依赖注入路径也有默认值）
    this.config.media = { images: this.config.media?.images !== false };

    this.internalToken = String(config.internalToken || '') || this._loadOrCreateToken();
    this.internalPort = Number(config.internalPort ?? 3210);

    // 脱敏双闸门：注册所有运行期已知令牌
    this.knownTokens = createKnownTokens();
    this.knownTokens.add(this.internalToken);
    const modelKey = String(config.model?.apiKey || process.env.DEEPSEEK_API_KEY || '');
    if (modelKey) this.knownTokens.add(modelKey);
    if (String(config.qq?.provider ?? 'onebot').toLowerCase() === 'official') {
      const official = config.qq?.official ?? {};
      const secret = String(official.clientSecret ?? '').trim();
      if (secret) this.knownTokens.add(secret);
      const secretEnv = String(official.clientSecretEnv || 'QQ_BOT_CLIENT_SECRET');
      const envSecret = String(process.env[secretEnv] || '').trim();
      if (envSecret) this.knownTokens.add(envSecret);
    }

    // API 池：关键词触发外部接口直出文本（独立 api-pool.json，不写 config.json）
    this.apiPool = new ApiPool(path.join(this.rootDir, 'api-pool.json'));
    for (const rule of this.apiPool.rules) this._registerApiRuleSecrets(rule);

    this.bot = deps.bot ?? null; // 测试注入；生产在 start() 里构建
    this.ledger = new TokenLedger(path.join(this.stateDir, 'token-ledger.json'), {
      priceTable: resolvePriceTable(config.pricing),
      modelName: config.model?.model ?? '',
    });

    this.memoryPool = config.memory?.enabled
      ? new SharedMemoryPool({ maxRecords: config.memory.maxRecords, maxResults: config.memory.maxResults })
      : null;
    this._loadMemory();

    // 每会话串行队列 + 未读缓冲（仅在没有 v2 store 时兜底；v2 开启时未读以 socialV2 为唯一事实源）
    /** @type {Map<string, {queue: Promise, busy: boolean, unread: Array<object>, waiters: Array<() => void>}>} */
    this.sessionRuntime = new Map();
    /** 当前回合中模型调用过发送工具的会话 key（跳过自动转发） */
    this.toolSentInTurn = new Set();
    /** 当前回合中**已经真正送达** QQ 的消息（发送回执）——
    /** @type {Map<string, Array<{text: string, at: number, seq: number}>>} */
    this.turnSendReceipts = new Map();
    /** 引用消息缓存：messageId -> {isMe, author, text}（有界 LRU） */
    this._quoteCache = new Map();
    /** 群成员显示名缓存：`${groupId}:${userId}` -> name（有界 LRU） */
    this._memberNameCache = new Map();
    /** 审批等待表（内部 HTTP 未使用，预留；审批走 beforeToolCall 同步问答） */
    this.approvals = new Map();
    /** 本地近期消息（官方模式没有群历史接口，用它提供有界的本地历史/成员信息；有界 LRU） */
    this._recentByKey = new Map();
    /** 本地已知群（群事件/消息里出现过的 group_openid；有界 LRU） */
    this._knownGroups = new Map();
    /** 白名单拒绝日志限频：sessionKey -> 上次打印时间 */
    this._deniedLogAt = new Map();
    /** 系统指令回复限频：sessionKey -> 上次回复时间 */
    this._commandReplyAt = new Map();

    // 二代仿真：状态仓库 + 唤醒调度器（onWake 在 start() 里接线）
    this.socialV2 = config.socialV2?.enabled === false
      ? null
      : new SocialV2Store(this.stateDir, { limits: config.socialV2?.limits });
    this.sendBudget = this.socialV2 ?? new SocialV2Store(this.stateDir, { limits: config.socialV2?.limits });
    this.wakeScheduler = this.socialV2
      ? new WakeScheduler({
          store: this.socialV2,
          onWake: (key, reason) => this._deliverWakePrompt(key, reason),
          myName: String(config.persona?.name ?? ''),
          proactiveConfig: config.socialV2 ?? null, // 运行态可更新（schedule 端点直接改此对象）
        })
      : null;
    /** v2 活动日志（有界） */
    this.v2Activity = [];

    // 一代仿真：状态机（tick 心跳在 start() 里起）
    this.socialV1 = config.socialV1?.enabled === false
      ? null
      : new SocialV1Store(this.stateDir, { limits: config.socialV1?.limits });
    /** v1 活动日志 */
    this.v1Activity = [];

    this.sessionManager = null;
    this.mcpHandles = [];
    this.internalServer = null;
    this.running = false;
    this.myQQId = '';
    this.myQQName = '';
  }

  /** 当前 QQ 协议提供者：onebot（默认）或 official（QQ 开放平台）。 */
  _qqProvider() {
    const fromBot = this.bot?.protocol;
    if (fromBot === 'official' || fromBot === 'onebot') return fromBot;
    return String(this.config.qq?.provider ?? 'onebot').toLowerCase() === 'official' ? 'official' : 'onebot';
  }

  _qqCapabilities() {
    const caps = this.bot?.capabilities;
    if (caps && typeof caps === 'object') return caps;
    if (this._qqProvider() === 'official') {
      return {
        provider: 'official',
        groupHistory: false,
        groupList: false,
        groupMembers: false,
        forwardLookup: false,
        quoteLookup: false,
        poke: false,
        passiveReply: true,
      };
    }
    return {
      provider: 'onebot',
      groupHistory: true,
      groupList: true,
      groupMembers: true,
      forwardLookup: true,
      quoteLookup: true,
      poke: true,
      passiveReply: false,
    };
  }

  /** 当前生效的 config.json 路径（测试/部署可经 rootDir 或 env 覆盖）。 */
  _configPath() {
    return process.env.QQ_BRIDGE_CONFIG ?? path.join(this.rootDir, 'config.json');
  }

  _loadOrCreateToken() {
    const tokenPath = path.join(this.stateDir, 'internal-token');    try {
      const existing = fs.readFileSync(tokenPath, 'utf8').trim();
      if (existing) return existing;
    } catch {
      // 不存在
    }
    const token = crypto.randomBytes(24).toString('base64url');
    fs.writeFileSync(tokenPath, token, 'utf8');
    console.log(`[bridge] 已生成内部访问令牌: ${tokenPath}`);
    return token;
  }

  _loadMemory() {
    if (!this.memoryPool) return;
    const memoryPath = path.join(this.stateDir, 'memory.json');
    try {
      const data = JSON.parse(fs.readFileSync(memoryPath, 'utf8'));
      this.memoryPool = SharedMemoryPool.fromJSON(data, {
        maxRecords: this.config.memory.maxRecords,
        maxResults: this.config.memory.maxResults,
      });
      console.log(`[bridge] 已恢复记忆池 ${this.memoryPool.count()} 条`);
    } catch {
      // 首次运行
    }
  }

  saveMemory() {
    if (!this.memoryPool) return;
    try {
      fs.writeFileSync(
        path.join(this.stateDir, 'memory.json'),
        JSON.stringify(this.memoryPool.toJSON()),
        'utf8',
      );
    } catch (error) {
      console.warn('[bridge] 记忆池保存失败:', error?.message ?? error);
    }
  }

  // ── 生命周期 ───────────────────────────────────────────────────────────────

  async start() {
    this.running = true;

    const allowCfg = this.config.allow ?? {};
    if ((allowCfg.groups ?? []).length === 0 && (allowCfg.private ?? []).length === 0
        && allowCfg.allowAllWhenEmpty !== true) {
      console.warn('[bridge] 白名单为空且 allowAllWhenEmpty=false：当前会忽略所有入站消息。'
        + '请配置 allow.groups / allow.private，或临时设置 allow.allowAllWhenEmpty=true 后重启。');
    }

    if (!this.bot) {
      if (this._qqProvider() === 'official') {
        const official = this.config.qq?.official ?? {};
        const secretEnv = String(official.clientSecretEnv || 'QQ_BOT_CLIENT_SECRET');
        const clientSecret = String(official.clientSecret ?? '').trim()
          || String(process.env[secretEnv] || '').trim();
        this.bot = new QqOfficialClient({
          appId: official.appId,
          clientSecret,
          apiBase: official.apiBase || 'https://api.bot.qq.com',
          intents: official.intents ?? undefined,
          allowActiveMessages: official.allowActiveMessages !== false,
          passiveGroupLimit: official.passiveGroupLimit ?? 5,
          passiveC2cLimit: official.passiveC2cLimit ?? 4,
        });
      } else {
        this.bot = new OneBotClient({
          wsUrl: this.config.qq.wsUrl,
          httpUrl: this.config.qq.httpUrl ?? '',
          accessToken: this.config.qq.accessToken ?? '',
        });
      }
    }
    this._wireBot();

    this.sessionManager = new SessionManager({
      sessionsDir: path.join(this.stateDir, 'sessions'),
      modelConfig: {
        baseUrl: this.config.model.baseUrl,
        provider: this.config.model.provider,
        model: this.config.model.model,
        apiKey: this.config.model.apiKey || process.env.DEEPSEEK_API_KEY,
        thinkingLevel: this.config.model.thinkingLevel,
        maxTokens: this.config.model.maxTokens,
      },
      systemPrompt: loadSystemPrompt(this.config, this.rootDir),
      memoryPool: this.memoryPool,
      memoryOptions: {
        autoCaptureUtterance: this.config.memory.autoCaptureUtterance,
        maxResults: this.config.memory.maxResults,
      },
      maxMessages: this.config.history.maxMessages,
      maxTurnSeconds: this.config.maxTurnSeconds,
      summarize: this.config.history.summarize,
      toolFactory: this.config.tools?.enabled === false ? null : ({ sessionKey }) => this._buildTools(sessionKey),
      // 注意：approveToolCall 的 sessionKey 由 pi-host 的 SessionManager 按 agent 闭包注入
      // （每个 agent 一个 approve 回调，绑定各自会话 key），绝不共用桥接级变量——并发回合会串号。
      approveToolCallFactory: (sessionKey) => ({ toolName, args }) => this._approveToolCall(sessionKey, toolName, args),
    });

    await this._startInternalHttp();

    for (const key of this.socialV2?.keys() ?? []) {
      this.wakeScheduler.setupSleepTimer(key);
      this.wakeScheduler.scheduleProactiveCheck(key);
    }
    this.bot.connect();
    if (this._qqProvider() === 'official') {
      console.log('[bridge] QQ 官方机器人连接中（WebSocket）——READY 后自动获取身份');
    } else {
      // NapCat/协议端探活：不阻塞启动（WS 自动重连会接上），但给出明确诊断
      try {
        const login = await this.bot.getLoginInfo();
        this.myQQId = String(login?.user_id ?? '');
        this.myQQName = String(login?.nickname ?? '');
        console.log(`[bridge] 机器人身份: ${this.myQQId} (${login?.nickname ?? '?'})`);
      } catch (error) {
        // 区分两种故障：WS 没连上（协议端挂）vs 连上但鉴权/登录态异常
        if (this.bot.connectionState === 'protocol-down') {
          console.warn('[诊断] 协议端（natcat/NapCat）未就绪：');
          console.warn(`  - WS 地址 ${this.config.qq.wsUrl} 连不上——检查 natcat 是否已启动、端口是否与 config.qq.wsUrl 一致`);
          console.warn('  - 桥接将继续运行并自动重连，协议端起来后会自动接上');
        } else {
          console.warn(`[诊断] 协议端已连上但 get_login_info 失败（QQ 可能未登录）：${error?.message ?? error}`);
          console.warn('  - 请检查 natcat 的 QQ 登录态（WebUI 扫码）与 accessToken 配置');
        }
        this.myQQId = '';
      }
    }

    // 定期落盘
    this._memWarnCount = 0;
    this.flushTimer = setInterval(() => {
      this.sessionManager?.saveAll();
      this.saveMemory();
      this.ledger.flush();
      this.socialV1?.save(); // L3：v1 相位落盘（崩机不丢状态机）
      this.socialV2?.save();
      this._checkMemoryWatermark();
    }, 60000);

    // 一代仿真心跳：5 秒 tick 推进状态机
    if (this.socialV1) {
      this.v1LoopTimer = setInterval(() => this._v1Tick(), 5000);
    }

    this.shutdownHandler = () => { void this.stop().catch(error => { console.error('[bridge] 停机失败:', error); process.exitCode = 1; }); };
    process.once('SIGINT', this.shutdownHandler);
    process.once('SIGTERM', this.shutdownHandler);
  }

  /** 内存水位监控（P2-5）：OOM 前留证据；连续告警说明有泄漏需要处理。 */
  _checkMemoryWatermark(thresholdMb = 350) {
    const usage = process.memoryUsage();
    const heapMb = Math.round(usage.heapUsed / 1024 / 1024);
    const rssMb = Math.round(usage.rss / 1024 / 1024);
    if (heapMb > thresholdMb) {
      this._memWarnCount++;
      console.warn(`[bridge] 内存告警 #${this._memWarnCount}: heap=${heapMb}MB rss=${rssMb}MB（阈值 ${thresholdMb}MB）——若持续增长请检查图片/会话堆积`);
    } else if (this._memWarnCount > 0) {
      this._memWarnCount = 0; // 回落即复位
    }
  }

  async stop() {
    if (!this.running) return;
    this.running = false;
    clearInterval(this.flushTimer);    if (this.v1LoopTimer) clearInterval(this.v1LoopTimer);
    this.wakeScheduler?.stop();
    this.socialV1?.save();
    for (const agent of this.sessionManager?.agents.values() ?? []) agent.abort();
    for (const agent of this.sessionManager?.agents.values() ?? []) await agent.waitForIdle();
    await Promise.all([...this.sessionRuntime.values()].map(runtime => runtime.queue));
    this.socialV2?.save();
    this.sessionManager?.saveAll();
    this.saveMemory();
    this.ledger.flush();
    for (const handle of this.mcpHandles) {
      await handle.close().catch(() => {});
    }
    this.bot?.close();
    if (this.internalServer) {
      await new Promise((resolve) => this.internalServer.close(resolve));
    }
    if (this.shutdownHandler) {
      process.removeListener('SIGINT', this.shutdownHandler);
      process.removeListener('SIGTERM', this.shutdownHandler);
    }
    console.log('[bridge] 已退出');
  }

  /** 连接（重）建立后刷新机器人身份——myQQId 只取一次的话，natcat 重启后 @ 判定会永久失效 */
  async _refreshIdentity() {
    try {
      const login = await this.bot.getLoginInfo();
      const newId = String(login?.user_id ?? '');
      const newName = String(login?.nickname ?? '');
      if (newId && newId !== this.myQQId) {
        console.log(`[bridge] 机器人身份: ${newId} (${login?.nickname ?? '?'})`);
        this.myQQId = newId;
      }
      if (newName) this.myQQName = newName;
    } catch (error) {
      console.warn(`[bridge] 刷新身份失败（保留旧值 ${this.myQQId || '空'}）: ${error?.message ?? error}`);
    }
  }

  _wireBot() {
    // 官方 access_token 也可能出现在模型上下文里（例如误读日志），一并加入出站脱敏名单
    this.bot.on?.('onToken', (token) => {
      if (token) this.knownTokens.add(String(token));
    });
    // lifecycle 帧自报身份——最可靠的 myQQId 来源（比 get_login_info 及时，重连即刷）
    this.bot.on('onSelfId', (sid) => {
      if (sid && sid !== this.myQQId) {
        console.log(`[bridge] 机器人身份(lifecycle): ${sid}`);
        this.myQQId = sid;
      }
    });
    this.bot.on('onOpen', () => {
      void this._refreshIdentity();
    });

    this.bot.on('onPrivateMessage', (message) => {
      void this.handleIncoming({ ...message, groupId: null }).catch(error => console.error('[bridge] 私聊处理失败:', error.message));
    });
    this.bot.on('onGroupMessage', (message) => {
      void this.handleIncoming({ ...message }).catch(error => console.error('[bridge] 群消息处理失败:', error.message));
    });
    this.bot.on('onNotice', ({ raw }) => {
      if (raw?.group_openid && !this._knownGroups.has(String(raw.group_openid))) {
        boundedMapSet(this._knownGroups, String(raw.group_openid), {
          groupId: String(raw.group_openid),
          groupName: String(raw.group_name ?? raw.name ?? ''),
        }, CACHE_LIMITS.knownGroups);
      }
      if (raw?.sub_type !== 'poke' || String(raw.target_id) !== this.myQQId) return;
      void this.handleIncoming({ userId: String(raw.user_id), groupId: raw.group_id ? String(raw.group_id) : null, text: '[戳一戳]', images: [], raw }).catch(error => console.error('[bridge] 戳一戳失败:', error.message));
    });
    this.bot.on('onError', (error) => {
      console.error(`[bridge] ${this._qqProvider()} 错误:`, error?.message ?? error);
    });
  }

  // ── 收到 QQ 消息 ───────────────────────────────────────────────────────────

  async handleIncoming(message) {
    if (message.fromSelf || message.raw?.post_type === 'message_sent') return;
    if (this._qqProvider() !== 'official' && this.myQQId && String(message.userId) === String(this.myQQId)) return;
    const key = sessionKeyOf(message);

    // 系统指令最先拦截（/sid /help 对未放行会话也回复，方便配置白名单与管理员；群聊必须 @ 机器人）
    const command = parseSystemCommand(message.text);
    if (command && this._commandMentionAllowed(message)
      && await this._handleSystemCommand(key, message, command)) return;

    // 其余消息白名单最先判：未放行的消息不进任何状态（v2 入库/印象/唤醒都算消费陌生人内容）
    if (!isAllowed(this.config, message)) {
      this._logWhitelistDenied(key, message);
      return;
    }

    // 发送者显示名（群名片/昵称）：模型该看到「张三」而不是「100」
    const senderName = String(message.senderName ?? '').trim() || this._resolveSenderName(message);

    // API 池：关键词命中 → 直接调用接口并回复文本；默认不进入 AI / 仿真链路，也不写入未读与记忆
    if (await this._handleApiPoolMessage(key, message, senderName)) return;

    // 引用对象是不是我（不能因为「有 reply 段」就当成对我提问）
    const quote = message.quote ?? await this._resolveQuoteTarget(message);
    // v2 持久化不再保存完整原始事件 raw，入站时把后续富化需要的引用/转发 ID 预提取出来
    const rawSegments = Array.isArray(message.raw?.message) ? message.raw.message : [];
    const replyId = sanitizeForwardId(rawSegments.find((seg) => seg?.type === 'reply')?.data?.id);
    const forwardIds = extractForwardIds(rawSegments).slice(0, 2);

    // ── 未读单一事实源──
    // 二代仿真开启时，未读只存在 socialV2（带 seq/atMe/questionToMe）；
    // 运行时那份 runtime.unread 只在没有 v2 store 时兜底——两套队列各自消费会重复投喂。
    const atMe = typeof message.atMe === 'boolean' ? message.atMe : this._isAtMe(message);
    const questionToMe = this._isQuestionToMe(message, { quoteTargetIsMe: quote.isMe });
    const isPoke = message.isPoke === true || message.raw?.sub_type === 'poke';
    const entry = {
      sender: senderName,
      senderName,
      userId: String(message.userId),
      text: message.text,
      hasImage: (message.images ?? []).length > 0,
      images: (message.images ?? []).map((img) => img?.url ?? '').filter(Boolean),
      time: Date.now(),
      eventTime: Number(message.eventTime ?? message.raw?.time ?? 0) || undefined,
      messageId: message.messageId,
      quoteRef: message.quoteRef || '',
      ...(quote && (quote.author || quote.text || quote.isMe !== null) ? { quote } : {}),
      ...(replyId ? { replyId } : {}),
      ...(forwardIds.length ? { forwardIds } : {}),
      ...(message.forwardText ? { forwardText: String(message.forwardText) } : {}),
    };
    this._rememberRecentMessage(key, entry, message);
    // 只在白名单放行后的正常消息路径创建运行时会话状态：
    // 未授权会话发消息（含被 @ 的系统指令）不会让 sessionRuntime 无限增长。
    const runtime = this._runtimeFor(key);
    if (this.socialV2) {
      if (!this.socialV2.has(key)) this.socialV2.get(key).wakeConfig.batchWindowMs = this.config.socialV2?.batchWindowMs ?? 3000;
      // v2 store 是唯一事实源：seq 在这里分配（不写入原始事件 raw）
      this.socialV2.pushIncoming(key, {
        ...entry,
        images: message.images ?? [],
        isPrivate: !message.groupId,
        atMe,
        questionToMe,
        isPoke,
      });
    } else {
      runtime.unread.push({ ...entry, atMe, questionToMe });
      if (runtime.unread.length > 200) runtime.unread.splice(0, runtime.unread.length - 200);
    }
    this._notifyWaiters(key);

    // 二代仿真：触发评估（enabled 时接管群聊响应判定）
    let v2Triggered = false;
    if (this.socialV2 && this.running) {
      if (!this.socialV2.has(key)) this.socialV2.get(key).wakeConfig.batchWindowMs = this.config.socialV2?.batchWindowMs ?? 3000;
      if (!this.wakeScheduler._runtime(key).timers.has('proactive')) this.wakeScheduler.scheduleProactiveCheck(key);
      // 记录群友印象（按昵称/号码）
      if (message.groupId && message.text) {
        this.socialV2.touchImpression(key, senderName, {});
      }
      // 过期闲聊归档（显式请求永不归档）
      this.socialV2.archiveStale(key);
      const directV2 = this.config.socialV2?.mode === 'v2' && atMe;
      if (directV2) {
        // 显式 @：直通（不排合并窗口），且走 **direct 档**独立限频额度——
        // 不再被「每分钟 1 次」的常规额度卡住。
        this.wakeScheduler.scheduleWake(key, 'atMention', { immediate: true, tier: WAKE_TIER.direct });
        return;
      }
      const evalResult = this.wakeScheduler.onIncomingMessage(key, {
        ...message,
        seq: this.socialV2.get(key).lastUnreadSeq,
        isPrivate: !message.groupId,
        atMe,
        questionToMe,
        isPoke,
      });
      v2Triggered = evalResult.hit;
      this.socialV2.expireMemory(key);
      // v2 模式下：触发唤醒的会话由唤醒 prompt 路径处理，不走常规回复链。
      if (this.config.socialV2?.mode === 'v2') return;
    }
    void v2Triggered;

    // ── 一代仿真：群聊消息走状态机驱动（v1 模式下接管非 @ 消息）──
    // F2：@ 消息（或私聊）永远绕过状态机直接走快速常规链——状态机只管"主动参与"。
    const atMeNow = message.groupId ? atMe : true;
    if (message.groupId && this.socialV1 && this.config.socialV1?.mode === 'v1' && !atMeNow) {
      this._v1Incoming(key, message);
      return;
    }

    if (message.groupId && !atMeNow && !this._shouldRespondInGroup(message)) return;

    // ack 回执（配置了才发；出站同样过脱敏）
    const ack = String(this.config.ackMessage ?? '').trim();
    if (ack) this._sendToQQSafe(message, ack);

    // 异步补齐媒体上下文（引用回查 / 转发展开 / 图片下载）再进队列
    const enrichment = (runtime.enrichmentQueue ?? Promise.resolve()).then(() => this._enrichMessage(message));
    runtime.enrichmentQueue = enrichment.catch(() => {});
    const enriched = await enrichment;
    const text = this._composePrompt(enriched.message);
    if (!text) return;
    this._enqueueTurn(key, enriched.message, text, enriched.images);
  }

  /** 系统指令入口：返回 true 表示消息已消费（不再进入 API 池 / 仿真 / AI 链路）。 */
  async _handleSystemCommand(key, message, command) {
    const allowed = isAllowed(this.config, message);
    const senderId = String(message.userId ?? '');
    const admin = isAdminMessage(this.config, key, senderId);

    // 公共查询：未放行会话也可用，方便拿到会话 ID / 配置提示
    if (command.name === 'sid') {
      await this._replySystemCommand(key, message, formatSidReply({ key, message, isAdmin: admin, provider: this._qqProvider() }));
      return true;
    }
    if (command.name === 'help') {
      await this._replySystemCommand(key, message, formatHelpReply());
      return true;
    }

    // 管理指令：未放行会话静默忽略（走常规白名单拒绝日志）；已放行但非管理员给出提示
    if (!allowed) return false;
    // 首次认领：管理员列表为空时，白名单私聊且参数仅为自己的 /op 可把自己设为第一个管理员
    const wantAdminCommand = command.name === 'op' || command.name === 'deop';
    const parsedTargets = wantAdminCommand ? resolveAdminTargets({ args: command.args }) : null;
    const bootstrapOp = command.name === 'op' && !admin && !hasAnyAdmin(this.config)
      && !message.groupId && parsedTargets.targets.length > 0 && parsedTargets.invalid.length === 0
      && parsedTargets.targets.every((t) => t.id === senderId);
    if (isAdminOnlyCommand(command.name) && !admin && !bootstrapOp) {
      let hint = `需要管理员权限。当前会话 ID：${key}\n（发送 /sid 查看完整的白名单与管理员配置提示）`;
      if ((command.name === 'op' || command.name === 'deop') && !hasAnyAdmin(this.config)) {
        hint += `\n当前还没有管理员：请在白名单私聊中发送 /op ${senderId || '<你的QQ号或OpenID>'} 认领首个管理员，或在 config.json 配置 admin.users。`;
      }
      await this._replySystemCommand(key, message, hint);
      return true;
    }

    if (wantAdminCommand) {
      const reply = this._handleAdminCommand(command, parsedTargets);
      await this._replySystemCommand(key, message, reply);
      return true;
    }

    if (command.name === 'stats') {
      await this._replySystemCommand(key, message, formatSessionStats({ key, ledger: this.ledger }));
      return true;
    }
    if (command.name === 'zt') {
      const agents = this.sessionManager?.agents;
      const sessions = agents ? agents.size : 0;
      const busy = agents ? [...agents.values()].filter((agent) => agent?.isBusy?.()).length : 0;
      const info = collectServerStatus({
        stateDir: this.stateDir,
        config: this.config,
        provider: this._qqProvider(),
        connected: this.bot?.connected === true,
        connectionState: this.bot?.connectionState ?? 'idle',
        myQQId: this.myQQId,
        sessions,
        busy,
      });
      await this._replySystemCommand(key, message, formatServerStatus(info));
      return true;
    }
    return false;
  }

  /** 官方机器人不提供 QQ 号（发送者标识是 OpenID）：返回看起来像 QQ 号的无效管理员 ID。 */
  _officialUnsupportedAdminIds(ids = []) {
    if (this._qqProvider() !== 'official') return [];
    return ids.map(String).filter((id) => /^\d{5,12}$/.test(id));
  }

  /** 执行 /op、/deop：只修改 admin.users（QQ 号或 OpenID）并写回 config.json，返回给用户的文本。 */
  _handleAdminCommand(command, parsed = resolveAdminTargets({ args: command.args })) {
    const { targets, invalid, explicit } = parsed;
    const current = normalizeAdminConfig(this.config.admin);
    if (!explicit || (targets.length === 0 && invalid.length === 0)) {
      return formatAdminChangeReply({ action: command.name, explicit: false, after: current });
    }
    // 官方机器人只有 OpenID：/op 填 QQ 号无法匹配，明确提示；/deop 放行以便清理旧条目
    if (command.name === 'op') {
      const unsupported = this._officialUnsupportedAdminIds(targets.map((t) => t.id));
      if (unsupported.length > 0) {
        return `QQ 官方机器人不提供 QQ 号，无法按 QQ 号设置管理员：${unsupported.join('、')}\n请发送 /sid 查看「发送者 OpenID」，再用 /op <OpenID> 添加（或用控制台保存 OpenID）。`;
      }
    }
    const next = { sessions: [...current.sessions], users: [...current.users] };
    const lists = { added: [], removed: [], present: [], absent: [] };
    for (const target of targets) {
      const bucket = next.users;
      const exists = bucket.includes(target.id);
      if (command.name === 'op') {
        if (exists) {
          lists.present.push(target);
        } else {
          bucket.push(target.id);
          lists.added.push(target);
        }
      } else if (exists) {
        bucket.splice(bucket.indexOf(target.id), 1);
        lists.removed.push(target);
      } else {
        lists.absent.push(target);
      }
    }
    if (lists.added.length === 0 && lists.removed.length === 0) {
      return formatAdminChangeReply({ action: command.name, explicit, ...lists, invalid, after: current });
    }
    const saved = this._saveAdminConfig(next);
    if (!saved.ok) return `保存管理员配置失败：${saved.error ?? '未知错误'}（未做任何修改）`;
    return formatAdminChangeReply({ action: command.name, explicit, ...lists, invalid, after: next });
  }

  /** 原子写回 config.json 的 admin 字段；成功后更新运行态。 */
  _saveAdminConfig(next) {
    try {
      const configPath = this._configPath();
      const raw = readConfigFile(configPath);
      const admin = { sessions: [...next.sessions], users: [...next.users] };
      raw.admin = admin;
      this._writeConfigFile(configPath, raw);
      this.config.admin = { sessions: [...admin.sessions], users: [...admin.users] };
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  /**
   * 系统指令回复：直接经协议客户端发送，不走 AI 出站闸门，
   * 且不校验收发白名单（/sid 需要能回复尚未放行的会话）；带会话级限频与脱敏。
   */
  async _replySystemCommand(key, message, text) {
    const now = Date.now();
    const last = this._commandReplyAt.get(key) ?? 0;
    if (now - last < COMMAND_REPLY_COOLDOWN_MS) return false;
    this._commandReplyAt.set(key, now);
    if (this._commandReplyAt.size > 1000) {
      const cutoff = now - 60 * 1000;
      for (const [k, at] of this._commandReplyAt) {
        if (this._commandReplyAt.size <= 500) break;
        if (at < cutoff) this._commandReplyAt.delete(k);
      }
    }
    const safe = redactAll(String(text ?? ''), this.knownTokens);
    if (!safe.trim() || !this.bot) return false;
    const targetId = key.slice(1);
    try {
      if (typeof this.bot.sendText === 'function') {
        // QQ 官方机器人：仍走被动回复（平台要求带 msg_id），但不引用原消息
        await this.bot.sendText({
          scene: key.startsWith('g') ? 'group' : 'private',
          targetId,
          text: safe,
          passive: true,
        });
      } else if (key.startsWith('g')) {
        await this.bot.sendGroupMessage(targetId, safe);
      } else {
        await this.bot.sendPrivateMessage(targetId, safe);
      }
      return true;
    } catch (error) {
      console.warn(`[bridge] 系统指令回复失败: ${error?.message ?? error}`);
      return false;
    }
  }

  /** 把 API 规则的敏感请求头/查询参数值登记到脱敏名单（Bearer 前缀后的裸 token 也登记）。 */
  _registerApiRuleSecrets(rule) {
    if (!rule) return;
    for (const bag of [rule.headers, rule.query]) {
      if (!bag || typeof bag !== 'object') continue;
      for (const [key, value] of Object.entries(bag)) {
        if (!/authorization|cookie|token|secret|api[-_]?key|access[-_]?key|auth|(^|[-_])(key|sign|sig)($|[-_])/i.test(key)) continue;
        const raw = String(value ?? '').trim();
        if (raw.length >= 8) this.knownTokens.add(raw);
        const bearer = raw.match(/^Bearer\s+(.+)$/i);
        if (bearer && bearer[1].trim().length >= 8) this.knownTokens.add(bearer[1].trim());
      }
    }
  }

  /**
   * API 池消息入口：返回 true 表示消息已被处理（命中/限频/失败且不回退），
   * 返回 false 则继续走原有 v2 / v1 / AI 链路。
   */
  async _handleApiPoolMessage(key, message, senderName) {
    if (!this.apiPool?.rules?.length) return false;
    // 「必须 @ 机器人或私聊」只认真正 @ 到机器人：@全体成员 / @其他成员不算
    const atMe = this._isDirectBotMention(message);
    let result;
    try {
      result = await this.apiPool.dispatch({
        text: message.text,
        sessionKey: key,
        sender: senderName,
        userId: String(message.userId ?? ''),
        groupId: message.groupId ? String(message.groupId) : '',
        messageId: String(message.messageId ?? ''),
        atMe,
      });
    } catch (error) {
      console.error('[bridge] API 池处理异常:', error?.message ?? error);
      return false;
    }
    if (!result || !result.handled) return false;
    if (result.status === 'ok') {
      const text = result.reply ? this.knownTokens.redact(String(result.reply)) : '';
      const replyType = result.replyType || 'text';
      if (replyType === 'text') {
        if (text.trim()) {
          try {
            const res = await this._sendToSession(key, text, undefined, { reserved: true });
            if (res?.blocked) console.warn(`[bridge] API 规则「${result.rule?.name ?? ''}」回复被出站闸门拦截：${res.blocked}`);
          } catch (error) {
            console.error(`[bridge] API 规则「${result.rule?.name ?? ''}」发送失败:`, error?.message ?? error);
          }
        }
      } else if (result.imageUrl) {
        try {
          const res = await this._sendImageToSession(key, String(result.imageUrl), text, undefined, { reserved: true });
          if (res?.blocked) console.warn(`[bridge] API 规则「${result.rule?.name ?? ''}」图片回复被出站闸门拦截：${res.blocked}`);
        } catch (error) {
          console.error(`[bridge] API 规则「${result.rule?.name ?? ''}」图片发送失败:`, error?.message ?? error);
        }
      }
    } else if (result.status === 'error') {
      // 第二版：命中后调用/解析失败只记录错误，不回退 AI / 仿真
      console.warn(`[bridge] API 规则「${result.rule?.name ?? ''}」调用失败：${result.error}`);
    }
    return true;
  }

  /**
   * 本地近期消息缓存：官方机器人没有 get_group_msg_history / get_group_member_list 接口，
   * 用桥接实际收到过的消息提供有界的群历史、群列表和已知成员回退。
   * 只在白名单放行后调用，不会缓存陌生会话内容。
   */
  _rememberRecentMessage(key, entry, message) {
    const list = this._recentByKey.get(key) ?? [];
    list.push({
      sender: entry.sender,
      userId: entry.userId,
      text: entry.text,
      images: entry.images,
      time: entry.time,
      eventTime: entry.eventTime,
      messageId: entry.messageId,
      quoteRef: entry.quoteRef || '',
      hasImage: entry.hasImage,
    });
    if (list.length > 200) list.splice(0, list.length - 200);
    boundedMapSet(this._recentByKey, key, list, CACHE_LIMITS.recentKeys);
    if (message.groupId) {
      const groupId = String(message.groupId);
      if (!this._knownGroups.has(groupId)) {
        boundedMapSet(this._knownGroups, groupId, { groupId, groupName: '' }, CACHE_LIMITS.knownGroups);
      }
    }
  }

  /** 白名单拒绝提示：不记录消息内容，只提示会话 ID，帮助配置 OpenID 白名单（每个会话每分钟最多一次）。 */
  _logWhitelistDenied(key, message) {
    const now = Date.now();
    const last = this._deniedLogAt.get(key) ?? 0;
    if (now - last < 60 * 1000) return;
    this._deniedLogAt.set(key, now);
    if (this._deniedLogAt.size > 500) {
      const cutoff = now - 10 * 60 * 1000;
      for (const [k, at] of this._deniedLogAt) {
        if (this._deniedLogAt.size <= 300) break;
        if (at < cutoff) this._deniedLogAt.delete(k);
      }
    }
    const label = message.groupId ? `群 ${message.groupId}` : `用户 ${message.userId}`;
    console.warn(`[bridge] 已忽略未放行消息（${label}，会话 ${key}）——请加入 allow 白名单，`
      + '或临时设置 allow.allowAllWhenEmpty=true；本提示每个会话每分钟最多一次');
  }

  /** 本地群历史（官方模式回退；最多返回最近 count 条）。 */
  _localHistory(key, count = 20) {
    let list = this._recentByKey.get(key) ?? [];
    if (list.length === 0 && this.socialV2?.has(key)) {
      const state = this.socialV2.get(key);
      list = (state.recentMessages ?? []).map((m) => ({
        userId: m.userId,
        sender: m.sender,
        text: m.text,
        time: m.time,
        messageId: m.messageId,
        images: Array.isArray(m.images) ? m.images.map((img) => img?.url ?? img).filter(Boolean) : [],
      }));
    }
    return list.slice(-Math.max(1, Math.min(50, Number(count) || 20))).map((m) => ({
      messageId: m.messageId,
      userId: m.userId,
      sender: m.sender ?? '',
      senderNickname: m.sender ?? '',
      text: m.text ?? '',
      images: Array.isArray(m.images) ? m.images : [],
      time: m.time,
    }));
  }

  /**
   * 发送者显示名：优先用 OneBot 事件里的群名片/昵称，其次查成员缓存，最后退回 QQ 号。
   * （原 qq-bridge 有 resolveGroupMemberName；pi 版丢了，模型只看到裸 QQ 号。）
   */
  _resolveSenderName(message) {
    const provided = String(message.senderName ?? '').trim();
    const cacheKey = `${message.groupId ?? 'p'}:${message.userId}`;
    if (provided) {
      boundedMapSet(this._memberNameCache, cacheKey, provided, CACHE_LIMITS.memberName);
      return provided;
    }
    const raw = message.raw ?? {};
    const fromEvent = String(raw.sender?.card ?? raw.sender?.nickname ?? '').trim();
    if (fromEvent) {
      boundedMapSet(this._memberNameCache, cacheKey, fromEvent, CACHE_LIMITS.memberName);
      return fromEvent;
    }
    const cached = boundedMapGet(this._memberNameCache, cacheKey);
    if (cached) return cached;
    return String(message.userId);
  }

  /**
   * 引用目标解析：引用的是不是机器人自己的消息。
   * 老实现只要存在 reply 段就判定「向我提问」，
   * 导致「引用别人 + 有问号」被误当成对我提问。
   * @returns {Promise<{isMe: boolean, author: string, text: string}>}
   */
  async _resolveQuoteTarget(message) {
    if (message.quote && typeof message.quote === 'object') {
      return {
        isMe: message.quote.isMe === true ? true : (message.quote.isMe === false ? false : null),
        author: String(message.quote.author ?? ''),
        text: String(message.quote.text ?? ''),
      };
    }
    const raw = message.raw ?? {};
    const replySeg = (raw.message ?? []).find((seg) => seg?.type === 'reply');
    if (!replySeg) return { isMe: null, author: '', text: '' };
    const replyId = sanitizeForwardId(replySeg.data?.id);
    if (!replyId) return { isMe: false, author: '', text: '' };
    const hit = boundedMapGet(this._quoteCache, replyId);
    if (hit) return hit;
    let result = { isMe: null, author: '', text: '' };
    try {
      const info = await this.bot.call('get_msg', { message_id: Number(replyId) }, { timeoutMs: 5000 });
      const author = String(info?.sender?.user_id ?? '');
      result = {
        isMe: !!this.myQQId && author === String(this.myQQId),
        author: String(info?.sender?.nickname ?? info?.sender?.card ?? author ?? ''),
        text: String(parseMessageSegments(info?.message).text ?? '').trim().slice(0, 300),
      };
    } catch {
      result = { isMe: null, author: '', text: '' };
    }
    boundedMapSet(this._quoteCache, replyId, result, CACHE_LIMITS.quote);
    return result;
  }

  /**
   * v1 入站处理：近期消息入库 → 按当前相位判定（观望概率触发 / 活跃批量检测 /
   * 必回直投）→ 投递或进摘要池。
   */
  _v1Incoming(key, message) {
    const v1 = this.socialV1;
    const text = String(message.text ?? '').trim();
    const entry = {
      sender: String(message.userId),
      text,
      quoteTargetIsSelf: this._isAtMe(message),
      hasMedia: (message.images ?? []).length > 0,
      messageId: message.messageId,
    };
    const recent = v1.appendRecent(key, entry);
    const st = v1.state(key);
    const direct = entry.quoteTargetIsSelf || isMustReplyText(text, {
      myName: String(this.config.persona?.name ?? ''),
      keywords: v1.limits.mustReplyKeywords,
    });

    // 试探窗口内有人说话 → 回活跃
    if (v1.noteActivity(key)) {
      this._v1Log(key, '试探有回应，回活跃');
      recent.handled = true;
      this._enqueueV1Turn(key, this._buildBatchPromptV1(key, [entry], false), []);
      return;
    }

    if (st.phase === 'idle') {
      // 观望期：所有消息进摘要池（之后由批量投喂或触发时一并带给模型）
      v1.appendSummary(key, entry);
      if (v1.shouldTriggerFromIdle(key, { direct })) {
        v1.enterActive(key);
        this._v1Log(key, direct ? '点名触发 → 活跃' : '概率触发 → 活跃');
        // 触发即投递：摘要池里攒的 + 本条
        const seen = v1.drainSummaries(key);
        const promptMsgs = seen.length > 0 ? seen : [{ ...entry }];
        recent.handled = true;
        this._enqueueV1Turn(key, this._buildBatchPromptV1(key, promptMsgs, !direct), []);
      }
      return;
    }

    if (st.phase === 'active') {
      if (direct) {
        recent.handled = true;
        // 必回：带上之前沉默的"已看未回"一起投
        const seen = v1.takeSilentContext(key);
        const promptMsgs = [...seen, entry];
        this._v1Log(key, '必回直投');
        this._enqueueV1Turn(key, this._buildBatchPromptV1(key, promptMsgs, false), []);
        return;
      }
      // 非必回：走批量检测（由 _v1Tick 的 nextCheckAt 驱动），
      // 这里只记活跃证据，让 tick 里判断 skip
      st.lastActiveMessageAt = Date.now();
      return;
    }

    if (st.phase === 'probing') {
      // 试探期有人说话：回活跃（noteActivity 已处理），投递回应
      this._v1Log(key, '试探窗口收到消息');
      this._enqueueV1Turn(key, this._buildBatchPromptV1(key, [entry], false), []);
      return;
    }

    // exiting：不响应，转摘要
    v1.appendSummary(key, entry);
  }

  /**
   * 媒体上下文补齐：
   * - reply 段回查成「[引用 某人：原文]」让 AI 判断这句话对谁说
   * - forward 段展开为可读消息树（限一层，失败降级占位符）
   * - 图片 URL → base64（≤1MiB，GIF 取首帧语义），失败降级为占位说明
   */
  async _enrichMessage(message) {
    const raw = message.raw ?? {};
    const segments = Array.isArray(raw.message) ? raw.message : [];
    const official = this._qqProvider() === 'official';
    const extra = [];
    let images = (message.images ?? []).slice();

    // 官方事件自带引用内容；OneBot 才需要回查 get_msg。
    if (message.quote && (message.quote.author || message.quote.text)) {
      extra.push(`[引用 ${message.quote.author || '未知'}：${String(message.quote.text || '(无文本)').slice(0, 300)}]`);
    } else if (official) {
      // 官方事件无 OneBot 回复段，没有额外可查内容
    } else {
      // 引用回查（与 _resolveQuoteTarget 共用缓存，避免同一条引用查两次）
      // v2 持久化会剔除 raw，引用 ID 在入站时已预提取到 message.replyId。
      const replyId = sanitizeForwardId(message.replyId)
        || sanitizeForwardId(segments.find((seg) => seg?.type === 'reply')?.data?.id);
      if (replyId) {
        const cached = boundedMapGet(this._quoteCache, replyId);
        if (cached) {
          if (cached.author || cached.text) {
            extra.push(`[引用 ${cached.author || '未知'}：${cached.text || '(无文本)'}]`);
          }
        } else {
          try {
            const info = await this.bot.call('get_msg', { message_id: Number(replyId) }, { timeoutMs: 8000 });
            const sender = String(info?.sender?.nickname ?? info?.sender?.card ?? info?.user_id ?? '').trim();
            const replyParsed = parseMessageSegments(info?.message);
            const body = String(replyParsed.text ?? '').trim().slice(0, 300);
            if (sender || body) {
              extra.push(`[引用 ${sender || '未知'}：${body || '(无文本)'}]`);
            }
            boundedMapSet(this._quoteCache, replyId, {
              isMe: !!this.myQQId && String(info?.sender?.user_id ?? '') === String(this.myQQId),
              author: sender,
              text: body,
            }, CACHE_LIMITS.quote);
          } catch {
            extra.push('[引用（原消息获取失败）]');
            boundedMapSet(this._quoteCache, replyId, { isMe: false, author: '', text: '' }, CACHE_LIMITS.quote);
          }
        }
      }
    }

    // 官方的合并聊天记录在入站事件里已经带正文；OneBot 才需要 get_forward_msg。
    if (message.forwardText) {
      extra.push(String(message.forwardText));
    } else if (!official) {
      // 合并转发展开（v2 持久化剔除 raw 后使用入站预提取的 forwardIds）
      const forwardIds = Array.isArray(message.forwardIds) ? message.forwardIds : extractForwardIds(segments);
      for (const fid of forwardIds.slice(0, 2)) {
        try {
          const data = await this.bot.call('get_forward_msg', { message_id: fid }, { timeoutMs: 10000 });
          const messages = formatForwardMessages(data);
          extra.push(renderForwardBlock(fid, messages));
        } catch {
          extra.push(`[转发消息 id=${fid}（展开失败）]`);
        }
      }
    }

    // 图片下载（简化版：≤1MiB、常见格式、GIF 原样传）
    // media.images=false：完全不下载/不落盘/不发送——模型不支持视觉时省流量、磁盘与请求体积，
    // 也避免对不支持视觉的端点反复发图导致 400-重试循环。原文带图仅留占位说明。
    if (this.config.media?.images === false) {
      if ((message.images ?? []).length > 0) {
        extra.push('（注：本条附有图片，但当前配置未启用图片处理，无法查看）');
      }
      return { message: { ...message, text: [message.text?.trim(), ...extra].filter(Boolean).join('\n') }, images: [] };
    }
    const imageUrls = images.map((img) => img.url).filter(Boolean);
    if (imageUrls.length > 0) {
      const fetched = await fetchImagesForModel(imageUrls, { maxCount: 3 });
      for (const img of fetched) {
        if (img.isAnimated) extra.push('（注：附带一张 GIF 动图）');
      }
      if (fetched.length < imageUrls.length) {
        extra.push(`（注：${imageUrls.length - fetched.length} 张图片未能加载）`);
      }
      images = fetched.map(({ data, mimeType }) => persistImage({ data, mimeType }, this.stateDir));
    }

    return { message: { ...message, text: [message.text?.trim(), ...extra].filter(Boolean).join('\n') }, images };
  }

  _shouldRespondInGroup(message) {
    // 群聊：被真正 @ 机器人或引用机器人回复时响应（@全体成员 / @其他人不算）
    if (this._isAtMe(message)) return true;
    if (message.quote?.isMe === true) return this.config.trigger?.replyAlways === true;
    const raw = message.raw ?? {};
    const atMe = (raw.message ?? []).some((seg) => {
      if (seg?.type !== 'at') return false;
      const qq = String(seg.data?.qq ?? '');
      return qq !== 'all' && qq === this.myQQId;
    });
    // 引用了机器人自己的消息：回查被引用消息的发送者
    const replySeg = (raw.message ?? []).find((seg) => seg?.type === 'reply');
    if (replySeg && this.myQQId) {
      // 同步语境下不额外回查（handleIncoming 的 _enrichMessage 已处理内容注入）；
      // 这里宽松放行引用段存在的情况——被引用者是不是自己由模型根据注入的引用内容判断。
      // 若需要严格判定，控制台/上机后可开 requireSelfQuote。
      return this.config.trigger?.replyAlways === true;
    }
    return false;
  }

  _composePrompt(message) {
    const parts = [];
    if (message.groupId) {
      const senderName = message.senderName || message.sender || '';
      const who = senderName ? `${senderName}(${message.userId})` : message.userId;
      parts.push(`[群消息 from ${who}]`);
    }
    if (message.text) parts.push(message.text.trim());
    // @/私聊直投：沉默不是选项（transcript 里有 [SILENT] 暗号，显式禁止防止模型借用）
    const isDirect = !message.groupId || this._isAtMe(message);
    if (isDirect) parts.push('（有人直接对你说话：必须回应正文，不要输出 [SILENT]，不要沉默。）');
    return parts.filter(Boolean).join(' ');
  }

  /**
   * 群聊里系统指令必须明确 @ 机器人：私聊直接放行；
   * 群聊不接受仅 @全体 或 @其他成员（机器人身份未知时也不放宽）。
   */
  _commandMentionAllowed(message) {
    if (!message?.groupId) return true;
    const myId = String(this.myQQId ?? this.bot?.selfId ?? '').trim();
    const raw = message.raw ?? {};
    const segments = Array.isArray(raw.message) ? raw.message : [];
    if (myId && segments.some((seg) => seg?.type === 'at' && String(seg.data?.qq ?? '') === myId)) return true;
    if (typeof message.atMe === 'boolean') {
      if (!message.atMe) return false;
      // 官方适配器把 @全体（scope=all，且 is_you 也可能为 true）也算作 atMe，这里只认真正 @ 到机器人的情况
      const mentions = Array.isArray(raw.mentions) ? raw.mentions : null;
      if (this._qqProvider() === 'official' && mentions) {
        if (mentions.some((m) => m?.is_you === true && m?.scope !== 'all')) return true;
        if (mentions.some((m) => m?.scope === 'all')) return false;
      }
      return true;
    }
    if (!myId) return false;
    const text = String(message.text ?? '').trimStart();
    return text.startsWith(`[@${myId}]`) || text.startsWith(`<@${myId}>`) || text.startsWith(`<@!${myId}>`);
  }

  /**
   * 是否真正 @ 到机器人本人（私聊视为满足）。
   * 与 `_isAtMe` 不同：@全体成员、@其他成员都不算，供 API 池「必须 @ 或私聊」使用。
   */
  _isDirectBotMention(message) {
    if (!message?.groupId) return true;
    const raw = message.raw ?? {};
    const myId = String(this.myQQId ?? this.bot?.selfId ?? raw.self_id ?? '').trim();
    const segments = Array.isArray(raw.message) ? raw.message : [];
    if (segments.length > 0) {
      if (!myId) return false;
      return segments.some((seg) => seg?.type === 'at' && String(seg.data?.qq ?? '') === myId);
    }
    if (this._qqProvider() === 'official') {
      const mentions = Array.isArray(raw.mentions) ? raw.mentions : [];
      // QQ 给 @全体成员 也标 is_you=true，但 scope='all'，必须排除
      if (mentions.some((m) => m?.is_you === true && m?.scope !== 'all')) return true;
      if (mentions.some((m) => m?.scope === 'all')) return false;
      if (typeof message.atMe === 'boolean' && !message.atMe) return false;
      if (/<@all>/.test(String(raw.content ?? ''))) return false;
      return message.atMe === true || mentions.length > 0;
    }
    if (typeof message.atMe === 'boolean') return message.atMe;
    if (!myId) return false;
    const text = String(message.text ?? '').trimStart();
    return text.startsWith(`[@${myId}]`) || text.startsWith(`<@${myId}>`) || text.startsWith(`<@!${myId}>`);
  }

  /** @ 判定：只认真正 @ 到机器人，@全体成员不算。myQQId 未知时退化为「有非全体 at 段即命中」。 */
  _isAtMe(message) {
    // 官方适配器已经在事件里判定好 whether at me；OneBot 没有该字段时继续走消息段判定。
    if (typeof message.atMe === 'boolean') return message.atMe;
    const raw = message.raw ?? {};
    return (raw.message ?? []).some((seg) => {
      if (seg?.type !== 'at') return false;
      const qq = String(seg.data?.qq ?? '');
      if (qq === 'all') return false;
      return this.myQQId ? qq === this.myQQId : true;
    });
  }

  /**
   * 指向性提问判定。
   *
   * 老实现要求「必须以问号结尾」且「只要有 reply 段就算对我提问」——于是
   * 「然后呢」「继续说」这类明显在接话的问法全部漏判，而「引用别人 + 有问号」却误命中。
   *
   * 现在：
   *   - 直接对我说话（@我 / 引用的是我）→ 一定算
   *   - 有问号 + 提到我名字 / 措辞指向我 → 算
   *   - 没问号但带接话引导词（然后呢 / 继续说 / 说啊）→ 也算
   *   - 明确知道引用的是**别人** → 不算（只有提到我名字才算）
   *
   * @param {object} message
   * @param {object} [opts]
   * @param {boolean} [opts.quoteTargetIsMe] - 被引用的消息是不是我发的（null = 未知）
   */
  _isQuestionToMe(message, { quoteTargetIsMe = null } = {}) {
    const text = String(message.text ?? '').trim();
    if (!text) return false;
    if (this._isAtMe(message)) return true;
    if (quoteTargetIsMe === true) return true;
    const name = String(this.config.persona?.name ?? '').trim();
    const nameMention = !!name && text.includes(name);
    // 明确知道引用的是别人 → 不能当成对我提问（只有提到我名字才算）
    if (quoteTargetIsMe === false) return nameMention;
    const hasQuestionMark = /[?？]/.test(text);
    // isDirectedAtAi 覆盖「你在吗 / 能不能 / 怎么回事 / 说句话」这类指向性措辞
    const directed = isDirectedAtAi(text);
    if (hasQuestionMark && (nameMention || directed)) return true;
    if (!hasQuestionMark && (nameMention || CONTINUATION_CUE_RE.test(text))) return true;
    return false;
  }

  // ── 二代仿真：唤醒 prompt 投递 ─────────────────────────────────────────────

  _v2Log(key, line) {
    this.v2Activity.push({ t: Date.now(), key, line: String(line).slice(0, 200) });
    if (this.v2Activity.length > 500) this.v2Activity = this.v2Activity.slice(-500);
  }

  /**
   * 唤醒 prompt：给该会话的 SessionAgent 发一条「你醒了，看看发生了什么」的增量消息。
   * 走每会话串行队列（与常规回复同一队列，保证顺序）。
   */
  async _deliverWakePrompt(key, reason) {
    if (!this.running || !this.socialV2 || this.config.socialV2?.mode !== 'v2') return;
    this._v2Log(key, `唤醒（${reason}）`);
    const runtime = this._runtimeFor(key);
    runtime.queue = runtime.queue.then(async () => {
      if (!this.running || !this.socialV2 || this.config.socialV2?.mode !== 'v2' || !this._sessionSendable(key)) return;
      // A busy turn may already have consumed and answered the triggering message
      // through qq_wait_for_messages. Do not replay an empty user-triggered wake.
      if (['private', 'atMention', 'followUp', 'nameMention', 'question', 'poke',
        'keyword', 'speaker', 'anyMessage', 'probability', 'unreadContinuation'].includes(reason)
          && this._selectWakeBatch(key).batch.length === 0) {
        this._v2Log(key, `跳过已处理消息的重复唤醒（${reason}）`);
        return;
      }
      try {
        await this._runWakeTurn(key, reason);
      } catch (error) {
        console.error(`[social-v2] 唤醒回合失败（${key}）:`, error?.message ?? error);
      }
    });
  }

  /** 时间观念行：把关键时间戳翻译成「多久之前」，治模型不知今夕何夕。 */
  _buildTimeSenseLine(key, state, unread) {
    const now = Date.now();
    const ago = (ts) => {
      if (!ts) return null;
      const ms = now - ts;
      if (ms < 0 || !Number.isFinite(ms)) return null;
      const min = Math.floor(ms / 60000);
      if (min < 1) return '刚刚';
      if (min < 60) return `${min} 分钟前`;
      const h = Math.floor(min / 60);
      if (h < 24) return `${h} 小时前`;
      return `${Math.floor(h / 24)} 天前`;
    };
    const bits = [];
    bits.push(`现在是 ${new Date(now).toLocaleString('zh-CN', { hour12: false })}`);
    const lastIncoming = ago(state.lastIncomingAt);
    if (lastIncoming && unread.length > 0) bits.push(`最新未读发于${lastIncoming}`);
    else if (lastIncoming) bits.push(`群里最后一条消息是${lastIncoming}`);
    const lastReply = ago(state.lastAiReplyAt);
    if (lastReply) bits.push(`你上次发言是${lastReply}`);
    const lastWake = ago(state.lastWakeAt);
    if (lastWake && state.wakeCount > 1) bits.push(`上次醒来是${lastWake}`);
    return bits.join('；');
  }

  /** 自我身份行：让模型知道「我是谁、别人怎么叫我」。 */
  _buildIdentityLine(state) {
    const name = String(this.config.persona?.name ?? '').trim();
    if (!name) return '';
    if (this._qqProvider() === 'official') {
      const bot = this.myQQName ? `${this.myQQName}${this.myQQId ? ` / ${this.myQQId}` : ''}` : (this.myQQId || '未知');
      return `你是「${name}」（QQ 官方机器人 ${bot}）——群友用 @${name} 或直接叫「${name}」就是在叫你`;
    }
    return `你是「${name}」（QQ ${this.myQQId || '未知'}）——群友用 @${name} 或直接叫「${name}」就是在叫你`;
  }

  /** 参与度建议行：根据近 1 小时发言量给「该多话还是收敛」的软指引。 */
  _buildParticipationLine(key, state) {
    const recent = (state.sendTimes ?? []).filter((t) => Date.now() - t < 3600 * 1000).length;
    if (recent >= 8) return `你最近 1 小时已经发了 ${recent} 条——注意收敛，没有明确指向你的话题可以简短或不接`;
    if (recent === 0) return '你最近 1 小时还没发过言——可以适当活跃一点，但接话仍要看话题是否与你相关';
    return `你最近 1 小时发了 ${recent} 条——保持自然节奏`;
  }

  /** 唤醒原因定制引导（对齐原版按 reason 分剧本）。 */
  _buildReasonHint(reason, hasUnread) {
    switch (reason) {
      case 'proactiveCheck':
        return '（这是一次主动巡逻：没有非读不可的消息，看看近况，有想接的话题就自然插一句；没有就只调用 qq_set_wake_config 安排下次唤醒并结束，不要输出任何文字，不必强找话题。）';
      case 'replyCheck':
        return hasUnread
          ? '（有人接了你刚才的话——正常回应即可。）'
          : '（这是发言后的回看：没人接话就正常收尾，不要为此重复发言或自问自答。）';
      case 'timeout':
        return '（你设定的定时到了——处理积压的消息，或按当前情况重新安排唤醒条件。）';
      case 'poke':
        return '（有人戳了你——可以用 qq_send_message 简单回应一下。）';
      case 'unreadContinuation':
        return '（上一轮没处理完的剩余未读——继续处理这批，然后正常收尾。）';
      case 'manual':
        return '（管理员手动唤醒你——按未读情况正常处理。）';
      case 'atMention':
        return ''; // @ 场景已有【重要】段，不重复
      default:
        return '';
    }
  }

  /**
   * 渲染一条未读消息（模型可读格式）。
   * 必须带**绝对时刻 + 相对年龄 + 指向标注**，
   * 模型才知道这条消息是刚刚发生的还是两小时前的旧账。
   */
  _renderUnreadMessage(m, now = Date.now()) {
    const age = formatAge(m.time, now);
    const clock = formatClock(m.time);
    const flag = m.atMe === true ? ' ←@了你' : (m.questionToMe === true ? ' ←向你提问' : '');
    const media = m.hasImage ? '（含图片）' : '';
    const who = m.sender || m.userId || '某人';
    // seq 只在 v2 队列里有（兼容队列的条目没有 seq）
    const seqTag = Number.isFinite(m.seq) ? `[seq=${m.seq}] ` : '';
    return `- ${seqTag}${who}（${clock ? `${clock}，` : ''}${age}）：${String(m.text ?? '')}${media}${flag}`;
  }

  /**
   * 唤醒 prompt：给模型「你醒了，看看发生了什么」。
   * @param {string} key
   * @param {string} reason
   * @param {Array<object>} [unread] - 本批投喂的未读（默认取未展示的）
   * @param {object} [opts]
   * @param {Array<object>} [opts.background] - 老积压（转背景，不逐条补答）
   */
  _buildWakePrompt(key, reason, unread = this.socialV2?.peekUnread(key) ?? [], { background = [] } = {}) {
    const state = this.socialV2.get(key);
    const isPrivate = key.startsWith('p');
    const memory = this.socialV2.formatMemory(key);
    // @ 等价场景：@ 唤醒 / 私聊（私聊即"对你说话"）/ 未读里有人 @ 或向我提问
    const hasAtMe = reason === 'atMention' || isPrivate
      || unread.some((m) => m.atMe === true || m.questionToMe === true);
    const parts = [];
    if (!state.bootstrapSent) {
      parts.push(
        isPrivate
          ? '【唤醒】你在一个 QQ 私聊会话里醒来。'
          : '【唤醒】你在一个 QQ 群聊里醒来。'
      );
      // 会话初始提示词（控制台预写的圈子背景，只注入一次）
      const initialPrompt = String(state.initialPrompt ?? '').trim();
      if (initialPrompt) {
        parts.push(`【关于这个会话】${initialPrompt}`);
      }
      state.bootstrapSent = true;
    } else {
      parts.push(`【唤醒原因】${reason}${this._buildReasonHint(reason, unread.length > 0)}`);
    }
    // 上次没回应的纠错提示（给一次短纠错机会）
    const correction = String(state.pendingCorrection ?? '').trim();
    if (correction) {
      parts.push(`【纠错】${correction}`);
      state.pendingCorrection = '';
    }
    // 上下文注入族：时间观念 / 自我身份 / 参与度
    const timeLine = this._buildTimeSenseLine(key, state, unread);
    if (timeLine) parts.push(`【现在】${timeLine}`);
    const identityLine = this._buildIdentityLine(state);
    if (identityLine) parts.push(`【你是谁】${identityLine}`);
    const participationLine = this._buildParticipationLine(key, state);
    if (participationLine) parts.push(`【节奏】${participationLine}`);
    if (unread.length > 0) {
      const now = Date.now();
      parts.push('【未读消息】（按时间序，最后一条最新；每条带时刻与相对年龄）');
      for (const m of unread) parts.push(this._renderUnreadMessage(m, now));
      // 老积压：只给背景，不逐条补答
      if (background.length > 0) {
        parts.push(`（另有 ${background.length} 条更早的未读没展示，属于背景，不要逐条补答）`);
      }
      const staleMin = Math.max(1, Math.round((this.config.socialV2?.staleChatMs ?? 30 * 60 * 1000) / 60000));
      parts.push(`（超过 ${staleMin} 分钟的旧消息多半只是刷到旧聊天记录，不用逐条回应；只回应最新的几条）`);
      parts.push('（回应最新的几条即可；更早的消息如果之前已经回应过就不要再回）');
    } else {
      parts.push('（没有新消息——可能是定时唤醒。想看看群里的近况可以用 qq_get_group_history。）');
    }
    parts.push('【你的记忆】');
    parts.push(memory);
    if (hasAtMe) {
      parts.push('【重要】有人 @ 了你或直接向你说话：本次必须给出回应（用 qq_send_message / qq_send_burst 发言）。'
        + '沉默不是选项——不要输出 [SILENT]，不要只设置唤醒配置就结束。');
    }
    parts.push(
      '你可以：用 qq_send_message / qq_send_burst 发言（想分条说就用数组）；' +
      '用 qq_mark_read 确认已读；用 qq_set_wake_config 设置下次醒来的条件；' +
      '用 memory_write 记住用户的长期偏好（只记稳定事实，别记闲聊）。'
    );
    parts.push('【收尾流程】记住：你输出的任何文字都会被直接发进群里。决定不参与时，一个字都不要输出，'
      + '直接用 qq_set_wake_config 潜水（或 qq_mark_read 确认已读）安静收尾；'
      + '不要输出「我撤了」「群里没聊我的」这类解释、旁白或收尾话，也不要写「（没人接话，安静收尾。）」这种舞台说明或「已经回了、设置好了」的执行汇报，'
      + '也不要输出「没有新消息，安静下来了」「悄悄设好了唤醒条件」这类待机/状态播报；'
      + '更不要在发完回复后输出「已经回好了：……」这类事后总结（用发送工具发完就直接安静结束，不再输出任何文字）。'
      + '回应后按系统中的等待与收尾规则观察；不要抢半句。');
    if (this._qqProvider() === 'official') {
      parts.push('（QQ 官方接口提示：每条用户消息的被动回复有有效期与次数上限，尽量一次说清；超出后桥接会尝试改用主动消息，主动消息受平台频率与权限限制。没有官方群历史接口，群历史/群成员工具返回的是本地已知信息。）');
    }
    return parts.join('\n');
  }

  /**
   * 选本批投喂的未读。
   *
   * 老的实现是 `peekUnread(key).slice(0, 20)` —— 从**最老**开始取，
   * 于是 21 条积压 + 最后一条是新 @ 时，第一批 20 条完全看不到那个 @，
   * 模型拿着 reason=atMention 却只看到旧内容，容易回错对象。
   *
   * 现在：
   *   - 有显式请求（@/提问）时，优先带上**最新**的显式请求 + 必要上下文；
   *   - 更老的部分只作为背景（不逐条补答），不会被丢，也不会被误当成刚发生；
   *   - 只有普通闲聊时，取最近的 limit 条。
   *
   * @returns {{batch: Array<object>, background: Array<object>, newestExplicit: object|null}}
   */
  _selectWakeBatch(key, { limit = 20 } = {}) {
    const state = this.socialV2.get(key);
    const pending = [...new Map([...(state.pendingExplicit ?? []), ...this.socialV2.peekUnread(key)].map(m => [m.seq, m])).values()].sort((a,b) => a.seq-b.seq);
    if (pending.length === 0) return { batch: [], background: [], newestExplicit: null };
    if (pending.length <= limit) return { batch: pending, background: [], newestExplicit: null };
    // 最新显式请求的位置
    let explicitIdx = -1;
    for (let i = pending.length - 1; i >= 0; i--) {
      if (this.socialV2.isExplicitMessage(pending[i])) { explicitIdx = i; break; }
    }
    if (explicitIdx >= 0) {
      const start = Math.max(0, explicitIdx - 2); // 带上 2 条上下文
      const batch = pending.slice(start, start + limit);
      const background = pending.slice(0, start);
      return { batch, background, newestExplicit: pending[explicitIdx] };
    }
    const batch = pending.slice(-limit);
    const background = pending.slice(0, pending.length - limit);
    return { batch, background, newestExplicit: null };
  }

  /**
   * 记一次**实际送达** QQ 的发送回执。
   * 「投喂过」不等于「回应了」——只有真发出去才算回应。
   */
  _recordSendReceipt(key, text, seqs = this._runtimeFor(key).responseSeqs ?? []) {
    if (!this.turnSendReceipts.has(key)) this.turnSendReceipts.set(key, []);
    this.turnSendReceipts.get(key).push({ text: String(text ?? '').slice(0, 200), at: Date.now(), seq: 0 });
    this.toolSentInTurn.add(key);
    if (this.socialV2 && seqs.length) {
      this.socialV2.markReadSeqs(key, seqs);
      this.socialV2.markHandled(key, seqs);
    }
  }

  /** 发送失败时撤销回执（回执是「已回应」的判据，不能留下假的）。 */
  _revokeSendReceipt(key, text) {
    const list = this.turnSendReceipts.get(key);
    if (!list || list.length === 0) return;
    const target = String(text ?? '').slice(0, 200);
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].text === target) { list.splice(i, 1); break; }
    }
    if (list.length === 0) this.toolSentInTurn.delete(key);
  }

  /** 本回合是否已经真的发出去过东西。 */
  _hasRealSend(key) {
    return (this.turnSendReceipts.get(key)?.length ?? 0) > 0;
  }

  /**
   * 出站统一闸门。
   * 所有出口（send / reply / burst / 唤醒兜底 / 常规转发）都必须过这里——
   * 之前的实现只有 reply 过滤了 SILENT、burst 只剥 SILENT，底层发送不拦退场话，
   * 文档说的「六出口全拦」并不成立。
   *
   * @param {string} text
   * @param {object} [opts]
   * @param {boolean} [opts.plain] - 已是纯文本（不再做 mdToPlain）
   * @returns {{ok: boolean, text?: string, blocked?: 'silent'|'farewell'|'narration'|'empty'}}
   */
  _guardOutbound(text, { plain = false } = {}) {
    return guardOutboundText(text, { plain, knownTokens: this.knownTokens });
  }

  /**
   * 模型接口报错原样发到 QQ（仅脱敏 + 折行空白），不做摘要/改写。
   * 典型输入：`402: {"message":"Insufficient Balance (request_id: xxx)","type":"insufficient_balance_error"}`
   */
  _formatModelError(errorMessage) {
    return redactAll(String(errorMessage ?? ''), this.knownTokens).replace(/\s+/g, ' ').trim();
  }

  /**
   * 模型接口失败时把错误提示发到会话。
   * - 只应在本回合有用户消息/被 @ 等「用户在等回复」的场景调用；巡逻唤醒失败只记日志。
   * - 同一会话 60 秒内相同报错只发一次，避免未读保留反复重试时刷屏。
   * - 用 reserved + meta:false：不占 AI 发送额度，也不污染 lastAiReplyAt 等社交状态。
   */
  async _notifyModelError(key, errorMessage) {
    const text = this._formatModelError(errorMessage);
    if (!text) return;
    const runtime = this._runtimeFor(key);
    const now = Date.now();
    const last = runtime.modelErrorNotice;
    if (last && last.text === text && now - last.at < 60 * 1000) return;
    runtime.modelErrorNotice = { text, at: now };
    try {
      await this._sendToSession(key, text, undefined, { reserved: true, meta: false });
    } catch (error) {
      console.error(`[bridge] 模型报错提示发送失败（${key}）:`, error?.message ?? error);
    }
  }

  async _runWakeTurn(key, reason) {
    if (!this.sessionManager) return;
    // Reserve before asynchronous session creation, otherwise simultaneous @s
    // can all pass the scheduler's busy check and queue redundant turns.
    this.wakeScheduler?.setBusy(key, true);
    let agent;
    try {
      agent = await this.sessionManager.get(key);
    } catch (error) {
      this.wakeScheduler?.setBusy(key, false);
      throw error;
    }
    if (!this.running || !this.socialV2 || !this.wakeScheduler || this.config.socialV2?.mode !== 'v2') {
      this.wakeScheduler?.setBusy(key, false);
      return;
    }
    this.toolSentInTurn.delete(key);
    this.turnSendReceipts.delete(key);
    this._runtimeFor(key).responseSeqs = [];
    this._runtimeFor(key).answerQueue = Promise.resolve();
    this._runtimeFor(key).waitBudgetMs = 12 * 60 * 1000; // 每回合观察总时长预算（复刻原版 15min 租约自由度）
    this.wakeScheduler.setBusy(key, true);

    agent.listeners.onToolCall = () => {};
    agent.listeners.onTurnUsage = ({ usage }) => {
      this.ledger.add(key, usage);
    };
    const turnStore = this.socialV2;
    const turnState = turnStore.get(key);
    const currentTurn = () => this.running && this.socialV2 === turnStore && turnStore.conversations.get(key) === turnState;
    // 首答即时外发——assistant 消息完成即发，不等整个观察回合结束
    agent.listeners.onAssistantMessage = (payload) => {
      const rt = this._runtimeFor(key);
      rt.answerQueue = (rt.answerQueue ?? Promise.resolve()).then(() => currentTurn() ? this._maybeSendImmediateAnswer(key, payload) : undefined);
    };

    // 本批投喂的未读：最新显式请求优先
    const { batch: promptUnread, background } = this._selectWakeBatch(key);
    this._runtimeFor(key).responseSeqs = promptUnread.map(m => m.seq);
    const wakeUnreadMaxSeq = promptUnread.length > 0 ? Math.max(...promptUnread.map((m) => m.seq)) : 0;
    const enrichedUnread = [];
    const visionImages = [];
    const hadUnread = promptUnread.length;
    // @ 等价场景（与 _buildWakePrompt 的 hasAtMe 同口径）：@ 唤醒 / 私聊 / 未读里有 @ 或向我提问。
    // 此场景禁止沉默——没回应就不确认已读，并安排有限重试。
    const hasAtMe = reason === 'atMention' || key.startsWith('p')
      || promptUnread.some((m) => m.atMe === true || m.questionToMe === true);
    let errorMessage = null; // finally 的续读判定要用（try 内赋值）
    let skipContinuation = false; // 违规重试回合：finally 不再续读（防止与重试互相咬合成死循环）
    // 睡前观察硬闸数据：本回合投喂过未读 → 收尾（mark_read/wake_config）前应至少观察一场
    this._runtimeFor(key).hadUnreadThisTurn = hadUnread > 0;
    try {
      for (const m of promptUnread) {
        const enriched = await this._enrichMessage({ ...m, images: m.images ?? [], raw: m.raw ?? {} });
        enrichedUnread.push({ ...m, text: enriched.message.text });
        visionImages.push(...enriched.images);
      }
      const promptText = this._buildWakePrompt(key, reason, enrichedUnread, { background });
      if (!currentTurn() || this.config.socialV2?.mode !== 'v2') return;
      // 记录「已展示」：只推进水位，不移除队列——出错时下一轮还能重投（无丢消息）
      this.socialV2.markShownSeqs(key, promptUnread.map((m) => m.seq), { tool: 'wake-prompt' });
      // 显式请求单独记账：已展示但未回应的不能被归档吞掉
      this.socialV2.trackExplicitPending(key, promptUnread);
      const turn = await agent.prompt(promptText, visionImages.slice(0, 3));
      await this._runtimeFor(key).answerQueue;
      errorMessage = turn.errorMessage ?? null;
      const reply = turn.text;
      if (!currentTurn() || this.config.socialV2?.mode !== 'v2') return;

      // ── 有没有「确实回应了」以实际发送回执为准 ──
      // 旧实现只判断最终文本是不是完整 [SILENT]：空文本、只设唤醒配置、只写记忆都不匹配，
      // 于是「投喂过」被当成「已回应」——未读被清掉，显式请求静默丢失。
      const responded = this._hasRealSend(key);
      const silentish = !this._guardOutbound(reply).ok;
      if (!errorMessage && hasAtMe && hadUnread > 0 && !responded && silentish) {
        const st = this.socialV2.get(key);
        const oldestSeq = promptUnread[0]?.seq ?? 0;
        const sameBatchRetry = st.atSilentViolationSeq === oldestSeq;
        st.lastAtSilentViolationAt = Date.now();
        st.atSilentViolationSeq = oldestSeq;
        st.unansweredSeq = wakeUnreadMaxSeq;
        st.unansweredRetries = sameBatchRetry ? (st.unansweredRetries ?? 0) + 1 : 1;
        if (!sameBatchRetry && (st.unansweredRetries ?? 0) <= 2) {
          // 追加一次短纠错提示 + 有限重试（同一批最多 2 次，绝不无限循环）
          st.pendingCorrection = '上一轮你被点名/被提问，但这一轮没有发出任何回复（既没有文字，也没有调用发送工具）。'
            + '这次必须用 qq_send_message 或 qq_send_burst 把回复发出去——也可以直接输出回复正文。';
          this._v2Log(key, '未回应（显式请求没有任何发送回执），保留未读并重试');
          this.wakeScheduler.scheduleWake(key, 'atMention', { immediate: true, tier: WAKE_TIER.direct });
        } else {
          this._v2Log(key, '未回应（同一批已重试过），保留未读等自然唤醒');
        }
        skipContinuation = true;
        return;
      }

      // 兜底发送：模型没走发送工具、也没被即时首答通道发出去、但确实有未读要回时，
      // 把文字回复发出去。（唤醒路径原本完全依赖模型主动调 qq_send_message，
      //   模型一旦只吐文字，消息就会凭空消失。）
      // 巡逻唤醒（无未读）不兜底：那种情况模型若想发言应主动用发送工具。
      if (!errorMessage && reply && hadUnread > 0 && !responded) {
        const guard = this._guardOutbound(reply);
        if (!guard.ok) {
          this._v2Log(key, guard.blocked === 'farewell' ? '退场话术被拦截（常驻角色不退场）'
            : guard.blocked === 'narration' ? '过程旁白被拦截（不外发内部汇报）' : '[SILENT] 沉默（唤醒兜底）');
        } else {
          let delivered = true;
          for (const seg of splitOutboundSegments(guard.text, { knownTokens: this.knownTokens })) {
            try {
              const res = await this._sendToSession(key, seg);
              if (res?.blocked) continue;
              this._recordSendReceipt(key, seg);
            } catch (error) {
              delivered = false;
              console.error('[bridge] 唤醒兜底发送失败:', error?.message ?? error);
              break;
            }
          }
          if (!delivered) return; // 保留未读，下一次唤醒重试。
        }
      }

      // F3：AI 有行动 → 自动确认投喂过的未读已读。
      // 不依赖模型记得调 qq_mark_read；否则同批旧消息残留会在下次唤醒重复出现。
      // 出错回合（timeout/connection error/400）不清未读：下次醒来重试这批消息。
      // 显式请求且**没有实际发送**时不得当作普通已读（见上面的违规分支）。
      // 只清理**本批确实展示过**的那些 seq——不能用 markRead(maxSeq) 越界清掉没展示过的老消息。
      if (!errorMessage && wakeUnreadMaxSeq > 0 && (this._hasRealSend(key) || !hasAtMe)) {
        this.socialV2.markReadSeqs(key, promptUnread.map((m) => m.seq));
        if (this._hasRealSend(key)) this.socialV2.markHandled(key, promptUnread.map(m => m.seq));
      }
      // turn 结束：防呆判定（出错回合不算空醒——不是模型不想动，是没跑成）
      if (errorMessage) {
        // 回合超时/手动中止（stopReason=aborted）不是模型接口报错，不外发到会话。
        const aborted = turn.stopReason === 'aborted';
        this._v2Log(key, aborted ? `唤醒回合被中止（不外发）: ${errorMessage}` : `唤醒回合出错: ${errorMessage}`);
        // 用户在等回复（有未读或被 @/私聊）时，把接口报错发出去，别让机器人凭空装死。
        // 巡逻唤醒（无未读、非 @）失败只写日志，避免无人触发时往群里刷报错。
        if (!aborted && (hadUnread > 0 || hasAtMe)) await this._notifyModelError(key, errorMessage);
        // Retry transient transport failure once per batch, only before QQ delivery.
        const state = this.socialV2.get(key);
        if (hadUnread > 0 && !this._hasRealSend(key)
            && /Connection error|Request timed out|fetch failed/i.test(errorMessage)
            && state.networkRetrySeq !== wakeUnreadMaxSeq) {
          state.networkRetrySeq = wakeUnreadMaxSeq;
          this._v2Log(key, '模型网络请求失败：保留未读并安排一次重试；重复失败等待后续唤醒');
          this.wakeScheduler.scheduleWake(key, reason, { tier: tierOfReason(reason) });
        }
        return; // 请求失败不计入模型空醒。
      }
      const acted = this._hasRealSend(key) || hadUnread > 0;
      if (acted) {
        this.wakeScheduler.noteAction(key);
      } else {
        this.wakeScheduler.noteNoAction(key);
      }
      this.wakeScheduler.ensureWakeable(key);
    } catch (error) {
      errorMessage = error?.message ?? String(error);
      if (hadUnread > 0 || hasAtMe) await this._notifyModelError(key, errorMessage);
      throw error;
    } finally {
      agent.listeners.onAssistantMessage = undefined;
      this.wakeScheduler?.setBusy(key, false);
      this.sessionManager.save(key);
      this.socialV2?.save();
      // 分批续读：本批消费后仍有**可展示**的剩余未读 → 立即调度下一次唤醒继续处理。
      // （老积压（seq ≤ shownSeq）不再进入下一批——它们是背景，不是待办。）
      // 出错回合/违规重试回合不续调度：先让模型恢复，剩余未读等自然触发/巡逻，避免连环重试。
      const stillPending = this.socialV2
        ? this.socialV2.peekUnread(key, { afterSeq: this.socialV2.get(key).shownSeq ?? 0 })
        : [];
      if (!errorMessage && !skipContinuation && this.running && stillPending.length > 0) {
        this.wakeScheduler?.scheduleWake(key, 'unreadContinuation');
      }
    }
  }

  /**
   * 首答即时外发。
   *
   * 旧实现里，模型只输出文字再进入 wait 观察时，文字要等整个回合（最长 900s）
   * 结束才由兜底路径发出——用户在群里等的是「立刻回一句」。
   * 现在：assistant 消息**完成**时（pi 的 message_end 事件，不是流式碎片）立刻发。
   *
   * 跳过条件：
   *   - 这条 assistant 消息带了**任何**工具调用 → 说明还在工具循环里，正文是思考/进度旁白
   *     （如「（没人接话，安静收尾。）」「已经回了他两句，也设置了下次被 @ 唤醒」），
   *     不能当聊天内容发出去；想发言必须用发送工具，或在不带工具的消息里输出正文；
   *   - 文本是 [SILENT] / 退场话 / 过程旁白 → 出站闸门拦掉。
   */
  async _maybeSendImmediateAnswer(key, { text, toolNames = [], message } = {}) {
    if (!text) return;
    if (message?.stopReason === 'error' || message?.stopReason === 'aborted') return;
    if (toolNames.length > 0) return;
    const guard = this._guardOutbound(text);
    if (!guard.ok) return;
    const seqs = [...(this._runtimeFor(key).responseSeqs ?? [])];
    // Only successful OneBot responses count as delivery.
    try {
      const res = await this._sendToSession(key, guard.text);
      if (!res?.blocked) this._recordSendReceipt(key, guard.text, seqs);
    } catch (error) {
      console.error('[bridge] 首答即时发送失败:', error?.message ?? error);
    }
  }

  /**
   * 手动唤醒（控制台用）。
   * 返回「已排队 / 被限频 + 还要等多久」，
   * 而不是笼统的 ok:false——运维要能看出到底发生了什么。
   */
  manualWake(key, reason = 'manual') {
    key = canonicalKeyForV2(key);
    if (!key) return { woke: false, error: '会话 key 非法', status: 400 };
    if (!this.wakeScheduler) return { woke: false, error: '二代仿真未启用' };
    if (!this._sessionSendable(key)) return { woke: false, error: '会话不在白名单内', status: 403 };
    if (this.config.socialV2?.mode !== 'v2') return { woke: false, error: '二代未接管', status: 409 };
    const r = this.wakeScheduler.tryWake(key, reason);
    if (r.woke) return { ...r, status: 200, note: '已唤醒' };
    if (r.deferred === 'rate-limited') {
      return {
        ...r,
        status: 429,
        error: `被限频：${r.tier ?? ''} 档额度已用完，约 ${Math.ceil((r.retryAfterMs ?? 0) / 1000)} 秒后可重试`,
      };
    }
    if (r.deferred === 'busy') {
      return { ...r, status: 202, note: '该会话正在回合中，已排队，回合结束后自动唤醒' };
    }
    return { ...r, status: 409, error: r.deferred ?? '未唤醒' };
  }

  // ── 一代仿真：状态机接线 ───────────────────────────────────────────────────

  _v1Log(key, line) {
    this.v1Activity.push({ t: Date.now(), key, line: String(line).slice(0, 200) });
    if (this.v1Activity.length > 500) this.v1Activity = this.v1Activity.slice(-500);
  }

  /** v1 白名单内的会话 key 集合（供 tick 过滤）。 */
  _v1AllowedKeys() {
    const allowGroups = new Set((this.config.allow?.groups ?? []).map(String));
    const allowPrivate = new Set((this.config.allow?.private ?? []).map(String));
    const denyGroups = new Set((this.config.deny?.groups ?? []).map(String));
    const denyPrivate = new Set((this.config.deny?.private ?? []).map(String));
    const empty = (this.config.allow?.allowAllWhenEmpty === true
      && allowGroups.size === 0 && allowPrivate.size === 0);
    const keys = new Set();
    for (const key of this.socialV1.keys()) {
      const id = key.slice(1);
      const isGroup = key.startsWith('g');
      if ((isGroup ? denyGroups : denyPrivate).has(id)) continue;
      if (empty || (isGroup ? allowGroups : allowPrivate).has(id)) keys.add(key);
    }
    return keys;
  }

  /** 5 秒心跳：推进 v1 状态机（冷场试探/活跃超时/退场兜底）+ 活跃期批量检测。 */
  _v1Tick() {
    if (this.config.socialV1?.mode !== 'v1') return;
    if (!this.socialV1 || !this.running) return;
    try {
      // S3：只遍历仍在白名单内的会话（被移出白名单的旧会话不再自动发言）
      const allowedKeys = this._v1AllowedKeys();
      // 活跃期批量检测（对齐旧版 socialLoopTick 的 active 分支）
      for (const key of allowedKeys) {
        const st = this.socialV1.state(key);
        if (st.phase !== 'active' || Date.now() < st.nextCheckAt) continue;
        const newMsgs = this.socialV1.recentMessagesOf(key).filter((m) => !m.handled && m.time >= st.lastCheckAt);
        if (newMsgs.length === 0) continue; // 留给 store.tick 推进冷场/试探。
        for (const m of newMsgs) m.handled = true;
        st.lastCheckAt = Date.now();
        st.lastActiveMessageAt = Date.now();
        st.nextCheckAt = Date.now() + (this.socialV1.limits.activeCheckMinMs
          + Math.random() * (this.socialV1.limits.activeCheckMaxMs - this.socialV1.limits.activeCheckMinMs));
        if (newMsgs.length === 0) continue; // 冷场由 tick 的 idleWindow 分支处理
        const mustReply = newMsgs.some((m) => m.quoteTargetIsSelf)
          || newMsgs.some((m) => isMustReplyText(m.text, {
            myName: String(this.config.persona?.name ?? ''),
            keywords: this.socialV1.limits.mustReplyKeywords,
          }));
        if (!mustReply && this.socialV1.shouldSkipInActive(key, newMsgs.length)) {
          // 选择性沉默："看到了但没接"——进 silentContext 与摘要池
          this._v1Log(key, `活跃期 ${newMsgs.length} 条普通消息选择沉默`);
          this.socialV1.addSilentContext(key, newMsgs);
          for (const m of newMsgs) this.socialV1.appendSummary(key, m);
          continue;
        }
        // 投递：沉默期消息 + 新消息一起给模型
        const seen = this.socialV1.takeSilentContext(key);
        const promptMsgs = [...seen, ...newMsgs];
        this._v1Log(key, `活跃期投递 ${promptMsgs.length} 条`);
        this._enqueueV1Turn(key, this._buildBatchPromptV1(key, promptMsgs, !mustReply), []);
      }
      // 状态机转移（试探/退场/兜底）——同样只对白名单内会话
      this.socialV1.tick((key, kind) => {
        if (kind === 'probe') {
          this._v1Log(key, '冷场试探');
          this._enqueueV1Turn(key, this._buildProbePrompt(key), []);
        } else if (kind === 'exit') {
          this._v1Log(key, '活跃超时，开始退场');
          this._enqueueV1Turn(key, this._buildFarewellPrompt(key), []);
        }
      }, { allowedKeys: this._v1AllowedKeys() });
    } catch (error) {
      console.error('[social-v1] tick 异常:', error?.message ?? error);
    }
  }

  /** v1 近期上下文块（活跃期批量 prompt 用）。 */
  _buildV1ContextBlock(key) {
    const recent = this.socialV1.recentMessagesOf(key).slice(-this.socialV1.limits.contextWindow);
    return recent.map((m) => `${m.handled ? '（已处理的上下文）' : ''}${m.sender}：${m.text}`).join('\n') || '（暂无）';
  }

  _buildBatchPromptV1(key, promptMsgs, canSkip) {
    const parts = [
      '【群聊近况】',
      this._buildV1ContextBlock(key),
      '【刚刚发生的】',
      promptMsgs.map((m) => `${m.sender}：${m.text}`).join('\n') || '（无）',
    ];
    if (canSkip) {
      parts.push('（这些不是点名你的消息。不想接就只输出 [SILENT]，想接就直接回复内容。多余的话不要说。）');
    } else {
      parts.push('（这些消息在等你回应。回复内容即可，[SILENT] 不可用。）');
    }
    return parts.join('\n');
  }

  _buildProbePrompt(key) {
    return [
      '【群聊近况】',
      this._buildV1ContextBlock(key),
      '（群里冷场了。你可以试探性说一句接话，或只输出 [SILENT] 表示继续沉默。多余的话不要说。）',
    ].join('\n');
  }

  _buildFarewellPrompt(key) {
    // 退场相不再要求告别语（用户要求全程禁退场话）：模型可选择说一句**新的、
    // 与聊天内容相关的自然话**（不许用「我先撤了/去忙了/告辞」这类口头禅），或直接 [SILENT] 安静退场。
    return [
      '【群聊近况】',
      this._buildV1ContextBlock(key),
      '（你在群里活跃挺久了，现在该退场了。不要说「我先撤了」「去忙了」「告辞」这类收尾口头禅——' +
      '要么接一句和刚才聊天内容相关的自然的话（可以是回应之前的话题、留个话头），要么只输出 [SILENT] 安静退场。多余的话不要说。）',
    ].join('\n');
  }

  /**
   * v1 回合投递：与常规/v2 共用每会话串行队列。
   * AI 输出 [SILENT] → 不发送；否则按 CJK 空格分条 + 节奏发送。
   */
  _enqueueV1Turn(key, promptText, images) {
    const runtime = this._runtimeFor(key);
    runtime.queue = runtime.queue.then(async () => {
      if (!this.running) return;
      try {
        await this._runV1Turn(key, promptText, images ?? []);
      } catch (error) {
        console.error(`[social-v1] 回合失败（${key}）:`, error?.message ?? error);
      }
    });
  }

  async _runV1Turn(key, promptText, images) {
    const agent = await this.sessionManager.get(key);
    this.toolSentInTurn.delete(key);
    this.turnSendReceipts.delete(key);
    this._runtimeFor(key).responseSeqs = [];
    this._runtimeFor(key).answerQueue = Promise.resolve();
    this._runtimeFor(key).waitBudgetMs = 12 * 60 * 1000; // 每回合观察总时长预算

    agent.listeners.onTurnUsage = ({ usage }) => {
      this.ledger.add(key, usage);
    };
    // 首答即时外发（v1 同样受益——回复不用等回合收尾）
    agent.listeners.onAssistantMessage = (payload) => {
      const rt = this._runtimeFor(key);
      rt.answerQueue = (rt.answerQueue ?? Promise.resolve()).then(() => this._maybeSendImmediateAnswer(key, payload));
    };

    try {
      const { text: reply, errorMessage } = await agent.prompt(promptText, images);
      await this._runtimeFor(key).answerQueue;
      if (!this.socialV1 || this.config.socialV1?.mode !== 'v1') return;
      if (errorMessage) {
        this._v1Log(key, `回合出错: ${errorMessage}`);
        return;
      }
      if (isSilentMarker(reply)) {
        this._v1Log(key, '[SILENT] 潜水');
        return; // 不发送
      }
      if (this._hasRealSend(key)) {
        this._v1Log(key, '已发出消息（首答或发送工具）');
        this.socialV1.noteAiReply(key);
        this.socialV1.save();
        return;
      }
      // 白名单复核（S3）：会话可能在会话建立后被移出白名单
      if (!this._sessionSendable(key)) {
        this._v1Log(key, '会话已不在发送白名单内，跳过发送');
        return;
      }
      // CJK 空格分条 + 节奏发送（统一出站闸门：SILENT/退场话/脱敏）
      const timeline = planSocialTimeline(stripSilentMarkers(mdToPlain(reply)), this.socialV1.limits)
        .filter((seg) => !isFarewellPhrase(seg));
      const runtime = this._runtimeFor(key);
      const isGroup = key.startsWith('g');
      for (let i = 0; i < timeline.length; i++) {
        const guard = this._guardOutbound(timeline[i], { plain: true });
        if (!guard.ok) continue;
        const res = await this._sendToSession(key, guard.text);
        if (res?.blocked) continue;
        this._recordSendReceipt(key, guard.text);
        if (i < timeline.length - 1) {
          // 条间 1~3s，20% 概率长间隔 2.5~5s
          const gap = Math.random() < 0.2
            ? 2500 + Math.random() * 2500
            : 1000 + Math.random() * 2000;
          await sleep(gap);
        }
      }
      this.socialV1.noteAiReply(key);
      this.socialV1.save();
      void runtime;
    } finally {
      this.sessionManager.save(key);
      // 退场收尾（S2）：退场 prompt 的回合结束后立即回观望，不再静默 60 分钟
      if (this.socialV1?.exitingKeys.has(key)) {
        this.socialV1.finishExit(key);
        this._v1Log(key, '退场话说完，回观望');
      }
    }
  }

  /**
   * 睡眠时长钳制。
   *
   * 以前 sleepMinMs / sleepMaxMs 只在 /api/socialv2/schedule 里保存与回显，
   * 全 src 没有任何执行端消费——UI 改了「最短/最长睡眠」对模型毫无约束。
   * 现在它们是**硬限制**：模型（或控制台）请求的睡眠时长会被夹到 [min, max]，
   * 同时保留原有的 4 小时上限。
   *
   * @param {number} until - 目标唤醒时间戳
   * @returns {{until: number, clamped: string|null}}
   */
  _clampSleepUntil(until) {
    const now = Date.now();
    const minMs = clampInt(Number(this.config.socialV2?.sleepMinMs ?? 60 * 1000), 30 * 1000, 4 * 3600 * 1000, 60 * 1000);
    const maxMs = clampInt(Number(this.config.socialV2?.sleepMaxMs ?? 120 * 60 * 1000), minMs, 24 * 3600 * 1000, 120 * 60 * 1000);
    const hardMaxMs = 4 * 3600 * 1000;
    const requested = Number(until);
    if (!Number.isFinite(requested) || requested <= 0) return { until: 0, clamped: null };
    let target = requested;
    let clamped = null;
    if (target - now > hardMaxMs) {
      target = now + hardMaxMs;
      clamped = `最长 ${Math.round(hardMaxMs / 60000)} 分钟`;
    }
    if (target - now > maxMs) {
      target = now + maxMs;
      clamped = `最长 ${Math.round(maxMs / 60000)} 分钟`;
    }
    if (target - now < minMs) {
      target = now + minMs;
      clamped = `最短 ${Math.round(minMs / 60000)} 分钟`;
    }
    return { until: Math.round(target), clamped };
  }

  _runtimeFor(key) {
    let runtime = this.sessionRuntime.get(key);
    if (!runtime) {
      runtime = { queue: Promise.resolve(), unread: [], waiters: [], busy: false };
      this.sessionRuntime.set(key, runtime);
    }
    return runtime;
  }

  _notifyWaiters(key) {
    const runtime = this.sessionRuntime.get(key);
    if (!runtime) return;
    const waiters = runtime.waiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  /** 每会话串行：同一会话的回合逐个跑；运行中收到的新消息携带完整内容继续排队。 */
  _enqueueTurn(key, message, text, images) {
    const runtime = this._runtimeFor(key);
    runtime.queue = runtime.queue.then(async () => {
      if (!this.running) return;
      try {
        await this._runTurn(key, message, text, images, runtime);
      } catch (error) {
        console.error(`[bridge] 回合失败（${key}）:`, error?.message ?? error);
        this._sendToQQSafe(message, '（处理出错了，稍后再试试）');
      }
    });
  }

  async _runTurn(key, message, text, images, runtime) {
    const agent = await this.sessionManager.get(key);
    this.toolSentInTurn.delete(key);
    this.turnSendReceipts.delete(key);
    this._runtimeFor(key).answerQueue = Promise.resolve();
    runtime.waitBudgetMs = 12 * 60 * 1000; // 每回合观察总时长预算

    agent.listeners.onTextDelta = () => {}; // 文本在 run 结束后统一发送（QQ 不适合逐字刷屏）
    agent.listeners.onToolCall = () => {};
    agent.listeners.onTurnUsage = ({ usage }) => {
      this.ledger.add(key, usage);
    };
    // 首答即时外发（不等整个回合结束）
    agent.listeners.onAssistantMessage = (payload) => {
      const rt = this._runtimeFor(key);
      rt.answerQueue = (rt.answerQueue ?? Promise.resolve()).then(() => this._maybeSendImmediateAnswer(key, payload));
    };

    agent.captureUtterance(text);

    // vision 入参：{data(base64), mimeType}；文本里已含「动图」提示
    const visionImages = (images ?? [])
      .filter((img) => img?.data && img?.mimeType)
      .map(({ data, mimeType }) => ({ data, mimeType }));

    // New messages remain in the same serial queue, carrying their full text and images.
    try {
      const { text: reply, errorMessage, stopReason } = await agent.prompt(text, visionImages);
      await this._runtimeFor(key).answerQueue;
      if (errorMessage) {
        console.error(`[bridge] ${key} 模型错误: ${errorMessage}`);
        // 回合超时/手动中止（stopReason=aborted）不是模型接口报错，不外发到会话。
        if (stopReason !== 'aborted') {
          this._sendToQQSafe(message, this._formatModelError(errorMessage) || '（模型这次没答上来，稍后再试试）');
        }
        return;
      }
      // 模型没有用发送工具 → 自动转发最终回复（即时首答已发过则不重复）
      if (!this._hasRealSend(key)) {
        await this.sendToQQ(message, reply);
      }
    } finally {
      this.sessionManager.save(key);
    }
  }

  // ── 发送 QQ ────────────────────────────────────────────────────────────────

  /**
   * 常规链路出站（模型最终回复自动转发）。
   * 统一出站闸门——SILENT / 退场话 / 脱敏一次过；分条后再逐条复检。
   */
  async sendToQQ(message, text) {
    const key = sessionKeyOf(message);
    if (!this._sessionSendable(key)) return;
    const guard = this._guardOutbound(text);
    if (!guard.ok) return; // silent / farewell / empty 一律不外发
    const segments = splitOutboundSegments(guard.text, { knownTokens: this.knownTokens });
    let sent = 0;
    for (const seg of segments) {
      try {
        const res = await this._sendToSession(key, seg);
        if (res?.blocked) continue;
        sent++;
        this._recordSendReceipt(key, seg);
      } catch (error) {
        console.error('[bridge] 发送失败:', error?.message ?? error);
        break;
      }
      if (segments.length > 1 && this.config.sendDelayMs > 0) {
        await sleep(this.config.sendDelayMs);
      }
    }
    return sent;
  }

  _sendToQQSafe(message, text) {
    void this.sendToQQ(message, text).catch(() => {});
  }

  // ── 工具构建（MCP stdio → AgentTool）───────────────────────────────────────

  async _buildTools(sessionKey) {
    if (!this._toolsReady) {
      this._toolsReady = this._initializeTools().catch(error => { this._toolsReady = null; throw error; });
    }
    await this._toolsReady;
    // media.images=false 时隐藏图片工具：模型拿到 URL 也看不了图，
    // 留着只会诱发"调工具→对着 URL 幻觉"的无效循环。
    const official = this._qqProvider() === 'official';
    const qqTools = this._qqTools.filter((tool) => {
      if (official && tool?.name === 'qq_get_forward_msg') return false; // 官方无转发查询接口
      if (this.config.media?.images === false && tool?.name === 'qq_get_message_images') return false;
      return true;
    });
    return [
      ...qqTools.map(tool => ({ ...tool, execute: (id, params, signal) =>
        tool.execute(id, { ...(params ?? {}), __qqSession: sessionKey }, signal) })),
      ...this._webTools,
    ];
  }

  async _initializeTools() {
    if (this.mcpHandles.length === 0) {
      const qqTools = await connectMcpTools({
        command: process.execPath,
        args: [path.join(ROOT, 'src', 'mcp', 'qq-tools-server.mjs')],
        env: {
          QQ_BRIDGE_BASE: `http://127.0.0.1:${this.internalPort}`,
          QQ_BRIDGE_TOKEN: this.internalToken,
          QQ_WAIT_TIMEOUT_MS: '620000',
          QQ_PROVIDER: this._qqProvider(),
        },
        requestTimeoutMs: 620000, // 长轮询工具
      });
      let webTools;
      try { webTools = await connectMcpTools({
        command: process.execPath,
        args: [path.join(ROOT, 'src', 'mcp', 'web-search-server.mjs')],
        env: {
          WEB_SEARCH_API_KEY: this.config.model.apiKey || process.env.DEEPSEEK_API_KEY || '',
          WEB_SEARCH_BASE_URL: this.config.model.baseUrl ?? 'https://api.deepseek.com',
          WEB_SEARCH_MODEL: this.config.model.model ?? 'deepseek-chat',
        },
      });
      } catch (error) { await qqTools.close().catch(() => {}); throw error; }
      this.mcpHandles.push(qqTools, webTools);
      this._qqTools = qqTools.tools;
      this._webTools = webTools.tools;
    }
  }

  /**
   * 工具审批（beforeToolCall）：发送类工具的会话准入校验。
   * qq_send_message / qq_reply 固定发送「当前会话」（桥接内部 API 按 x-qq-session 绑定），
   * 无法指定其他目标；这里复核**当前会话本身**是否在收侧白名单内（双保险）。
   */
  async _approveToolCall(sessionKey, toolName, _args) {
    const isSend = /^mcp_qq_(send_message|reply|send_burst)$/.test(toolName);
    if (!isSend) return { allow: true };
    if (!this._sessionSendable(sessionKey)) return { allow: false, reason: '当前会话不在发送白名单内' };
    return { allow: true };
  }

  // ── 内部 HTTP（QQ 工具回调 + 轻量控制面）────────────────────────────────────

  async _startInternalHttp() {
    this.internalServer = http.createServer((req, res) => {
      void this._handleInternal(req, res).catch((error) => {
        res.writeHead(error?.status ?? 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error?.message ?? 'internal error', retryAfterMs: error?.retryAfterMs }));
      });
    });
    // Default to loopback; LAN binding must be explicitly configured.
    this.internalHost = String(this.config.internalHost ?? '127.0.0.1').trim() || '127.0.0.1';
    await new Promise((resolve, reject) => {
      this.internalServer.once('error', reject);
      this.internalServer.listen(this.internalPort, this.internalHost, () => {
        this.internalServer.removeListener('error', reject);
        resolve();
      });
    });
    this.internalPort = this.internalServer.address().port;
    const scope = this.internalHost === '127.0.0.1' || this.internalHost === 'localhost' ? '仅本机' : `局域网（${this.internalHost}）`;
    console.log(`[bridge] 内部 HTTP 就绪 http://${this.internalHost}:${this.internalPort}（${scope}，控制面免鉴权）`);
  }

  /** 控制面默认免 token，但校验 Host / Origin（防 DNS rebinding 与跨站）并支持可选 consoleToken；Agent 工具回调始终需要 x-agent-call + internalToken。 */
  _authed(req) {
    return isAuthorizedRequest(this, req);
  }

  _currentSessionKey(req) {
    // 工具回调必须声明会话上下文：QQ 工具是「当前会话」语义，会话 key 由桥接绑定在运行中的回合上
    return String(req.headers['x-qq-session'] ?? '');
  }

  /**
   * 取未读给模型（单一事实源 + 游标）。
   *
   * 统一走 socialV2 的 seq 队列：首屏、qq_get_unread_messages、qq_wait_for_messages
   * 读的是**同一份**未读，老实现里运行时队列和 v2 队列各读各的，
   * 于是「首屏看过的消息」会被随后的「等新消息」再读一遍。
   *
   * runtime.unread 只作为**兼容兜底**保留：入站消息现在只写 socialV2，
   * 因此同一条消息不会同时存在于两个队列（这正是重复投喂的根因）；
   * 但外部代码/测试直接往 runtime.unread 塞消息时仍能被读到。
   *
   * @returns {{messages: Array<object>, throughSeq: number, lastReadThroughSeq: number}}
   */
  _takeUnreadForModel(key, { afterSeq = 0, limit = 0 } = {}) {
    if (!key || !this.socialV2) {
      const runtime = this.sessionRuntime.get(key);
      const messages = runtime ? runtime.unread.splice(0) : [];
      return { messages: messages.map((m) => ({ ...m, text: this._renderPlainMessage(m) })), throughSeq: 0, lastReadThroughSeq: 0 };
    }
    const state = this.socialV2.get(key);
    // 游标：显式 afterSeq 优先；缺省用「已经展示过的水位」，避免重复投喂
    const cursor = afterSeq > 0 ? afterSeq : (state.shownSeq ?? 0);
    const raw = this._pendingUnread(key, cursor, limit);
    this._runtimeFor(key).responseSeqs = raw.map(m => m.seq).filter(Number.isFinite);
    const messages = raw.map((m) => this._renderModelMessage(m));
    if (raw.length > 0) {
      const seqs = raw.map((m) => m.seq).filter((n) => Number.isFinite(n));
      if (seqs.length > 0) {
        this.socialV2.markShownSeqs(key, seqs, { tool: 'qq_get_unread_messages' });
        this.socialV2.trackExplicitPending(key, raw);
      }
      this._drainLegacyUnread(key);
    }
    const throughSeq = raw.length > 0
      ? Math.max(...raw.map((m) => (Number.isFinite(m.seq) ? m.seq : 0)), cursor)
      : cursor;
    return {
      messages,
      throughSeq,
      lastReadThroughSeq: state.lastReadThroughSeq ?? 0,
    };
  }

  /**
   * 合并「待读」消息：socialV2 队列（带 seq）优先，其后是兼容用的 runtime.unread。
   * @returns {Array<object>}
   */
  _pendingUnread(key, cursor = 0, limit = 0) {
    const store = this.socialV2;
    const fromStore = store ? store.peekUnread(key, { afterSeq: cursor }) : [];
    const runtime = this.sessionRuntime.get(key);
    const legacy = runtime ? runtime.unread.slice() : [];
    let list = [...fromStore, ...legacy];
    if (limit > 0 && list.length > limit) list = list.slice(-limit);
    return list;
  }

  /** 清空兼容用的 runtime.unread（避免同一条消息被读两次）。 */
  _drainLegacyUnread(key) {
    const runtime = this.sessionRuntime.get(key);
    if (runtime && runtime.unread.length > 0) runtime.unread.splice(0);
  }

  /** 渲染给模型看的未读条目（带相对时间与指向标注）。 */
  _renderModelMessage(m) {
    const rendered = this._renderUnreadMessage(m);
    return { ...m, text: rendered, content: String(m.text ?? ''), relativeTime: formatAge(m.time) };
  }

  /** 没有 v2 时的兜底渲染。 */
  _renderPlainMessage(m) {
    const age = formatAge(m.time);
    const who = m.sender || m.userId || '某人';
    const flag = m.atMe === true ? ' ←@了你' : (m.questionToMe === true ? ' ←向你提问' : '');
    return `${who}（${age}）：${String(m.text ?? '')}${flag}`;
  }

  async _handleInternal(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const sendJson = (status, body) => sendJsonRes(res, status, body);

    // 控制台页面/静态资源在鉴权之前：HTML 本身不含敏感数据（令牌由页面 JS 用于后续 API 请求），
    // 浏览器顶层导航无法携带自定义请求头，若把页面也拦在鉴权后控制台将完全打不开。
    if (handleStatic(req, res, url)) return;

    if (!this._authed(req)) {
      sendJson(401, { error: 'unauthorized' });
      return;
    }
    const route = findRoute(req.method ?? 'GET', url.pathname);
    if (route) {
      await route(this, req, res, url, sendJson);
      return;
    }
    sendJson(404, { error: 'not found' });
  }

  /** 会话 key 是否可发送（白名单复核；工具回调与 beforeToolCall 双侧把关的内部 HTTP 一侧）。 */
  _sessionSendable(key) {
    if (!key) return false;
    const deny = key.startsWith('g')
      ? this.config.deny?.groups ?? []
      : this.config.deny?.private ?? [];
    const id = key.slice(1);
    if (new Set(deny.map(String)).has(id)) return false;
    const allow = key.startsWith('g')
      ? this.config.allow?.groups ?? []
      : this.config.allow?.private ?? [];
    if (allow.length === 0) return this.config.allow?.allowAllWhenEmpty === true;
    return new Set(allow.map(String)).has(id);
  }

  _sendBudget() { return this.socialV2 ?? this.sendBudget; }

  /**
   * 官方引用回复需要 msg_idx（事件 message_scene.ext），而不是消息 id。
   * 入站时已把 quoteRef 存在 socialV2/本地缓存里；重启后也能从持久化状态里找回。
   */
  _replyRefFor(key, messageId) {
    const id = String(messageId ?? '').trim();
    if (!id) return '';
    if (/^(?:REFIDX_|TMP_)/.test(id)) return id;
    const state = this.socialV2?.has(key) ? this.socialV2.get(key) : null;
    for (const m of [...(state?.unread ?? []), ...(state?.recentMessages ?? [])]) {
      if (String(m?.messageId ?? '') === id && m?.quoteRef) return String(m.quoteRef);
    }
    for (const m of this._recentByKey.get(key) ?? []) {
      if (String(m?.messageId ?? '') === id && m?.quoteRef) return String(m.quoteRef);
    }
    return '';
  }

  async _sendToSession(key, text, replyToMessageId, { reserved = false, meta = true } = {}) {
    if (!isValidSessionKey(key) || !this._sessionSendable(key)) throw new Error('会话不允许发送');
    // 最后一道闸——退场话/沉默标记绝不允许从任何路径发出去。
    // （老实现的底层发送不做退场话检查，reply/burst 因此能把「我先撤了」送进群里。）
    const blocked = blockedRawOutbound(text);
    if (blocked) return { blocked };
    const store = this._sendBudget();
    if (!reserved && store) {
      const gate = store.reserveSendSlots(key, 1);
      if (!gate.ok) throw Object.assign(new Error('发送限频'), { status: 429, retryAfterMs: gate.retryAfterMs });
    }
    try {
      if (typeof this.bot.sendText === 'function') {
        // QQ 官方机器人：适配器自行选择被动回复（msg_id + msg_seq）或主动消息，
        // 并把 messageId 映射成 message_reference 需要的 msg_idx。
        const quoteId = replyToMessageId
          ? (this._replyRefFor(key, replyToMessageId) || String(replyToMessageId))
          : '';
        await this.bot.sendText({
          scene: key.startsWith('g') ? 'group' : 'private',
          targetId: key.slice(1),
          text,
          quoteMessageId: quoteId,
          passive: true,
        });
      } else if (key.startsWith('g')) {
        const message = replyToMessageId
          ? [
              { type: 'reply', data: { id: replyToMessageId } },
              { type: 'text', data: { text } },
            ]
          : text;
        await this.bot.sendGroupMessage(key.slice(1), message);
      } else {
        await this.bot.sendPrivateMessage(key.slice(1), text);
      }
      if (store && meta) {
        const st = store.get(key);
        st.lastAiReplyAt = Date.now();
        st.lastAiReplyWasQuestion = /[?？]\s*$/.test(String(text ?? '').trim());
      }
      return { sent: true };
    } catch (error) {
      if (!reserved) store?.releaseSendSlots(key, 1);
      throw error;
    }
  }

  /**
   * 发送图片（可选文字说明）：OneBot 走图文消息段（单条消息），
   * QQ 官方走富媒体上传 + msg_type=7（图文则官方侧再跟一条文本，单条接口无法混排）。
   */
  async _sendImageToSession(key, imageUrl, caption = '', replyToMessageId, { reserved = false } = {}) {
    if (!isValidSessionKey(key) || !this._sessionSendable(key)) throw new Error('会话不允许发送');
    let image = String(imageUrl ?? '').trim();
    const dataImage = /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+$/i;
    // 接口直接返回二进制图片时，API 池会以 data:image/...;base64 形式传入
    if (!/^https?:\/\//i.test(image) && !dataImage.test(image)) throw new Error('图片地址仅支持 http/https 或 data:image');
    let text = String(caption ?? '').trim();
    if (blockedRawOutbound(text)) text = '';
    const store = this._sendBudget();
    if (!reserved && store) {
      const gate = store.reserveSendSlots(key, 1);
      if (!gate.ok) throw Object.assign(new Error('发送限频'), { status: 429, retryAfterMs: gate.retryAfterMs });
    }
    try {
      if (typeof this.bot.sendText === 'function') {
        if (typeof this.bot.sendImage !== 'function') throw new Error('当前官方机器人客户端未实现图片发送');
        const quoteId = replyToMessageId
          ? (this._replyRefFor(key, replyToMessageId) || String(replyToMessageId))
          : '';
        await this.bot.sendImage({
          scene: key.startsWith('g') ? 'group' : 'private',
          targetId: key.slice(1),
          imageUrl: image,
          caption: text,
          quoteMessageId: quoteId,
          passive: true,
        });
      } else {
        const segments = [];
        if (text) segments.push({ type: 'text', data: { text } });
        // OneBot 图片段用 base64:// 传二进制，避免把 data URL 前缀当作文件路径
        if (dataImage.test(image)) image = 'base64://' + image.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
        segments.push({ type: 'image', data: { file: image } });
        if (key.startsWith('g')) await this.bot.sendGroupMessage(key.slice(1), segments);
        else await this.bot.sendPrivateMessage(key.slice(1), segments);
      }
      if (store) {
        const st = store.get(key);
        st.lastAiReplyAt = Date.now();
        st.lastAiReplyWasQuestion = /[?？]\s*$/.test(text);
      }
      return { sent: true };
    } catch (error) {
      if (!reserved) store?.releaseSendSlots(key, 1);
      throw error;
    }
  }

  /**
   * 睡前观察等待：等到新消息或超时。
   *
   * 只等**游标之后**的新消息：
   *   - v2 开启时游标 = socialV2 的 shownSeq（模型已经看过的）；
   *   - 首屏已经展示过的消息不会再被「等新消息」读一遍。
   * 没有 v2 时退回运行时队列（仅兜底）。
   *
   * @param {string} key
   * @param {number} timeoutSeconds 总等待上限
   * @param {number} quietMs 静默窗：收到消息后再静默观察这么久才返回——对方连发多条时不抢答
   */
  _waitForMessages(key, timeoutSeconds, quietMs = 8000) {
    const runtime = this._runtimeFor(key);
    const store = this.socialV2;
    const cursor = store ? (store.get(key).shownSeq ?? 0) : 0;
    const pending = () => this._pendingUnread(key, cursor);
    return new Promise((resolve) => {
      const deadline = Date.now() + timeoutSeconds * 1000;
      let settled = false;
      let quietTimer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (quietTimer) clearTimeout(quietTimer);
        // 把自己从 waiters 里摘掉（老实现不摘，反复超时会积累残留回调）
        const idx = runtime.waiters.indexOf(waiterFn);
        if (idx >= 0) runtime.waiters.splice(idx, 1);
        resolve(value);
      };
      // 真实超时定时器：没有新消息时也能到期返回（原实现只在消息到达时被唤醒，
      // 静默会话的 wait 永远挂起——质检测试超时暴露的隐性缺陷）
      const timer = setTimeout(() => finish([]), Math.max(0, deadline - Date.now()));
      const take = () => {
        const list = pending();
        if (list.length === 0) return [];
        if (store) {
          const seqs = list.map((m) => m.seq).filter((n) => Number.isFinite(n));
          if (seqs.length > 0) {
            this.socialV2.markShownSeqs(key, seqs, { tool: 'qq_wait_for_messages' });
            this.socialV2.trackExplicitPending(key, list);
          }
        }
        this._drainLegacyUnread(key);
        // 返回**原始**消息（渲染成模型可读格式由 /agent/wait 端点负责——
        // 这样内部调用拿到的仍是结构化原文）
        return list;
      };
      const check = () => {
        if (settled) return; // 旧 waiter 残留调用：不得消费属于后继等待的消息
        if (pending().length > 0) {
          // 静默窗：等 quietMs 内没有更多消息才返回（防抢答）；总 deadline 仍生效
          if (quietMs > 0 && Date.now() + quietMs < deadline) {
            if (quietTimer) clearTimeout(quietTimer);
            quietTimer = setTimeout(() => {
              if (!settled && pending().length > 0) finish(take());
            }, quietMs);
            runtime.waiters.push(waiterFn);
            return;
          }
          finish(take());
          return;
        }
        if (Date.now() >= deadline) {
          finish([]);
          return;
        }
        runtime.waiters.push(waiterFn);
      };
      const waiterFn = () => check();
      check();
    });
  }

  /** 当前会话已投喂到的 seq 水位（工具返回用）。 */
  _lastThroughSeq(key) {
    if (!this.socialV2) return 0;
    const state = this.socialV2.get(key);
    return state.shownSeq ?? 0;
  }

  /**
   * 原子写 config.json（先写 .tmp 再 rename）。
   * 抽成方法是为了让「落盘失败 → 运行态不变」这条路径可测。
   * @throws {Error} 写盘失败（调用方必须先落盘、后提交运行态）
   */
  _writeConfigFile(configPath, raw) {
    writeConfigFile(configPath, raw);
  }

  // ── 人设文件读写 ───────────────────────────────────────────────────────────

  _personaFilePath() {
    const file = String(this.config.persona?.systemPromptFile ?? 'roles/default.md').trim();
    return path.isAbsolute(file) ? file : path.join(this.rootDir, file);
  }

  _personaFileRel(filePath = this._personaFilePath()) {
    const abs = path.resolve(filePath);
    const rel = path.relative(this.rootDir, abs);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : abs;
  }

  /** 仅用 stat 构造列表项（不读文件内容，避免列表接口重复读盘）。 */
  _personaInfo(filePath, activePath) {
    let stat = null;
    try { stat = fs.statSync(filePath); } catch { /* 文件不存在 */ }
    if (!stat?.isFile()) return null;
    return {
      file: this._personaFileRel(filePath),
      active: path.resolve(filePath) === path.resolve(activePath),
      size: stat.size,
      updatedAt: stat.mtimeMs,
    };
  }

  /** 列出 roles/ 下全部人格文件（含当前生效但位于 roles/ 外的文件），供控制台切换。 */
  _listPersonas() {
    const activePath = this._personaFilePath();
    const list = [];
    const dir = path.join(this.rootDir, 'roles');
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile() || !/\.md$/i.test(ent.name)) continue;
        const info = this._personaInfo(path.join(dir, ent.name), activePath);
        if (info) list.push(info);
      }
    } catch { /* roles 目录不存在时忽略 */ }
    if (!list.some((p) => p.active)) {
      const activeInfo = this._personaInfo(activePath, activePath);
      if (activeInfo) list.unshift(activeInfo);
    }
    list.sort((a, b) => a.file.localeCompare(b.file, 'zh-CN'));
    return list;
  }

  /** 解析待切换的人格文件：只允许 roles/ 目录下的单个 .md 文件，防路径穿越。 */
  _resolvePersonaFile(input) {
    let rel = String(input ?? '').trim().replace(/\\/g, '/');
    if (!rel || rel.includes('\0') || path.posix.isAbsolute(rel)) return null;
    rel = rel.replace(/^\.\//, '');
    if (!rel.includes('/')) rel = `roles/${rel}`;
    if (!/^roles\/[^/]+\.md$/i.test(rel)) return null;
    const dir = path.resolve(this.rootDir, 'roles');
    const full = path.resolve(this.rootDir, rel);
    if (path.dirname(full) !== dir) return null;
    let stat;
    try { stat = fs.statSync(full); } catch { return null; }
    if (!stat.isFile()) return null;
    return { file: `roles/${path.basename(full)}`, path: full };
  }

  _readPersonaFile() {
    const filePath = this._personaFilePath();
    try {
      return { file: this._personaFileRel(filePath), content: fs.readFileSync(filePath, 'utf8') };
    } catch (error) {
      return { file: this._personaFileRel(filePath), content: '', error: error?.message };
    }
  }

  _writePersonaFile(content) {
    const filePath = this._personaFilePath();
    try {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, String(content ?? ''), 'utf8');
      fs.renameSync(tmp, filePath);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error?.message };
    }
  }

  // ── 管理员（admin.users）写回 config.json ──────────────────────────────────
  // 只读写 admin.users（QQ 号 / OpenID）；admin.sessions 为旧的手动配置项，保持原样不动。

  _writeAdminUsers(input) {
    if (!Array.isArray(input)) return { ok: false, error: 'users 必须是数组' };
    const list = input;
    const users = [];
    const invalid = [];
    const seen = new Set();
    for (const raw of list) {
      const id = String(raw ?? '').trim();
      if (!id) continue;
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || /^[gp]\d{3,}$/.test(id)) {
        invalid.push(id);
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      users.push(id);
    }
    if (invalid.length > 0) {
      return { ok: false, error: `无效的管理员 ID（仅支持 QQ 号或 OpenID，不支持群/会话）：${invalid.join('、')}` };
    }
    const unsupported = this._officialUnsupportedAdminIds(users);
    if (unsupported.length > 0) {
      return { ok: false, error: `QQ 官方机器人不提供 QQ 号，管理员只能填写用户 OpenID（白名单私聊发送 /sid 查看）：${unsupported.join('、')}` };
    }
    const current = normalizeAdminConfig(this.config.admin);
    const next = { sessions: [...current.sessions], users };
    const saved = this._saveAdminConfig(next);
    if (!saved.ok) return saved;
    return { ok: true, users: [...next.users], sessions: [...next.sessions] };
  }

  // ── 白名单写回 config.json ────────────────────────────────────────────────

  _writeWhitelist(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { ok: false, error: '白名单参数格式错误' };
    }
    const allow = body.allow;
    const deny = body.deny;
    if (!allow || typeof allow !== 'object' || Array.isArray(allow)
      || !deny || typeof deny !== 'object' || Array.isArray(deny)) {
      return { ok: false, error: '缺少 allow / deny 对象' };
    }
    for (const [scopeName, scope] of [['allow', allow], ['deny', deny]]) {
      for (const field of ['private', 'groups']) {
        if (!Array.isArray(scope[field])) {
          return { ok: false, error: `${scopeName}.${field} 必须是数组` };
        }
      }
    }
    if (allow.allowAllWhenEmpty !== undefined && typeof allow.allowAllWhenEmpty !== 'boolean') {
      return { ok: false, error: 'allow.allowAllWhenEmpty 必须是布尔值' };
    }
    const configPath = this._configPath();
    try {
      const raw = readConfigFile(configPath);
      const normIds = (v) => (Array.isArray(v) ? v : [])
        .map((x) => String(x).trim())
        .filter((x) => /^[A-Za-z0-9_-]+$/.test(x));
      raw.allow = {
        private: normIds(allow.private),
        groups: normIds(allow.groups),
        allowAllWhenEmpty: allow.allowAllWhenEmpty === true,
      };
      raw.deny = {
        private: normIds(deny.private),
        groups: normIds(deny.groups),
      };
      this._writeConfigFile(configPath, raw);
      // 运行态即时生效
      this.config.allow = raw.allow;
      this.config.deny = raw.deny;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error?.message };
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── 入口 ─────────────────────────────────────────────────────────────────────

export async function main() {
  const config = loadConfig();

  // 单实例锁：双实例会抢 QQ 消息、互踢会话映射
  const stateDir = path.join(ROOT, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const lock = acquireInstanceLock(stateDir, { internalPort: config.internalPort });
  if (!lock.ok) {
    console.error(`已有桥接实例在运行（PID ${lock.pid}，锁 ${lock.lockPath}）。如确认无残留进程，删除锁文件后重试。`);
    process.exit(2);
  }

  // Fatal errors must produce a non-zero exit so systemd can restart a broken process.
  process.on('uncaughtExceptionMonitor', error => {
    console.error('[bridge] 致命异常:', error?.stack ?? error);
  });
  // 未处理的 Promise 拒绝：Node 15+ 默认直接杀死进程（"运行一天就停"的独立崩溃源）。
  // 降级为日志报错——单条消息链路故障不应拖死整只 bot。
  process.on('unhandledRejection', (reason) => {
    console.error('[bridge] 未处理的 Promise 拒绝:', reason?.stack ?? reason);
  });

  const bridge = new Bridge({ config });
  await bridge.start();
  return bridge;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error('[bridge] 启动失败:', error);
    process.exit(1);
  });
}

export { parseMessageSegments, SessionAgent };
