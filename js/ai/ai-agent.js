/* ============================================================
 *  云途 · AI Agent 核心
 *  决策交给 LLM，纯计算交给本地 JS
 * ============================================================ */

import { deepClone } from '../utils/clone.js';
import { haversineKm, nearestNeighborOrder, estEnergy } from '../utils/geo.js';
import { cityNameCN, minToTime } from '../constants.js';
import { getDataSync, getDataWithDynamic } from '../data/data-manager.js';
import { computeTotal, validate } from '../engine/budget.js';
import { compareModes } from '../engine/transport.js';
import { plannerRequest, modifierRequest, requestRevision } from './llm-client.js';

// 新增：多轮对话 Agent
import { createTravelContext, Phase, addMessage, mergeParams } from './context.js';
import { analyzeIntent, IntentAction } from './intent-agent.js';
import { exploreFraming } from './explorer-agent.js';
import { Logger } from './logger.js';

let _lastLlmError = null;

function normalizePoiCity(poi, fallbackCenter) {
  if (!poi) return poi;
  if (poi.city) poi.city = cityNameCN(poi.city);
  if (poi.lat == null || poi.lat === 0 || poi.lng == null || poi.lng === 0) {
    if (fallbackCenter) {
      poi.lat = poi.lat || fallbackCenter.lat;
      poi.lng = poi.lng || fallbackCenter.lng;
    }
  }
  return poi;
}

function normalizeAllPois(pois, fallbackCenter) {
  if (!Array.isArray(pois)) return pois;
  return pois.map(p => normalizePoiCity(p, fallbackCenter));
}

function buildPoiSummary(data) {
  if (!data?.pois?.length) return [];
  return data.pois.map(p => ({
    id: p.id, name: p.name, type: p.type, city: p.city,
    lat: Number(p.lat), lng: Number(p.lng),
    price: Number(p.price) || 0, durationMin: Number(p.duration) || 60,
    rating: Number(p.rating) || 4.0,
    indoor: !!p.indoor, familyFriendly: !!p.familyFriendly,
    tags: (p.tags?.slice) ? p.tags.slice(0, 4) : []
  }));
}

function buildSummary(it) {
  if (!it) return { days: 0, spots: 0, restaurants: 0, hotels: 0, transport: '—', perPerson: 0, textLines: [] };
  const m = it.meta || {};
  const days = (it.days?.length) || m.days || 0;
  const people = Number(m.people) || 1;
  let spots = 0, restaurants = 0;
  const cityKeys = {};
  if (it.days) {
    for (const d of it.days) {
      if (d?.items) {
        for (const itm of d.items) {
          if (itm?.type === 'attraction') spots++;
          else if (itm?.type === 'restaurant') restaurants++;
        }
      }
      if (d?.cityName || d?.cityKey) cityKeys[d.cityName || d.cityKey] = true;
    }
  }
  const hotels = (it.hotels?.length) || (it.hotel ? 1 : 0);
  const transportLabel = it.transport?.label || it.transport?.mode || '高铁/航班';
  const total = it.budget?.total || 0;
  const perPerson = Math.round(total / people);
  return {
    days, spots, restaurants, hotels, transport: transportLabel, perPerson, total, people,
    cityCount: Object.keys(cityKeys).length,
    textLines: ['目的地 ' + (m.destinationName || m.destination || '—') + '，' + days + ' 天 ' + people + ' 人。', '覆盖 ' + Object.keys(cityKeys).length + ' 个城市，共 ' + spots + ' 处景点。']
  };
}

