/* ============================================================
 *  云途 · Explorer Agent（方案探索）
 *  当基础信息足够，生成方案框架 + 调用工具获取真实数据
 * ============================================================ */

import * as tools from './tools.js';
import * as Prompts from './prompts.js';
import { addMessage, addTrace, Phase } from './context.js';

/**
 * 生成方案框架
 *
 * @param {object} ctx - TravelContext
 * @returns {Promise<{
 *   reply: string,
 *   frame: object,
 *   tools: object
 * }>}
 */
export async function exploreFraming(ctx) {
  try {
    const p = ctx.params;

    // 1. 调用工具获取真实数据（并行）
    const [transportData, accommodationData, groupTourData] = await Promise.all([
      tools.toolTransport(p.startCity, p.destinationKey || p.destination, p.transportMode || 'mixed', p.people || 2),
      tools.toolAccommodation(p.destinationKey || p.destination, _calcBudgetPerNight(p), p.preferences),
      tools.toolGroupTour(p.destinationKey || p.destination, p.days || 3, null),
    ]);

    // 2. 保存工具结果
    ctx.tools.transport = transportData;
    ctx.tools.accommodation = accommodationData;
    ctx.tools.groupTours = groupTourData;

    // 3. 构建方案框架
    const frame = _buildFrame(ctx, transportData, accommodationData, groupTourData);

    // 4. 生成 AI 回复
    const reply = _buildFramingReply(ctx, frame);

    // 5. 记录 trace
    addTrace(ctx, {
      step: ctx.trace.length + 1,
      action: 'explore_frame',
      tools: {
        transport: transportData.success,
        accommodation: accommodationData.success,
        groupTours: groupTourData.success,
      },
      frame
    });

    // 6. 保存 AI 回复
    addMessage(ctx, 'assistant', reply);

    // 7. 切换阶段
    ctx.phase = Phase.FRAME_CONFIRMING;

    return { reply, frame, tools: ctx.tools };
  } catch (err) {
    console.error('[exploreFraming] 工具调用失败:', err);
    return {
      success: false,
      error: err?.message || String(err),
      reply: '抱歉，方案生成过程中遇到问题，请稍后重试或调整需求后再试。',
      frame: null,
      tools: ctx?.tools || {},
    };
  }
}

// ============================================================
// 框架构建
// ============================================================

function _buildFrame(ctx, transportData, accommodationData, groupTourData) {
  const p = ctx.params;
  const days = p.days || 3;

  // 计算天数分配
  const dayDistribution = _calcDayDistribution(p.destination, days);

  // 推荐交通
  const recTransport = transportData.data?.recommendedOption || transportData.data?.options?.[0];

  // 推荐住宿
  const recHotels = (accommodationData.data?.hotels || []).slice(0, 3);

  // 推荐跟团游
  const recTours = (groupTourData.data?.tours || []).filter(t =>
    t.days === 1 || (p.days >= 2 && t.days === 2)
  ).slice(0, 2);

  // 个性化推荐理由
  const personalization = _buildPersonalization(p);

  return {
    destination: p.destination,
    destinationKey: p.destinationKey,
    days,
    people: p.people,
    budget: p.budget,
    scene: p.scene,

    transportOptions: (transportData.data?.options || []).slice(0, 4),
    recommendedTransport: recTransport,
    transportConfidence: transportData.confidence,

    accommodationOptions: recHotels,
    accommodationConfidence: accommodationData.confidence,

    groupTourOptions: recTours,
    groupTourConfidence: groupTourData.confidence,

    dayDistribution,
    personalization,

    // 预算估算
    budgetEstimate: _estimateBudget(p, recTransport, recHotels, recTours),
  };
}

/**
 * 计算天数分配
 */
function _calcDayDistribution(destination, totalDays) {
  // 简单的默认分配逻辑
  if (!destination) return [{ city: '待定', days: totalDays }];

  const dest = String(destination).toLowerCase();

  if (dest.includes('-')) {
    // 多目的地：按关键词拆分
    const parts = destination.split(/[-&]/).filter(Boolean);
    if (parts.length >= 2) {
      const firstDays = Math.ceil(totalDays * 0.6);
      const secondDays = totalDays - firstDays;
      return [
        { city: parts[0].trim(), days: firstDays },
        { city: parts[1].trim(), days: secondDays },
      ];
    }
  }

  // 单目的地
  return [{ city: destination, days: totalDays }];
}

/**
 * 计算每晚住宿预算
 */
function _calcBudgetPerNight(params) {
  if (!params.budget || !params.days || !params.people) return 400;
  // 预算分配：交通约30%，住宿约40%，餐饮景点约30%
  const hotelBudget = params.budget * 0.4;
  return Math.round(hotelBudget / params.days);
}

/**
 * 构建个性化推荐理由
 */
