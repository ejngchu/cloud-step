/* ============================================================
 *  云途 · 数据管理模块
 *  POI 数据加载 + 缓存 + LLM 动态补充
 * ============================================================ */

import { DESTINATIONS } from '../constants.js';
import { buildMinimalFallback } from './fallback.js';

const cache = {};
const dynamicCache = {};
const DYNAMIC_TTL_MS = 24 * 60 * 60 * 1000;

let customAdapter = null;

function now() { return Date.now(); }

function getDynamicKey(destId) { return destId + '|dynamic'; }

function getDynamicCached(destId) {
  const key = getDynamicKey(destId);
  const entry = dynamicCache[key];
  if (!entry) return null;
  if (now() - entry.createdAt > DYNAMIC_TTL_MS) {
    delete dynamicCache[key];
    return null;
  }
  return entry.pois;
}

function setDynamicCached(destId, pois) {
  dynamicCache[getDynamicKey(destId)] = { pois, createdAt: now() };
}

async function fetchLocalJSON(id) {
  if (cache[id]) return cache[id];
  try {
    const res = await fetch('data/' + id + '.json');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    cache[id] = await res.json();
    return cache[id];
  } catch (e) {
    console.warn('[DataManager] fetch失败，使用兜底数据:', id);
    cache[id] = buildMinimalFallback(id);
    return cache[id];
  }
}

export function setDataSourceAdapter(fn) {
  customAdapter = fn;
}

async function getData(destId) {
  if (customAdapter) {
    try {
      const r = await customAdapter(destId);
      if (r) return r;
    } catch (e) {
      console.warn('[DataManager] customAdapter失败:', e);
    }
  }
  return await fetchLocalJSON(destId);
}

export function getDataSync(destId) {
  if (cache[destId]) return cache[destId];
  cache[destId] = buildMinimalFallback(destId);
  return cache[destId];
}

export function filterAttractions(data) {
  return (data?.pois || []).filter(p => p.type === 'attraction');
}

export function filterRestaurants(data) {
  return (data?.pois || []).filter(p => p.type === 'restaurant');
}

function mergeDynamicPois(baseData, dynamicPois) {
  if (!baseData || !Array.isArray(baseData.pois)) return baseData;
  if (!Array.isArray(dynamicPois) || dynamicPois.length === 0) return baseData;

  const existingIds = new Set(baseData.pois.map(p => p.id));
  const existingNames = new Set(baseData.pois.map(p => p.name));
  const merged = baseData.pois.slice();

  for (const p of dynamicPois) {
    if (!p?.name) continue;
    if (existingIds.has(p.id)) continue;
    if (existingNames.has(p.name)) continue;

    const normalized = {
      id: p.id || ('dyn-' + p.name.replace(/\s+/g, '')),
      name: p.name,
      type: p.type || 'attraction',
      category: (p.tags?.[0]) || '推荐',
      address: p.address || '',
      city: p.city || p.cityKey || baseData.id,
      cityKey: p.cityKey || baseData.id,
      lat: Number(p.lat) || (baseData.center?.lat ?? 30),
      lng: Number(p.lng) || (baseData.center?.lng ?? 110),
      duration: Number(p.durationMin) || 90,
      price: Number(p.price) || 0,
      priceRange: p.priceRange || (p.price ? '¥' + p.price : '免费'),
      description: p.description || 'AI 推荐的网红打卡地',
      tags: Array.isArray(p.tags) ? p.tags.slice(0, 4) : ['推荐'],
      rating: Number(p.rating) || 4.2,
      familyFriendly: !!p.familyFriendly,
      indoor: !!p.indoor,
      source: p.source || 'llm_dynamic'
    };

    if (normalized.type !== 'attraction' && normalized.type !== 'restaurant') {
      normalized.type = 'attraction';
    }

    const lowerName = normalized.name.toLowerCase();
    if (/餐厅|火锅|咖啡|美食|饭|菜/.test(lowerName)) {
      normalized.type = 'restaurant';
      normalized.indoor = true;
    }

    merged.push(normalized);
  }

  return {
    id: baseData.id, name: baseData.name, theme: baseData.theme,
    center: baseData.center, transport: baseData.transport,
    hotel: baseData.hotel, pois: merged
  };
}

/**
 * 主入口：获取 POI 数据（本地核心 + 可选 LLM 动态补充）
 */
export async function getDataWithDynamic(destId, opts = {}) {
  const base = await getData(destId);
  if (!opts.useDynamic) return base;

  let dynamic = opts.forceRefresh ? null : getDynamicCached(destId);

  if (!dynamic) {
    // 延迟导入 LLMClient 避免循环依赖
    try {
      const { discoverPOI } = await import('../ai/llm-client.js');
      if (typeof discoverPOI === 'function') {
        const result = await discoverPOI({
          id: base.id,
          cityName: base.name,
          destinationName: base.name,
          key: base.id,
          center: base.center || { lat: 30, lng: 110 }
        }, opts.tags, 12);
        dynamic = result?.pois || [];
        if (dynamic.length) setDynamicCached(destId, dynamic);
      } else {
        dynamic = [];
      }
    } catch (err) {
      console.warn('[DataManager] 动态 POI 发现失败:', err?.message);
      dynamic = [];
    }
  }

  return mergeDynamicPois(base, dynamic);
}

export function getDynamicStatus(destId) {
  const entry = dynamicCache[getDynamicKey(destId)];
  if (!entry) return { cached: false, ttl: 0 };
  const remain = Math.max(0, DYNAMIC_TTL_MS - (now() - entry.createdAt));
  return { cached: true, ttl: remain, count: entry.pois.length, createdAt: entry.createdAt };
}

export function clearDynamicCache(destId) {
  if (destId) { delete dynamicCache[getDynamicKey(destId)]; return; }
  for (const k of Object.keys(dynamicCache)) delete dynamicCache[k];
}

export { DESTINATIONS, getData };

export function getDestinations() {
  return DESTINATIONS.map(d => ({ ...d }));
}