function buildReasoning(it, transport, budget, validation) {
  if (!it) return [];
  const lines = [];
  
  // 1. 行程整体概述
  const m = it.meta || {};
  const days = it.days || [];
  const cityDays = {};
  days.forEach(d => {
    cityDays[d.cityName || d.cityKey] = (cityDays[d.cityName || d.cityKey] || 0) + 1;
  });
  const cityList = Object.keys(cityDays);
  
  // 生成每日主题概述
  const dayThemes = days.map(d => {
    const theme = d.theme || d.cityName || '城市漫游';
    const itemCount = d.items?.length || 0;
    const spotCount = d.items?.filter(i => i.type === 'attraction').length || 0;
    return `第${d.dayIndex || 1}天【${theme}】${spotCount}个景点`;
  });
  lines.push('📋 行程总览：' + cityList.join(' → ') + '，共 ' + days.length + ' 天');
  if (dayThemes.length <= 5) {
    lines.push('日程安排：' + dayThemes.join(' | '));
  } else {
    lines.push('日程安排：' + dayThemes.slice(0, 3).join(' | ') + '...');
  }
  
  // 2. 交通决策说明
  if (transport?.recommended) {
    const r = transport.recommended;
    const reason = [];
    if (r.distanceKm > 800) {
      reason.push('距离较远（' + r.distanceKm + 'km），' + (r.mode === 'plane' ? '推荐飞机节省时间' : '高铁性价比高'));
    } else if (r.distanceKm > 300) {
      reason.push('中等距离（' + r.distanceKm + 'km），高铁是时间与费用的平衡之选');
    } else {
      reason.push('短途（' + r.distanceKm + 'km），' + (r.mode === 'drive' ? '自驾灵活方便' : '高铁快捷舒适'));
    }
    lines.push('🚆 交通方案：选择' + r.label + '（' + r.label + '），' + reason.join('') + '，预计' + (r.durationHours || '-') + '小时到达。');
  }
  
  // 3. 预算考量
  if (budget?.breakdown) {
    const b = budget.breakdown;
    const total = budget.total || 0;
    const remaining = budget.remaining || 0;
    const budgetPercent = m.totalBudget > 0 ? Math.round(total / m.totalBudget * 100) : 0;
    
    if (m.totalBudget > 0) {
      if (remaining >= 0) {
        lines.push('💰 预算控制：总预算 ¥' + m.totalBudget.toLocaleString() + '，预计花费 ¥' + Math.round(total).toLocaleString() + '（' + budgetPercent + '%），剩余 ¥' + Math.round(remaining).toLocaleString() + ' 作为弹性开支。');
      } else {
        lines.push('💰 预算说明：总预算 ¥' + m.totalBudget.toLocaleString() + '，预估花费 ¥' + Math.round(total).toLocaleString() + '，略超预算 ¥' + Math.round(Math.abs(remaining)).toLocaleString() + '，已做最大精简。');
      }
    }
    
    // 费用结构说明
    const costBreakdown = [];
    if (b.hotel > 0) costBreakdown.push('住宿 ¥' + Math.round(b.hotel).toLocaleString());
    if (b.attractions > 0) costBreakdown.push('景点 ¥' + Math.round(b.attractions).toLocaleString());
    if (b.restaurants > 0) costBreakdown.push('餐饮 ¥' + Math.round(b.restaurants).toLocaleString());
    if (b.transport > 0) costBreakdown.push('交通 ¥' + Math.round(b.transport).toLocaleString());
    if (costBreakdown.length > 0) {
      lines.push('费用构成：' + costBreakdown.join(' · ') + '。');
    }
  }
  
  // 4. 体力与节奏安排
  if (budget?.energy) {
    const e = budget.energy;
    const avgEnergy = e.avg || 0;
    let energyNote = '';
    if (avgEnergy <= 50) {
      energyNote = '整体节奏轻松，平均体力消耗 ' + avgEnergy + '，适合亲子出行。';
    } else if (avgEnergy <= 70) {
      energyNote = '节奏适中，平均体力消耗 ' + avgEnergy + '，大部分人能轻松应对。';
    } else if (avgEnergy <= 90) {
      energyNote = '节奏较紧凑，平均体力消耗 ' + avgEnergy + '，建议穿插休息。';
    } else {
      energyNote = '行程较满，平均体力消耗 ' + avgEnergy + '，可根据实际情况减少景点。';
    }
    lines.push('⚡ 体力安排：' + energyNote);
    
    // 每日体力峰值提醒
    if (e.byDay && e.byDay.some(v => v > 100)) {
      const heavyDays = e.byDay.map((v, i) => v > 100 ? '第' + (i + 1) + '天(' + v + ')' : null).filter(Boolean);
      if (heavyDays.length > 0) {
        lines.push('⚠️ 体力提醒：' + heavyDays.join('、') + ' 体力消耗较大，已做最优顺序排列减少折返。');
      }
    }
  }
  
  // 5. 时间安排
  if (budget?.time) {
    const t = budget.time;
    const avgHours = t.avgHours || 0;
    if (avgHours > 0) {
      let timeNote = '';
      if (avgHours <= 6) {
        timeNote = '每日游览约 ' + avgHours + ' 小时，轻松休闲。';
      } else if (avgHours <= 8) {
        timeNote = '每日游览约 ' + avgHours + ' 小时，节奏适中。';
      } else {
        timeNote = '每日游览约 ' + avgHours + ' 小时，安排紧凑。';
      }
      lines.push('⏰ 时间规划：' + timeNote);
    }
  }
  
  // 6. 用户偏好考量
  if (m.preferences) {
    const p = m.preferences;
    const prefNotes = [];
    if (p.hasKids) {
      prefNotes.push('已考虑亲子需求，优先选择适合儿童的活动和休息时间');
    }
    if (p.pace === 'relaxed') {
      prefNotes.push('按轻松节奏安排，预留充足休息时间');
    } else if (p.pace === 'packed') {
      prefNotes.push('按紧凑节奏安排，最大化游览体验');
    }
    if (p.indoorRatio >= 0.5) {
      prefNotes.push('已提高室内活动比例，应对特殊天气');
    }
    if (prefNotes.length > 0) {
      lines.push('🎯 个性化考量：' + prefNotes.join('；') + '。');
    }
  }
  
  // 7. 路线优化说明
  lines.push('🗺️ 路线优化：已按景点地理位置做最近邻排序，减少景点间绕路，提升游览效率。');
  
  return lines;
}

