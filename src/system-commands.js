// 系统指令：/sid、/stats、/zt、/help、/op、/deop。
//
// 设计约束：
// - 在入站链路最前面拦截，不进入 AI / 一代 / 二代仿真，不写未读、记忆与群友印象；
// - /sid 与 /help 对所有会话开放（包括尚未加入白名单的会话），方便配置白名单与管理员；
// - /stats、/zt、/op、/deop 仅管理员可用（config.admin.sessions / config.admin.users）；
// - 仅 /op、/deop 会写回 config.json 的 admin 字段并立即生效，其余指令只读。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SYSTEM_COMMANDS = ['sid', 'stats', 'zt', 'help', 'op', 'deop'];
const ADMIN_ONLY = new Set(['stats', 'zt', 'op', 'deop']);
const USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
// 会话 key（g群号 / pQQ号）：/op、/deop 不再接受，避免把整个群设为管理员
const SESSION_KEY_RE = /^[gp]\d{3,}$/;

/** 管理员指令集合（供 Bridge 与测试共用）。 */
export function isAdminOnlyCommand(name) {
  return ADMIN_ONLY.has(String(name ?? '').toLowerCase());
}

/**
 * 解析系统指令。支持消息开头的 @ / 引用标记（OneBot 与官方适配器的文本形态）与全角斜杠。
 * 未命中的 `/xxx` 返回 null（继续走 API 池 / AI 链路，不抢自定义命令）。
 * @returns {{name: string, args: string} | null}
 */
export function parseSystemCommand(text) {
  let s = String(text ?? '').trim();
  for (let i = 0; i < 3; i++) {
    // OneBot: [@123] / [回复:1]；官方: <@id> 或 renderMentions 后的 @昵称
    const next = s.replace(/^(?:\[@[^\]]*\]|\[回复:[^\]]*\]|\[CQ:at,[^\]]*\]|<@!?[^>]+>|@\S+)\s*/u, '');
    if (next === s) break;
    s = next;
  }
  s = s.replace(/^／/, '/').trim();
  const match = /^\/([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(s);
  if (!match) return null;
  const name = match[1].toLowerCase();
  if (!SYSTEM_COMMANDS.includes(name)) return null;
  return { name, args: String(match[2] ?? '').trim() };
}

function toIdList(value) {
  return Array.isArray(value) ? value.map((v) => String(v).trim()).filter(Boolean) : [];
}

/** 归一化管理员配置（去重、去空）。 */
export function normalizeAdminConfig(admin) {
  const dedupe = (list) => [...new Set(toIdList(list))];
  const obj = admin && typeof admin === 'object' ? admin : {};
  return { sessions: dedupe(obj.sessions), users: dedupe(obj.users) };
}

/** 当前是否已配置任何管理员（用于首次认领判定）。 */
export function hasAnyAdmin(config) {
  const admin = normalizeAdminConfig(config?.admin);
  return admin.sessions.length > 0 || admin.users.length > 0;
}

/** 管理员判定：会话 key 在 admin.sessions 中，或发送者 QQ/openid 在 admin.users 中。 */
export function isAdminMessage(config, key, userId) {
  const admin = normalizeAdminConfig(config?.admin);
  if (key && admin.sessions.includes(String(key))) return true;
  if (userId != null && admin.users.includes(String(userId))) return true;
  return false;
}

/**
 * 从消息里提取 @ 目标（用户 ID）：支持 OneBot 消息段、官方 mentions 与文本里的 [@id]。
 * exclude 用于排除机器人自身（群里先 @ 机器人再发指令时不能把自己当成目标）。
 */
export function extractMentionedIds(message = {}, argsText = '', exclude = []) {
  const excluded = new Set((Array.isArray(exclude) ? exclude : []).map(String).filter(Boolean));
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const id = String(raw ?? '').trim();
    if (!id || id === 'all' || id === '全体成员') return;
    if (excluded.has(id) || seen.has(id)) return;
    if (!USER_ID_RE.test(id)) return;
    seen.add(id);
    out.push(id);
  };
  const segments = message?.raw?.message;
  if (Array.isArray(segments)) {
    for (const seg of segments) {
      if (seg?.type === 'at' && String(seg.data?.qq ?? '') !== 'all') push(seg.data?.qq);
    }
  }
  const mentions = message?.raw?.mentions;
  if (Array.isArray(mentions)) {
    for (const mention of mentions) {
      if (!mention || mention.is_you === true || mention.scope === 'all') continue;
      push(mention.member_openid || mention.id || mention.user_openid || '');
    }
  }
  for (const match of String(argsText ?? '').matchAll(/\[@([^\]\s]+)\]/g)) push(match[1]);
  return out;
}

