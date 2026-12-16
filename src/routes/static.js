// 控制台静态页面与本地 Alpine.js 资源（无需鉴权，HTML 本身不含敏感数据）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function handleStatic(req, res, url) {
  if (url.pathname === '/' || url.pathname === '/console') {
    try {
      const html = fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
      res.end(html);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('控制台页面缺失：public/console.html');
    }
    return true;
  }
  if (url.pathname === '/alpine.js') {
    try {
      const js = fs.readFileSync(path.join(ROOT, 'public', 'alpine.js'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate', 'X-Alpine-Mode': 'local-v3' });
      res.end(js);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('alpine.js missing');
    }
    return true;
  }
  return false;
}
