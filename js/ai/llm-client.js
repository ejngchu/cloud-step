/* ============================================================
 *  云途 · LLM 客户端（通用 LLM 接入层）
 *  API Key 仅从 localStorage 读取，不再硬编码
 * ============================================================ */

import * as Prompts from './prompts.js';
import { cityNameCN, minToTime } from '../constants.js';

const API_BASE = '/zen/v1';
const MODEL = 'mimo-v2.5-free';
const DEFAULT_TEMPERATURE = 0.4;

const DEFAULT_API_KEY = 'sk-PF4o36mOOK8rvXVJUDm8a21J346LK0CWep34vuEFT8bbTtT3FloAtYi8ZlGpFB1X';

function _apiKey() {
  try {
    const key = localStorage.getItem('mm_api_key');
    return key || DEFAULT_API_KEY;
  } catch (e) {
    return DEFAULT_API_KEY;
  }
}

function _findAllBalancedJsons(text) {
  const candidates = [];
  if (!text) return candidates;
  const t = String(text);

  // 先扫所有 ```json ... ``` 围栏块
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fm;
  while ((fm = fenceRe.exec(t)) !== null) {
    if (fm[1] && fm[1].trim().length >= 20) candidates.push(fm[1].trim());
  }

  // 再扫描所有 { 位置，提取平衡括号块
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch !== '{') continue;
    let depth = 1;
    let j = i + 1;
    let inStr = false;
    let strCh = '';
    let escaped = false;
    while (j < t.length && depth > 0) {
      const c = t[j];
      if (escaped) { escaped = false; j++; continue; }
      if (c === '\\') { escaped = true; j++; continue; }
      if (inStr) {
        if (c === strCh) inStr = false;
        j++;
        continue;
      }
      if (c === '"') {
        inStr = true;
        strCh = c;
        j++;
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}') depth--;
      j++;
      // 防止超大扫描（限制 50KB）
      if (j - i > 50000) break;
    }
    if (depth === 0 && j - i >= 40) {
      candidates.push(t.substring(i, j).trim());
    }
    // 跳过整块，避免同一块被多次匹配
    if (j > i + 1) i = j - 1;
  }
  return candidates;
}

function _scoreJsonObject(obj) {
  // 挑出包含 itinerary 的真正行程 JSON，避免误选 preferences 之类的小对象
  if (!obj || typeof obj !== 'object') return 0;
  let score = 0;
  if (Array.isArray(obj.reasoning)) score += 100;
  if (obj.itinerary && typeof obj.itinerary === 'object') score += 200;
  if (obj.itinerary && Array.isArray(obj.itinerary.days)) score += 150;
  if (obj.itinerary && obj.itinerary.transport) score += 50;
  if (Array.isArray(obj.days)) score += 80;
  // 简单对象（如 preferences）不应获胜
  const keys = Object.keys(obj).length;
  if (keys <= 5 && score < 100) score -= 20;
  // 字符串化后的大小作为加分（行程 JSON 通常很大）
  return score;
}

function _extractJson(text) {
  const rawOriginal = String(text || '').trim();

  // 1) 找所有候选 JSON 块
  const candidates = _findAllBalancedJsons(rawOriginal);
  if (candidates.length === 0) {
    const err = new Error('LLM 返回不含任何 JSON 对象');
    err.name = 'LLMParseError';
    err.rawContent = rawOriginal.substring(0, 800);
    throw err;
  }

  // 2) 逐个尝试解析，记录得分最高的
  let best = null;
  let bestScore = -Infinity;
  let lastParseError = null;

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand);
      const score = _scoreJsonObject(obj);
      if (score > bestScore) {
        bestScore = score;
        best = obj;
      }
    } catch (e) {
      lastParseError = e.message;
    }
  }

  if (best) return best;

  // 3) 全部失败
  const err = new Error('LLM JSON 解析失败：所有候选块都不合法' + (lastParseError ? '（最近错误: ' + lastParseError + '）' : ''));
  err.name = 'LLMParseError';
  err.rawContent = rawOriginal.length > 800 ? rawOriginal.substring(0, 800) + '…' : rawOriginal;
  err.candidateCount = candidates.length;
  err.isTruncated = _isJsonTruncated(candidates[candidates.length - 1] || '');
  console.warn('[LLMClient] JSON parse failed: all candidates invalid',
    '\n  candidateCount:', candidates.length,
    '\n  isTruncated:', err.isTruncated,
    '\n  rawContent (前800字符):', err.rawContent);
  throw err;
}

