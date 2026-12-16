// 出站文本统一策略：把模型文本整理成可发送文本，并拦截沉默标记/退场话/过程旁白。
//
// 所有出口（AI 自动转发、工具回复、burst、唤醒兜底、首答即时外发、底层发送）
// 共用同一套判断，避免某条路径绕过策略把 [SILENT] 或退场话发进群里。
import { mdToPlain, normalizeChatSpacing, splitForQQ } from './md-to-plain.js';
import { redactAll } from './sensitive.js';
import {
  isSilentMarker,
  stripSilentMarkers,
  isFarewellPhrase,
  isProcessNarration,
} from './social-v1.js';

/**
 * 完整出站闸门：格式化 → 剥离沉默标记 → 旁白/退场话拦截 → 脱敏 → 复检。
 * @returns {{ok: boolean, text?: string, blocked?: 'silent'|'farewell'|'narration'|'empty'}}
 */
export function guardOutboundText(text, { plain = false, knownTokens = null } = {}) {
  const raw = String(text ?? '');
  if (isSilentMarker(raw)) return { ok: false, blocked: 'silent' };
  const stripped = normalizeChatSpacing(stripSilentMarkers(plain ? raw : mdToPlain(raw)));
  if (!stripped) return { ok: false, blocked: 'silent' };
  if (isProcessNarration(stripped)) return { ok: false, blocked: 'narration' };
  if (isFarewellPhrase(stripped)) return { ok: false, blocked: 'farewell' };
  const safe = redactAll(stripped, knownTokens ?? undefined);
  if (!safe) return { ok: false, blocked: 'empty' };
  if (isProcessNarration(safe)) return { ok: false, blocked: 'narration' };
  if (isFarewellPhrase(safe)) return { ok: false, blocked: 'farewell' };
  return { ok: true, text: safe };
}

/** 底层发送前的最后一道硬闸：沉默标记 / 退场话一律不发。 */
export function blockedRawOutbound(text) {
  if (isSilentMarker(text)) return 'silent';
  if (isFarewellPhrase(String(text ?? '').trim())) return 'farewell';
  return null;
}

/**
 * 把文本切成适合 QQ 的分条数组，并逐条过出站闸门（丢弃被拦截的条目）。
 * @returns {Array<string>}
 */
export function splitOutboundSegments(text, { maxChars = 4000, knownTokens = null } = {}) {
  const result = [];
  for (const seg of splitForQQ(String(text ?? ''), maxChars)) {
    if (!seg || isFarewellPhrase(seg)) continue;
    const guard = guardOutboundText(seg, { plain: true, knownTokens });
    if (guard.ok) result.push(guard.text);
  }
  return result;
}