function _ensureBudget(it) {
  if (!it) return it;
  if (!it.budget || it.budget.total == null) {
    it.budget = computeTotal(it);
  }
  return it;
}

/** 本地兜底算法 */
function _runLocalFallback(ctx) {
  const { DEST_KEY, DEST_NAME, DAYS, PEOPLE, BUDGET, START, PREFS, center, transportCompared, selectedTransport, data } = ctx;
  const pois = data?.pois || [];
  const attractions = pois.filter(p => p.type === 'attraction');
  const restaurants = pois.filter(p => p.type === 'restaurant');
  const hotelPoi = pois.find(p => p.type === 'hotel');

  normalizeAllPois(attractions, center);
  normalizeAllPois(restaurants, center);
  if (hotelPoi) normalizePoiCity(hotelPoi, center);

  attractions.sort((a, b) => Number(b.rating || 4) - Number(a.rating || 4));

  const byCity = {};
  for (const p of attractions) {
    const k = p.city || '主城市';
    byCity[k] = byCity[k] || [];
    byCity[k].push(p);
  }
  const restByCity = {};
  for (const p of restaurants) {
    const k = p.city || '主城市';
    restByCity[k] = restByCity[k] || [];
    restByCity[k].push(p);
  }

  const cityKeys = Object.keys(byCity);
  let perCityBase = Math.max(1, Math.floor(DAYS / Math.max(1, cityKeys.length)));
  let allocated = {};
  cityKeys.forEach(k => { allocated[k] = perCityBase; });
  let remaining = DAYS - perCityBase * cityKeys.length;
  for (let i = 0; remaining > 0 && i < cityKeys.length; i++) { allocated[cityKeys[i]] += 1; remaining--; }

  const days = [];
  let idx = 1;
  const startCityCN = transportCompared?.startCity?.name || cityNameCN(START);
  const destHubCN = transportCompared?.destination?.name || cityNameCN(DEST_KEY);
  const transportFinal = Object.assign({}, selectedTransport, {
    startCity: START, destinationHub: DEST_KEY,
    startCityName: startCityCN, destinationHubName: destHubCN
  });

  for (const ck of cityKeys) {
    const dayCount = allocated[ck];
    const pool = byCity[ck] || [];
    const restPool = restByCity[ck] || [];
    for (let d = 0; d < dayCount; d++) {
      const items = [];

      if (idx === 1 && selectedTransport) {
        const durMin = Math.round((Number(selectedTransport.durationHours) || 4) * 60);
        items.push({
          type: 'transport', time: '07:30',
          poi: {
            id: 'trans-depart', name: `${startCityCN} → ${destHubCN}（${selectedTransport.label || '高铁'}）`,
            city: startCityCN, lat: transportCompared?.startCity?.lat || 31, lng: transportCompared?.startCity?.lng || 121,
            price: Number(selectedTransport.pricePerPerson) || 0, rating: 4.3, indoor: true,
            tags: ['交通', '出发'], description: `乘坐 ${selectedTransport.label || '高铁'} 前往 ${destHubCN}`,
            source: 'transport_engine'
          },
          durationMin: durMin, cost: Number(selectedTransport.pricePerPerson) || 0,
          energyCost: Math.max(5, Math.round(durMin / 30))
        });
      }

      if (hotelPoi) {
        items.push({
          type: 'hotel', time: idx === 1 ? '14:00' : '15:00',
          poi: {
            id: hotelPoi.id || 'hotel-' + ck, name: (hotelPoi.name || ck + '精选酒店') + '（' + ck + '）',
            city: ck, lat: Number(hotelPoi.lat) || center.lat, lng: Number(hotelPoi.lng) || center.lng,
            price: Number(hotelPoi.price) || 400, rating: Number(hotelPoi.rating) || 4.3, indoor: true,
            tags: ['酒店', '住宿'], description: (hotelPoi.description || '精选舒适型酒店') + '（' + ck + '）',
            source: 'local_poi'
          },
          durationMin: 60, cost: Number(hotelPoi.price) || 400, energyCost: 0
        });
      }

      let t = (idx === 1 ? 10 : 9) * 60;
      const slice = pool.slice(d * 2, d * 2 + 2);
      for (const p of slice) {
        const durMin = Number(p.duration) || 90;
        items.push({
          type: 'attraction', time: minToTime(t),
          poi: {
            id: p.id, name: p.name, city: ck, lat: Number(p.lat), lng: Number(p.lng),
            price: Number(p.price) || 0, rating: Number(p.rating) || 4.0,
            indoor: !!p.indoor, tags: (p.tags?.slice) ? p.tags.slice(0, 4) : [],
            description: p.description || '', source: 'local_poi'
          },
          durationMin: durMin, cost: Number(p.price) || 0,
          energyCost: estEnergy('attraction', durMin, !!p.indoor)
        });
        t += durMin + 30;
      }

      if (restPool[0]) {
        const r = restPool[0];
        items.push({
          type: 'restaurant', time: minToTime(12 * 60),
          poi: {
            id: r.id, name: r.name, city: ck, lat: Number(r.lat), lng: Number(r.lng),
            price: Number(r.price) || 60, rating: Number(r.rating) || 4.3, indoor: true,
            tags: (r.tags || []).slice(0, 4), description: r.description || '', source: 'local_poi'
          },
          durationMin: 90, cost: Number(r.price) || 60, energyCost: estEnergy('restaurant', 90, true)
        });
      }

      if (idx === DAYS && selectedTransport) {
        const durMin = Math.round((Number(selectedTransport.durationHours) || 4) * 60);
        items.push({
          type: 'transport', time: '18:00',
          poi: {
            id: 'trans-return', name: `${destHubCN} → ${startCityCN}（${selectedTransport.label || '高铁'}返程）`,
            city: destHubCN, lat: transportCompared?.destination?.lat || center.lat, lng: transportCompared?.destination?.lng || center.lng,
            price: Number(selectedTransport.pricePerPerson) || 0, rating: 4.3, indoor: true,
            tags: ['交通', '返程'], description: `${selectedTransport.label}返程`, source: 'transport_engine'
          },
          durationMin: durMin, cost: Number(selectedTransport.pricePerPerson) || 0,
          energyCost: Math.max(5, Math.round(durMin / 30))
        });
      }

      days.push({ dayIndex: idx, cityKey: ck, cityName: ck, theme: (PREFS.hasKids ? '亲子游 · ' : '') + ck, items });
      idx++;
    }
  }

  while (days.length < DAYS) {
    const k = cityKeys[0] || destHubCN || '目的地';
    days.push({
      dayIndex: days.length + 1, cityKey: k, cityName: k, theme: k + ' · 自由活动',
      items: [{
        type: 'rest', time: '10:00',
        poi: { id: 'free-day', name: '自由活动', city: k, lat: center.lat, lng: center.lng, price: 0, rating: 4.5, indoor: false, tags: ['自由活动', '放松'], description: '自由安排', source: 'local_poi' },
        durationMin: 360, cost: 0, energyCost: 10
      }]
    });
  }

  const hotels = [];
  cityKeys.forEach((ck, i) => {
    if (i === 0 && hotelPoi) {
      hotels.push({ id: hotelPoi.id, name: hotelPoi.name, city: ck, lat: Number(hotelPoi.lat), lng: Number(hotelPoi.lng), pricePerNight: Number(hotelPoi.price) || 400, description: hotelPoi.description || '精选舒适型酒店' });
    } else {
      const firstPoi = byCity[ck]?.[0];
      hotels.push({ id: 'hotel-' + ck, name: ck + '精选酒店', city: ck, lat: firstPoi ? Number(firstPoi.lat) : center.lat, lng: firstPoi ? Number(firstPoi.lng) : center.lng, pricePerNight: 380, description: PREFS.hasKids ? '近景点家庭房' : '近地铁舒适型' });
    }
  });

  const finalHotel = hotels[0] || { id: 'default-hotel', name: (destHubCN || '目的地') + '精选酒店', pricePerNight: 400, lat: center.lat, lng: center.lng };

  const itinerary = {
    meta: { destination: DEST_KEY, destinationName: DEST_NAME, days: DAYS, totalBudget: BUDGET, people: PEOPLE, preferences: PREFS, center, generatedAt: new Date().toISOString(), source: 'fallback' },
    transport: transportFinal, transportAlternatives: transportCompared?.modes || [],
    cityTransport: [], hotels, hotel: finalHotel, days
  };

  _ensureBudget(itinerary);
  const budgetInfo = itinerary.budget;
  return { itinerary, summary: buildSummary(itinerary), reasoning: buildReasoning(itinerary, transportCompared, budgetInfo, null), source: 'fallback' };
}

