/* ============================================================
 *  云途 · LLM 客户端（通用 LLM 接入层）
 *  API Key 仅从 localStorage 读取，不再硬编码
 * ============================================================ */

import * as Prompts from './prompts.js';
import { cityNameCN, minToTime } from '../constants.js';
import { Logger } from './logger.js';

// 走 proxy-server 代理，避免 CORS 问题和 API Key 暴露
// proxy-server 路由：/api/llm/* → https://minnimax.chat/v1/*
const API_BASE = '/api/llm';
const MODEL = 'MiniMax-M3';
const DEFAULT_TEMPERATURE = 0.4;

// MiniMax-M3: 输入上下文 1,000,000 tokens，输出上限 131,072 tokens
export const MAX_OUTPUT_TOKENS = 131072;

// API Key 由 proxy-server 服务端注入，前端不再保存
// 如需本地调试用自定义 Key，可在 localStorage 设置 mm_api_key（仅用于开发，会覆盖服务端 Key）
function _apiKey() {
  try {
    return localStorage.getItem('mm_api_key') || '';
  } catch (e) {
    return '';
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
  // 通用评分：挑出更有"内容"的 JSON 对象，避免误选 preferences 之类的小对象
  if (!obj || typeof obj !== 'object') return 0;
  let score = 0;

  // 行程相关字段（高权重）
  if (Array.isArray(obj.reasoning)) score += 100;
  if (obj.itinerary && typeof obj.itinerary === 'object') score += 200;
  if (obj.itinerary && Array.isArray(obj.itinerary.days)) score += 150;
  if (obj.itinerary && obj.itinerary.transport) score += 50;
  if (Array.isArray(obj.days)) score += 80;

  // 通用结构字段（拆分结果、决策结果等小 JSON 也应被识别）
  if (Array.isArray(obj.segments)) score += 60;
  if (obj.reply && typeof obj.reply === 'string') score += 40;
  if (obj.decisions && typeof obj.decisions === 'object') score += 40;
  if (Array.isArray(obj.missing)) score += 20;
  if (obj.readyForPhase3 !== undefined) score += 20;
  if (obj.confirmedByUser !== undefined) score += 20;

  // 字符串化后的大小作为加分（内容越多越可能是主结果）
  try {
    const size = JSON.stringify(obj).length;
    if (size > 500) score += 30;
    if (size > 2000) score += 30;
  } catch {}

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
  Logger.warn('llm-client', 'JSON parse failed: all candidates invalid', {
    candidateCount: candidates.length,
    isTruncated: err.isTruncated,
    rawContent: err.rawContent,
  });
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

function _isRetryableError(err, status) {
  if (err?.name === 'AbortError') return false;
  if (status === 429) return true;
  if (status >= 500 && status < 600) return true;
  if (!status && err && (err.message?.includes('Failed to fetch') || err.message?.includes('NetworkError'))) return true;
  return false;
}

function _extractStatus(err) {
  const m = String(err.message || '').match(/HTTP (\d+)/);
  return m ? Number(m[1]) : null;
}

function _sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function _callAPIWithRetry(messages, config, attempt = 0) {
  const apiKey = _apiKey();
  // apiKey 为空时走 proxy-server 代理（Key 由服务端注入）
  const maxRetries = config.maxRetries != null ? config.maxRetries : 3;
  const safeMaxTokens = Number(config.maxTokens) || 16000;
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

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;
    const resp = await fetch(API_BASE + '/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!resp.ok) {
      const text = await resp.text();
      const err = new Error('HTTP ' + resp.status + ': ' + text);
      err.status = resp.status;

      if (_isRetryableError(err, resp.status) && attempt < maxRetries) {
        const baseDelay = resp.status === 429 ? 3000 : 1000;
        const delay = baseDelay * Math.pow(2, attempt);
        Logger.warn('llm-client', `HTTP ${resp.status}，第 ${attempt + 1} 次重试（${delay}ms 后）`);
        await _sleep(delay);
        return _callAPIWithRetry(messages, config, attempt + 1);
      }
      throw err;
    }

    const data = await resp.json();
    const choice = data?.choices?.[0];
    const msg = choice?.message || choice?.messages?.[0];
    let content = msg?.content
      || msg?.reasoning
      || data?.reply
      || data?.choices?.[0]?.text;
    if (!content) throw new Error('响应无内容: ' + JSON.stringify(data));

    // MiniMax-M3 等推理模型会输出 <think>...</think> 标签，需要剥离
    // 保留 think 内容到日志（用于调试），但不在最终输出中显示
    const thinkMatch = content.match(/<think>([\s\S]*?)<\/think>/);
    if (thinkMatch) {
      Logger.info('llm-client', '检测到 <think> 推理内容', {
        thinkLength: thinkMatch[1].length,
        finishReason: choice?.finish_reason,
        usage: data?.usage,
      });
      // 剥离所有 <think>...</think> 块
      content = content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    }

    // 记录 token 用量和完成原因（用于诊断截断问题）
    const finishReason = choice?.finish_reason;
    const usage = data?.usage;
    if (finishReason === 'length') {
      Logger.warn('llm-client', '输出因 max_tokens 截断', {
        finishReason,
        usage,
        contentLength: content.length,
      });
    } else if (usage) {
      Logger.info('llm-client', 'LLM 响应统计', {
        finishReason,
        promptTokens: usage.prompt_tokens,
        completionTokens: usage.completion_tokens,
        totalTokens: usage.total_tokens,
        contentLength: content.length,
      });
    }

    return content;
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') {
      throw new Error('API 请求超时（' + timeoutMs / 1000 + 's）');
    }
    const status = _extractStatus(err);
    if (_isRetryableError(err, status) && attempt < maxRetries) {
      const baseDelay = status === 429 ? 3000 : 1000;
      const delay = baseDelay * Math.pow(2, attempt);
      Logger.warn('llm-client', `请求失败，第 ${attempt + 1} 次重试（${delay}ms 后）: ${err.message}`);
      await _sleep(delay);
      return _callAPIWithRetry(messages, config, attempt + 1);
    }
    throw err;
  }
}

