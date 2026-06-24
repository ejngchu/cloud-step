/* ============================================================
 *  云途 · 地图渲染（Canvas 2D）
 * ============================================================ */

import { haversineKm, projectPoints } from '../utils/geo.js';

const COLORS = {
  attraction: '#6366F1', restaurant: '#F59E0B', rest: '#A855F7',
  hotel: '#10B981', line: '#0EA5E9', lineDash: '#94A3B8',
  text: '#0F172A', textSub: '#475569', bg: '#F8FAFC', grid: '#E2E8F0'
};

function drawArrowHead(ctx, fromX, fromY, toX, toY, color) {
  const angle = Math.atan2(toY - fromY, toX - fromX);
  const size = 6;
  ctx.beginPath();
  ctx.moveTo(toX, toY);
  ctx.lineTo(toX - size * Math.cos(angle - Math.PI / 6), toY - size * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(toX - size * Math.cos(angle + Math.PI / 6), toY - size * Math.sin(angle + Math.PI / 6));
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

function drawScale(ctx, width, height, rawPoints, projected) {
  if (rawPoints.length < 2) return;
  let totalKm = 0, totalPx = 0;
  for (let i = 0; i < rawPoints.length - 1; i++) totalKm += haversineKm(rawPoints[i], rawPoints[i + 1]);
  for (let i = 0; i < projected.length - 1; i++) {
    const dx = projected[i + 1].x - projected[i].x;
    const dy = projected[i + 1].y - projected[i].y;
    totalPx += Math.sqrt(dx * dx + dy * dy);
  }
  if (totalPx < 1) return;
  const scalePx = 60;
  const scaleKm = (totalKm / totalPx) * scalePx;

  const y = 24, x = width - 80;
  ctx.strokeStyle = COLORS.textSub;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x, y); ctx.lineTo(x + scalePx, y); ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x, y - 4); ctx.lineTo(x, y + 4);
  ctx.moveTo(x + scalePx, y - 4); ctx.lineTo(x + scalePx, y + 4);
  ctx.stroke();
  ctx.fillStyle = COLORS.textSub;
  ctx.font = '11px -apple-system, PingFang SC, Microsoft YaHei, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('≈ ' + scaleKm.toFixed(1) + ' km', x + scalePx / 2, y - 6);
}

export function renderDay(canvasEl, dayObj) {
  if (!canvasEl || !dayObj) return;
  const dpr = Math.max(1, globalThis.devicePixelRatio || 1);
  const rect = canvasEl.getBoundingClientRect ? canvasEl.getBoundingClientRect() : { width: 600, height: 320 };
  const width = Math.max(400, rect.width || canvasEl.clientWidth || 600);
  const height = Math.max(260, rect.height || canvasEl.clientHeight || 320);
  canvasEl.width = Math.floor(width * dpr);
  canvasEl.height = Math.floor(height * dpr);
  canvasEl.style.width = width + 'px';
  canvasEl.style.height = height + 'px';

  const ctx = canvasEl.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
  bgGrad.addColorStop(0, '#F1F5F9'); bgGrad.addColorStop(1, '#F8FAFC');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  const items = (dayObj.items || []).filter(i => i?.poi?.lat != null);
  if (!items.length) {
    ctx.fillStyle = COLORS.textSub;
    ctx.font = '13px -apple-system, PingFang SC, Microsoft YaHei, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('当日没有可绘制的地点数据', width / 2, height / 2);
    return;
  }

  const hotelPoint = dayObj.cityKey ? {
    lat: dayObj.hotel?.lat || items[0].poi.lat,
    lng: dayObj.hotel?.lng || items[0].poi.lng,
    name: dayObj.hotel?.name || '酒店/起点', type: 'hotel'
  } : { lat: items[0].poi.lat, lng: items[0].poi.lng, name: '起点', type: 'hotel' };

  const allPoints = [hotelPoint].concat(items.map(i => Object.assign({}, i.poi, { type: i.type })));
  const padding = 60;
  const projected = projectPoints(allPoints, width, height, padding);

  ctx.lineWidth = 2.5;
  ctx.strokeStyle = COLORS.line;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  for (let i = 0; i < projected.length - 1; i++) {
    const a = projected[i], b = projected[i + 1];
    ctx.beginPath();
    ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    drawArrowHead(ctx, a.x, a.y, b.x, b.y, COLORS.line);
  }

  projected.forEach((pt, idx) => {
    const isHotel = idx === 0;
    const type = isHotel ? 'hotel' : (pt.poi.type || 'attraction');
    const color = COLORS[type] || COLORS.attraction;

    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 14, 0, Math.PI * 2);
    ctx.fillStyle = '#FFFFFF'; ctx.fill();
    ctx.lineWidth = 3; ctx.strokeStyle = color; ctx.stroke();

    ctx.fillStyle = color;
    ctx.font = 'bold 12px -apple-system, PingFang SC, Microsoft YaHei, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(isHotel ? 'H' : String(idx), pt.x, pt.y);

    const label = pt.poi.name || ('点位 ' + idx);
    ctx.fillStyle = COLORS.text;
    ctx.font = '12px -apple-system, PingFang SC, Microsoft YaHei, sans-serif';
    const labelX = pt.x + 18, labelY = pt.y - 2;
    const textW = ctx.measureText(label).width;
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.fillRect(labelX - 2, labelY - 10, textW + 8, 16);
    ctx.fillStyle = COLORS.text;
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(label, labelX + 2, labelY + 2);

    if (!isHotel && items[idx - 1]?.time) {
      ctx.fillStyle = COLORS.textSub;
      ctx.font = '11px -apple-system, PingFang SC, Microsoft YaHei, sans-serif';
      ctx.fillText(items[idx - 1].time, labelX + 2, labelY + 16);
    }
  });

  drawScale(ctx, width, height, allPoints, projected);
}

export { COLORS };