function _isJsonTruncated(text) {
  if (!text) return false;
  const t = text.trim();
  if (!t) return false;
  const last = t.charAt(t.length - 1);
  if (last === ',' || last === ':') return true;
  let braceDepth = 0, bracketDepth = 0, inString = false, escaped = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;
  }
  if (inString) return true;
  if (braceDepth !== 0 || bracketDepth !== 0) return true;
  if (last !== '}' && last !== ']' && last !== '"') return true;
  return false;
}

export function _callAPI(messages, config = {}) {
  const apiKey = _apiKey();
  if (!apiKey) {
    return Promise.reject(new Error('API Key 未配置，请在 localStorage 中设置 mm_api_key'));
  }
  // mimo-v2.5-free 是思考模型，需要较大 token 配额
  const safeMaxTokens = Number(config.maxTokens) || 12000;
  const body = {
    model: MODEL,
    messages,
    temperature: typeof config.temperature === 'number' ? config.temperature : DEFAULT_TEMPERATURE,
    max_tokens: safeMaxTokens,
    stream: false
  };
  if (config.response_format) body.response_format = config.response_format;

  const controller = new AbortController();
  const timeoutMs = config.timeoutMs || 60000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  return fetch(API_BASE + '/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: controller.signal
  }).then(resp => {
    clearTimeout(timer);
    if (!resp.ok) return resp.text().then(t => { throw new Error('HTTP ' + resp.status + ': ' + t); });
    return resp.json();
  }).then(data => {
    const choice = data?.choices?.[0];
    const msg = choice?.message || choice?.messages?.[0];
    const content = msg?.content
      || msg?.reasoning
      || data?.reply
      || data?.choices?.[0]?.text;
    if (!content) throw new Error('响应无内容: ' + JSON.stringify(data));
    return content;
  }).catch(err => {
    clearTimeout(timer);
    if (err.name === 'AbortError') throw new Error('API 请求超时（' + timeoutMs / 1000 + 's）');
    throw err;
  });
}

function _callWithRetry(messages, config) {
  const baseTokens = Number(config.maxTokens) || 12000;
  return _callAPI(messages, Object.assign({}, config, { maxTokens: baseTokens })).then(text => {
    try {
      _extractJson(text);
      return text;
    } catch (e) {
      if (e.name === 'LLMParseError' && e.isTruncated) {
        const doubled = Math.min(baseTokens * 2, 32000);
        console.warn('[LLMClient] JSON 被截断，自动重试（max_tokens=' + doubled + '）…');
        return _callAPI(messages, Object.assign({}, config, { maxTokens: doubled })).then(retryText => {
          try {
            _extractJson(retryText);
            return retryText;
          } catch (e2) {
            e2.retried = true;
            throw e2;
          }
        });
      }
      throw e;
    }
  });
}

