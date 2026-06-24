/* ============================================================
 *  云途 · 对话状态管理
 *  管理多轮对话的上下文，逐步构建完整旅行参数
 * ============================================================ */

import { DESTINATIONS } from '../constants.js';

/**
 * 对话阶段枚举
 */
export const Phase = {
  GREETING: 'GREETING',           // 用户刚开口
  EXPLORING: 'EXPLORING',         // 收集基础信息中
  FRAME_CONFIRMING: 'FRAME_CONFIRMING', // 方案框架已给，等待确认
  PLANNING: 'PLANNING',           // 详细规划中
  DETAILING: 'DETAILING',         // 展示分段行程
  MODIFY: 'MODIFY'                // 修改阶段
};

/**
 * 创建空白的旅行上下文
 */
export function createTravelContext() {
  return {
    sessionId: _genId(),
    phase: Phase.GREETING,

    // 逐步构建的旅行参数
    params: {
      destination: null,       // 目的地名称，如 '青岛-威海'
      destinationKey: null,   // 目的地 key，如 'qingdao-weihai'
      days: null,
      budget: null,           // 总预算（元）
      people: null,
      startCity: '上海',

      // 关系场景
      scene: null,            // '亲子' | '情侣' | '朋友' | '带老人' | '独自' | '商务'
      kidsAge: null,          // 孩子年龄（岁）
      elderly: false,         // 是否带老人

      // 偏好标签
      preferences: {
        ocean: false,         // 看海
        food: false,          // 美食
        culture: false,       // 人文
        mountain: false,       // 爬山
        photography: false,    // 拍照打卡
        relax: false,         // 休闲放松
        adventure: false,     // 冒险
      },

      // 出行方式
      transportMode: null,    // 'self_drive' | 'train' | 'plane' | 'bus' | 'mixed'
      groupTourOk: null,      // null=未问 | true=愿意 | false=不愿意

      // 体力偏好
      energyLevel: 'normal',  // 'relaxed' | 'normal' | 'active'
    },

    // 对话历史
    history: [],

    // 已确认的工具数据
    tools: {
      transport: null,        // toolTransport 结果
      accommodation: null,    // toolAccommodation 结果
      attractions: null,     // toolAttraction 结果
      dining: null,           // toolDining 结果
      groupTours: [],         // toolGroupTour 结果列表
    },

    // 当前规划结果
    plan: null,

    // 规划 trace（调试用）
    trace: [],
  };
}

/**
 * 生成唯一 ID
 */
function _genId() {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 7);
}

/**
 * 从 LLM 解析结果合并参数到上下文
 * @param {object} ctx - TravelContext
 * @param {object} extracted - LLM 提取的参数
 */
export function mergeParams(ctx, extracted) {
  if (!extracted) return;

  const p = ctx.params;

  // 基础参数
  if (extracted.destination) {
    p.destination = extracted.destination;
    // 尝试匹配目的地 key
    const matched = DESTINATIONS.find(d =>
      d.name.includes(extracted.destination) ||
      d.id.includes(extracted.destination)
    );
    if (matched) p.destinationKey = matched.id;
  }
  if (extracted.days != null) p.days = Number(extracted.days);
  if (extracted.budget != null) p.budget = Number(extracted.budget);
  if (extracted.people != null) p.people = Number(extracted.people);
  if (extracted.startCity) p.startCity = extracted.startCity;

  // 场景
  if (extracted.scene) p.scene = extracted.scene;
  if (extracted.hasKids === true || extracted.scene === '亲子') {
    p.scene = '亲子';
    p.preferences.relax = true;
  }
  if (extracted.couple === true || extracted.scene === '情侣') {
    p.scene = '情侣';
    p.preferences.photography = true;
  }
  if (extracted.elderly === true || extracted.scene === '带老人') {
    p.scene = '带老人';
    p.preferences.relax = true;
    p.energyLevel = 'relaxed';
    p.elderly = true;
  }
  if (extracted.kidsAge != null) p.kidsAge = Number(extracted.kidsAge);

  // 偏好
  if (extracted.preferences) {
    for (const [key, val] of Object.entries(extracted.preferences)) {
      if (key in p.preferences) p.preferences[key] = val;
    }
  }

  // 关键词自动推断偏好
  _inferPreferencesFromKeywords(extracted, p);

  // 出行方式
  if (extracted.transportMode) p.transportMode = extracted.transportMode;
  if (extracted.groupTourOk != null) p.groupTourOk = extracted.groupTourOk;

  // 体力
  if (extracted.energyLevel) p.energyLevel = extracted.energyLevel;
  if (extracted.relax === true) p.energyLevel = 'relaxed';
}

/**
 * 从关键词自动推断偏好
 */
