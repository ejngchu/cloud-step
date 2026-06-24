/* ============================================================
 *  云途 · 全局状态管理
 *  单一数据源，通过 EventBus 通知 UI 模块更新
 * ============================================================ */

import { emit } from './event-bus.js';

const state = {
  itinerary: null,
  lastResult: null,
  view: 'overview',
  dayIndex: null,
  lastDestination: 'qingdao-weihai',
  isGenerating: false
};

export function getState() {
  return state;
}

export function getItinerary() {
  return state.itinerary;
}

export function setItinerary(itinerary) {
  state.itinerary = itinerary;
  emit('itinerary:updated', itinerary);
}

export function getLastResult() {
  return state.lastResult;
}

export function setLastResult(result) {
  state.lastResult = result;
}

export function getView() {
  return state.view;
}

export function setView(view) {
  state.view = view;
  emit('view:changed', view);
}

export function getDayIndex() {
  return state.dayIndex;
}

export function setDayIndex(index) {
  state.dayIndex = index;
}

export function isGenerating() {
  return state.isGenerating;
}

export function setGenerating(v) {
  state.isGenerating = v;
  emit('generating:changed', v);
}