/* ============================================================
 *  云途 · 行程面板渲染（向提案靠拢 - 丰富版）
 *  头部：目的地 + 三维度信息（交通/酒店/体力）
 *  天卡片：时间 + 类型图标 + 名称 + 费用/时长/体力
 *  每日小计
 * ============================================================ */

import { el, formatCNY } from '../utils/dom.js';
import { computeTotal, computeDay } from '../engine/budget.js';

const ICONS = {
  attraction: '🏛',
  scenic: '🏛',
  restaurant: '🍽',
  hotel: '🏨',
  hotelShare: '🏨',
  transport: '🚄',
  localTransport: '🚌',
  rest: '☕'
};

function getTypeIcon(type) {
  return ICONS[type] || '📍';
}

function formatDuration(minutes) {
  if (!minutes) return '';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return m + '分钟';
  if (m === 0) return h + '小时';
  return h + 'h' + m + 'm';
}

function formatHours(hours) {
  if (!hours) return '';
  return hours.toFixed(1) + '小时';
}

function energyLevel(value) {
  if (value <= 40) return { label: '轻松', class: 'energy-easy' };
  if (value <= 70) return { label: '适中', class: 'energy-normal' };
  if (value <= 100) return { label: '较累', class: 'energy-hard' };
  return { label: '很累', class: 'energy-exhaust' };
}

function renderHeader(itinerary) {
  const host = document.getElementById('summaryCards');
  if (!host) return;

  const meta = itinerary.meta || {};
  const total = computeTotal(itinerary);
  const days = itinerary.days?.length || meta.days || 0;
  const people = Number(meta.people) || 1;
  const transport = itinerary.transport || {};

  // 计算交通信息
  let transportInfo = '';
  if (transport.recommended) {
    const t = transport.recommended;
    const startCity = transport.startCityName || transport.startCity || '出发地';
    const destCity = transport.destinationHubName || transport.destinationHub || meta.destinationName || '目的地';
    transportInfo = `${t.icon || '🚄'} ${startCity}→${destCity} ${formatHours(t.durationHours)} ¥${Math.round(t.costPerPerson || 0)}/人`;
  } else if (transport.label) {
    transportInfo = `${transport.label || '交通'}`;
  }

  // 计算酒店信息
  const nights = Math.max(0, days - 1);
  let hotelInfo = '';
  if (itinerary.hotel?.pricePerNight) {
    hotelInfo = `🏨 ¥${Math.round(itinerary.hotel.pricePerNight)}/晚 × ${nights}晚`;
  } else {
    hotelInfo = `🏨 ¥${Math.round(total.breakdown?.hotel / Math.max(1, nights)) || 0}/晚 × ${nights}晚`;
  }

  // 计算体力信息
  const energyAvg = total.energy?.avg || 0;
  const energy = energyLevel(energyAvg);
  const energyInfo = `⚡ 平均体力 ${Math.round(energyAvg)}（${energy.label}）`;

  // 日期范围
  const startDate = meta.generatedAt ? new Date(meta.generatedAt).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }).replace('/', '.') : '';
  const endDate = startDate ? (() => {
    const d = new Date(meta.generatedAt);
    d.setDate(d.getDate() + days - 1);
    return d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }).replace('/', '.');
  })() : '';

  host.innerHTML = `
    <div class="itin-header">
      <div class="itin-left">
        <h2 class="itin-title">${meta.destinationName || '目的地'} ${days} 日游</h2>
        <div class="itin-subtitle">${people} 人${startDate ? ' · ' + startDate + ' – ' + endDate : ''} · 自由行</div>
      </div>
      <div class="itin-budget">
        预算 ${formatCNY(meta.totalBudget || total.total)}<br>
        已用 ${formatCNY(total.total)}
      </div>
    </div>
    <div class="itin-info-bar">
      <div class="info-item">${transportInfo || '🚄 交通待定'}</div>
      <div class="info-divider"></div>
      <div class="info-item">${hotelInfo || '🏨 住宿待定'}</div>
      <div class="info-divider"></div>
      <div class="info-item ${energy.class}">${energyInfo}</div>
    </div>
  `;
}

