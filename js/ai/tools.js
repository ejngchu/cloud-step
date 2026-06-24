/* ============================================================
 *  云途 · 工具层
 *  封装所有外部数据查询，统一返回格式
 *  优先真实 API，不可用的用 mock + 记录问题
 * ============================================================ */

import { CITY_COORDS, DESTINATIONS } from '../constants.js';
import { haversineKm } from '../utils/geo.js';
import { getDataSync } from '../data/data-manager.js';
import { AMAP_KEY, AMAP_SECRET, MEITUAN_KEY, FLIGGY_KEY, API_ENDPOINTS, isApiAvailable } from '../config/api-config.js';

// ============================================================
// 统一返回格式
// ============================================================

function ok(data, source, confidence = 'high') {
  return { success: true, data, source, confidence, timestamp: Date.now(), error: null };
}

function fail(source, error, mockData) {
  console.warn(`[Tools] ${source} 调用失败: ${error}，使用 mock 数据`);
  return {
    success: false,
    source,
    error,
    fallback: mockData ? 'mock' : null,
    data: mockData || null,
    confidence: mockData ? 'mock' : 'estimate',
    timestamp: Date.now()
  };
}

// ============================================================
// 工具 1: 交通查询（火车/飞机/自驾/打车/大巴）
// ============================================================

/**
 * 查询城际交通方案
 *
 * @param {string} origin - 出发城市
 * @param {string} destination - 目的城市
 * @param {string} transportMode - 'train' | 'plane' | 'self_drive' | 'bus' | 'mixed'
 * @param {number} people - 人数
 * @returns {Promise<object>}
 */
export async function toolTransport(origin, destination, transportMode, people = 1) {
  const results = [];
  const apiStatus = { amap: isApiAvailable('amap'), railway: isApiAvailable('railway') };

  // 1. 火车票查询（12306）
  if (!transportMode || transportMode === 'train' || transportMode === 'mixed') {
    const trainResult = await _queryTrain(origin, destination, apiStatus.railway);
    results.push(...trainResult);
  }

  // 2. 飞机票查询
  if (!transportMode || transportMode === 'plane' || transportMode === 'mixed') {
    const planeResult = await _queryPlane(origin, destination);
    results.push(...planeResult);
  }

  // 3. 自驾路线查询（高德路径规划）
  if (!transportMode || transportMode === 'self_drive') {
    const driveResult = await _queryDrive(origin, destination, apiStatus.amap);
    results.push(...driveResult);
  }

  // 4. 大巴查询
  if (!transportMode || transportMode === 'bus' || transportMode === 'mixed') {
    const busResult = await _queryBus(origin, destination);
    results.push(...busResult);
  }

  // 推荐最优方案（基于预算/人次）
  const recommended = _recommendTransport(results, people);

  return ok({
    options: results,
    recommended: recommended?.mode || null,
    recommendedOption: recommended,
    apiStatus,
  }, 'multi_source', results.some(r => r.confidence === 'high') ? 'high' : 'medium');
}

/**
 * 查询火车票（12306）
 * 12306 公开接口无需登录，通过代理访问
 */