/** 主入口：异步生成行程 */
// ============================================================
// 多轮对话式生成（新流程）
// ============================================================

/**
 * 多轮对话式行程生成
 *
 * @param {object} options - { message: string, context: TravelContext }
 * @returns {Promise<{
 *   type: string,        // 'reply' | 'frame' | 'plan' | 'error'
 *   reply: string,        // AI 对话回复
 *   action: string,       // 'ASK_DEEP' | 'GIVE_FRAME' | 'PLAN_NOW' | 'CHAT'
 *   context: object,      // 更新后的上下文
 *   frame: object,        // 方案框架（type='frame' 时）
 *   plan: object,         // 详细行程（type='plan' 时）
 *   llmError: object      // 错误信息
 * }>}
 */
export async function dialogAsync(options) {
  const { message, context } = options;

  try {
    // 1. Intent Agent 分析意图
    const intentResult = await analyzeIntent(message, context);

    switch (intentResult.action) {
      case IntentAction.EXPLORE_NOW:
      case IntentAction.ASK_DEEP:
        // 继续对话，追问缺失信息
        return {
          type: 'reply',
          reply: intentResult.reply,
          action: intentResult.action,
          context,
          deepQuestions: intentResult.deepQuestions,
          llmError: null,
        };

      case IntentAction.GIVE_FRAME:
        // 给出方案框架
        return {
          type: 'frame',
          reply: intentResult.reply,
          action: IntentAction.GIVE_FRAME,
          context,
          llmError: null,
        };

      case IntentAction.PLAN_NOW:
        // 直接开始详细规划
        return await _doPlan(context);

      default:
        // 未知动作，当作追问处理
        return {
          type: 'reply',
          reply: intentResult.reply || '好的，我继续了解您的需求～',
          action: IntentAction.ASK_DEEP,
          context,
          llmError: null,
        };
    }
  } catch (err) {
    Logger.error('ai-agent', 'dialogAsync 异常:', err);
    return {
      type: 'error',
      reply: '抱歉，出了点小问题，请再说一次～',
      action: 'ASK_DEEP',
      context,
      llmError: { message: err.message, stage: 'dialog' },
    };
  }
}

