/* ============================================================
 *  云途 · 预算 & 体力 & 时间三维引擎
 * ============================================================ */

import { estEnergy } from '../utils/geo.js';
import { formatCNY } from '../utils/dom.js';

function safe(n, d) { n = Number(n); return isFinite(n) ? n : (d || 0); }
function round1(n) { return Math.round(n * 10) / 10; }

function computeDay(itinerary, dayIndex) {
  const result = { totalCost: 0, byCategory: { attractions: 0, restaurants: 0, transport: 0, hotelShare: 0 }, energy: 0 };
  if (!itinerary?.days?.[dayIndex]) return result;
  const day = itinerary.days[dayIndex];
  const people = safe(itinerary.meta?.people, 2);
  if (!day?.items) return result;

  for (const item of day.items) {
    if (!item) continue;
    const cost = safe(item.cost, 0);
    if (item.type === 'attraction' || item.type === 'scenic') {
      const c = cost * people;
      result.byCategory.attractions += c;
      result.totalCost += c;
    } else if (item.type === 'restaurant') {
      const c = cost * people;
      result.byCategory.restaurants += c;
      result.totalCost += c;
    } else if (item.type === 'transport' || item.type === 'localTransport') {
      result.byCategory.transport += cost;
      result.totalCost += cost;
    } else if (item.type === 'hotel' || item.type === 'hotelShare') {
      result.byCategory.hotelShare += cost;
      result.totalCost += cost;
    }
    result.energy += Number(item.energyCost ?? estEnergy(item.type, item.durationMin, item.poi?.indoor));
  }
  result.totalCost = Math.round(result.totalCost);
  result.energy = round1(result.energy);
  return result;
}

function computeTotal(itinerary) {
  const result = {
    total: 0,
    breakdown: { transport: 0, hotel: 0, attractions: 0, restaurants: 0, localTransport: 0, contingency: 0 },
    used: 0, remaining: 0, byDay: [], byPerson: 0,
    energy: { avg: 0, byDay: [], max: 0, warnings: [] },
    time: { byDay: [], avgHours: 0 }
  };
  if (!itinerary) return result;

  const meta = itinerary.meta || {};
  const people = safe(meta.people, 2);
  const days = safe(meta.days, 1);
  const transport = itinerary.transport || {};

  if (transport.isPerVehicle) {
    result.breakdown.transport = Math.round(safe(transport.totalCost, 0));
  } else {
    result.breakdown.transport = Math.round(safe(transport.pricePerPerson, 0) * people * 2);
  }

  const hotel = itinerary.hotel || {};
  const nights = Math.max(0, days - 1);
  result.breakdown.hotel = Math.round(safe(hotel.pricePerNight, 0) * nights);

  let attractionsTotal = 0, restaurantsTotal = 0;
  if (itinerary.days) {
    itinerary.days.forEach((day, idx) => {
      let dayCost = 0, dayDurationHours = 0, dayEnergy = 0;
      if (day?.items) {
        for (const it of day.items) {
          if (!it) continue;
          const cost = safe(it.cost, 0);
          if (it.type === 'attraction' || it.type === 'scenic') {
            const c = cost * people;
            attractionsTotal += c;
            dayCost += c;
          } else if (it.type === 'restaurant') {
            const c = cost * people;
            restaurantsTotal += c;
            dayCost += c;
          }
          const dh = safe(it.durationHours ?? (it.durationMin ? it.durationMin / 60 : null), 1.5);
          dayDurationHours += dh;
          dayEnergy += Number(it.energyCost ?? estEnergy(it.type, it.durationMin, it.poi?.indoor));
        }
      }
      result.energy.byDay.push(round1(dayEnergy));
      result.time.byDay.push(round1(dayDurationHours));
      result.byDay.push({ dayIndex: idx + 1, totalCost: Math.round(dayCost), energy: round1(dayEnergy), hours: round1(dayDurationHours) });
    });
  }

  result.breakdown.attractions = Math.round(attractionsTotal);
  result.breakdown.restaurants = Math.round(restaurantsTotal);
  result.breakdown.localTransport = Math.round(days * people * 30);

  const subtotal = result.breakdown.transport + result.breakdown.hotel +
    result.breakdown.attractions + result.breakdown.restaurants + result.breakdown.localTransport;
  result.breakdown.contingency = Math.round(subtotal * 0.15);
  result.total = Math.round(subtotal + result.breakdown.contingency);
  result.used = result.total;
  result.remaining = Math.round(safe(meta.totalBudget, 0) - result.total);
  result.byPerson = Math.round(result.total / people);

  const eSum = result.energy.byDay.reduce((s, v) => s + v, 0);
  result.energy.avg = round1(eSum / Math.max(1, result.energy.byDay.length));
  result.energy.max = Math.max(0, ...(result.energy.byDay.length ? result.energy.byDay : [0]));
  if (result.energy.avg > 70) result.energy.warnings.push('整体行程平均体力指数超过 70');
  result.energy.byDay.forEach((v, i) => {
    if (v > 120) result.energy.warnings.push('第 ' + (i + 1) + ' 天体力消耗过高 (' + v + ')');
  });

  const tSum = result.time.byDay.reduce((s, v) => s + v, 0);
  result.time.avgHours = round1(tSum / Math.max(1, result.time.byDay.length));

  return result;
}

function validate(itinerary, params) {
  const meta = itinerary.meta || {};
  const total = computeTotal(itinerary);
  const budget = params?.budget != null ? Number(params.budget) : Number(meta.totalBudget || 0);
  const hotel = itinerary.hotel || {};

  const result = {
    budget: {
      total: total.total, budget,
      remaining: budget - total.total,
      over: budget > 0 ? total.total - budget : 0,
      ok: budget === 0 || total.total <= budget * 1.15,
      breakdown: total.breakdown
    },
    energy: {
      avg: total.energy.avg, max: total.energy.max,
      ok: total.energy.avg <= 80 && total.energy.max <= 140,
      byDay: total.energy.byDay, warnings: total.energy.warnings
    },
    time: {
      avgHours: total.time.avgHours, byDay: total.time.byDay,
      ok: total.time.avgHours <= 10, warnings: []
    },
    warnings: [], suggestions: []
  };

  if (budget > 0 && total.total > budget * 1.15) {
    result.warnings.push(
      '预算 ¥' + Math.round(budget).toLocaleString() +
      '，预估 ¥' + Math.round(total.total).toLocaleString() +
      '，已超标 ' + Math.round(total.total / budget * 100 - 100) + '%'
    );
    result.suggestions.push(
      '建议调整：降低酒店档次（当前 ¥' + Math.round(hotel.pricePerNight || 0) + '/晚 → 经济型），或减少高价景点'
    );
  } else if (budget > 0 && total.total < budget * 0.7) {
    result.suggestions.push('当前仅花费预算约 ' + Math.round(total.total / budget * 100) + '%，可考虑增加景点或提升住宿');
  } else if (budget > 0 && total.total <= budget) {
    result.suggestions.push('行程在预算内');
  }

  total.time.byDay.forEach((hours, i) => {
    if (hours > 10) result.warnings.push('第 ' + (i + 1) + ' 天游览时长超过 10 小时');
    if (hours < 3) result.suggestions.push('第 ' + (i + 1) + ' 天安排较少，可考虑加景点或放松节奏');
  });

  return result;
}

export { formatCNY, computeDay, computeTotal, validate, estEnergy };