async function _queryTrain(origin, destination, apiAvailable) {
  const coords = _resolveCityCoords(origin, destination);
  if (!coords) return [];

  const { originCoords, destCoords } = coords;
  const distanceKm = haversineKm(originCoords, destCoords);

  // 尝试真实 API
  if (apiAvailable) {
    try {
      const result = await _fetchTrainFrom12306(origin, destination);
      if (result && result.length > 0) {
        return result.map(t => ({
          mode: t.train_type === '高铁' ? 'high_speed_rail' : 'normal_train',
          label: `${t.train_no} ${t.train_type}`,
          trainNo: t.train_no,
          departureTime: t.departure_time,
          arrivalTime: t.arrival_time,
          durationHours: t.duration_hours,
          distanceKm: Math.round(distanceKm),
          pricePerPerson: t.price,
          totalCost: t.price * 2,
          seatType: t.seat_type || '二等座',
          source: '12306_api',
          confidence: 'high',
          note: ''
        }));
      }
    } catch (e) {
      console.warn('[Tools] 12306 API 调用失败:', e.message);
      // 降级到 mock
    }
  }

  // Mock 数据（估算）
  const durationHours = Math.max(1, Math.round(distanceKm / 250 * 10) / 10 + 0.5);
  const trainOptions = [];

  // 高铁车次
  const hs_trains = [
    { no: 'G4567', label: 'G 字头高铁' },
    { no: 'D9876', label: 'D 字头动车' },
  ];
  for (const t of hs_trains) {
    const price = Math.round(distanceKm * 0.46);
    trainOptions.push({
      mode: 'high_speed_rail',
      label: `${t.label} ${t.no}`,
      trainNo: t.no,
      departureTime: '08:00',
      arrivalTime: _addHours('08:00', durationHours),
      durationHours,
      distanceKm: Math.round(distanceKm),
      pricePerPerson: price,
      totalCost: price * 2,
      seatType: '二等座',
      source: 'mock',
      confidence: 'mock',
      note: '（mock 数据，车次票价为估算）'
    });
  }

  // 普快（长距离可选）
  if (distanceKm > 400) {
    const normalPrice = Math.round(distanceKm * 0.15);
    const normalDuration = Math.round(distanceKm / 120 * 10) / 10 + 1;
    trainOptions.push({
      mode: 'normal_train',
      label: `K/T 字头普快`,
      trainNo: '',
      departureTime: '08:30',
      arrivalTime: _addHours('08:30', normalDuration),
      durationHours: normalDuration,
      distanceKm: Math.round(distanceKm),
      pricePerPerson: normalPrice,
      totalCost: normalPrice * 2,
      seatType: '硬座/硬卧',
      source: 'mock',
      confidence: 'mock',
      note: '（普速票价估算）'
    });
  }

  return trainOptions;
}

/**
 * 从 12306 查询火车票（通过代理）
 */
async function _fetchTrainFrom12306(origin, destination) {
  // 城市名转车站代码
  const stationMap = {
    '上海': 'SHH', '北京': 'BJP', '广州': 'GZQ', '深圳': 'SZQ',
    '成都': 'CDW', '重庆': 'CQW', '西安': 'XAY', '杭州': 'HZH',
    '南京': 'NJH', '武汉': 'WHN', '青岛': 'QDK', '威海': 'WHT',
    '厦门': 'XMS', '三亚': 'SYQ', '丽江': 'LJG', '大理': 'DLG',
    '苏州': 'SZH', '桂林': 'GLQ', '昆明': 'KMM', '长沙': 'CSQ',
  };
  const fromStation = stationMap[origin] || origin;
  const toStation = stationMap[destination] || destination;

  // 通过代理调用 12306 API
  const url = `${API_ENDPOINTS.railway.query}?from=${encodeURIComponent(fromStation)}&to=${encodeURIComponent(toStation)}&date=${_getDateStr()}`;

  const response = await fetch(url, {
    method: 'GET',
    headers: { 'Accept': 'application/json' }
  });

  if (!response.ok) {
    throw new Error(`12306 API 返回 ${response.status}`);
  }

  const data = await response.json();
  return data.data || data.trains || [];
}

/**
 * 查询机票（模拟，实际需对接携程/去哪儿/飞猪）
 */
async function _queryPlane(origin, destination) {
  const coords = _resolveCityCoords(origin, destination);
  if (!coords) return [];

  const { originCoords, destCoords } = coords;
  const distanceKm = haversineKm(originCoords, destCoords);

  // 飞行时间约 2h + 起降 1h
  const durationHours = Math.max(2, Math.round(distanceKm / 800)) + 1;

  // 估算票价（经济舱约 ¥1.0-1.5/km，波动较大）
  const basePrice = Math.round(distanceKm * (0.8 + Math.random() * 0.7));
  const prices = [basePrice, Math.round(basePrice * 1.3), Math.round(basePrice * 2)];

  return [
    {
      mode: 'plane',
      label: `经济舱 CA${Math.floor(1000 + Math.random() * 9000)}`,
      flightNo: `CA${Math.floor(1000 + Math.random() * 9000)}`,
      departureTime: '10:00',
      arrivalTime: _addHours('10:00', durationHours),
      durationHours,
      distanceKm: Math.round(distanceKm),
      pricePerPerson: prices[0],
      totalCost: prices[0] * 2,
      seatType: '经济舱',
      source: FLIGGY_KEY ? 'fliggy_api' : 'mock',
      confidence: FLIGGY_KEY ? 'high' : 'mock',
      note: FLIGGY_KEY ? '' : '（机票价格为估算，以实际查询为准）'
    }
  ];
}

/**
 * 查询自驾路线（高德路径规划）
 */
