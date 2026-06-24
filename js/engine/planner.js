/* ============================================================
 *  云途 · 本地兜底规划引擎（Legacy）
 *  当 LLM 不可用时使用，基于评分 + 按城市分配
 * ============================================================ */

import { deepClone } from '../utils/clone.js';
import { haversineKm, estEnergy } from '../utils/geo.js';
import { cityNameCN, minToTime, TIME_SLOTS } from '../constants.js';
import { getDataSync } from '../data/data-manager.js';
import { computeTotal } from './budget.js';

function buildTransportToNext(from, to) {
  if (!from || !to) return { mode: 'walk', label: '步行', distanceKm: 0.5, durationMin: 10, cost: 0 };
  const d = haversineKm(from, to);
  if (d < 2) {
    return { mode: 'walk', label: '步行前往约' + d.toFixed(1) + '公里', distanceKm: Math.round(d * 10) / 10, durationMin: Math.max(5, Math.round(d * 12)), cost: 0 };
  }
  if (d < 8) {
    return { mode: 'subway', label: '地铁/公交约' + d.toFixed(1) + '公里', distanceKm: Math.round(d * 10) / 10, durationMin: Math.max(15, Math.round(d * 6 + 10)), cost: 4 };
  }
  return { mode: 'taxi', label: '打车约' + d.toFixed(1) + '公里', distanceKm: Math.round(d * 10) / 10, durationMin: Math.max(20, Math.round(d * 3 + 10)), cost: Math.max(15, Math.round(d * 2.8 + 8)) };
}

function buildItem(slot, poi) {
  const notes = (poi.description || '').slice(0, 40);
  return {
    time: slot.time, endTime: slot.endTime,
    poi: deepClone(poi),
    type: poi.type === 'restaurant' ? 'restaurant' : 'attraction',
    cost: Number(poi.price) || 0,
    durationMin: Number(poi.duration) || 60,
    energyCost: estEnergy(poi.type || 'attraction', poi.duration || 60, poi.indoor),
    notes,
    toNext: { mode: 'walk', label: '步行', distanceKm: 0, durationMin: 0, cost: 0 }
  };
}

function assignToNext(items) {
  for (let i = 0; i < items.length - 1; i++) {
    items[i].toNext = buildTransportToNext(items[i].poi, items[i + 1].poi);
  }
  if (items.length) {
    items[items.length - 1].toNext = { mode: 'hotel', label: '返回酒店', distanceKm: 2, durationMin: 20, cost: 20 };
  }
}

function groupByCity(pois) {
  const map = {};
  for (const p of pois) {
    const c = p.city || 'main';
    if (!map[c]) map[c] = [];
    map[c].push(p);
  }
  const arr = Object.keys(map).map(k => ({ city: k, pois: map[k] }));
  arr.sort((a, b) => b.pois.length - a.pois.length);
  return arr;
}

function summaryFromItems(items) {
  let totalCost = 0, attractions = 0, restaurants = 0, totalWalkingKm = 0, totalEnergy = 0, highlight = '';
  for (const it of items) {
    totalCost += (it.cost || 0);
    if (it.type === 'attraction') attractions += (it.cost || 0);
    if (it.type === 'restaurant') restaurants += (it.cost || 0);
    totalEnergy += it.energyCost || 0;
    if (it.toNext?.mode === 'walk') totalWalkingKm += it.toNext.distanceKm || 0;
    if (!highlight && it.type === 'attraction' && it.poi) highlight = it.poi.name;
  }
  return {
    totalCost: Math.round(totalCost), attractions: Math.round(attractions),
    restaurants: Math.round(restaurants), totalWalkingKm: Math.round(totalWalkingKm * 10) / 10,
    totalEnergy: Math.round(totalEnergy), highlight: highlight || '自由活动'
  };
}

