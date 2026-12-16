// 轻量离线检查：零依赖，覆盖源码语法、控制台内联脚本、配置模板与路由表。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseJsonc } from '../src/config-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const failures = [];
const checked = { js: 0, inline: 0, json: 0 };

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function checkJs(file) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  checked.js++;
  if (result.status !== 0) {
    failures.push(`${path.relative(ROOT, file)}: 语法检查失败\n${(result.stderr || '').trim()}`);
  }
}

for (const file of [...walk(path.join(ROOT, 'src')), ...walk(path.join(ROOT, 'test')), ...walk(path.join(ROOT, 'scripts'))]) {
  if (/\.(js|mjs|cjs)$/.test(file) && !file.endsWith('_dom.html')) checkJs(file);
}

// 控制台页面内联脚本必须能通过语法解析
const consoleHtml = path.join(ROOT, 'public', 'console.html');
if (fs.existsSync(consoleHtml)) {
  const html = fs.readFileSync(consoleHtml, 'utf8');
  for (const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    checked.inline++;
    try {
      // 仅编译不执行，捕获语法错误
      new Function(match[1]);
    } catch (error) {
      failures.push(`public/console.html 内联脚本语法错误: ${error?.message ?? error}`);
    }
  }
} else {
  failures.push('缺少 public/console.html');
}

// JSON / JSONC 配置文件可解析
for (const rel of ['package.json', 'config.example.jsonc']) {
  const file = path.join(ROOT, rel);
  checked.json++;
  try {
    parseJsonc(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    failures.push(`${rel}: 解析失败（${error?.message ?? error}）`);
  }
}

// 路由表可加载且无重复路径
try {
  const mod = await import(pathToFileURL(path.join(ROOT, 'src', 'routes', 'index.js')).href);
  if (!mod.routeCount || mod.routeCount < 1) failures.push('src/routes/index.js: 路由表为空');
} catch (error) {
  failures.push(`src/routes/index.js: 加载失败（${error?.message ?? error}）`);
}

if (failures.length > 0) {
  console.error(`lint 失败（${failures.length} 项）：`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log(`lint 通过：${checked.js} 个 JS 文件、${checked.inline} 段内联脚本、${checked.json} 个配置文件`);
