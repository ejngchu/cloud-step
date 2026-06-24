/* ============================================================
 *  云途 · 轻量事件总线
 *  用于模块间解耦通信，替代直接的 global.XXX 调用
 *
 *  用法:
 *    import { on, emit, off } from './event-bus.js';
 *    on('itinerary:updated', (data) => { ... });
 *    emit('itinerary:updated', itinerary);
 * ============================================================ */

const _listeners = {};

/**
 * 订阅事件
 * @param {string} event
 * @param {Function} fn
 */
export function on(event, fn) {
  if (!_listeners[event]) _listeners[event] = [];
  _listeners[event].push(fn);
}

/**
 * 取消订阅
 * @param {string} event
 * @param {Function} fn
 */
export function off(event, fn) {
  if (!_listeners[event]) return;
  _listeners[event] = _listeners[event].filter(f => f !== fn);
}

/**
 * 触发事件
 * @param {string} event
 * @param {*} data
 */
export function emit(event, data) {
  if (!_listeners[event]) return;
  for (const fn of _listeners[event]) {
    try { fn(data); } catch (e) { console.error('[EventBus]', event, e); }
  }
}