export function _callAPI(messages, config = {}) {
  return _callAPIWithRetry(messages, config, 0);
}

export function _callWithRetry(messages, config) {
  const baseTokens = Number(config.maxTokens) || 12000;
  return _callAPI(messages, Object.assign({}, config, { maxTokens: baseTokens })).then(text => {
    try {
      _extractJson(text);
      return text;
    } catch (e) {
      if (e.name === 'LLMParseError' && e.isTruncated) {
        // 截断：翻倍 max_tokens 重试
        const doubled = Math.min(baseTokens * 2, MAX_OUTPUT_TOKENS);
        Logger.warn('llm-client', `JSON 被截断，自动重试（max_tokens=${doubled}）`);
        return _callAPI(messages, Object.assign({}, config, { maxTokens: doubled })).then(retryText => {
          // 重试后不再校验 JSON，直接返回（即使解析失败也交给调用者处理）
          return retryText;
        });
      }
      // 非截断的 JSON 解析失败（如 LLM 返回纯文本/含 think 标签残留）：
      // 返回原始文本，让调用者（agent.think）走 _extractFallbackReply 兜底逻辑
      Logger.warn('llm-client', 'JSON 解析失败（非截断），返回原始文本交调用者处理', { error: e.message });
      return text;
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
        durationMin: durMin,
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
  ], { temperature: 0.4, maxTokens: MAX_OUTPUT_TOKENS, response_format: { type: 'json_object' } }).then(text => {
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
    Logger.error('llm-client', 'plannerRequest 最终失败:', wrapped.message);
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
  ], { temperature: 0.4, maxTokens: MAX_OUTPUT_TOKENS, response_format: { type: 'json_object' } }).then(text => {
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
  ], { temperature: 0.3, maxTokens: MAX_OUTPUT_TOKENS, response_format: { type: 'json_object' }, timeoutMs: 180000 }).then(text => {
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
  ], { temperature: 0.6, maxTokens: MAX_OUTPUT_TOKENS, response_format: { type: 'json_object' } }).then(text => {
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
  ], { temperature: 0.7, maxTokens: 16000 });
}

export { _extractJson };