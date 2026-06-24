/* ============================================================
 *  云途 · 共享工具 — 地理计算（Haversine、投影）
 *  全模块统一引用，消除重复实现
 * ============================================================ */

/**
 * Haversine 公式：计算两点间球面距离（公里）
 * @param {{lat:number, lng:number}} a
 * @param {{lat:number, lng:number}} b
 * @returns {number} 距离（公里），最小返回 0
 */
export function haversineKm(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return 0;
  const R = 6371;
  const toRad = (x) => x * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat), lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * 将经纬度点数组做线性投影 → Canvas 像素坐标
 * @param {{lat:number, lng:number}[]} points
 * @param {number} width canvas 宽度
 * @param {number} height canvas 高度
 * @param {number} padding 内边距
 * @returns {{x:number, y:number, poi:object}[]}
 */
export function projectPoints(points, width, height, padding = 60) {
  if (!points || !points.length) return [];

  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const p of points) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }

  const pad = 0.01;
  if (maxLat - minLat < pad) { minLat -= pad; maxLat += pad; }
  if (maxLng - minLng < pad) { minLng -= pad; maxLng += pad; }

  const workW = width - padding * 2;
  const workH = height - padding * 2;
  const scale = Math.min(workW / (maxLng - minLng), workH / (maxLat - minLat));
  const actualW = (maxLng - minLng) * scale;
  const actualH = (maxLat - minLat) * scale;
  const offsetX = padding + (workW - actualW) / 2;
  const offsetY = padding + (workH - actualH) / 2;

  return points.map(p => ({
    x: offsetX + (p.lng - minLng) * scale,
    y: offsetY + (maxLat - p.lat) * scale,
    poi: p
  }));
}

/**
 * 最近邻排序：按就近原则重排景点数组
 * @param {{lat:number, lng:number}[]} points
 * @param {{lat:number, lng:number}|null} startPoint
 * @returns {{lat:number, lng:number}[]}
 */
export function nearestNeighborOrder(points, startPoint) {
  if (!points || !points.length) return [];
  const remaining = points.slice();
  const ordered = [];
  let current = startPoint || remaining[0];
  while (remaining.length) {
    let minIdx = 0, minDist = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const d = haversineKm(current, remaining[i]);
      if (d < minDist) { minDist = d; minIdx = i; }
    }
    const picked = remaining.splice(minIdx, 1)[0];
    ordered.push(picked);
    current = picked;
  }
  return ordered;
}

/**
 * 体力估算（纯数学，不做语义决策）
 * @param {string} type - attraction/restaurant/hotel/transport
 * @param {number} durationMin - 持续时间（分钟）
 * @param {boolean} indoor - 是否室内
 * @returns {number}
 */
export function estEnergy(type, durationMin, indoor) {
  if (type === 'restaurant') return Math.max(5, Math.round(durationMin / 15));
  if (type === 'hotel' || type === 'rest') return 0;
  if (type === 'transport') return Math.round(durationMin / 30);
  const base = indoor ? durationMin / 30 : durationMin / 22;
  return Math.round(base);
}