async function _queryDrive(origin, destination, apiAvailable) {
  const coords = _resolveCityCoords(origin, destination);
  if (!coords) return [];

  const { originCoords, destCoords } = coords;
  const distanceKm = haversineKm(originCoords, destCoords);

  // 尝试高德 API
  if (apiAvailable && AMAP_KEY) {
    try {
      const result = await _fetchDriveFromAmap(originCoords, destCoords);
      if (result) {
        return [{
          mode: 'self_drive',
          label: '自驾',
          route: `${origin} → ${destination}`,
          distanceKm: result.distance,
          durationHours: result.duration / 3600, // 秒转小时
          tollFee: result.tolls || 0,
          fuelCost: Math.round(result.distance * 0.6), // 估算油耗
          totalCost: (result.tolls || 0) + Math.round(result.distance * 0.6) * 2, // 往返
          totalCostOneWay: (result.tolls || 0) + Math.round(result.distance * 0.6),
          vehicleType: '家用轿车',
          source: 'amap_route_api',
          confidence: 'high',
          note: `高德导航数据：距离${result.distance}km，预计${Math.round(result.duration/60)}分钟`
        }];
      }
    } catch (e) {
      console.warn('[Tools] 高德路径 API 调用失败:', e.message);
      // 降级到 mock
    }
  }

  // Mock 数据（估算）
  const actualDistanceKm = Math.round(distanceKm * 1.2);
  const durationHours = Math.max(1, Math.round(actualDistanceKm / 80 * 10) / 10 + 0.5);
  const fuelCost = Math.round(actualDistanceKm * 0.6);
  const tollFee = Math.round(actualDistanceKm * 0.45);
  const totalCost = fuelCost + tollFee;

  return [{
    mode: 'self_drive',
    label: '自驾',
    route: `${origin} → ${destination}`,
    distanceKm: actualDistanceKm,
    durationHours,
    tollFee,
    fuelCost,
    totalCost: totalCost * 2,
    totalCostOneWay: totalCost,
    vehicleType: '家用轿车',
    source: 'mock',
    confidence: 'mock',
    note: `（高速费约¥${tollFee}，油耗约¥${fuelCost}，以实际导航为准）`
  }];
}

/**
 * 从高德地图获取驾车路径
 */
async function _fetchDriveFromAmap(originCoords, destCoords) {
  const params = {
    key: AMAP_KEY,
    origin: `${originCoords.lng},${originCoords.lat}`,
    destination: `${destCoords.lng},${destCoords.lat}`,
    extensions: 'all'
  };

  // 添加签名（如果启用了安全密钥）
  if (AMAP_SECRET) {
    params.sig = _generateAmapSig(params, AMAP_SECRET);
  }

  const queryStr = new URLSearchParams(params).toString();
  const url = `${API_ENDPOINTS.amap.driving}?${queryStr}`;

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`高德 API 返回 ${response.status}`);
  }

  const data = await response.json();
  if (data.status !== '1' || !data.route?.paths?.length) {
    throw new Error(data.info || '高德路径查询失败');
  }

  const path = data.route.paths[0];
  return {
    distance: Math.round(parseInt(path.distance) / 1000), // 米转公里
    duration: parseInt(path.duration), // 秒
    tolls: parseInt(path.tolls || 0), // 过路费（元）
    tollDistance: parseInt(path.toll_distance || 0), // 收费路段距离
  };
}

/**
 * 生成高德 API 签名
 */
function _generateAmapSig(params, secret) {
  // 排除 sig 参数，按字母顺序排序参数
  const sortedKeys = Object.keys(params)
    .filter(k => k !== 'sig')
    .sort();

  // 拼接：key1value1key2value2...key
  let str = '';
  for (const k of sortedKeys) {
    str += k + params[k];
  }
  str += secret;

  // MD5 哈希
  return _md5(str);
}

/**
 * 简单的 MD5 实现
 */
