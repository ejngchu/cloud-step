/**
 * FlyAI Tools - FlyAI CLI 封装层
 *
 * 通过 proxy-server.js 的 /api/flyai/* 端点调用 FlyAI CLI
 * 返回统一格式：{ success, data, source, confidence, timestamp, error }
 *
 * CLI 命令对应关系：
 * - searchTrain  → flyai search-train
 * - searchFlight → flyai search-flight
 * - searchHotel  → flyai search-hotel
 * - searchPOI    → flyai search-poi
 * - keywordSearch→ flyai keyword-search
 * - aiSearch     → flyai ai-search
 */

import { Logger } from './logger.js';

const FLYAI_BASE = '/api/flyai';

/**
 * 统一成功返回
 */
function ok(data, source) {
  return {
    success: true,
    data,
    source: source || 'fliggy',
    confidence: 'high',
    timestamp: Date.now(),
    error: null,
  };
}

/**
 * 统一失败返回
 */
function fail(source, error) {
  Logger.warn('flyai', `${source} 调用失败: ${error}`);
  return {
    success: false,
    data: null,
    source,
    confidence: 'none',
    timestamp: Date.now(),
    error,
  };
}

/**
 * 通用 fetch 封装
 * @param {string} endpoint - 端点名称
 * @param {object} params - 查询参数
 * @param {number} timeoutMs - 超时时间（毫秒），默认 30s
 */
async function flyaiFetch(endpoint, params = {}, timeoutMs) {
  // 过滤空值
  const cleanParams = {};
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      cleanParams[k] = v;
    }
  }

  const queryStr = new URLSearchParams(cleanParams).toString();
  const url = `${FLYAI_BASE}/${endpoint}${queryStr ? '?' + queryStr : ''}`;

  // 默认超时：aisearch/keyword 用 120s，其他用 30s
  const defaultTimeout = (endpoint === 'aisearch' || endpoint === 'keyword') ? 120000 : 30000;
  const timeout = timeoutMs || defaultTimeout;

  Logger.info('flyai', `请求: ${endpoint} (超时: ${timeout/1000}s)`, cleanParams);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  const startTime = Date.now();

  try {
    const resp = await fetch(url, { method: 'GET', signal: controller.signal });
    clearTimeout(timer);

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
    }

    const json = await resp.json();
    const duration = Date.now() - startTime;

    Logger.info('flyai', `响应: ${endpoint} ${duration}ms`, {
      status: json.status,
      itemCount: json.data?.itemList?.length || (typeof json.data === 'string' ? json.data.length : 0),
    });

    if (json.status !== 0 && json.status !== undefined) {
      throw new Error(json.message || `API 错误: status=${json.status}`);
    }

    return json.data;
  } catch (e) {
    clearTimeout(timer);
    if (e.name === 'AbortError') {
      throw new Error(`FlyAI ${endpoint} 请求超时（${timeout/1000}s）`);
    }
    throw e;
  }
}

/**
 * 火车票搜索
 * @param {string} origin - 出发城市
 * @param {string} destination - 到达城市
 * @param {string} depDate - 出发日期 YYYY-MM-DD
 * @param {object} options - { backDate, seatClassName, maxPrice, sortType, journeyType }
 */
export async function searchTrain(origin, destination, depDate, options = {}) {
  try {
    const data = await flyaiFetch('train', {
      origin,
      destination,
      'dep-date': depDate,
      'back-date': options.backDate || '',
      'seat-class-name': options.seatClassName || '',
      'max-price': options.maxPrice || '',
      'sort-type': options.sortType || '',
      'journey-type': options.journeyType || '',
    });

    const items = (data?.itemList || []).map(item => {
      const journey = item.journeys?.[0];
      const seg = journey?.segments?.[0];
      return {
        mode: 'train',
        label: `${seg?.marketingTransportNo || ''} ${seg?.seatClassName || ''}`.trim(),
        trainNo: seg?.marketingTransportNo || '',
        transportName: seg?.marketingTransportName || '火车',
        departureStation: seg?.depStationName || '',
        arrivalStation: seg?.arrStationName || '',
        departureTime: seg?.depDateTime || '',
        arrivalTime: seg?.arrDateTime || '',
        durationMin: parseInt(journey?.totalDuration || item.totalDuration || 0),
        durationHours: parseInt(journey?.totalDuration || item.totalDuration || 0) / 60,
        price: parseFloat(item.price) || 0,
        seatType: seg?.seatClassName || '二等座',
        journeyType: journey?.journeyType || '直达',
        jumpUrl: item.jumpUrl || '',
      };
    });

    return ok({ options: items, recommended: items[0] || null }, 'fliggy_train');
  } catch (e) {
    return fail('fliggy_train', e.message);
  }
}

/**
 * 机票搜索
 * @param {string} origin - 出发城市
 * @param {string} destination - 到达城市
 * @param {string} depDate - 出发日期 YYYY-MM-DD
 * @param {object} options - { backDate, journeyType, maxPrice, sortType }
 */
