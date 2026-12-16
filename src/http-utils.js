// 内部 HTTP 公共工具：JSON 响应、请求体解析、控制面请求鉴权。
import crypto from 'node:crypto';
import net from 'node:net';

export function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    const tooLarge = () => {
      const error = new Error('请求体过大（上限 1MB）');
      error.status = 413;
      return error;
    };
    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > 1024 * 1024) {
        // 不直接 destroy socket，否则 413 响应来不及发出；暂停读取并让错误处理层回包
        aborted = true;
        chunks.length = 0;
        req.pause();
        reject(tooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      // 空请求体视为 {}（部分无参数 POST 允许空体）；非法 JSON 必须 400，
      // 否则调用方拿到 {} 会把白名单/管理员当空数组清空。
      if (!text) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const error = new Error('请求体必须是 JSON 对象');
          error.status = 400;
          reject(error);
          return;
        }
        resolve(parsed);
      } catch {
        const error = new Error('请求体不是合法 JSON');
        error.status = 400;
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

export function safeTokenEqual(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * 控制面默认免 token，但校验 Host / Origin（防 DNS rebinding 与跨站）并支持可选 consoleToken；
 * Agent 工具回调始终需要 x-agent-call + internalToken。
 */
export function isAuthorizedRequest(bridge, req) {
  const rawUrl = String(req.url ?? '');
  if (rawUrl.startsWith('/agent/')) {
    const tokenOk = safeTokenEqual(req.headers['x-console-token'], bridge.internalToken);
    return tokenOk && req.headers['x-agent-call'] === '1';
  }
  const hostHeader = String(req.headers.host ?? '').trim().toLowerCase();
  if (!hostHeader) return false;
  let hostUrl;
  try {
    hostUrl = new URL(`http://${hostHeader}`);
  } catch {
    return false;
  }
  const hostname = hostUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLoopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  const isIpLiteral = net.isIP(hostname) !== 0;
  const configuredHost = String(bridge.config.internalHost ?? bridge.internalHost ?? '').trim().toLowerCase();
  const matchesConfigured = !!configuredHost
    && configuredHost !== '0.0.0.0' && configuredHost !== '::'
    && configuredHost === hostname;
  // DNS rebinding 会把攻击者域名解析到本机/局域网 IP，此时 Host 与 Origin 都是攻击者域名；
  // 因此只接受 localhost / IP 字面量 / 显式配置的主机名，不接受任意域名。
  const boundHost = String(bridge.internalHost ?? bridge.config.internalHost ?? '127.0.0.1').trim().toLowerCase();
  const boundLoopback = boundHost === '127.0.0.1' || boundHost === 'localhost' || boundHost === '::1';
  if (boundLoopback) {
    if (!isLoopback) return false;
  } else if (!isLoopback && !isIpLiteral && !matchesConfigured) {
    return false;
  }
  const origin = req.headers.origin;
  if (origin) {
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch {
      return false;
    }
    if (originHost.toLowerCase() !== hostHeader) return false;
  }
  const consoleToken = String(bridge.config.consoleToken ?? '').trim();
  if (consoleToken) {
    let provided = String(req.headers['x-console-token'] ?? '');
    if (!provided) {
      try {
        provided = new URL(rawUrl, 'http://localhost').searchParams.get('token') ?? '';
      } catch {
        provided = '';
      }
    }
    if (!safeTokenEqual(provided, consoleToken)) return false;
  }
  return true;
}