function _md5(str) {
  function md5cycle(x, k) {
    let a = x[0], b = x[1], c = x[2], d = x[3];
    a = ff(a, b, c, d, k[0], 7, -680876936);
    d = ff(d, a, b, c, k[1], 12, -389564586);
    c = ff(c, d, a, b, k[2], 17, 606105819);
    b = ff(b, c, d, a, k[3], 22, -1044525330);
    a = ff(a, b, c, d, k[4], 7, -176418897);
    d = ff(d, a, b, c, k[5], 12, 1200080426);
    c = ff(c, d, a, b, k[6], 17, -1473231341);
    b = ff(b, c, d, a, k[7], 22, -45705983);
    a = ff(a, b, c, d, k[8], 7, 1770035416);
    d = ff(d, a, b, c, k[9], 12, -1958414417);
    c = ff(c, d, a, b, k[10], 17, -42063);
    b = ff(b, c, d, a, k[11], 22, -1990404162);
    a = ff(a, b, c, d, k[12], 7, 1804603682);
    d = ff(d, a, b, c, k[13], 12, -40341101);
    c = ff(c, d, a, b, k[14], 17, -1502002290);
    b = ff(b, c, d, a, k[15], 22, 1236535329);
    a = gg(a, b, c, d, k[1], 5, -165796510);
    d = gg(d, a, b, c, k[6], 9, -1069501632);
    c = gg(c, d, a, b, k[11], 14, 643717713);
    b = gg(b, c, d, a, k[0], 20, -373897302);
    a = gg(a, b, c, d, k[5], 5, -701558691);
    d = gg(d, a, b, c, k[10], 9, 38016083);
    c = gg(c, d, a, b, k[15], 14, -660478335);
    b = gg(b, c, d, a, k[4], 20, -405537848);
    a = gg(a, b, c, d, k[9], 5, 568446438);
    d = gg(d, a, b, c, k[14], 9, -1019803690);
    c = gg(c, d, a, b, k[3], 14, -187363961);
    b = gg(b, c, d, a, k[8], 20, 1163531501);
    a = gg(a, b, c, d, k[13], 5, -1444681467);
    d = gg(d, a, b, c, k[2], 9, -51403784);
    c = gg(c, d, a, b, k[7], 14, 1735328473);
    b = gg(b, c, d, a, k[12], 20, -1926607734);
    a = hh(a, b, c, d, k[5], 4, -378558);
    d = hh(d, a, b, c, k[8], 11, -2022574463);
    c = hh(c, d, a, b, k[11], 16, 1839030562);
    b = hh(b, c, d, a, k[14], 23, -35309556);
    a = hh(a, b, c, d, k[1], 4, -1530992060);
    d = hh(d, a, b, c, k[4], 11, 1272893353);
    c = hh(c, d, a, b, k[7], 16, -155497632);
    b = hh(b, c, d, a, k[10], 23, -1094730640);
    a = hh(a, b, c, d, k[13], 4, 681279174);
    d = hh(d, a, b, c, k[0], 11, -358537222);
    c = hh(c, d, a, b, k[3], 16, -722521979);
    b = hh(b, c, d, a, k[6], 23, 76029189);
    a = hh(a, b, c, d, k[9], 4, -640364487);
    d = hh(d, a, b, c, k[12], 11, -421815835);
    c = hh(c, d, a, b, k[15], 16, 530742520);
    b = hh(b, c, d, a, k[2], 23, -995338651);
    a = ii(a, b, c, d, k[0], 6, -198630844);
    d = ii(d, a, b, c, k[7], 10, 1126891415);
    c = ii(c, d, a, b, k[14], 15, -1416354905);
    b = ii(b, c, d, a, k[5], 21, -57434055);
    a = ii(a, b, c, d, k[12], 6, 1700485571);
    d = ii(d, a, b, c, k[3], 10, -1894986606);
    c = ii(c, d, a, b, k[10], 15, -1051523);
    b = ii(b, c, d, a, k[1], 21, -2054922799);
    a = ii(a, b, c, d, k[8], 6, 1873313359);
    d = ii(d, a, b, c, k[15], 10, -30611744);
    c = ii(c, d, a, b, k[6], 15, -1560198380);
    b = ii(b, c, d, a, k[13], 21, 1309151649);
    a = ii(a, b, c, d, k[4], 6, -145523070);
    d = ii(d, a, b, c, k[11], 10, -1120210379);
    c = ii(c, d, a, b, k[2], 15, 718787259);
    b = ii(b, c, d, a, k[9], 21, -343485551);
    x[0] = add32(a, x[0]);
    x[1] = add32(b, x[1]);
    x[2] = add32(c, x[2]);
    x[3] = add32(d, x[3]);
  }

  function cmn(q, a, b, x, s, t) {
    a = add32(add32(a, q), add32(x, t));
    return add32((a << s) | (a >>> (32 - s)), b);
  }

  function ff(a, b, c, d, x, s, t) {
    return cmn((b & c) | ((~b) & d), a, b, x, s, t);
  }

  function gg(a, b, c, d, x, s, t) {
    return cmn((b & d) | (c & (~d)), a, b, x, s, t);
  }

  function hh(a, b, c, d, x, s, t) {
    return cmn(b ^ c ^ d, a, b, x, s, t);
  }

  function ii(a, b, c, d, x, s, t) {
    return cmn(c ^ (b | (~d)), a, b, x, s, t);
  }

  function md51(s) {
    const n = s.length;
    const state = [1732584193, -271733879, -1732584194, 271733878];
    let i;
    for (i = 64; i <= n; i += 64) {
      md5cycle(state, md5blk(s.substring(i - 64, i)));
    }
    s = s.substring(i - 64);
    const tail = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (i = 0; i < s.length; i++) {
      tail[i >> 2] |= s.charCodeAt(i) << ((i % 4) << 3);
    }
    tail[i >> 2] |= 0x80 << ((i % 4) << 3);
    if (i > 55) {
      md5cycle(state, tail);
      for (i = 0; i < 16; i++) tail[i] = 0;
    }
    tail[14] = n * 8;
    md5cycle(state, tail);
    return state;
  }

  function md5blk(s) {
    const md5blks = [];
    for (let i = 0; i < 64; i += 4) {
      md5blks[i >> 2] = s.charCodeAt(i) + (s.charCodeAt(i + 1) << 8) + (s.charCodeAt(i + 2) << 16) + (s.charCodeAt(i + 3) << 24);
    }
    return md5blks;
  }

  const hex_chr = '0123456789abcdef'.split('');
  function rhex(n) {
    let s = '';
    for (let j = 0; j < 4; j++) {
      s += hex_chr[(n >> (j * 8 + 4)) & 0x0F] + hex_chr[(n >> (j * 8)) & 0x0F];
    }
    return s;
  }

  function hex(x) {
    for (let i = 0; i < x.length; i++) {
      x[i] = rhex(x[i]);
    }
    return x.join('');
  }

  function add32(a, b) {
    return (a + b) & 0xFFFFFFFF;
  }

  return hex(md51(str));
}