export async function searchFlight(origin, destination, depDate, options = {}) {
  try {
    const data = await flyaiFetch('flight', {
      origin,
      destination,
      'dep-date': depDate,
      'back-date': options.backDate || '',
      'journey-type': options.journeyType || '',
      'max-price': options.maxPrice || '',
      'sort-type': options.sortType || '',
    });

    const items = (data?.itemList || []).map(item => {
      const journey = item.journeys?.[0];
      const seg = journey?.segments?.[0];
      return {
        mode: 'flight',
        label: `${seg?.marketingTransportName || ''} ${seg?.marketingTransportNo || ''}`.trim(),
        flightNo: seg?.marketingTransportNo || '',
        transportName: seg?.marketingTransportName || '飞机',
        departureAirport: seg?.depStationName || '',
        arrivalAirport: seg?.arrStationName || '',
        departureTime: seg?.depDateTime || '',
        arrivalTime: seg?.arrDateTime || '',
        durationMin: parseInt(journey?.totalDuration || item.totalDuration || 0),
        durationHours: parseInt(journey?.totalDuration || item.totalDuration || 0) / 60,
        price: parseFloat(item.ticketPrice) || 0,
        seatType: seg?.seatClassName || '经济舱',
        jumpUrl: item.jumpUrl || '',
      };
    });

    return ok({ options: items, recommended: items[0] || null }, 'fliggy_flight');
  } catch (e) {
    return fail('fliggy_flight', e.message);
  }
}

/**
 * 酒店搜索
 * @param {string} destName - 目的地名称
 * @param {string} checkInDate - 入住日期 YYYY-MM-DD
 * @param {string} checkOutDate - 退房日期 YYYY-MM-DD
 * @param {object} options - { stars, bedType, maxPrice, sort, keyWords, poiName, hotelTypes }
 */
export async function searchHotel(destName, checkInDate, checkOutDate, options = {}) {
  try {
    const data = await flyaiFetch('hotel', {
      'dest-name': destName,
      'check-in-date': checkInDate,
      'check-out-date': checkOutDate,
      'hotel-stars': options.stars || '',
      'hotel-bed-types': options.bedType || '',
      'max-price': options.maxPrice || '',
      'sort': options.sort || '',
      'key-words': options.keyWords || '',
      'poi-name': options.poiName || '',
      'hotel-types': options.hotelTypes || '',
    });

    const hotels = (data?.itemList || []).map(h => ({
      name: h.name || '',
      address: h.address || '',
      brandName: h.brandName || '',
      star: h.star || '',
      price: parseFloat(String(h.price || '').replace('¥', '')) || 0,
      priceText: h.price || '',
      score: parseFloat(h.score) || 0,
      lat: parseFloat(h.latitude) || 0,
      lng: parseFloat(h.longitude) || 0,
      mainPic: h.mainPic || '',
      detailUrl: h.detailUrl || h.jumpUrl || '',
      interestsPoi: h.interestsPoi || '',
      decorationTime: h.decorationTime || '',
    }));

    return ok({ hotels, recommended: hotels[0] || null }, 'fliggy_hotel');
  } catch (e) {
    return fail('fliggy_hotel', e.message);
  }
}

/**
 * 景点搜索
 * @param {string} cityName - 城市名称
 * @param {object} options - { category, poiLevel, keyword }
 */
export async function searchPOI(cityName, options = {}) {
  try {
    const data = await flyaiFetch('poi', {
      'city-name': cityName,
      'category': options.category || '',
      'poi-level': options.poiLevel || '',
      'keyword': options.keyword || '',
    });

    const pois = (data?.itemList || []).map(p => ({
      id: p.id || '',
      name: p.name || '',
      address: p.address || '',
      category: p.category || '',
      poiLevel: p.poiLevel || '',
      lat: parseFloat(p.latitude) || 0,
      lng: parseFloat(p.longitude) || 0,
      ticketPrice: p.ticketInfo?.price ? parseFloat(String(p.ticketInfo.price).replace('¥', '')) : 0,
      ticketPriceText: p.ticketInfo?.price || '免费',
      ticketName: p.ticketInfo?.ticketName || '',
      freeStatus: p.freePoiStatus || '',
      description: p.description || '',
      mainPic: p.mainPic || '',
      jumpUrl: p.jumpUrl || '',
    }));

    return ok({ pois, recommended: pois[0] || null }, 'fliggy_poi');
  } catch (e) {
    return fail('fliggy_poi', e.message);
  }
}

/**
 * 关键词搜索（跟团游/自由行/本地特色）
 * @param {string} query - 搜索关键词
 */
export async function keywordSearch(query) {
  try {
    const data = await flyaiFetch('keyword', { query });
    return ok(data, 'fliggy_keyword');
  } catch (e) {
    return fail('fliggy_keyword', e.message);
  }
}

/**
 * AI 搜索（智能行程推荐）
 * @param {string} query - 自然语言查询
 * @returns {object} { text: Markdown 行程方案 }
 */
export async function aiSearch(query) {
  try {
    const data = await flyaiFetch('aisearch', { query });
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    return ok({ text }, 'fliggy_ai');
  } catch (e) {
    return fail('fliggy_ai', e.message);
  }
}

export default {
  searchTrain,
  searchFlight,
  searchHotel,
  searchPOI,
  keywordSearch,
  aiSearch,
};