function generateDays(data, params) {
  const days = Number(params.days) || 3;
  const budgetPerDay = (Number(params.budget) || 6000) / days;
  const attractions = (data.pois || []).filter(p => p.type === 'attraction');
  const restaurants = (data.pois || []).filter(p => p.type === 'restaurant');

  function pickBudgetSorted(pool, maxPricePerPerson) {
    const sorted = pool.slice().sort((a, b) => (Number(a.price) || 0) - (Number(b.price) || 0));
    const eligible = sorted.filter(p => (Number(p.price) || 0) <= maxPricePerPerson);
    return eligible.length ? eligible : sorted;
  }

  const byCity = groupByCity(attractions);
  const restByCity = groupByCity(restaurants);
  const cities = byCity.map(c => c.city);

  const cityBuckets = {};
  byCity.forEach(c => { cityBuckets[c.city] = pickBudgetSorted(c.pois, budgetPerDay / 4); });
  const restBuckets = {};
  restByCity.forEach(c => { restBuckets[c.city] = pickBudgetSorted(c.pois, budgetPerDay / 3); });

  const multiCity = cities.length > 1;
  const switchDay = multiCity ? Math.max(2, Math.ceil(days / 2)) : -1;

  const result = [];
  for (let i = 0; i < days; i++) {
    let cityKey = cities[0];
    if (multiCity) cityKey = i < switchDay ? cities[0] : (cities[1] || cities[0]);

    let pool = (cityBuckets[cityKey] || []).length ? cityBuckets[cityKey] : pickBudgetSorted(attractions, budgetPerDay / 4);
    let restPool = (restBuckets[cityKey] || []).length ? restBuckets[cityKey] : pickBudgetSorted(restaurants, budgetPerDay / 3);

    const items = [];

    for (const slot of TIME_SLOTS) {
      if (slot.type === 'restaurant') {
        const r = restPool.length ? restPool.shift() : (restaurants[Math.floor(Math.random() * restaurants.length)] || { name: '本地特色餐厅', type: 'restaurant', price: 80, duration: 90, description: '本地特色餐饮' });
        items.push(buildItem(slot, r));
      } else {
        if (pool.length) {
          const idx = Math.floor(Math.random() * pool.length);
          items.push(buildItem(slot, pool.splice(idx, 1)[0]));
        } else {
          const fallback = attractions[Math.floor(Math.random() * attractions.length)] || { name: '自由漫步', type: 'attraction', price: 0, duration: 60, description: '自由漫步城市' };
          items.push(buildItem(slot, fallback));
        }
      }
    }

    assignToNext(items);
    result.push({
      dayIndex: i + 1, dayLabel: 'Day ' + (i + 1),
      theme: cityNameCN(cityKey) || '城市漫游',
      items, summary: summaryFromItems(items)
    });
  }
  return result;
}

export function generate(destId, params = { days: 3, budget: 6000, people: 2 }) {
  const data = getDataSync(destId) || {};
  const people = Number(params.people) || 2;
  const meta = {
    destination: destId || (data.id || 'unknown'),
    destinationName: data.name || '目的地',
    theme: data.theme || '自由行',
    days: Number(params.days) || 3,
    totalBudget: Number(params.budget) || 6000,
    people,
    generatedAt: new Date().toISOString(),
    source: 'fallback'
  };
  const transport = {
    mode: (data.transport?.mode) || 'high_speed_rail',
    label: (data.transport?.label) || '高铁',
    pricePerPerson: Number(data.transport?.pricePerPerson || 200),
    durationMinutes: Number(data.transport?.durationMinutes || 120)
  };
  const hotel = {
    name: (data.hotel?.name) || '精选酒店',
    pricePerNight: Number(data.hotel?.pricePerNight || 400),
    note: (data.hotel?.note) || ''
  };

  const itinerary = {
    meta, transport, hotel,
    days: generateDays(data, meta),
    budget: { total: 0, breakdown: {}, used: 0, remaining: 0 }
  };

  itinerary.budget = computeTotal(itinerary);
  return itinerary;
}

export function cloneItinerary(it) { return deepClone(it); }

export function removeItem(itinerary, dayIndex, itemIndex) {
  const it = deepClone(itinerary);
  if (!it.days?.[dayIndex]) return it;
  const items = it.days[dayIndex].items;
  if (!items || itemIndex < 0 || itemIndex >= items.length) return it;
  items.splice(itemIndex, 1);
  assignToNext(items);
  it.days[dayIndex].summary = summaryFromItems(items);
  it.budget = computeTotal(it);
  return it;
}

export function replaceItem(itinerary, dayIndex, itemIndex, newPoi) {
  const it = deepClone(itinerary);
  if (!it.days?.[dayIndex] || !newPoi) return it;
  const items = it.days[dayIndex].items;
  if (!items || itemIndex < 0 || itemIndex >= items.length) return it;
  const slot = { time: items[itemIndex].time, endTime: items[itemIndex].endTime, type: newPoi.type || 'attraction' };
  items[itemIndex] = buildItem(slot, newPoi);
  assignToNext(items);
  it.days[dayIndex].summary = summaryFromItems(items);
  it.budget = computeTotal(it);
  return it;
}