function _inferPreferencesFromKeywords(extracted, params) {
  const text = [
    extracted.destination || '',
    extracted.scene || '',
    JSON.stringify(extracted.preferences || {})
  ].join(' ').toLowerCase();

  if (text.includes('海') || text.includes('沙滩') || text.includes('赶海')) {
    params.preferences.ocean = true;
  }
  if (text.includes('美食') || text.includes('小吃') || text.includes('海鲜')) {
    params.preferences.food = true;
  }
  if (text.includes('人文') || text.includes('博物馆') || text.includes('历史') || text.includes('老街')) {
    params.preferences.culture = true;
  }
  if (text.includes('山') || text.includes('徒步') || text.includes('爬山')) {
    params.preferences.mountain = true;
  }
  if (text.includes('拍照') || text.includes('打卡') || text.includes('网红')) {
    params.preferences.photography = true;
  }
  if (text.includes('轻松') || text.includes('度假') || text.includes('休闲')) {
    params.preferences.relax = true;
    params.energyLevel = 'relaxed';
  }
}

/**
 * 添加对话消息到历史
 */
export function addMessage(ctx, role, content, extracted) {
  ctx.history.push({
    role,          // 'user' | 'assistant'
    content,
    extracted: extracted || null,
    timestamp: Date.now(),
  });
}

/**
 * 获取缺失的必填项
 */
export function getMissingFields(ctx) {
  const p = ctx.params;
  const missing = [];

  if (!p.destination) missing.push('destination');
  if (!p.days) missing.push('days');
  if (!p.budget) missing.push('budget');
  if (!p.people) missing.push('people');

  return missing;
}

/**
 * 获取可选但重要的追问项（深度挖掘阶段）
 */
export function getOptionalFields(ctx) {
  const p = ctx.params;
  const optional = [];

  if (!p.transportMode) optional.push('transportMode');
  if (!p.scene) optional.push('scene');
  if (p.scene === '亲子' && p.kidsAge == null) optional.push('kidsAge');
  if (p.groupTourOk == null) optional.push('groupTourOk');

  // 检查偏好是否至少有一个
  const prefs = Object.values(p.preferences || {}).filter(v => v);
  if (prefs.length === 0) optional.push('preferences');

  return optional;
}

/**
 * 检查是否准备好进入方案框架阶段
 * 必填项满足 + 至少问了交通方式
 */
export function isReadyForFraming(ctx) {
  const p = ctx.params;
  const hasRequired = p.destination && p.days && p.budget && p.people;
  // 交通方式是重要项，建议询问后再给方案
  const hasTransport = p.transportMode != null;
  return !!hasRequired && hasTransport;
}

/**
 * 检查是否准备好开始详细规划
 */
export function isReadyForPlanning(ctx) {
  return isReadyForFraming(ctx);
}

/**
 * 添加规划 trace（调试用）
 */
export function addTrace(ctx, entry) {
  ctx.trace.push({
    ...entry,
    timestamp: Date.now(),
  });
}

/**
 * 获取参数摘要（用于展示）
 */
export function getParamsSummary(ctx) {
  const p = ctx.params;
  const lines = [];

  if (p.destination) lines.push(`${p.destination} ${p.days || '?'}天`);
  if (p.people) lines.push(`${p.people}人`);
  if (p.budget) lines.push(`预算¥${p.budget}`);
  if (p.scene) lines.push(p.scene);
  if (p.transportMode) lines.push(_transportLabel(p.transportMode));

  return lines.join(' · ');
}

function _transportLabel(mode) {
  const map = {
    self_drive: '自驾',
    train: '高铁',
    plane: '飞机',
    bus: '大巴',
    mixed: '混合',
  };
  return map[mode] || mode;
}

/**
 * 重置上下文
 */
export function resetContext(ctx) {
  const newCtx = createTravelContext();
  Object.assign(ctx, newCtx);
}

/**
 * 将上下文导出为可序列化的对象（用于 sessionStorage）
 */
export function exportContext(ctx) {
  return JSON.parse(JSON.stringify({
    sessionId: ctx.sessionId,
    phase: ctx.phase,
    params: ctx.params,
    history: ctx.history.map(h => ({
      role: h.role,
      content: h.content,
      timestamp: h.timestamp,
    })),
  }));
}

/**
 * 从 sessionStorage 恢复上下文
 */
export function importContext(data) {
  if (!data) return null;
  const ctx = createTravelContext();
  ctx.sessionId = data.sessionId || _genId();
  ctx.phase = data.phase || Phase.GREETING;
  Object.assign(ctx.params, data.params || {});
  ctx.history = (data.history || []).map(h => ({
    role: h.role,
    content: h.content,
    timestamp: h.timestamp,
  }));
  return ctx;
}