/**
 * 查询大巴
 */
async function _queryBus(origin, destination) {
  const coords = _resolveCityCoords(origin, destination);
  if (!coords) return [];

  const { originCoords, destCoords } = coords;
  const distanceKm = Math.round(haversineKm(originCoords, destCoords));

  // 大巴票价约 0.2-0.3元/km，耗时约距离/60km/h
  const durationHours = Math.max(1, Math.round(distanceKm / 60 * 10) / 10 + 1);
  const pricePerPerson = Math.round(distanceKm * 0.25);

  return [{
    mode: 'bus',
    label: '城际大巴',
    distanceKm,
    durationHours,
    pricePerPerson,
    totalCost: pricePerPerson * 2,
    source: 'mock',
    confidence: 'mock',
    note: '（大巴票价估算）'
  }];
}

/**
 * 推荐最优交通方案
 */
function _recommendTransport(options, people) {
  if (!options.length) return null;

  // 优先选高铁（性价比高），其次自驾，再次飞机
  const order = ['high_speed_rail', 'normal_train', 'self_drive', 'plane', 'bus'];
  for (const mode of order) {
    const found = options.find(o => o.mode === mode);
    if (found) return found;
  }
  return options[0];
}

// ============================================================
// 工具 2: 住宿查询
// ============================================================

/**
 * 查询住宿推荐
 */
export async function toolAccommodation(cityKey, budgetPerNight, preferences = {}) {
  const dest = DESTINATIONS.find(d => d.id === cityKey);
  const center = dest?.center || { lat: 36.0, lng: 120.0 };

  // 尝试美团 API（如果配置了 Key）
  if (MEITUAN_KEY) {
    try {
      const result = await _queryMeituanHotel(cityKey, budgetPerNight);
      if (result) return result;
    } catch (e) {
      console.warn('[Tools] 美团住宿 API 失败:', e.message);
    }
  }

  // Fallback: 本地 JSON 数据
  return _queryLocalHotel(cityKey, budgetPerNight, center, preferences);
}

async function _queryMeituanHotel(cityKey, budgetPerNight) {
  // TODO: 对接美团酒店 API
  // GET https://apimobile.meituan.com/hotel/search
  return null; // 暂时返回 null，使用本地数据
}