/**
 * 解析 /op、/deop 的目标。
 * - 必须带参数，只支持用户：QQ 号或 OpenID（可多个，空格/逗号分隔）；
 * - 不支持默认自己/当前会话，也不支持会话 ID（g群号 / pQQ号）。
 * @returns {{targets: Array<{type:'user', id:string}>, invalid: string[], explicit: boolean}}
 */
export function resolveAdminTargets({ args = '' } = {}) {
  const rawArgs = String(args ?? '');
  // CQ 码兜底转成纯 QQ 号（OneBot 适配器通常已转成消息段）
  const normalizedArgs = rawArgs.replace(/\[CQ:at,qq=([^,\]]+)[^\]]*\]/gi, '$1');
  const rawTokens = normalizedArgs.split(/[\s,，;；]+/).map((t) => t.trim()).filter(Boolean);
  const targets = [];
  const invalid = [];
  const seen = new Set();
  for (const rawToken of rawTokens) {
    let token = rawToken.trim();
    // 兼容参数写成 @QQ号 / [@QQ号]
    if (/^\[@[^\]]+\]$/.test(token)) token = token.slice(2, -1);
    else if (token.startsWith('@')) token = token.slice(1);
    token = token.trim();
    if (!token) continue;
    if (SESSION_KEY_RE.test(token)) { invalid.push(rawToken); continue; }
    if (!USER_ID_RE.test(token)) { invalid.push(rawToken); continue; }
    if (seen.has(token)) continue;
    seen.add(token);
    targets.push({ type: 'user', id: token });
  }
  const explicit = rawArgs.trim().length > 0;
  return { targets, invalid, explicit };
}

/** /op、/deop 的结果文本。 */
export function formatAdminChangeReply({
  action = 'op', explicit = false, added = [], removed = [], present = [], absent = [], invalid = [],
  after = { sessions: [], users: [] },
} = {}) {
  const cmd = action === 'deop' ? '/deop' : '/op';
  const label = (target) => `用户 ${target.id}`;
  if (!explicit) {
    return `用法：${cmd} <QQ号或OpenID> [...]\n只能设置用户为管理员，不支持群/会话。`;
  }
  const lines = [];
  if (added.length === 0 && removed.length === 0) {
    lines.push(action === 'op' ? '未添加任何管理员' : '未移除任何管理员');
    if (present.length) lines.push(`已是管理员（跳过）：${present.map(label).join('、')}`);
    if (absent.length) lines.push(`不是管理员（跳过）：${absent.map(label).join('、')}`);
    if (invalid.length) lines.push(`无效目标（跳过）：${invalid.join('、')}`);
    if (present.length === 0 && absent.length === 0 && invalid.length === 0) {
      lines.push('未识别到有效目标（仅支持 QQ 号或 OpenID）');
    } else if (invalid.length && present.length === 0 && absent.length === 0) {
      lines.push('仅支持 QQ 号或 OpenID，不支持群/会话。');
    }
    return lines.join('\n');
  }
  lines.push('管理员配置已更新');
  if (added.length) lines.push(`已添加管理员：${added.map(label).join('、')}`);
  if (removed.length) lines.push(`已移除管理员：${removed.map(label).join('、')}`);
  if (present.length) lines.push(`已是管理员（跳过）：${present.map(label).join('、')}`);
  if (absent.length) lines.push(`不是管理员（跳过）：${absent.map(label).join('、')}`);
  if (invalid.length) lines.push(`无效目标（跳过）：${invalid.join('、')}`);
  lines.push(`当前管理员：${after.users.length} 个用户`);
  if (after.users.length === 0) {
    lines.push(`当前已无管理员：可在 config.json 配置 admin，或在白名单私聊中发送 ${cmd} <QQ号或OpenID> 重新认领。`);
  } else {
    lines.push('已写入 config.json 并立即生效。');
  }
  return lines.join('\n');
}

