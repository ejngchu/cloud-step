/* ============================================================
 *  云途 · Intent Agent（需求分析 + 深度挖掘）
 *  分析用户消息，提取旅行参数，决定下一步行动
 * ============================================================ */

import * as Prompts from './prompts.js';
import { _callAPI } from './llm-client.js';
import { mergeParams, getMissingFields, getOptionalFields, isReadyForFraming, addMessage, Phase } from './context.js';
import { Logger } from './logger.js';

/**
 * 对话动作枚举
 */
export const IntentAction = {
  EXPLORE_NOW: 'EXPLORE_NOW',     // 提取参数 + 追问
  ASK_DEEP: 'ASK_DEEP',           // 继续深度挖掘
  GIVE_FRAME: 'GIVE_FRAME',      // 给出方案框架
  PLAN_NOW: 'PLAN_NOW',          // 开始详细规划
  CHAT: 'CHAT',                  // 普通聊天（不涉及规划）
};

/**
 * 分析用户消息，决定下一步行动
 *
 * @param {string} userMessage - 用户输入
 * @param {object} ctx - TravelContext
 * @returns {Promise<{
 *   reply: string,
 *   action: string,
 *   extracted: object,
 *   deepQuestions: string[],
 *   options: object
 * }>}
 */
export async function analyzeIntent(userMessage, ctx) {
  // 1. 保存用户消息
  addMessage(ctx, 'user', userMessage);

  // 2. 构造 LLM prompt
  const systemPrompt = Prompts.intentSystemPrompt();
  const userPrompt = Prompts.intentUserPrompt(userMessage, ctx);

  // 3. 调用 LLM
  let llmResult;
  try {
    llmResult = await _callAPI([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ], { maxTokens: 16000, temperature: 0.3, response_format: { type: 'json_object' } });
  } catch (e) {
    // LLM 调用失败，降级为规则匹配
    return _fallbackAnalyze(userMessage, ctx);
  }

  // 4. 解析 LLM 输出
  let parsed;
  try {
    parsed = _extractJson(llmResult);
  } catch (e) {
    Logger.warn('intent-agent', 'JSON 解析失败，降级为规则匹配:', e.message);
    return _fallbackAnalyze(userMessage, ctx);
  }

  // 5. 合并提取的参数到上下文
  if (parsed.extracted) {
    mergeParams(ctx, parsed.extracted);
  }

  // 6. 保存 AI 回复
  addMessage(ctx, 'assistant', parsed.reply || '', parsed.extracted);

  // 7. 确定下一步动作
  let action = parsed.action || IntentAction.EXPLORE_NOW;

  // 特殊场景处理
  if (ctx.params.scene === '亲子') {
    // 亲子场景自动推荐室内景点 + 轻松行程
    ctx.params.preferences.relax = true;
    ctx.params.energyLevel = 'relaxed';
  }
  if (ctx.params.scene === '带老人') {
    ctx.params.preferences.relax = true;
    ctx.params.energyLevel = 'relaxed';
    ctx.params.elderly = true;
  }

  // 判断是否准备好给框架
  if (isReadyForFraming(ctx) && (action === IntentAction.EXPLORE_NOW || action === IntentAction.ASK_DEEP)) {
    // 如果基础信息足够，改为询问是否给方案
    action = IntentAction.GIVE_FRAME;
    parsed.reply = (parsed.reply || '') + '\n\n' + _buildFramingOffer(ctx);
  }

  return {
    reply: parsed.reply || '好的，我明白了～',
    action,
    extracted: parsed.extracted || {},
    deepQuestions: parsed.deepQuestions || [],
    options: parsed.options || null,
    confidence: parsed.confidence || 0.5,
  };
}

// ============================================================
// LLM 输出解析
// ============================================================

function _extractJson(text) {
  const t = String(text || '').trim();

  // 去掉 markdown 代码块
  let content = t;
  const fenceMatch = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) content = fenceMatch[1].trim();

  // 找 JSON 对象
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const jsonStr = content.substring(start, end + 1);
    try {
      return JSON.parse(jsonStr);
    } catch (e) {
      // 尝试修复常见格式问题
      const fixed = jsonStr
        .replace(/,\s*}/g, '}')           // 去掉尾随逗号
        .replace(/,\s*]/g, ']')
        .replace(/(['"])?(\w+)\1\s*:/g, '"$2":'); // 修复无引号 key
      try {
        return JSON.parse(fixed);
      } catch (e2) {
        throw new Error('JSON 解析失败: ' + e2.message);
      }
    }
  }

  throw new Error('未找到 JSON 对象');
}

// ============================================================
// 规则降级（LLM 不可用时）
// ============================================================

