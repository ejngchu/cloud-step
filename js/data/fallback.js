/* ============================================================
 *  云途 · 数据层 — 最小兜底数据
 *  从 data-manager.js 中抽离，仅保留 2-3 个核心 POI
 *  完整数据从 data/*.json 加载
 * ============================================================ */

import { DESTINATIONS } from '../constants.js';

/**
 * 构建最小兜底数据（每个目的地仅保留 3-4 个核心 POI）
 * @param {string} destId
 * @returns {object}
 */
export function buildMinimalFallback(destId) {
  const meta = DESTINATIONS.find(d => d.id === destId) || DESTINATIONS[0];

  const fallbackData = {
    'qingdao-weihai': {
      id: 'qingdao-weihai', name: '青岛-威海', theme: '海滨亲子',
      center: { lat: 36.067, lng: 120.383 },
      transport: { mode: 'high_speed_rail', label: '高铁', pricePerPerson: 170, durationMinutes: 88 },
      hotel: { name: '青岛海景酒店', pricePerNight: 480, note: '海边家庭房' },
      pois: [
        { id: 'qd-zhanqiao', name: '栈桥', type: 'attraction', city: 'qingdao', lat: 36.0589, lng: 120.3176, duration: 90, price: 0, rating: 4.5, indoor: false, familyFriendly: true, tags: ['地标', '免费', '拍照'], description: '青岛标志性海滨栈道' },
        { id: 'qd-haidi', name: '青岛海底世界', type: 'attraction', city: 'qingdao', lat: 36.0545, lng: 120.3406, duration: 120, price: 150, rating: 4.3, indoor: true, familyFriendly: true, tags: ['海洋馆', '亲子'], description: '海底隧道，适合亲子科普' },
        { id: 'wh-liugongdao', name: '刘公岛', type: 'attraction', city: 'weihai', lat: 37.4956, lng: 122.1789, duration: 240, price: 138, rating: 4.5, indoor: false, familyFriendly: true, tags: ['历史', '岛屿'], description: '北洋水师诞生地' },
        { id: 'qd-kaihai', name: '开海红岛海鲜', type: 'restaurant', city: 'qingdao', lat: 36.0658, lng: 120.3456, duration: 90, price: 120, rating: 4.6, indoor: true, familyFriendly: true, tags: ['海鲜', '人气'], description: '青岛人气海鲜连锁' }
      ]
    },
    'chengdu': {
      id: 'chengdu', name: '成都', theme: '慢生活',
      center: { lat: 30.67, lng: 104.07 },
      transport: { mode: 'flight_or_high_speed_rail', label: '高铁/航班', pricePerPerson: 580, durationMinutes: 240 },
      hotel: { name: '成都春熙路酒店', pricePerNight: 420, note: '市中心舒适型' },
      pois: [
        { id: 'cd-panda', name: '成都大熊猫繁育研究基地', type: 'attraction', city: 'chengdu', lat: 30.7334, lng: 104.1451, duration: 240, price: 55, rating: 4.7, indoor: false, familyFriendly: true, tags: ['大熊猫', '亲子'], description: '全球最著名的大熊猫繁育基地' },
        { id: 'cd-kuanzhai', name: '宽窄巷子', type: 'attraction', city: 'chengdu', lat: 30.6712, lng: 104.0612, duration: 180, price: 0, rating: 4.5, indoor: false, familyFriendly: true, tags: ['历史', '免费'], description: '清代遗留的老街道' },
        { id: 'cd-mingting', name: '明婷小馆', type: 'restaurant', city: 'chengdu', lat: 30.6878, lng: 104.0978, duration: 90, price: 70, rating: 4.5, indoor: true, familyFriendly: true, tags: ['川菜', '家常'], description: '成都代表性苍蝇馆子' }
      ]
    },
    'lijiang-dali': {
      id: 'lijiang-dali', name: '丽江-大理', theme: '文艺漫游',
      center: { lat: 25.6, lng: 100.23 },
      transport: { mode: 'flight', label: '飞机+当地包车', pricePerPerson: 1500, durationMinutes: 300 },
      hotel: { name: '丽江古城民宿', pricePerNight: 380, note: '纳西风格特色民宿' },
      pois: [
        { id: 'lj-oldtown', name: '丽江古城', type: 'attraction', city: 'lijiang', lat: 26.8712, lng: 100.2334, duration: 300, price: 50, rating: 4.5, indoor: false, familyFriendly: true, tags: ['古城', '世界遗产'], description: '世界文化遗产纳西古城' },
        { id: 'dl-oldtown', name: '大理古城', type: 'attraction', city: 'dali', lat: 25.6923, lng: 100.1612, duration: 240, price: 0, rating: 4.5, indoor: false, familyFriendly: true, tags: ['古城', '免费'], description: '始建于明朝洪武年间' },
        { id: 'dl-baizu-rest', name: '白族风味餐厅', type: 'restaurant', city: 'dali', lat: 25.6934, lng: 100.1612, duration: 90, price: 90, rating: 4.4, indoor: true, familyFriendly: true, tags: ['白族', '云南菜'], description: '酸辣鱼、乳扇沙琪玛' }
      ]
    }
  };

  return fallbackData[destId] || fallbackData['qingdao-weihai'];
}