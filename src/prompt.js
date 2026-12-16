// 系统提示词组装：内联人设 / 人设文件 + 协议相关的 QQ 聊天行为规则。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chatBehaviorRules } from './qq-chat-rules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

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
