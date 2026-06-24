/* ============================================================
 *  云途 · 全局常量
 *  统一管理城市映射、目的地配置、时间槽位等
 * ============================================================ */

/** 城市拼音 → 中文名映射 */
export const CITY_NAME_MAP = {
  'qingdao': '青岛', 'weihai': '威海',
  'chengdu': '成都', 'lijiang': '丽江', 'dali': '大理',
  'shanghai': '上海', 'beijing': '北京', 'guangzhou': '广州',
  'shenzhen': '深圳', 'hangzhou': '杭州', 'xiamen': '厦门',
  'xian': '西安', 'chongqing': '重庆', 'kunming': '昆明',
  'sanya': '三亚', 'harbin': '哈尔滨', 'nanjing': '南京',
  'wuhan': '武汉', 'suzhou': '苏州', 'tianjin': '天津',
  'guiyang': '贵阳', 'changsha': '长沙', 'nanning': '南宁',
  'fuzhou': '福州', 'jinan': '济南', 'shenyang': '沈阳',
  'dalian': '大连', 'changchun': '长春', 'taiyuan': '太原',
  'zhengzhou': '郑州', 'hefei': '合肥', 'nanchang': '南昌',
  'urumqi': '乌鲁木齐', 'lanzhou': '兰州', 'xining': '西宁',
  'lhasa': '拉萨', 'yinchuan': '银川', 'huhehaote': '呼和浩特',
  'haikou': '海口', 'xianggelila': '香格里拉', 'xishuangbanna': '西双版纳',
  'qingdao-weihai': '青岛-威海', 'lijiang-dali': '丽江-大理'
};

/**
 * 拼音 → 中文城市名
 * @param {string} key
 * @returns {string}
 */
export function cityNameCN(key) {
  if (!key) return '—';
  const k = String(key).toLowerCase();
  return CITY_NAME_MAP[k] || key;
}

/** 目的地列表 */
export const DESTINATIONS = [
  { id: 'qingdao-weihai', name: '青岛-威海 · 海滨亲子', defaultDays: 5, defaultBudget: 8000 },
  { id: 'chengdu', name: '成都 · 慢生活', defaultDays: 4, defaultBudget: 6000 },
  { id: 'lijiang-dali', name: '丽江-大理 · 文艺漫游', defaultDays: 6, defaultBudget: 12000 }
];

/** 真实城市坐标库 */
export const CITY_COORDS = {
  'beijing':    { name: '北京',      lat: 39.9042, lng: 116.4074 },
  'shanghai':   { name: '上海',      lat: 31.2304, lng: 121.4737 },
  'guangzhou':  { name: '广州',      lat: 23.1291, lng: 113.2644 },
  'shenzhen':   { name: '深圳',      lat: 22.5431, lng: 114.0579 },
  'chengdu':    { name: '成都',      lat: 30.6700, lng: 104.0700 },
  'chongqing':  { name: '重庆',      lat: 29.5630, lng: 106.5516 },
  'xian':       { name: '西安',      lat: 34.3416, lng: 108.9398 },
  'hangzhou':   { name: '杭州',      lat: 30.2741, lng: 120.1551 },
  'nanjing':    { name: '南京',      lat: 32.0603, lng: 118.7969 },
  'wuhan':      { name: '武汉',      lat: 30.5928, lng: 114.3055 },
  'suzhou':     { name: '苏州',      lat: 31.2990, lng: 120.5853 },
  'tianjin':    { name: '天津',      lat: 39.3434, lng: 117.3616 },
  'kunming':    { name: '昆明',      lat: 25.0389, lng: 102.7183 },
  'guiyang':    { name: '贵阳',      lat: 26.6470, lng: 106.6302 },
  'changsha':   { name: '长沙',      lat: 28.2282, lng: 112.9388 },
  'nanning':    { name: '南宁',      lat: 22.8170, lng: 108.3665 },
  'fuzhou':     { name: '福州',      lat: 26.0745, lng: 119.2965 },
  'xiamen':     { name: '厦门',      lat: 24.4798, lng: 118.0894 },
  'qingdao':    { name: '青岛',      lat: 36.0671, lng: 120.3826 },
  'jinan':      { name: '济南',      lat: 36.6512, lng: 117.1201 },
  'weihai':     { name: '威海',      lat: 37.4684, lng: 122.1217 },
  'shenyang':   { name: '沈阳',      lat: 41.8057, lng: 123.4315 },
  'dalian':     { name: '大连',      lat: 38.9140, lng: 121.6147 },
  'harbin':     { name: '哈尔滨',    lat: 45.8038, lng: 126.5343 },
  'changchun':  { name: '长春',      lat: 43.8171, lng: 125.3235 },
  'taiyuan':    { name: '太原',      lat: 37.8706, lng: 112.5489 },
  'zhengzhou':  { name: '郑州',      lat: 34.7466, lng: 113.6253 },
  'hefei':      { name: '合肥',      lat: 31.8206, lng: 117.2272 },
  'nanchang':   { name: '南昌',      lat: 28.6820, lng: 115.8579 },
  'urumqi':     { name: '乌鲁木齐',  lat: 43.8256, lng: 87.6168 },
  'lanzhou':    { name: '兰州',      lat: 36.0611, lng: 103.8343 },
  'xining':     { name: '西宁',      lat: 36.6171, lng: 101.7782 },
  'lhasa':      { name: '拉萨',      lat: 29.6500, lng: 91.1000 },
  'yinchuan':   { name: '银川',      lat: 38.4872, lng: 106.2309 },
  'huhehaote':  { name: '呼和浩特',  lat: 40.8425, lng: 111.7511 },
  'haikou':     { name: '海口',      lat: 20.0444, lng: 110.1999 },
  'sanya':      { name: '三亚',      lat: 18.2528, lng: 109.5119 },
  'lijiang':    { name: '丽江',      lat: 26.8550, lng: 100.2250 },
  'dali':       { name: '大理',      lat: 25.6066, lng: 100.2679 },
  'xianggelila':{ name: '香格里拉', lat: 27.8300, lng: 99.7000 },
  'xishuangbanna':{ name: '西双版纳', lat: 22.0000, lng: 100.8000 }
};

/** 目的地包对应的核心城市 */
export const DESTINATION_HUBS = {
  'qingdao-weihai': ['qingdao', 'weihai'],
  'chengdu':        ['chengdu'],
  'lijiang-dali':   ['lijiang', 'dali']
};

/** 每日时间槽位 */
export const TIME_SLOTS = [
  { time: '09:00', endTime: '11:00', type: 'attraction', label: '上午' },
  { time: '12:00', endTime: '13:30', type: 'restaurant', label: '午餐' },
  { time: '14:30', endTime: '16:30', type: 'attraction', label: '下午' },
  { time: '17:30', endTime: '19:00', type: 'attraction', label: '傍晚' },
  { time: '19:30', endTime: '20:30', type: 'restaurant', label: '晚餐' }
];

/** 分钟 → HH:MM */
export function minToTime(min) {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}