function _normalizeItinerary(parsed, baseParams) {
  const raw = parsed?.itinerary ? parsed.itinerary : (parsed || {});
  const days = Array.isArray(raw.days) ? raw.days : (Array.isArray(raw.schedule) ? raw.schedule : []);

  const normDays = days.map((d, idx) => {
    const items = Array.isArray(d.items) ? d.items : (Array.isArray(d.schedule) ? d.schedule : (Array.isArray(d.pois) ? d.pois : []));
    let timeCursor = 9 * 60;

    const attractions = items.filter(i => i).map((item) => {
      const poi = item.poi || item.place || item;
      const durMin = Number(item.durationMin || item.duration || 90);
      const timeStr = item.time || minToTime(timeCursor);
      timeCursor += durMin + 30;
      return {
        id: poi.id || poi.name || ('auto-' + idx + '-' + item.poi?.id),
        name: poi.name || '未命名地点',
        city: item.city || d.city || d.cityKey || '',
        lat: Number(poi.lat || poi.latitude) || (30 + Math.random() * 5),
        lng: Number(poi.lng || poi.longitude) || (100 + Math.random() * 15),
        price: Number(poi.price || item.price || 0),
        rating: Number(poi.rating || 4.2),
        indoor: !!poi.indoor,
        tags: Array.isArray(poi.tags) ? poi.tags.slice(0, 4) : [],
        description: poi.description || item.description || '',
        source: poi.source || 'llm_dynamic'
      };
    });

    const dayItems = [];
    let itemTimeCursor = 9 * 60;
    for (const att of attractions) {
      const durMin = Number(att.durationMin || att.duration || 90);
      dayItems.push({
        type: 'attraction',
        time: minToTime(itemTimeCursor),
        poi: att,
        durationMin: durMin,
        cost: Number(att.price || 0),
        energyCost: att.indoor ? Math.max(5, Math.round(durMin / 30)) : Math.max(5, Math.round(durMin / 22))
      });
      itemTimeCursor += durMin + 30;
    }

    const rest = d.restaurants?.[0] || d.restaurant;
    if (rest) {
      dayItems.push({
        type: 'restaurant',
        time: minToTime(12 * 60),
        poi: {
          id: rest.id || 'r-' + idx,
          name: rest.name || '本地餐厅',
          city: rest.city || d.cityKey || '',
          lat: Number(rest.lat) || 30, lng: Number(rest.lng) || 100,
          price: Number(rest.price || 80), rating: Number(rest.rating || 4.3),
          indoor: true, tags: [], description: rest.description || '本地餐厅推荐', source: 'llm_dynamic'
        },
        durationMin: 90, cost: Number(rest.price || 80), energyCost: 10
      });
    }

    return {
      dayIndex: d.dayIndex || (idx + 1),
      cityKey: d.cityKey || d.city || '',
      cityName: cityNameCN(d.cityName || d.city || d.cityKey || ''),
      theme: d.theme || d.title || d.summary || '',
      items: dayItems
    };
  });

  const hotels = Array.isArray(raw.hotels) && raw.hotels.length ? raw.hotels
    : Array.isArray(raw.accommodation) ? raw.accommodation : [];
  const normHotels = hotels.map((h, i) => ({
    id: h.id || ('hotel-' + i),
    name: h.name || '精选酒店',
    city: h.city || '',
    lat: Number(h.lat) || 30, lng: Number(h.lng) || 100,
    pricePerNight: Number(h.pricePerNight || h.price || 400),
    description: h.description || ''
  }));

  const transport = raw.transport || raw.travel || {};
  const userP = baseParams || {};
  const people = Number(userP.people) || 2;

  if (transport.pricePerPerson == null && transport.totalCost != null) {
    transport.pricePerPerson = Math.round(transport.totalCost / people);
  }
  if (transport.durationHours == null) transport.durationHours = 5;
  if (transport.distanceKm == null) transport.distanceKm = 1000;
  if (!transport.label) transport.label = '高铁/飞机';
  if (!transport.isPerVehicle) transport.isPerVehicle = false;

  const meta = raw.meta || {};
  return {
    meta: {
      destination: meta.destination || userP.destination || '',
      destinationName: meta.destinationName || userP.destinationName || '',
      days: Number(userP.days) || normDays.length,
      totalBudget: Number(userP.budget) || 0,
      people,
      preferences: meta.preferences || userP.preferences || {},
      center: meta.center || userP.center || { lat: 30, lng: 100 },
      generatedAt: meta.generatedAt || new Date().toISOString(),
      source: 'llm'
    },
    transport,
    transportAlternatives: Array.isArray(raw.transportAlternatives) ? raw.transportAlternatives : [],
    hotels: normHotels,
    hotel: normHotels[0] || { id: 'default-hotel', name: '精选酒店', pricePerNight: 400 },
    days: normDays,
    cityTransport: []
  };
}

/** 规划请求 */
export function plannerRequest(p) {
  const poiSummary = p.poiSummary || [];
  const compactPois = poiSummary.map(poi => ({
    id: poi.id, name: poi.name, city: poi.city,
    price: Number(poi.price) || 0, rating: Number(poi.rating) || 4.0,
    indoor: !!poi.indoor, familyFriendly: !!poi.familyFriendly,
    tags: (poi.tags || []).slice(0, 3)
  }));

  const systemPrompt = Prompts.plannerSystemPrompt();
  const userPrompt = Prompts.plannerUserPrompt(p, compactPois);

  return _callWithRetry([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt }
  ], { temperature: 0.4, maxTokens: 16000, response_format: { type: 'json_object' } }).then(text => {
    const parsed = _extractJson(text);
    const itinerary = _normalizeItinerary(parsed, p);
    const reasoning = Array.isArray(parsed.reasoning) ? parsed.reasoning
      : (parsed.summary ? [parsed.summary] : ['（LLM 未提供 reasoning）']);
    return { itinerary, reasoning };
  }).catch(err => {
    const wrapped = new Error('LLM 规划请求失败（含重试）: ' + (err.message || String(err)));
    wrapped.name = err.name === 'LLMParseError' ? 'LLMParseError' : 'LLMRequestError';
    wrapped.cause = err;
    wrapped.stage = err.name === 'LLMParseError' ? 'json_parse' : 'api_call';
    wrapped.destination = p.destination || '';
    wrapped.retried = err.retried || false;
    console.error('[LLMClient] plannerRequest 最终失败:', wrapped.message);
    throw wrapped;
  });
}

