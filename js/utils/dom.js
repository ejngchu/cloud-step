/* ============================================================
 *  云途 · 共享工具 — DOM 辅助函数
 *  消除 ui-overview.js 与 ui-day.js 中的重复代码
 * ============================================================ */

/**
 * 快捷创建元素
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [innerHTML]
 * @returns {HTMLElement}
 */
export function el(tag, className, innerHTML) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (innerHTML != null) e.innerHTML = innerHTML;
  return e;
}

/**
 * 行程项类型 → 中文标签
 * @param {string} type
 * @returns {string}
 */
export function typeLabel(type) {
  switch (type) {
    case 'restaurant': return '餐饮';
    case 'rest': return '休息';
    case 'localTransport': return '出行';
    case 'hotel': return '酒店';
    case 'transport': return '交通';
    case 'shopping': return '购物';
    default: return '景点';
  }
}

/**
 * 行程项类型 → CSS class 后缀
 * @param {string} type
 * @returns {string}
 */
export function typeDotClass(type) {
  switch (type) {
    case 'restaurant': return 'dot-food';
    case 'rest': return 'dot-rest';
    case 'localTransport': return 'dot-transport';
    case 'transport': return 'dot-transport';
    case 'hotel': return 'dot-hotel';
    case 'shopping': return 'dot-shopping';
    default: return 'dot-scenic';
  }
}

/**
 * 金额格式化 ¥1,234
 * @param {number} n
 * @returns {string}
 */
export function formatCNY(n) {
  if (n === null || n === undefined || isNaN(n)) return '¥0';
  const v = Math.round(Number(n));
  return '¥' + v.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}