export function swapForIndoor(itinerary, dayIndex, itemIndex) {
  const it = deepClone(itinerary);
  if (!it.days?.[dayIndex]) return it;
  const items = it.days[dayIndex].items;
  if (!items || itemIndex < 0 || itemIndex >= items.length) return it;
  const current = items[itemIndex];
  items[itemIndex] = buildItem(
    { time: current.time, endTime: current.endTime, type: 'attraction' },
    { id: 'indoor-' + Date.now(), name: '室内休闲：' + (current.poi?.name || '备选'), type: 'attraction', price: Math.max(0, (current.cost || 0) - 20), duration: Math.min(120, (current.durationMin || 90)), indoor: true, familyFriendly: true, description: '临时调整为室内休闲活动' }
  );
  items.push(buildItem(
    { time: '20:45', endTime: '21:45', type: 'attraction' },
    { id: 'indoor-extra-' + Date.now(), name: '夜间漫步', type: 'attraction', price: 0, duration: 60, indoor: false, description: '自由活动' }
  ));
  assignToNext(items);
  it.days[dayIndex].summary = summaryFromItems(items);
  it.budget = computeTotal(it);
  return it;
}

export function reduceEnergy(itinerary, dayIndex, itemIndex) {
  const it = deepClone(itinerary);
  if (!it.days?.[dayIndex]) return it;
  const items = it.days[dayIndex].items;
  if (!items || itemIndex < 0 || itemIndex >= items.length) return it;
  const current = items[itemIndex];
  items[itemIndex] = buildItem(
    { time: current.time, endTime: current.endTime, type: 'rest' },
    { id: 'rest-' + Date.now(), name: (current.time && current.time < '14:00') ? '午休时光' : '慢时光', type: 'rest', price: 0, duration: 90, indoor: true, familyFriendly: true, description: '稍作休息，补充能量' }
  );
  assignToNext(items);
  it.days[dayIndex].summary = summaryFromItems(items);
  it.budget = computeTotal(it);
  return it;
}

export function changeBudget(itinerary, newBudget) {
  const it = deepClone(itinerary);
  if (!it.meta) it.meta = {};
  it.meta.totalBudget = Number(newBudget) || 0;
  it.budget = computeTotal(it);
  return it;
}

export function addFreeDay(itinerary, theme) {
  const it = deepClone(itinerary);
  if (!it.days) it.days = [];
  const idx = it.days.length;
  const items = [];
  items.push(buildItem({ time: '10:00', endTime: '12:00', type: 'attraction' }, { id: 'free-1', name: '自由活动 · 上午', type: 'attraction', price: 0, duration: 120, indoor: false, familyFriendly: true, description: '自由安排' }));
  items.push(buildItem({ time: '12:30', endTime: '14:00', type: 'restaurant' }, { id: 'free-2', name: '本地特色午餐', type: 'restaurant', price: 80, duration: 90, indoor: true, familyFriendly: true, description: '自由选择餐厅' }));
  items.push(buildItem({ time: '15:00', endTime: '17:30', type: 'attraction' }, { id: 'free-3', name: '自由活动 · 下午', type: 'attraction', price: 0, duration: 150, indoor: false, familyFriendly: true, description: '自由漫步或购物' }));
  items.push(buildItem({ time: '19:00', endTime: '20:30', type: 'restaurant' }, { id: 'free-4', name: '晚餐 · 自由选择', type: 'restaurant', price: 100, duration: 90, indoor: true, familyFriendly: true, description: '选择心仪的餐厅' }));
  assignToNext(items);
  it.days.push({ dayIndex: idx, dayLabel: '第 ' + (idx + 1) + ' 天', theme: theme || '自由活动日', items, summary: summaryFromItems(items) });
  if (it.meta) it.meta.days = it.days.length;
  it.budget = computeTotal(it);
  return it;
}

export function updatePeople(itinerary, newPeople) {
  const it = deepClone(itinerary);
  if (!it.meta) it.meta = {};
  it.meta.people = Number(newPeople) || 1;
  it.budget = computeTotal(it);
  return it;
}