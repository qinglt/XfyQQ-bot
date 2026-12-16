// 通用小工具（无业务状态，便于跨模块复用与单测）。

/** 把输入钳制为 [min, max] 内的整数；非数字时用 fallback（无 fallback 则用 min）。 */
export function clampInt(value, min, max, fallback = null) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback !== null ? fallback : min;
  return Math.min(Math.max(n, min), max);
}