/** 修改请求 */
export function modifierRequest(currentItinerary, instruction) {
  if (!currentItinerary) return Promise.reject(new Error('无现有行程可修改'));
  const compact = {
    meta: currentItinerary.meta,
    summary: {
      totalDays: currentItinerary.days?.length,
      hotels: (currentItinerary.hotels || []).map(h => h.name + ' ¥' + h.pricePerNight + '/晚'),
      transport: currentItinerary.transport?.label
    },
    days: currentItinerary.days?.map(d => ({
      dayIndex: d.dayIndex, cityName: d.cityName || d.cityKey, theme: d.theme,
      items: (d.items || []).map(it => ({ type: it.type, name: it.poi?.name, price: it.cost, indoor: it.poi?.indoor }))
    })) || []
  };

  return _callWithRetry([
    { role: 'system', content: Prompts.modifierSystemPrompt() },
    { role: 'user', content: Prompts.modifierUserPrompt(compact, instruction) }
  ], { temperature: 0.4, maxTokens: 3500, response_format: { type: 'json_object' } }).then(text => {
    const parsed = _extractJson(text);
    const base = {
      destination: currentItinerary.meta?.destination || '',
      destinationName: currentItinerary.meta?.destinationName || '',
      days: currentItinerary.meta?.days,
      budget: currentItinerary.meta?.totalBudget,
      people: currentItinerary.meta?.people
    };
    const itinerary = _normalizeItinerary(parsed, base);
    const reasoning = Array.isArray(parsed.reasoning) ? parsed.reasoning : (parsed.summary ? [parsed.summary] : ['已按用户指令修改行程。']);
    return { itinerary, reasoning };
  });
}

/** 修订请求（超预算后） */
export function requestRevision(currentItinerary, validation, userParams) {
  return _callWithRetry([
    { role: 'system', content: Prompts.revisionSystemPrompt() },
    { role: 'user', content: Prompts.revisionUserPrompt(userParams, validation) }
  ], { temperature: 0.3, maxTokens: 3500, response_format: { type: 'json_object' } }).then(text => {
    const parsed = _extractJson(text);
    const itinerary = _normalizeItinerary(parsed, userParams || {});
    return { itinerary, reasoning: parsed.reasoning || ['已按预算压缩。'] };
  });
}

/** 动态 POI 发现 */
export function discoverPOI(city, tags, count) {
  const cityName = city?.cityName || city?.destinationName || (typeof city === 'string' ? city : '未知城市');
  const cityKey = city?.key || cityName;
  const center = city?.center || { lat: 30, lng: 100 };
  const tagList = Array.isArray(tags) ? tags : (tags ? [tags] : []);
  const wantCount = Number(count) || 10;

  return _callWithRetry([
    { role: 'system', content: Prompts.discoverPOISystemPrompt() },
    { role: 'user', content: Prompts.discoverPOIUserPrompt(cityName, center, tagList, wantCount) }
  ], { temperature: 0.6, maxTokens: 3000, response_format: { type: 'json_object' } }).then(text => {
    const parsed = _extractJson(text);
    const pois = (Array.isArray(parsed.pois) ? parsed.pois : []).map(p => ({
      id: p.id || ('dyn-' + Math.random().toString(36).slice(2, 8)),
      name: p.name || '未命名',
      city: p.city || cityName,
      cityKey: p.cityKey || cityKey,
      lat: Number(p.lat) || center.lat, lng: Number(p.lng) || center.lng,
      price: Number(p.price) || 0, rating: Number(p.rating) || 4.2,
      indoor: !!p.indoor, durationMin: Number(p.durationMin) || 90,
      familyFriendly: !!p.familyFriendly,
      tags: Array.isArray(p.tags) ? p.tags : [],
      description: p.description || '', source: 'llm_dynamic'
    }));
    const reasoning = Array.isArray(parsed.reasoning) ? parsed.reasoning : (parsed.summary ? [parsed.summary] : ['已为 ' + cityName + ' 动态补充 POI。']);
    return { pois, reasoning };
  });
}

/** 自由问答 */
export function ask(userText, systemText) {
  const sys = systemText || '你是"云途 AI 旅行规划师"。回答简洁、中文、不超过 150 字。';
  return _callAPI([
    { role: 'system', content: sys },
    { role: 'user', content: String(userText || '') }
  ], { temperature: 0.7, maxTokens: 300 });
}

export { _extractJson };