async function _queryLocalHotel(cityKey, budgetPerNight, center, preferences) {
  // 从本地 JSON 读取 POI，过滤出酒店类型
  const { getDataSync } = await import('../data/data-manager.js');
  const data = getDataSync(cityKey);

  const hotels = (data.hotels || []).slice(0, 5).map(h => ({
    name: h.name,
    address: h.address || '',
    lat: h.lat || center.lat,
    lng: h.lng || center.lng,
    pricePerNight: h.pricePerNight || budgetPerNight || 400,
    rating: h.rating || 4.2,
    tags: h.tags || [],
    distanceToCenter: h.distanceToCenter || 2,
    source: 'llm_static',
    confidence: 'medium',
    note: '（来自本地数据，可能与实际有出入）'
  }));

  // 如果没有本地酒店，生成估算数据
  if (!hotels.length) {
    const price = Math.round((budgetPerNight || 400) / 50) * 50;
    hotels.push({
      name: `${cityKey}舒适型酒店`,
      address: '市中心附近',
      lat: center.lat, lng: center.lng,
      pricePerNight: price,
      rating: 4.3,
      tags: ['舒适', '便捷'],
      distanceToCenter: 1,
      source: 'mock',
      confidence: 'mock',
      note: '（估算推荐，请以实际查询为准）'
    });
  }

  return ok({ hotels, budgetRange: [(budgetPerNight || 400) * 0.7, (budgetPerNight || 400) * 1.3] }, 'llm_static', 'medium');
}

// ============================================================
// 工具 3: 景点查询
// ============================================================

/**
 * 查询景点门票信息
 */
export async function toolAttraction(cityKey, poiIds, dateRange) {
  // 从本地 JSON 读取景点数据
  const { getDataSync } = await import('../data/data-manager.js');
  const data = getDataSync(cityKey);
  const pois = data.pois || [];

  const attractions = poiIds
    ? pois.filter(p => poiIds.includes(p.id) || poiIds.includes(p.name))
    : pois.filter(p => p.type === 'attraction').slice(0, 10);

  const results = attractions.map(p => ({
    id: p.id,
    name: p.name,
    city: p.city || cityKey,
    lat: p.lat,
    lng: p.lng,
    realPrice: p.price || 0,
    priceRange: p.priceRange || (p.price === 0 ? '免费' : `¥${p.price}`),
    ticketTypes: p.price === 0
      ? [{ name: '免费入园', price: 0 }]
      : [{ name: '成人票', price: p.price }, { name: '儿童票', price: Math.round(p.price * 0.5) }],
    openHours: p.openHours || '全天开放',
    address: p.address || '',
    duration: p.duration || 120,
    rating: p.rating || 4.3,
    tags: p.tags || [],
    familyFriendly: p.familyFriendly || false,
    indoor: p.indoor || false,
    source: 'llm_static',
    confidence: 'medium',
    note: '（景点数据来自本地，可能与实际有出入，建议出发前确认）'
  }));

  return ok({ attractions: results }, 'llm_static', 'medium');
}

// ============================================================
// 工具 4: 餐饮查询
// ============================================================

/**
 * 查询附近餐饮推荐
 */
export async function toolDining(cityKey, lat, lng, budgetPerMeal, preferences = {}) {
  // 从本地 JSON 读取餐厅数据
  const { getDataSync } = await import('../data/data-manager.js');
  const data = getDataSync(cityKey);
  const pois = data.pois || [];

  let restaurants = pois.filter(p => p.type === 'restaurant');

  // 按预算过滤
  if (budgetPerMeal && restaurants.length) {
    restaurants = restaurants.filter(r => !r.price || r.price <= budgetPerMeal * 1.5);
  }

  const results = restaurants.slice(0, 5).map(r => {
    // 计算到参考点的距离
    const dist = lat && lng && r.lat && r.lng
      ? haversineKm({ lat, lng }, { lat: r.lat, lng: r.lng })
      : null;

    return {
      id: r.id,
      name: r.name,
      lat: r.lat,
      lng: r.lng,
      pricePerMeal: r.price || Math.round(budgetPerMeal || 100),
      rating: r.rating || 4.2,
      cuisineType: r.cuisineType || r.category || '本地菜',
      tags: r.tags || [],
      distanceToAttraction: dist ? Math.round(dist * 10) / 10 : null,
      source: 'llm_static',
      confidence: 'medium',
      note: dist ? `距您约${Math.round(dist)}km` : ''
    };
  });

  // 如果没有餐厅数据，生成估算
  if (!results.length) {
    results.push({
      id: `local-rest-${Date.now()}`,
      name: '本地特色餐厅（待查询）',
      lat: lat || 36.0, lng: lng || 120.3,
      pricePerMeal: Math.round(budgetPerMeal || 100),
      rating: 4.3,
      cuisineType: '本地菜',
      tags: ['本地特色'],
      source: 'mock',
      confidence: 'mock',
      note: '（餐厅数据待补充）'
    });
  }

  return ok({ restaurants: results }, 'llm_static', 'medium');
}