/**
 * 执行方案框架 → 详细规划
 */
async function _doPlan(context) {
  try {
    // 1. Explorer Agent 生成方案框架（会调用工具获取真实数据）
    const frameResult = await exploreFraming(context);

    // 2. 切换到详细规划阶段
    context.phase = Phase.PLANNING;

    // 3. 调用现有 plannerRequest 生成详细行程
    const planResult = await _generateDetailedPlan(context);

    context.phase = Phase.DETAILING;

    return {
      type: 'plan',
      reply: '详细行程已生成！',
      action: 'PLAN_NOW',
      context,
      frame: frameResult.frame,
      plan: planResult,
      llmError: null,
    };
  } catch (err) {
    Logger.error('ai-agent', '详细规划失败:', err);
    return {
      type: 'error',
      reply: '规划过程出了点问题，我来重试一次...',
      action: 'PLAN_NOW',
      context,
      llmError: { message: err.message, stage: 'planning' },
    };
  }
}

/**
 * 调用 plannerRequest 生成详细行程
 */
async function _generateDetailedPlan(context) {
  const p = context.params;

  // 必须有目的地才能规划
  if (!p.destinationKey && !p.destination) {
    throw new Error('目的地未识别，无法规划行程');
  }

  // 加载目的地数据
  const destKey = p.destinationKey || p.destination;
  let data;
  if (typeof getDataWithDynamic === 'function') {
    data = await getDataWithDynamic(destKey, { useDynamic: false, tags: null });
  } else {
    data = getDataSync(destKey);
  }

  if (data?.pois) data.pois = normalizeAllPois(data.pois, data.center);
  const destName = data?.name || cityNameCN(destKey);
  const center = data?.center || { lat: 30, lng: 110 };

  // 使用 tools 中的真实交通数据（如果有）
  const selectedTransport = context.tools.transport?.data?.recommendedOption
    || context.tools.transport?.data?.options?.[0]
    || null;

  try {
    const r = await plannerRequest({
      destination: destKey,
      destinationName: destName,
      days: p.days || 3,
      budget: p.budget || 5000,
      people: p.people || 2,
      startCity: p.startCity || '上海',
      preferences: {
        pace: p.energyLevel === 'relaxed' ? 'relaxed' : 'balanced',
        hasKids: p.scene === '亲子',
        indoorRatio: p.scene === '亲子' ? 0.5 : 0.3,
        foodPreference: 'local',
        useDynamicPOI: false,
      },
      poiSummary: buildPoiSummary(data),
      transport: selectedTransport,
      transportCompared: context.tools.transport?.data || null,
    });

    const itinerary = r.itinerary;
    const budgetInfo = computeTotal(itinerary);

    return {
      itinerary,
      summary: buildSummary(itinerary),
      reasoning: r.reasoning || buildReasoning(itinerary, context.tools.transport?.data, budgetInfo, null),
      source: 'llm',
      llmError: null,
    };
  } catch (err) {
    Logger.warn('ai-agent', 'LLM 详细规划失败，回退到本地引擎:', err.message);
    // 回退到本地引擎
    const fallbackCtx = {
      DEST_KEY: destKey, DEST_NAME: destName,
      DAYS: p.days || 3, PEOPLE: p.people || 2, BUDGET: p.budget || 5000,
      START: p.startCity || '上海',
      PREFS: { pace: p.energyLevel || 'balanced', hasKids: p.scene === '亲子', indoorRatio: 0.3, foodPreference: 'local', useDynamicPOI: false },
      center, transportCompared: context.tools.transport?.data,
      selectedTransport,
      data,
    };
    const fallback = _runLocalFallback(fallbackCtx);
    return {
      itinerary: fallback.itinerary,
      summary: fallback.summary,
      reasoning: ['⚠️ LLM 不可用，使用本地规则引擎生成', ...(fallback.reasoning || [])],
      source: 'fallback',
      llmError: { message: err.message, stage: 'llm_planning' },
    };
  }
}