function buildScheduleItem(item, dayIndex, itemIndex) {
  const poi = item.poi || {};
  const icon = getTypeIcon(item.type);
  const cost = item.cost ? '¥' + Math.round(item.cost) : '';
  const duration = item.durationMin ? formatDuration(item.durationMin) : '';
  const energy = item.energyCost || 0;
  const energyClass = energyLevel(energy).class;
  const note = poi.description ? poi.description.slice(0, 40) : '';

  const itemEl = el('div', 'schedule-item');
  itemEl.innerHTML = `
    <div class="time">${item.time || '--:--'}</div>
    <div class="item-icon">${icon}</div>
    <div class="activity">
      <div class="activity-name">${poi.name || '自由安排'}</div>
      ${note ? `<div class="activity-note">${note}</div>` : ''}
    </div>
    <div class="item-tags">
      ${cost ? `<span class="tag tag-cost">${cost}</span>` : ''}
      ${duration ? `<span class="tag tag-time">${duration}</span>` : ''}
      ${energy > 0 ? `<span class="tag tag-energy ${energyClass}">⚡${Math.round(energy)}</span>` : ''}
    </div>
  `;
  return itemEl;
}

function buildDayCard(day, dayIndex, itinerary) {
  const card = el('div', 'day-card');

  // 计算当天统计
  const dayStats = computeDay(itinerary, dayIndex);
  const total = computeTotal(itinerary);
  const people = Number(itinerary.meta?.people) || 1;
  const dayTotalCost = Math.round(dayStats.totalCost);
  const dayHours = total.time?.byDay?.[dayIndex] || 0;
  const dayEnergy = dayStats.energy || 0;
  const itemCount = day.items?.length || 0;
  const spotCount = day.items?.filter(i => i.type === 'attraction' || i.type === 'scenic').length || 0;

  const header = el('div', 'day-header');
  const theme = day.theme || day.cityName || '城市漫游';

  header.innerHTML = `
    <div class="day-header-left">
      <span class="day-num">Day ${dayIndex + 1}</span>
      <span class="day-theme">${theme}</span>
      ${spotCount > 0 ? `<span class="day-spots">${spotCount}个景点</span>` : ''}
    </div>
    <div class="day-header-right">
      <span class="day-stat" title="当天费用">💰 ${formatCNY(dayTotalCost)}</span>
      <span class="day-stat" title="游览时长">⏱ ${formatHours(dayHours)}</span>
      <span class="day-stat ${energyLevel(dayEnergy).class}" title="体力消耗">⚡ ${Math.round(dayEnergy)}</span>
    </div>
  `;
  card.appendChild(header);

  const body = el('div', 'day-body');

  if (day.items && day.items.length) {
    for (let i = 0; i < day.items.length; i++) {
      body.appendChild(buildScheduleItem(day.items[i], dayIndex, i));
    }
  }

  // 每日小计
  const footer = el('div', 'day-footer');
  footer.innerHTML = `
    <span class="day-summary">当日合计</span>
    <span class="day-summary-stat">💰 ${formatCNY(dayTotalCost)} · ⏱ ${formatHours(dayHours)} · ⚡ ${Math.round(dayEnergy)}</span>
  `;
  body.appendChild(footer);

  card.appendChild(body);
  return card;
}

function renderDayCards(itinerary) {
  const host = document.getElementById('dayCards');
  if (!host) return;
  host.innerHTML = '';

  if (!itinerary.days || !itinerary.days.length) {
    host.innerHTML = '<div class="empty-state">暂无行程数据，点击顶部「✨ AI 生成行程」开始规划</div>';
    return;
  }

  for (let i = 0; i < itinerary.days.length; i++) {
    host.appendChild(buildDayCard(itinerary.days[i], i, itinerary));
  }
}

function renderSummaryMini(itinerary) {
  const host = document.getElementById('summaryMini');
  if (!host) return;

  const total = computeTotal(itinerary);
  const days = itinerary.days?.length || 0;
  const people = Number(itinerary.meta?.people) || 1;
  const perPerson = Math.round((total.total || 0) / Math.max(1, people));

  host.innerHTML = `
    <span class="mini-item">📅 <strong>${days} 天</strong></span>
    <span class="mini-item">💰 <strong>${formatCNY(total.total)}</strong></span>
    <span class="mini-item">👥 <strong>${formatCNY(perPerson)}/人</strong></span>
  `;
}

export function render(itinerary) {
  renderHeader(itinerary);
  renderDayCards(itinerary);
  renderSummaryMini(itinerary);
}

export function onDayClick(callback) { /* 暂不需要 */ }