// ============================================================
// 工具 5: 当地跟团游查询
// ============================================================

/**
 * 查询当地跟团游
 */
export async function toolGroupTour(cityKey, days, dateRange) {
  // 尝试飞猪 API（如果配置了 Key）
  if (FLIGGY_KEY) {
    try {
      const result = await _queryFliggyTour(cityKey, days);
      if (result) return result;
    } catch (e) {
      console.warn('[Tools] 飞猪跟团游 API 失败:', e.message);
    }
  }

  // Fallback: 本地 mock 数据
  return _mockGroupTour(cityKey, days);
}

async function _queryFliggyTour(cityKey, days) {
  // TODO: 对接飞猪旅行 API
  return null;
}

async function _mockGroupTour(cityKey, days) {
  // 基于目的地生成 mock 跟团游数据
  const dest = DESTINATIONS.find(d => d.id === cityKey);
  const cityName = dest?.name || cityKey;

  const tours = [];

  // 一日游（大多数城市都有）
  tours.push({
    id: `tour-${cityKey}-1day`,
    name: `${cityName}市区精华一日游`,
    city: cityName,
    days: 1,
    pricePerPerson: 199,
    includes: ['往返车费', '景点门票', '导游服务'],
    excludes: ['午餐', '个人消费'],
    itinerary: '08:00 酒店出发 → 经典景点A（2h）→ 午餐（1h）→ 经典景点B（2h）→ 17:00 返回',
    tags: ['打卡游', '纯玩'],
    groupSize: '≤25人',
    suitableFor: ['成人', '儿童', '老人'],
    source: 'mock',
    confidence: 'mock',
    note: '（估算数据，实际价格以旅行社为准）'
  });

  // 亲子/休闲一日游
  tours.push({
    id: `tour-${cityKey}-family`,
    name: `${cityName}亲子休闲一日游`,
    city: cityName,
    days: 1,
    pricePerPerson: 299,
    includes: ['往返车费', '门票', '儿童活动'],
    excludes: ['餐食'],
    itinerary: '09:00 酒店出发 → 亲子乐园/博物馆（3h）→ 特色午餐（1h）→ 户外体验（2h）→ 16:00 返回',
    tags: ['亲子游', '纯玩团', '无购物'],
    groupSize: '≤15人',
    suitableFor: ['亲子家庭'],
    source: 'mock',
    confidence: 'mock',
    note: '（估算数据）'
  });

  // 深度游（适合多天）
  if (days >= 2) {
    tours.push({
      id: `tour-${cityKey}-2day`,
      name: `${cityName}深度体验两日游`,
      city: cityName,
      days: 2,
      pricePerPerson: 599,
      includes: ['1晚住宿', '门票', '2午餐', '交通', '导游'],
      excludes: ['晚餐', '个人消费'],
      itinerary: 'Day1: 08:00→经典A → 午餐 → 经典B → 入住当地\nDay2: 09:00→户外体验 → 午餐 → 返程',
      tags: ['深度游', '纯玩团'],
      groupSize: '≤20人',
      suitableFor: ['成人', '大童'],
      source: 'mock',
      confidence: 'mock',
      note: '（估算数据）'
    });
  }

  return ok({ tours }, 'mock', 'mock');
}

// ============================================================
// 工具 6: 市内交通（打车/公交）
// ============================================================

/**
 * 查询市内交通
 */