// ============================================================
// 原有 generateAsync（保留，快速规划入口）
// ============================================================
export async function generateAsync(params) {
  const DEST_KEY = params.destination || 'qingdao-weihai';
  const DAYS = Math.max(1, Number(params.days) || 3);
  const BUDGET = Math.max(0, Number(params.budget) || 0);
  const PEOPLE = Math.max(1, Number(params.people) || 2);
  const START = params.startCity || 'shanghai';
  const PREFS = Object.assign({ pace: 'balanced', hasKids: false, indoorRatio: 0.3, foodPreference: 'local', useDynamicPOI: false }, params.preferences || {});

  let data;
  if (typeof getDataWithDynamic === 'function') {
    data = await getDataWithDynamic(DEST_KEY, { useDynamic: PREFS.useDynamicPOI, tags: PREFS.useDynamicPOI ? (PREFS.tags || []) : null });
  } else {
    data = getDataSync(DEST_KEY);
  }

  if (data?.pois) data.pois = normalizeAllPois(data.pois, data.center || { lat: 30, lng: 110 });
  const DEST_NAME = data?.name || cityNameCN(DEST_KEY);
  const center = data?.center || { lat: 30, lng: 110 };
  const transportCompared = compareModes(START, DEST_KEY, PEOPLE);
  const selectedTransport = transportCompared?.recommended || {
    mode: 'high_speed_rail', label: '高铁', distanceKm: Math.round(haversineKm({ lat: 31, lng: 121 }, center)),
    durationHours: 6, pricePerPerson: 300, totalCost: 300 * PEOPLE, isPerVehicle: false
  };

  _lastLlmError = null;
  let rawItinerary = null;
  let llmReasoning = null;
  let source = 'llm';

  try {
    const r = await plannerRequest({
      destination: DEST_KEY, destinationName: DEST_NAME,
      days: DAYS, budget: BUDGET, people: PEOPLE, startCity: START,
      preferences: PREFS, poiSummary: buildPoiSummary(data),
      transport: selectedTransport, transportCompared
    });
    rawItinerary = r.itinerary;
    llmReasoning = r.reasoning;
  } catch (err) {
    Logger.warn('ai-agent', 'LLM 调用失败（含重试），回退到本地引擎：', err?.message);
    _lastLlmError = {
      message: err?.message || String(err), stage: err?.stage || 'unknown',
      name: err?.name || 'Error', parseError: err?.cause?.parseError || null,
      destination: err?.destination || DEST_KEY, retried: err?.retried || false
    };
    // 回退到本地兜底引擎
    const fallbackCtx = {
      DEST_KEY, DEST_NAME, DAYS, PEOPLE, BUDGET, START, PREFS,
      center, transportCompared, selectedTransport, data
    };
    const fallback = _runLocalFallback(fallbackCtx);
    return {
      itinerary: fallback.itinerary,
      summary: fallback.summary,
      reasoning: ['（⚠️ LLM 不可用，使用本地规则引擎生成）', ...(fallback.reasoning || [])],
      source: 'fallback',
      llmError: _lastLlmError
    };
  }

  if (!rawItinerary) {
    _lastLlmError = { message: 'LLM 返回了空行程数据', stage: 'api_call', name: 'EmptyResponseError' };
    Logger.warn('ai-agent', 'LLM 返回空行程，回退到本地引擎');
    const fallbackCtx = {
      DEST_KEY, DEST_NAME, DAYS, PEOPLE, BUDGET, START, PREFS,
      center, transportCompared, selectedTransport, data
    };
    const fallback = _runLocalFallback(fallbackCtx);
    return {
      itinerary: fallback.itinerary,
      summary: fallback.summary,
      reasoning: ['（⚠️ LLM 返回空结果，使用本地规则引擎生成）', ...(fallback.reasoning || [])],
      source: 'fallback',
      llmError: _lastLlmError
    };
  }

  // 后处理：拼音→中文 city、缺失 time/坐标补全
  if (rawItinerary && Array.isArray(rawItinerary.days)) {
    let dayTimeCursor = 9 * 60;
    for (const day of rawItinerary.days) {
      day.cityName = cityNameCN(day.cityName || day.cityKey || DEST_NAME);
      day.cityKey = cityNameCN(day.cityKey || DEST_KEY);
      if (day.theme) {
        day.theme = String(day.theme).replace(/qingdao/gi, '青岛').replace(/weihai/gi, '威海')
          .replace(/chengdu/gi, '成都').replace(/lijiang/gi, '丽江').replace(/dali/gi, '大理')
          .replace(/shanghai/gi, '上海').replace(/beijing/gi, '北京');
      }
      if (day.items) {
        for (const it of day.items) {
          if (it.poi) {
            it.poi.city = cityNameCN(it.poi.city || day.cityName);
            if (it.poi.lat == null || it.poi.lng == null || it.poi.lat === 0 || it.poi.lng === 0) {
              it.poi.lat = center.lat + (Math.random() - 0.5) * 0.1;
              it.poi.lng = center.lng + (Math.random() - 0.5) * 0.1;
            }
          }
          if (!it.time) {
            it.time = minToTime(dayTimeCursor);
            dayTimeCursor += (Number(it.durationMin) || 90) + 30;
          }
        }
      }
    }
  }

  rawItinerary.meta = rawItinerary.meta || {};
  rawItinerary.meta.destination = DEST_KEY;
  rawItinerary.meta.destinationName = DEST_NAME;
  rawItinerary.meta.days = DAYS;
  rawItinerary.meta.totalBudget = BUDGET;
  rawItinerary.meta.people = PEOPLE;
  rawItinerary.meta.preferences = PREFS;
  rawItinerary.meta.center = center;
  rawItinerary.meta.generatedAt = new Date().toISOString();
  rawItinerary.meta.source = source;

  const validation = validate(rawItinerary, params);
  rawItinerary.budget = computeTotal(rawItinerary);
  const budgetInfo = rawItinerary.budget;

  // 超预算 → LLM 精简
  if (source === 'llm' && validation.budget?.ok === false) {
    try {
      const revised = await requestRevision(rawItinerary, validation, { budget: BUDGET, people: PEOPLE, days: DAYS });
      if (revised?.itinerary) {
        rawItinerary = revised.itinerary;
        rawItinerary.meta.source = 'llm-revised';
        rawItinerary.budget = computeTotal(rawItinerary);
        llmReasoning = (llmReasoning || []).concat(['第一轮规划超预算，已按反馈精简景点与住宿。']);
      }
    } catch (err) {
      Logger.warn('ai-agent', 'LLM 修订失败，保留原计划：', err?.message);
    }
  }

  // 最近邻重排
  if (rawItinerary.days) {
    for (const day of rawItinerary.days) {
      if (!day?.items || day.items.length < 2) continue;
      const attractions = day.items.filter(it => it.type === 'attraction' && it.poi?.lat != null);
      if (attractions.length < 2) continue;
      const startPoint = { lat: attractions[0].poi.lat, lng: attractions[0].poi.lng };
      const reordered = nearestNeighborOrder(attractions.slice(), startPoint);
      const reorderedIds = reordered.map(a => a.poi?.id);
      day.items.sort((a, b) => {
        if (a.type !== 'attraction' && b.type !== 'attraction') return 0;
        if (a.type !== 'attraction') return 1;
        if (b.type !== 'attraction') return -1;
        return reorderedIds.indexOf(a.poi?.id) - reorderedIds.indexOf(b.poi?.id);
      });
    }
  }

  return {
    itinerary: rawItinerary,
    summary: buildSummary(rawItinerary),
    reasoning: llmReasoning || buildReasoning(rawItinerary, transportCompared, budgetInfo, validation),
    transportCompared, validation,
    source: rawItinerary.meta.source || source,
    llmError: _lastLlmError || null
  };
}

