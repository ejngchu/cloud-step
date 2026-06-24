/* ============================================================
 *  云途 · 共享工具 — 深拷贝
 *  使用 structuredClone 替代 JSON.parse(JSON.stringify())
 *  structuredClone 在现代浏览器中均已支持（Chrome 98+）
 * ============================================================ */

/**
 * 深拷贝对象，保留 Date、undefined 等 JSON 无法序列化的类型
 * @template T
 * @param {T} obj
 * @returns {T}
 */
export function deepClone(obj) {
  if (obj == null) return obj;
  return structuredClone(obj);
}