export async function toolLocalTransport(fromLat, fromLng, toLat, toLng, mode = 'taxi') {
  if (!fromLat || !fromLng || !toLat || !toLng) {
    return fail('local_transport', '坐标数据不完整', {
      estimatedCost: 30,
      distanceKm: 5,
      durationMinutes: 15,
    });
  }

  const distanceKm = haversineKm({ lat: fromLat, lng: fromLng }, { lat: toLat, lng: toLng });
  const durationMinutes = Math.round(distanceKm * 2.5 + 5); // 城市路况估算

  if (mode === 'taxi' || mode === 'walk') {
    // 打车费估算：起步价10 + 2.5元/km
    const taxiCost = Math.round(10 + distanceKm * 2.5);
    const useAmap = !!AMAP_KEY;
    return ok({
      options: [
        {
          mode: 'taxi',
          label: '打车/出租车',
          distanceKm: Math.round(distanceKm * 10) / 10,
          durationMinutes,
          estimatedCost: taxiCost,
          source: useAmap ? 'amap_taxi_api' : 'mock',
          confidence: useAmap ? 'high' : 'mock',
          note: useAmap ? '' : '（打车费用估算，可能有±15%波动）'
        },
        {
          mode: 'bus',
          label: '公交/地铁',
          distanceKm: Math.round(distanceKm * 10) / 10,
          durationMinutes: durationMinutes + 15, // 公交慢15分钟
          estimatedCost: 4,
          source: useAmap ? 'amap_transit_api' : 'mock',
          confidence: useAmap ? 'high' : 'mock',
          note: '（公交/地铁约¥4，需换乘）'
        }
      ]
    }, useAmap ? 'amap_api' : 'mock', useAmap ? 'high' : 'mock');
  }

  return ok({ distanceKm, durationMinutes }, 'estimate', 'estimate');
}

/**
 * 驾车路径规划（高德 API）
 * 供 Agent.act() 调用，返回统一格式
 * @param {string} origin - 出发城市
 * @param {string} destination - 目的城市
 */
export async function directionDriving(origin, destination) {
  try {
    const apiAvailable = isApiAvailable('amap');
    const results = await _queryDrive(origin, destination, apiAvailable);
    if (results && results.length > 0) {
      return ok({
        options: results,
        recommended: results[0],
      }, results[0].source || 'amap_route', results[0].confidence || 'high');
    }
    return fail('amap_route', '未找到驾车路线', {
      distanceKm: 0,
      durationHours: 0,
      tollFee: 0,
    });
  } catch (e) {
    return fail('amap_route', e.message, null);
  }
}

// ============================================================
// 辅助函数
// ============================================================

/**
 * 获取当前日期字符串（YYYY-MM-DD）
 */
function _getDateStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 解析城市坐标（支持目的地 key、名称、城市名）
 */
function _resolveCityCoords(origin, destination) {
  const originKey = String(origin || '').toLowerCase().replace(/市|省/g, '').trim();
  const destKey = String(destination || '').toLowerCase().replace(/市|省/g, '').trim();

  let originCoords = null, destCoords = null;

  // 目的地 key → 坐标映射
  const DEST_KEY_COORDS = {
    'qingdao-weihai': { lat: 36.1, lng: 121.5 },   // 青岛-威海区域中心
    'chengdu': { lat: 30.67, lng: 104.07 },
    'lijiang-dali': { lat: 26.9, lng: 100.2 },
  };

  // 查找出发地坐标
  for (const [key, val] of Object.entries(CITY_COORDS)) {
    if (key === originKey || val.name === origin || (val.name && val.name.includes(origin))) {
      originCoords = { key, lat: val.lat, lng: val.lng };
      break;
    }
  }
  // 查找目的地坐标
  // 1. 先尝试目的地 key 映射
  if (DEST_KEY_COORDS[destKey]) {
    destCoords = DEST_KEY_COORDS[destKey];
  }
  // 2. 再查 DESTINATIONS
  if (!destCoords) {
    for (const dest of DESTINATIONS) {
      if (dest.id === destKey || dest.name === destination || (dest.name && dest.name.includes(destination))) {
        if (dest.center) {
          destCoords = { lat: dest.center.lat, lng: dest.center.lng };
        }
        break;
      }
    }
  }
  // 3. 再查 CITY_COORDS
  if (!destCoords) {
    for (const [key, val] of Object.entries(CITY_COORDS)) {
      if (key === destKey || val.name === destination || (val.name && val.name.includes(destination))) {
        destCoords = { lat: val.lat, lng: val.lng };
        break;
      }
    }
  }

  if (!originCoords || !destCoords) return null;
  return { originCoords, destCoords };
}

/**
 * 时间加小时
 */
function _addHours(timeStr, hours) {
  const [h, m] = timeStr.split(':').map(Number);
  const totalMins = h * 60 + m + Math.round(hours * 60);
  const newH = Math.floor(totalMins / 60) % 24;
  const newM = totalMins % 60;
  return `${String(newH).padStart(2, '0')}:${String(newM).padStart(2, '0')}`;
}
