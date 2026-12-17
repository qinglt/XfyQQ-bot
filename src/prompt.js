// 系统提示词组装：内联人设 / 人设文件 + 协议相关的 QQ 聊天行为规则。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chatBehaviorRules } from './qq-chat-rules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/** 从人设文本推断展示名：优先 frontmatter 的 name，其次首个 Markdown 标题（去掉“群友人设：”前缀），最后用文件名兜底。 */
export function derivePersonaName(content, fallbackName = '') {
  const text = String(content ?? '').replace(/^\uFEFF/, '');
  const front = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (front) {
    const m = front[1].match(/^\s*name\s*[:：]\s*(.+?)\s*$/m);
    if (m) {
      const name = m[1].replace(/^['"]|['"]$/g, '').trim();
      if (name) return name.slice(0, 40);
    }
  }
  const heading = text.match(/^#\s+(.+?)\s*$/m);
  if (heading) {
    const raw = heading[1].trim();
    const title = (raw.replace(/^.*?人设\s*[:：]\s*/, '').trim() || raw).trim();
    if (title) return title.slice(0, 40);
  }
  const base = String(fallbackName ?? '').replace(/\.md$/i, '').trim();
  return base || '未命名人格';
}

export function loadSystemPrompt(config, rootDir = ROOT) {
  const official = String(config.qq?.provider ?? 'onebot').toLowerCase() === 'official';
  return `${loadPersonaPrompt(config, rootDir)}\n\n${chatBehaviorRules({ official })}`;
}

export function loadPersonaPrompt(config, rootDir = ROOT) {
  const inline = String(config.persona?.systemPrompt ?? '').trim();
  if (inline) return inline;
  const file = String(config.persona?.systemPromptFile ?? '').trim();
  if (file) {
    const filePath = path.isAbsolute(file) ? file : path.join(rootDir, file);
    try {
      return fs.readFileSync(filePath, 'utf8').trim();
    } catch (error) {
      console.warn(`[config] 读取人设文件失败（${filePath}）: ${error?.message ?? error}`);
    }
  }
  return '你是 QQ 里的中文聊天助手，口语化、简短。';
}