function formatInt(value) {
  const n = Math.max(0, Math.round(Number(value) || 0));
  return n.toLocaleString('en-US');
}

function formatMoney(value, symbol = '¥') {
  const n = Number(value) || 0;
  if (n === 0) return `${symbol}0.0000`;
  if (n < 0.0001) return `<${symbol}0.0001`;
  return `${symbol}${n.toFixed(4)}`;
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  const hours = Math.floor(min / 60);
  const remMin = min % 60;
  if (hours < 24) return remMin ? `${hours} 小时 ${remMin} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}

/** /sid 回复：会话 ID + 配置提示。 */
export function formatSidReply({ key, message = {}, isAdmin = false } = {}) {
  const userId = String(message.userId ?? '');
  const lines = [`当前会话 ID：${key}`];
  if (message.groupId) {
    lines.push(`群号：${message.groupId}`);
    lines.push(`发送者 QQ：${userId}`);
    lines.push(`该用户私聊会话 ID：p${userId}`);
    lines.push(`管理员权限：${isAdmin ? '是' : '否'}`);
    lines.push(`白名单配置：控制台「权限控制」页，或 config.json 的 allow.groups 加入 ${message.groupId}`);
    lines.push(`管理员配置：管理员发送 /op <QQ号> 可添加管理员（仅支持用户 QQ 号/OpenID）；或写入 config.json 的 admin.users`);
  } else {
    lines.push(`QQ 号：${userId}`);
    lines.push(`管理员权限：${isAdmin ? '是' : '否'}`);
    lines.push(`白名单配置：控制台「权限控制」页，或 config.json 的 allow.private 加入 ${userId}`);
    lines.push(`管理员配置：管理员发送 /op <QQ号> 可添加管理员；或写入 config.json 的 admin.users`);
  }
  return lines.join('\n');
}

/** /help 回复。 */
export function formatHelpReply() {
  return [
    '系统指令',
    '/sid - 查看当前会话 ID（配置白名单 / 管理员用）',
    '/stats - 查看本会话 Token 用量统计（管理员）',
    '/zt - 查看服务器状态（管理员）',
    '/op <QQ号或OpenID> [...] - 添加管理员（仅用户，不支持群/会话）（管理员）',
    '/deop <QQ号或OpenID> [...] - 移除管理员（仅用户，不支持群/会话）（管理员）',
    '/help - 显示本帮助',
  ].join('\n');
}

/**
 * /stats 回复：当前会话累计用量 + 今日用量。
 * 金额与 token 口径与账本一致：input=未命中缓存的输入，cacheRead=缓存命中输入，output=输出。
 */
export function formatSessionStats({ key, ledger, now = Date.now(), model = null } = {}) {
  const symbol = ledger?.priceTable?.symbol ?? '¥';
  const session = ledger?.bySession?.[key];
  const title = `本会话 Token 用量统计（${key}）${model ? ` · ${model}` : ''}`;
  if (!session || !session.requests) {
    return `${title}\n暂无调用记录`;
  }
  const input = Number(session.input) || 0;
  const cacheRead = Number(session.cacheRead) || 0;
  const output = Number(session.output) || 0;
  const total = input + cacheRead + output;
  const lines = [
    title,
    `请求次数：${formatInt(session.requests)}`,
    `未命中输入：${formatInt(input)}`,
    `缓存命中：${formatInt(cacheRead)}`,
    `输出：${formatInt(output)}`,
    `总计：${formatInt(total)} tokens`,
    `费用：${formatMoney(session.cost, symbol)}`,
  ];

  // 今日用量：按本地自然日过滤 turns 明细
  const dayStart = new Date(Number(now) || Date.now());
  dayStart.setHours(0, 0, 0, 0);
  let todayReq = 0;
  let todayInput = 0;
  let todayCache = 0;
  let todayOutput = 0;
  let todayCost = 0;
  for (const turn of ledger?.turns ?? []) {
    if (turn?.key !== key) continue;
    if ((Number(turn.t) || 0) < dayStart.getTime()) continue;
    todayReq++;
    todayInput += Number(turn.input) || 0;
    todayCache += Number(turn.cacheRead) || 0;
    todayOutput += Number(turn.output) || 0;
    todayCost += Number(turn.cost) || 0;
  }
  if (todayReq > 0) {
    lines.push(`今日：${formatInt(todayReq)} 次 · 未命中 ${formatInt(todayInput)} / 缓存 ${formatInt(todayCache)} / 输出 ${formatInt(todayOutput)} · ${formatMoney(todayCost, symbol)}`);
  }
  return lines.join('\n');
}

function readCpuTemperature() {
  if (process.platform !== 'linux') return null;
  const base = '/sys/class/thermal';
  try {
    if (!fs.existsSync(base)) return null;
    let fallback = null;
    for (const name of fs.readdirSync(base)) {
      if (!/^thermal_zone\d+$/.test(name)) continue;
      const dir = path.join(base, name);
      let type = '';
      try { type = fs.readFileSync(path.join(dir, 'type'), 'utf8').trim(); } catch { /* 可忽略 */ }
      let raw;
      try { raw = fs.readFileSync(path.join(dir, 'temp'), 'utf8').trim(); } catch { continue; }
      const value = Number(raw);
      if (!Number.isFinite(value)) continue;
      const celsius = value > 1000 ? value / 1000 : value;
      if (celsius <= -40 || celsius >= 200) continue;
      if (/cpu|soc|pkg|core|ap/i.test(type)) return celsius;
      if (fallback == null) fallback = celsius;
    }
    return fallback;
  } catch {
    return null;
  }
}

/** 系统内存：Linux 优先读 /proc/meminfo 的 MemAvailable（page cache 可回收，os.freemem 在低配设备上会虚高占用）。 */
function readSystemMemory() {
  let total = os.totalmem();
  let avail = os.freemem();
  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync('/proc/meminfo', 'utf8');
      const pick = (key) => {
        const match = new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, 'm').exec(raw);
        return match ? Number(match[1]) * 1024 : 0;
      };
      const memTotal = pick('MemTotal');
      const memAvailable = pick('MemAvailable');
      if (memTotal > 0) total = memTotal;
      if (memAvailable > 0) avail = memAvailable;
    } catch {
      // 读不到就回退 os.*
    }
  }
  return { total, avail, used: Math.max(0, total - avail) };
}

function readDiskUsage(targetPath) {
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    const stat = fs.statfsSync(targetPath);
    const bsize = Number(stat.bsize) || 0;
    const total = (Number(stat.blocks) || 0) * bsize;
    const free = (Number(stat.bfree) || 0) * bsize;
    const avail = (Number(stat.bavail ?? stat.bfree) || 0) * bsize;
    if (!total) return null;
    const used = total - free;
    const pct = total > 0 ? Math.round((used / total) * 100) : 0;
    return { total, used, avail, pct };
  } catch {
    return null;
  }
}

/**
 * 采集服务器状态（纯读取，不抛异常）。
 * @param {object} input
 * @param {string} input.stateDir 取磁盘分区的目录
 * @param {object} input.config 配置（模型信息）
 * @param {string} input.provider QQ 协议提供者
 * @param {boolean} input.connected QQ 是否已连接
 * @param {string} [input.connectionState]
 * @param {string} [input.myQQId]
 * @param {number} [input.sessions]
 * @param {number} [input.busy]
 * @param {number} [input.now]
 */
export function collectServerStatus({
  stateDir = process.cwd(),
  config = {},
  provider = 'onebot',
  connected = false,
  connectionState = '',
  myQQId = '',
  sessions = 0,
  busy = 0,
  now = Date.now(),
} = {}) {
  const mem = process.memoryUsage();
  const sysMem = readSystemMemory();
  const modelCfg = config?.model ?? {};
  return {
    now,
    processUptimeSec: process.uptime(),
    systemUptimeSec: os.uptime(),
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
    nodeVersion: process.version,
    cpuCount: os.cpus()?.length ?? 0,
    loadavg: os.loadavg(),
    totalMem: sysMem.total,
    freeMem: sysMem.avail,
    usedMem: sysMem.used,
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    disk: readDiskUsage(stateDir),
    temperatureC: readCpuTemperature(),
    modelProvider: modelCfg.provider ?? '',
    modelName: modelCfg.model ?? '',
    provider,
    connected: connected === true,
    connectionState: connectionState || (connected ? 'connected' : 'idle'),
    myQQId: String(myQQId ?? ''),
    sessions: Number(sessions) || 0,
    busy: Number(busy) || 0,
  };
}

/** /zt 回复：服务器状态文本。 */
export function formatServerStatus(info = {}) {
  const lines = ['服务器状态'];
  const uptimeLine = `运行时间：进程 ${formatDuration((info.processUptimeSec ?? 0) * 1000)} · 系统 ${formatDuration((info.systemUptimeSec ?? 0) * 1000)}`;
  lines.push(uptimeLine);
  lines.push(`主机：${info.hostname || '未知'} · ${info.platform || '?'}/${info.arch || '?'} · Node ${info.nodeVersion || '?'}`);
  if (info.platform !== 'win32') {
    const load = Array.isArray(info.loadavg) ? info.loadavg : [0, 0, 0];
    lines.push(`CPU：${info.cpuCount || '?'} 核 · 负载 ${Number(load[0] || 0).toFixed(2)} / ${Number(load[1] || 0).toFixed(2)} / ${Number(load[2] || 0).toFixed(2)}`);
  }
  const memPct = info.totalMem > 0 ? Math.round((info.usedMem / info.totalMem) * 100) : 0;
  lines.push(`内存：系统 ${formatSize(info.usedMem)} / ${formatSize(info.totalMem)}（${memPct}%）· 进程 ${formatSize(info.rss)}（堆 ${formatSize(info.heapUsed)}）`);
  if (info.disk) {
    lines.push(`磁盘：已用 ${formatSize(info.disk.used)} / ${formatSize(info.disk.total)}（${info.disk.pct}%）`);
  }
  if (Number.isFinite(info.temperatureC)) {
    lines.push(`温度：${info.temperatureC.toFixed(1)}°C`);
  }
  const connLabel = info.connected ? '已连接' : `未连接（${info.connectionState || 'unknown'}）`;
  const qq = info.myQQId ? ` · 机器人 ${info.myQQId}` : '';
  lines.push(`QQ：${info.provider || 'onebot'} ${connLabel}${qq}`);
  if (info.modelName || info.modelProvider) {
    lines.push(`模型：${[info.modelProvider, info.modelName].filter(Boolean).join(' / ')}`);
  }
  lines.push(`会话：${info.sessions} 个（运行中 ${info.busy}）`);
  return lines.join('\n');
}