function _buildPersonalization(params) {
  const reasons = [];

  if (params.scene === '亲子') {
    reasons.push({ icon: '👶', text: '亲子优先：已为您筛选室内景点，行程安排轻松不赶路' });
  }
  if (params.scene === '情侣') {
    reasons.push({ icon: '💕', text: '浪漫优先：推荐沿海观日落景点，安排特色餐厅' });
  }
  if (params.scene === '带老人') {
    reasons.push({ icon: '👴', text: '舒适优先：行程安排宽松，避免长时间步行' });
  }
  if (params.energyLevel === 'relaxed') {
    reasons.push({ icon: '🧘', text: '轻松游：每天景点不超过2个，留出充足休息时间' });
  }
  if (params.preferences?.ocean) {
    reasons.push({ icon: '🌊', text: '看海之旅：安排海滨景点+沙滩活动' });
  }
  if (params.preferences?.food) {
    reasons.push({ icon: '🦐', text: '美食之旅：每站安排当地特色餐饮' });
  }
  if (params.groupTourOk === true) {
    reasons.push({ icon: '🚐', text: '跟团推荐：当地1-2日游小团，含门票+车费，省心省力' });
  }

  // 如果没有个性化理由，添加通用的
  if (!reasons.length) {
    reasons.push({ icon: '✨', text: '经典路线：精选高评分景点，合理安排时间' });
  }

  return reasons;
}

/**
 * 估算总预算
 */
function _estimateBudget(params, transport, hotels, tours) {
  const people = params.people || 2;
  const days = params.days || 3;

  const transportCost = transport
    ? (transport.totalCost || (transport.pricePerPerson || 0) * people * 2)
    : 0;

  const hotelCost = hotels.length > 0
    ? (hotels[0].pricePerNight || 400) * (days - 1)
    : 400 * (days - 1);

  const foodCost = 100 * people * days; // 人均100/餐
  const attractionCost = 150 * people * days; // 人均150/天门票

  const total = transportCost + hotelCost + foodCost + attractionCost;

  return {
    transportCost: Math.round(transportCost),
    hotelCost: Math.round(hotelCost),
    foodCost: Math.round(foodCost),
    attractionCost: Math.round(attractionCost),
    total: Math.round(total),
    perPerson: Math.round(total / people),
    withinBudget: params.budget ? total <= params.budget * 1.1 : true,
  };
}

// ============================================================
// 回复生成
// ============================================================

function _buildFramingReply(ctx, frame) {
  const p = ctx.params;

  let reply = '';

  // 个性化开场
  if (frame.personalization.length > 0) {
    reply += frame.personalization.map(r => `${r.icon} ${r.text}`).join('\n') + '\n\n';
  }

  // 交通方案
  if (frame.transportOptions.length > 0) {
    reply += '**🚄 交通方案**\n';
    for (const t of frame.transportOptions.slice(0, 3)) {
      const src = t.confidence === 'high' ? '' : ` ${t.note || ''}`;
      if (t.mode === 'high_speed_rail') {
        reply += `- 高铁 ${t.trainNo || ''} ¥${t.pricePerPerson}/人×${p.people}=${t.totalCost}元（往返），约${t.durationHours}h\n`;
      } else if (t.mode === 'self_drive') {
        reply += `- 自驾 ${t.distanceKm}km，高速费约¥${t.tollFee}+油费¥${t.fuelCost}，约${t.durationHours}h\n`;
      } else if (t.mode === 'plane') {
        reply += `- 飞机 ${t.flightNo} ¥${t.pricePerPerson}/人×${p.people}=约${t.totalCost}元（往返）\n`;
      }
    }
    reply += '\n';
  }

  // 住宿
  if (frame.accommodationOptions.length > 0) {
    reply += '**🏨 住宿建议**\n';
    for (const h of frame.accommodationOptions.slice(0, 2)) {
      reply += `- ${h.name} ¥${h.pricePerNight}/晚`;
      if (h.tags?.length) reply += `（${h.tags.slice(0, 2).join('、')}）`;
      reply += '\n';
    }
    reply += '\n';
  }

  // 跟团游
  if (frame.groupTourOptions.length > 0 && p.groupTourOk !== false) {
    reply += '**🚐 当地跟团游（推荐）**\n';
    for (const t of frame.groupTourOptions) {
      reply += `- ${t.name} ¥${t.pricePerPerson}/人`;
      if (t.includes?.length) reply += `\n  含：${t.includes.join('、')}`;
      if (t.tags?.length) reply += ` [${t.tags.join('/')}]`;
      reply += '\n';
    }
    reply += '\n';
  }

  // 天数分配
  if (frame.dayDistribution.length > 0) {
    reply += '**🗓️ 天数分配**\n';
    for (const d of frame.dayDistribution) {
      reply += `- ${d.city}：${d.days}天\n`;
    }
    reply += '\n';
  }

  // 预算估算
  if (frame.budgetEstimate) {
    const est = frame.budgetEstimate;
    reply += `**💰 预算估算**（约）\n`;
    reply += `- 交通：¥${est.transportCost}（往返）\n`;
    reply += `- 住宿：¥${est.hotelCost}\n`;
    reply += `- 餐饮+门票：¥${est.foodCost + est.attractionCost}\n`;
    reply += `- **合计：¥${est.total}**（人均¥${est.perPerson}）\n`;
    if (p.budget && !est.withinBudget) {
      reply += `⚠️ 估算略超预算，建议调整交通或住宿方案\n`;
    }
    reply += '\n';
  }

  // 确认按钮
  reply += '[开始详细规划] [调整一下]';

  return reply;
}