function _fallbackAnalyze(userMessage, ctx) {
  const text = userMessage.toLowerCase();
  const extracted = {};

  // 目的地
  const destPatterns = [
    '青岛', '威海', '厦门', '三亚', '成都', '丽江', '大理', '西安',
    '北京', '上海', '杭州', '苏州', '南京', '重庆', '桂林', '广州'
  ];
  for (const d of destPatterns) {
    if (text.includes(d)) {
      extracted.destination = d;
      break;
    }
  }

  // 天数
  const dayMatch = text.match(/(\d+)\s*天/);
  if (dayMatch) extracted.days = parseInt(dayMatch[1]);

  // 人数
  const peopleMatch = text.match(/(\d+)\s*[个人名家]/);
  if (peopleMatch) extracted.people = parseInt(peopleMatch[1]);
  if (text.includes('两人') || text.includes('两个人')) extracted.people = 2;
  if (text.includes('三人') || text.includes('三个人')) extracted.people = 3;
  if (text.includes('一家') || text.includes('一家人')) extracted.people = 3;

  // 预算
  const budgetMatch = text.match(/([\d,]+)\s*元/) || text.match(/预算\s*[为是]?\s*([\d,]+)/);
  if (budgetMatch) extracted.budget = parseInt(budgetMatch[1].replace(/,/g, ''));
  if (text.includes('穷游')) extracted.budget = 2000;
  if (text.includes('奢侈') || text.includes('豪华')) extracted.budget = 10000;

  // 场景
  if (text.includes('亲子') || text.includes('带孩子') || text.includes('带娃')) extracted.scene = '亲子';
  if (text.includes('情侣') || text.includes('夫妻') || text.includes('蜜月')) extracted.scene = '情侣';
  if (text.includes('带老人') || text.includes('带爸妈') || text.includes('老人')) extracted.scene = '带老人';

  // 偏好关键词
  if (text.includes('看海') || text.includes('海边') || text.includes('沙滩') || text.includes('赶海')) {
    extracted.preferences = { ...extracted.preferences, ocean: true };
  }
  if (text.includes('美食') || text.includes('小吃') || text.includes('海鲜')) {
    extracted.preferences = { ...extracted.preferences, food: true };
  }

  // 出行方式
  if (text.includes('自驾')) extracted.transportMode = 'self_drive';
  if (text.includes('高铁') || text.includes('火车')) extracted.transportMode = 'train';
  if (text.includes('飞机') || text.includes('飞')) extracted.transportMode = 'plane';

  // 合并到上下文
  mergeParams(ctx, extracted);

  // 生成回复
  const missing = getMissingFields(ctx);
  let reply;
  if (missing.length === 0) {
    reply = _buildFramingOffer(ctx);
    return { reply, action: IntentAction.GIVE_FRAME, extracted, deepQuestions: [], confidence: 0.7 };
  }

  reply = _buildAskReply(ctx, missing);
  return { reply, action: IntentAction.EXPLORE_NOW, extracted, deepQuestions: missing, confidence: 0.5 };
}

// ============================================================
// 回复生成
// ============================================================

/**
 * 生成追问回复
 */
function _buildAskReply(ctx, missing) {
  const p = ctx.params;
  const greeting = _getGreeting(p);
  const confirm = _buildConfirmText(p);
  const asks = [];

  // 必填项追问
  for (const field of missing) {
    if (field === 'days') asks.push('大概**玩几天**？');
    if (field === 'people') asks.push('**几个人**一起去？');
    if (field === 'budget') asks.push('**预算大概多少**？');
    if (field === 'destination') asks.push('想去**哪个目的地**？');
  }

  // 如果必填项已满足，追问可选项（交通方式等）
  if (missing.length === 0) {
    const optional = getOptionalFields(ctx);
    for (const field of optional.slice(0, 2)) {
      if (field === 'transportMode') asks.push('**大交通**想坐飞机✈️、高铁🚄还是自驾🚗？');
      if (field === 'scene') asks.push('是**情侣出游**、**带孩子**还是**带老人**？');
      if (field === 'kidsAge') asks.push('孩子**几岁**了？（方便安排适龄活动）');
      if (field === 'groupTourOk') asks.push('介意**跟当地小团**吗？（省心含门票车费）');
      if (field === 'preferences') asks.push('偏好**看海🌊**、**美食🦐**、**人文🏛️**还是**休闲🧘**？');
    }
  }

  const askText = asks.length > 0
    ? '\n\n' + asks.slice(0, 2).join('，') + ''
    : '';

  return `${greeting}${confirm ? ' ' + confirm : ''}，方便告诉我：${askText}`;
}

/**
 * 生成方案框架询问
 */
function _buildFramingOffer(ctx) {
  const p = ctx.params;
  const summary = `${p.destination || '目的地'} ${p.days || '?'}天 ${p.people || '?'}人`;

  let offer = `信息收集得差不多了！\n\n`;
  offer += `**📋 您的旅行需求**\n`;
  offer += `- 目的地：${p.destination || '待定'}\n`;
  offer += `- 天数：${p.days || '?'}天\n`;
  offer += `- 人数：${p.people || '?'}人\n`;
  if (p.budget) offer += `- 预算：¥${p.budget}\n`;
  if (p.scene) offer += `- 类型：${p.scene}\n`;
  if (p.transportMode) offer += `- 方式：${_transportLabel(p.transportMode)}\n`;

  offer += `\n是否按这个方向开始**详细规划**？`;

  return offer;
}

/**
 * 获取开场问候语
 */
function _getGreeting(params) {
  const dest = params.destination;
  const scene = params.scene;

  if (scene === '亲子') return '带孩子出行是个很棒的选择！';
  if (scene === '情侣') return '浪漫之旅听起来很棒！';
  if (scene === '带老人') return '带长辈出行，行程安排上我会格外注意舒适度！';
  if (dest) return `好的，${dest}是个很棒的选择！`;

  return '好的，我来帮您规划！';
}

/**
 * 构建已确认信息文本
 */
function _buildConfirmText(params) {
  const parts = [];
  if (params.destination) parts.push(`目的地：${params.destination}`);
  if (params.days) parts.push(`${params.days}天`);
  if (params.people) parts.push(`${params.people}人`);
  if (params.budget) parts.push(`预算¥${params.budget}`);
  return parts.length > 0 ? `[已确认：${parts.join(' · ')}]` : '';
}

function _transportLabel(mode) {
  const map = {
    self_drive: '自驾',
    train: '高铁/火车',
    plane: '飞机',
    bus: '大巴',
    mixed: '混合出行',
  };
  return map[mode] || mode;
}