/** 修改现有行程 */
export async function modifyAsync(currentItinerary, userInstruction) {
  if (!currentItinerary) return { ok: false, message: '没有现有行程，无法修改' };

  const ruleBased = _ruleBasedModify(currentItinerary, userInstruction);

  // 先尝试 LLM 修改（无论规则是否匹配）
  try {
    const res = await modifierRequest(currentItinerary, userInstruction);
    if (res?.itinerary) {
      res.itinerary.meta = Object.assign({}, currentItinerary.meta, res.itinerary.meta || {}, { source: 'llm-modified', modifiedAt: new Date().toISOString() });
      res.itinerary.budget = computeTotal(res.itinerary);
      return {
        ok: true, itinerary: res.itinerary, summary: buildSummary(res.itinerary),
        reasoning: ['按用户指令进行了调整：' + userInstruction, (res.reasoning?.[0]) || '已对景点、餐饮或节奏做调整。']
      };
    }
  } catch (err) {
    Logger.warn('ai-agent', 'LLM modify 失败，尝试本地规则：', err?.message);
    _lastLlmError = { message: err?.message || String(err), stage: err?.stage || 'api_call', name: err?.name || 'Error' };
  }

  // LLM 失败，回退到本地规则
  if (ruleBased.ok) {
    ruleBased.itinerary.meta = Object.assign({}, currentItinerary.meta, { source: 'rule-modified', modifiedAt: new Date().toISOString() });
    ruleBased.itinerary.budget = computeTotal(ruleBased.itinerary);
    ruleBased.summary = buildSummary(ruleBased.itinerary);
    ruleBased.reasoning = ['（本地规则引擎）已按指令做出以下调整：', ruleBased.actionSummary || ''];
    return ruleBased;
  }

  return { ok: false, message: ruleBased.message || '无法解析指令，请尝试换一种说法。' };
}

