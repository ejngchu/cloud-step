/* ============================================================
 *  云途 · API 配置
 *  存储第三方 API 密钥和凭证
 * ============================================================ */

// 高德地图 Web API Key（需在 https://lbs.amap.com 申请）
// 用户账号: call0ns@aliyun.com
export const AMAP_KEY = 'f6194b7ea5631c33476f78975ff8ddbd';
export const AMAP_SECRET = '90bfa3ad9988d064bff55f189c538803';

// 12306 火车票查询（公开接口，无需登录）
// 用户账号: call0ns@aliyun.com / ripper13（备用）
export const RAILWAY_12306_ENABLED = true;

// 美团 API（需申请）
export const MEITUAN_KEY = '';

// 飞猪 API（需申请）
export const FLIGGY_KEY = '';

// API 端点配置
export const API_ENDPOINTS = {
  // 高德地图
  amap: {
    driving: 'https://restapi.amap.com/v3/direction/driving',  // 驾车路径规划
    transit: 'https://restapi.amap.com/v3/direction/transit/integrated', // 公交/地铁
    geocode: 'https://restapi.amap.com/v3/geocode/geo',       // 地址转坐标
    poi: 'https://restapi.amap.com/v3/place/text',             // POI搜索
    weather: 'https://restapi.amap.com/v3/weather/weatherInfo', // 天气
  },

  // 12306（通过代理访问，避免CORS）
  railway: {
    query: '/api/railway/query',  // 本地代理端点
  },

  // 美团
  meituan: {
    hotel: '/api/meituan/hotel',  // 本地代理端点
  },

  // 飞猪
  fliggy: {
    tour: '/api/fliggy/tour',     // 本地代理端点
  }
};

/**
 * 检查 API 是否可用
 */
export function isApiAvailable(apiName) {
  switch (apiName) {
    case 'amap':
      return !!AMAP_KEY;
    case 'railway':
      return RAILWAY_12306_ENABLED;
    case 'meituan':
      return !!MEITUAN_KEY;
    case 'fliggy':
      return !!FLIGGY_KEY;
    default:
      return false;
  }
}

/**
 * 获取 API 状态摘要
 */
export function getApiStatus() {
  return {
    amap: isApiAvailable('amap') ? 'ready' : 'need_key',
    railway: isApiAvailable('railway') ? 'ready' : 'disabled',
    meituan: isApiAvailable('meituan') ? 'ready' : 'need_key',
    fliggy: isApiAvailable('fliggy') ? 'ready' : 'need_key',
  };
}