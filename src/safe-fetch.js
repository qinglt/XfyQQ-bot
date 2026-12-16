// 只读 HTTP(S) 安全抓取（移植自 qq-bridge/src/safe-fetch.js，精简保留全部安全语义）：
// - 仅 http/https
// - 禁止 localhost / .local / 私有 IP / 环回 / 链路本地 / CGNAT 等内网地址
// - 域名先 DNS 解析并检查全部解析结果，**并把连接固定到已校验的 IP**（自定义 lookup），
//   防止 DNS rebinding：校验与真正建连之间不再二次解析
// - IPv4-mapped IPv6 / NAT64 内嵌 IPv4 也按内网判
// - 手动跟随重定向，每一跳重新解析并重新校验
// - 响应体限量读取，每次请求有含响应体的总时限
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const dnsLookup = dns.promises.lookup;

function ipv4FromLast32(lower) {
  const parts = String(lower || '').split(':');
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(last)) return last;
  if (/^[0-9a-f]{1,4}$/.test(secondLast) && /^[0-9a-f]{1,4}$/.test(last)) {
    const num = (parseInt(secondLast, 16) << 16) + parseInt(last, 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

function parseEmbeddedIpv4(h) {
  const lower = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower.includes(':')) return null;
  const dotted = lower.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const m = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) {
    const num = (parseInt(m[1], 16) << 16) + parseInt(m[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  // ::ffff:0:7f00:1、::c0a8:101 等非规范 IPv4-mapped/compatible 写法
  if (lower.startsWith('::ffff:') || lower.startsWith('::')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  // NAT64 前缀（64:ff9b::/96 与 64:ff9b:1::/48）内嵌 IPv4
  if (lower.startsWith('64:ff9b')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  const nat64 = lower.match(/^64:ff9b:(?:::)?(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i);
  if (nat64) {
    if (nat64[3]) return nat64[3];
    const num = (parseInt(nat64[1], 16) << 16) + parseInt(nat64[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

/** 判定一个 IP 是否内网/保留段。无法识别的一律当内网处理（fail-closed）。 */
export function isPrivateIp(ip) {
  let h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const family = net.isIP(h);
  if (!family || h.includes('%')) return true;
  if (family === 4) {
    const parts = h.split('.').map(Number);
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true; // 本网络/私网/环回
    if (a === 169 && b === 254) return true; // 链路本地
    if (a === 172 && b >= 16 && b <= 31) return true; // 私网
    if (a === 192 && b === 168) return true; // 私网
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 198 && (b === 18 || b === 19)) return true; // 基准测试
    if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET
    if (a >= 224) return true; // 组播/保留
    if (a === 255) return true;
    return false;
  }
  // IPv6
  const embedded = parseEmbeddedIpv4(h);
  if (embedded) return isPrivateIp(embedded);
  if (h === '::' || h === '::1') return true; // 未指定/环回
  if (h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb')) return true; // 链路本地
  if (h.startsWith('fc') || h.startsWith('fd')) return true; // ULA
  if (h.startsWith('ff')) return true; // 组播
  if (h.startsWith('2001:db8')) return true; // 文档段
  return false;
}

/** 主机名能否放行（字面量检查，不做 DNS）。 */
export function isAllowedHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return false;
  if (net.isIP(h)) return !isPrivateIp(h);
  return true;
}

/**
 * 解析主机名并校验全部解析结果；返回可用于固定连接的地址列表。
 * 任一是内网即拒绝（防 DNS rebinding）。
 * @returns {Promise<{ok: boolean, reason?: string, addresses?: string[]}>}
 */
export async function resolvePublicHost(hostname) {
  const h = String(hostname || '');
  if (net.isIP(h)) {
    return isPrivateIp(h) ? { ok: false, reason: `内网地址被拒: ${h}` } : { ok: true, addresses: [h] };
  }
  let records;
  try {
    records = await dnsLookup(h, { all: true, verbatim: true });
  } catch {
    return { ok: false, reason: `DNS 解析失败: ${h}` };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, reason: `DNS 无解析结果: ${h}` };
  }
  for (const record of records) {
    if (isPrivateIp(record.address)) {
      return { ok: false, reason: `域名解析到内网地址被拒: ${h} -> ${record.address}` };
    }
  }
  return { ok: true, addresses: records.map((record) => String(record.address)) };
}

/**
 * 解析主机名并校验全部解析结果；任一是内网即拒绝（防 DNS rebinding）。
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
export async function assertResolvablePublicHost(hostname) {
  const resolved = await resolvePublicHost(hostname);
  return resolved.ok ? { ok: true } : { ok: false, reason: resolved.reason };
}

/** 自定义 lookup：把连接固定到已校验的地址，配合 hostname 保留 Host 头与 TLS SNI/证书校验。 */
function pinnedLookup(address) {
  const family = net.isIP(address) || 4;
  return (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    } else if (typeof options === 'number') {
      options = { family: options };
    }
    if (options && options.all) {
      callback(null, [{ address, family }]);
    } else {
      callback(null, address, family);
    }
  };
}

/** 单跳请求：连接固定到 address，支持总时限与响应体上限。 */
function requestPinned(parsed, address, { method, headers, body, timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    const options = {
      protocol: parsed.protocol,
      hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers,
      lookup: pinnedLookup(address),
      agent: false, // 每次新建连接，避免 keep-alive 复用旧连接绕过固定 IP
    };
    if (isHttps && net.isIP(hostname) === 0) options.servername = hostname;

    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };

    const req = lib.request(options, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        if (settled) return;
        if (total + chunk.length > maxBytes) {
          const remain = maxBytes - total;
          if (remain > 0) chunks.push(chunk.subarray(0, remain));
          const result = {
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            truncated: true,
          };
          finish(resolve, result);
          res.destroy();
          return;
        }
        chunks.push(chunk);
        total += chunk.length;
      });
      res.on('end', () => finish(resolve, {
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks),
        truncated: false,
      }));
      res.on('error', (error) => finish(reject, error));
      res.on('aborted', () => finish(reject, new Error('响应中断')));
    });
    timer = setTimeout(() => {
      req.destroy(new Error('请求超时'));
      finish(reject, new Error('请求超时'));
    }, timeoutMs);
    req.on('error', (error) => finish(reject, error));
    if (body !== undefined && body !== null && method !== 'GET' && method !== 'HEAD') {
      req.write(body);
    }
    req.end();
  });
}

/**
 * 安全抓取：http/https、逐跳 SSRF 校验、固定已校验 IP、限量读取。
 * @param {string} url
 * @param {object} [options] - { headers, timeoutMs, maxBytes, maxRedirects, method, body, rawBuffer }
 * @returns {Promise<{status: number, text: string, buffer?: Buffer, truncated: boolean, contentType: string, url: string}>}
 * @throws {Error} SSRF 拒绝/超时/HTTP 层错误
 */
export async function safeFetch(url, {
  headers = {},
  timeoutMs = 20000,
  maxBytes = 512 * 1024,
  maxRedirects = 4,
  method = 'GET',
  body,
  rawBuffer = false,
} = {}) {
  let current = String(url ?? '');
  let curMethod = String(method || 'GET').toUpperCase();
  let curBody = body;
  const curHeaders = { ...headers };
  let lastOrigin = null;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    let parsed;
    try {
      parsed = new URL(current);
    } catch {
      throw new Error('URL 非法');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`协议被拒: ${parsed.protocol}`);
    }
    if (!isAllowedHost(parsed.hostname)) {
      throw new Error(`主机被拒: ${parsed.hostname}`);
    }
    const resolved = await resolvePublicHost(parsed.hostname);
    if (!resolved.ok) throw new Error(resolved.reason);
    const pinnedAddress = resolved.addresses?.[0];
    if (!pinnedAddress) throw new Error(`DNS 无解析结果: ${parsed.hostname}`);

    // 跨源重定向不携带凭据头，避免把 API Key 泄漏给跳转目标
    if (lastOrigin && parsed.origin !== lastOrigin) {
      for (const key of Object.keys(curHeaders)) {
        if (/^(authorization|cookie|proxy-authorization)$/i.test(key)) delete curHeaders[key];
      }
    }

    let response;
    try {
      response = await requestPinned(parsed, pinnedAddress, {
        method: curMethod,
        headers: { 'user-agent': 'xfyqq-bot/0.1 (+safe-fetch)', ...curHeaders },
        body: curBody,
        timeoutMs,
        maxBytes,
      });
    } catch (error) {
      throw new Error(error?.message ?? '抓取失败');
    }

    // 重定向手动跟随，每一跳重新解析并校验
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.location;
      if (!location) throw new Error(`重定向缺少 Location（HTTP ${response.status}）`);
      if (hop === maxRedirects) throw new Error('重定向次数超限');
      // 303 或 POST 的 301/302 按浏览器语义改为 GET 并丢弃请求体；307/308 保留
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && curMethod === 'POST')) {
        curMethod = 'GET';
        curBody = undefined;
        for (const key of Object.keys(curHeaders)) {
          if (/^(content-type|content-length)$/i.test(key)) delete curHeaders[key];
        }
      }
      lastOrigin = parsed.origin;
      current = new URL(location, parsed).toString();
      continue;
    }

    const contentType = String(response.headers['content-type'] ?? '');
    const buffer = response.body.subarray(0, maxBytes);
    return {
      status: response.status,
      text: buffer.toString('utf8'),
      ...(rawBuffer ? { buffer } : {}),
      truncated: response.truncated === true,
      contentType,
      url: parsed.toString(),
    };
  }
  throw new Error('unreachable');
}