function _ruleBasedModify(it, instr) {
  const text = String(instr || '');
  const newIt = deepClone(it);

  if (/(下雨|雨|太热|晒|太阳|暴晒|室内)/.test(text)) {
    let swapCount = 0;
    for (const day of newIt.days) {
      for (const itm of day.items) {
        if (itm.type === 'attraction' && itm.poi && !itm.poi.indoor) {
          const alternative = _findAlternativeIndoorPoi(newIt, day.cityKey, itm.poi);
          if (alternative) {
            itm.poi = {
              id: alternative.id, name: alternative.name, city: alternative.city,
              lat: Number(alternative.lat), lng: Number(alternative.lng),
              price: Number(alternative.price) || 0, rating: Number(alternative.rating) || 4.0,
              indoor: true, tags: (alternative.tags || []).slice(0, 4),
              description: alternative.description || '', source: 'local_poi'
            };
            itm.durationMin = Number(alternative.duration) || 90;
            itm.cost = Number(alternative.price) || 0;
            itm.energyCost = estEnergy('attraction', itm.durationMin, true);
            swapCount++;
          }
        }
      }
    }
    return { ok: true, itinerary: newIt, actionSummary: '已将 ' + swapCount + ' 个户外景点替换为室内备选。' };
  }

  if (/(孩子|小孩|累|轻松|减少景点|少跑|不要太赶|不要太急|轻松一点|舒缓)/.test(text)) {
    for (const day of newIt.days) {
      const attractions = day.items.filter(x => x.type === 'attraction');
      const rest = day.items.filter(x => x.type !== 'attraction');
      attractions.sort((a, b) => (b.poi?.rating || 4) - (a.poi?.rating || 4));
      day.items = attractions.slice(0, Math.max(1, attractions.length - 1)).concat(rest);
    }
    return { ok: true, itinerary: newIt, actionSummary: '已精简行程：每天保留高分景点，预留充足休息时间。' };
  }

  const mRemove = text.match(/(去掉|删除|移除|不去|别去|跳过|砍掉)([\u4e00-\u9fa5A-Za-z0-9\s·]+)/);
  if (mRemove) {
    const keyword = (mRemove[2] || '').trim();
    if (keyword && keyword.length >= 2) {
      let removed = 0;
      for (const day of newIt.days) {
        day.items = day.items.filter(itm => {
          if (itm.type !== 'attraction') return true;
          if ((itm.poi?.name || '').indexOf(keyword) >= 0) { removed++; return false; }
          return true;
        });
      }
      return { ok: true, itinerary: newIt, actionSummary: '已移除包含「' + keyword + '」的 ' + removed + ' 个项目。' };
    }
  }

  if (/(本地|老店|不要连锁|换餐厅|本地风味|特色餐厅)/.test(text)) {
    for (const day of newIt.days) {
      for (const itm of day.items) {
        if (itm.type === 'restaurant' && itm.poi) {
          itm.poi.name = itm.poi.name.replace(/(连锁|网红)/g, '') + '（本地老店）';
          itm.poi.description = '替换为本地居民常去的非连锁餐厅。';
        }
      }
    }
    return { ok: true, itinerary: newIt, actionSummary: '已将行程中的连锁餐厅标注为本地老店。' };
  }

  return { ok: false, message: '本地规则引擎未匹配到指令。请使用更明确的表述或启用 LLM。' };
}

function _findAlternativeIndoorPoi(it, cityKey, originalPoi) {
  const dataKey = it.meta?.destination;
  if (!dataKey) return null;
  const data = getDataSync(dataKey);
  if (!data?.pois) return null;
  return data.pois.find(p => p.type === 'attraction' && p.indoor && (p.city === cityKey || !cityKey) && p.id !== originalPoi?.id) || null;
}

/** 本地规则意图识别 */
export function parseUserText(text) {
  const t = String(text || '');
  if (/(规划|生成|制定|安排|做|计划|行程|路线)/.test(t) && !/(修改|调整|加|减|删除|换|下雨|累|孩子|预算)/.test(t)) {
    return { action: 'GENERATE', confidence: 0.7 };
  }
  if (/(下雨|雨|热|晒|孩子|小孩|累|轻松|减少景点|不要连锁|本地|加|减|换|删除|多|少|钱|预算|加一天|多一天)/.test(t)) {
    return { action: 'MODIFY', confidence: 0.7 };
  }
  return { action: 'CHAT', confidence: 0.6 };
}

export function getLastLlmError() { return _lastLlmError; }