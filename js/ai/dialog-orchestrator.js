/**
 * Dialog Orchestrator - 对话编排层
 *
 * 串联 5 个阶段：
 * 1. 画像收集（intent）
 * 2. 画像固化（intent → profile update）
 * 3. 初稿生成（explorer → LLM 编排 + 真实数据补充）
 * 4. 多源再加工（orchestrator → 调度数据源）
 * 5. 确认/重新生成（orchestrator → compress/reject）
 *
 * 对外暴露 dialogAsync()，被 main.js 调用
 */

import { Agent } from './agent.js';
import * as flyaiTools from './flyai-tools.js';
import * as legacyTools from './tools.js';
import { Logger } from './logger.js';
import { _callAPI, _callWithRetry, _extractJson, MAX_OUTPUT_TOKENS } from './llm-client.js';

// 必填关键信息（cities 由 LLM 在 intent 阶段完成抽取/推荐/合理性检查/days 分配）
const REQUIRED_FIELDS = ['destination', 'days', 'people', 'budget', 'startCity', 'transportMode', 'cities'];

/**
 * 全局 Agent 实例（单例）
 */
let _agent = null;

/**
 * 获取或创建 Agent 实例
 */
export async function getAgent() {
  if (!_agent) {
    _agent = new Agent();
    await _agent.init();
    Logger.info('orchestrator', 'Agent 初始化完成');
  }
  return _agent;
}

/**
 * 重置 Agent 实例（清空 session，重新开始）
 */
export async function resetAgent() {
  if (_agent) {
    _agent.session.newSession();
    _agent.setRole('intent');
    Logger.info('orchestrator', 'Agent 已重置');
  }
  _agent = null;
  return await getAgent();
}

/**
 * 获取当前 Agent 的 session（供 UI 层读取/记录消息）
 */
export async function getSession() {
  const agent = await getAgent();
  return agent.session;
}

/**
 * 对话主入口
 * @param {object} options - { message, context?, onProgress? }
 * @param {function} options.onProgress - 流式回调，接收中间消息文本
 * @returns {object} { type, reply, action, phase, draft? }
 */
export async function dialogAsync(options = {}) {
  let { message, onProgress } = options;
  // onProgress 兜底（v2 修复：避免未传时 TypeError）
  if (typeof onProgress !== 'function') onProgress = () => {};
  const agent = await getAgent();

  Logger.info('orchestrator', `dialogAsync 收到消息: "${message?.substring(0, 50)}..."`);

  try {
    // 软提示的确认处理：上一次提示用户是否新开旅程，现在用户回复了
    if (agent.session.current._pendingNewTrip) {
      agent.session.current._pendingNewTrip = false;
      if (/^(确认新开|新开|确认|是|好的|好)/.test(String(message).trim())) {
        return await _confirmNewTrip(agent);
      }
      // 用户拒绝，正常走原 phase
      Logger.info('orchestrator', '用户取消新旅程，继续当前会话');
    }

    // 根据当前阶段决定走哪个流程
    const phase = agent.session.current.phase;

    // 如果标记了待生成，直接进入阶段三
    if (agent.session.current._pendingGeneration) {
      agent.session.current._pendingGeneration = false;
      Logger.info('orchestrator', '检测到待生成标记，进入阶段三');
      return await _phaseExplorer(agent, message || '', onProgress);
    }

    switch (phase) {
      case 'INTENT':
        return await _phaseIntent(agent, message);

      case 'EXPLORER':
        return await _phaseExplorer(agent, message, onProgress);

      case 'ORCHESTRATOR':
        return await _phaseOrchestrator(agent, message, onProgress);

      case 'CONFIRMED':
        // 已确认，如果用户继续发消息，当作修改
        agent.session.setPhase('ORCHESTRATOR');
        return await _phaseOrchestrator(agent, message, onProgress);

      case 'REJECTED':
        // 重新生成流程
        return await _phaseReject(agent, message);

      default:
        return await _phaseIntent(agent, message);
    }
  } catch (e) {
    Logger.error('orchestrator', 'dialogAsync 异常', `${e.message} | stack: ${e.stack?.split('\n').slice(0, 5).join(' || ')}`);

    const msg = String(e.message || '');
    let reply;
    let errorType = 'error';
    if (msg.includes('HTTP 429') || msg.includes('Too many requests') || msg.includes('限流')) {
      reply = '⏳ 服务有点忙，刚才重试了几次还是没挤进去。\n\n你可以：\n1. 等几十秒再试试\n2. 或者点下方"重试"按钮再试一次';
      errorType = 'rate_limit';
    } else if (msg.includes('超时') || msg.includes('timeout') || msg.includes('AbortError')) {
      reply = '⏱️ 生成有点慢，超时了。\n\n方案生成可能需要 30-90 秒，你可以点"重试"再试一次。';
      errorType = 'timeout';
    } else if (msg.includes('Failed to fetch') || msg.includes('NetworkError') || msg.includes('网络')) {
      reply = '🌐 网络连接好像有问题，检查一下网络再试试？';
      errorType = 'network';
    } else {
      reply = `抱歉，出了点问题：${msg}。\n\n你可以点下方"重试"按钮再试一次。`;
    }

    return {
      type: 'error',
      reply,
      action: errorType,
      phase: agent?.session?.current?.phase,
    };
  }
}

/**
 * 阶段一/二：画像收集
 *
 * v2 架构：cities 抽取/推荐/合理性检查/days 分配/风格定制 全部由 LLM 在 think() 中完成
 * 代码层不再做任何 cities 处理（_processCities / _regexExtract / _checkCityRationality 已移除）
 * LLM 通过完整对话历史（messages）理解上下文，避免重复询问
 */
async function _phaseIntent(agent, message) {
  agent.setRole('intent');
  agent.session.setPhase('INTENT');

  let currentMessage = message;
  let toolResults = [];
  const MAX_TOOL_ROUNDS = 3;

  // 多轮工具调用循环
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    // 构造带工具结果的消息
    let userMsg = currentMessage;
    if (toolResults.length > 0) {
      userMsg = currentMessage + '\n\n' +
        '（以下是你刚才调用工具的结果，请根据真实数据回复用户）\n' +
        toolResults.map(r => `【${r.tool}】\n${JSON.stringify(r.data, null, 2)}`).join('\n\n');
    }

    // 调用 LLM 分析意图（temperature 0.6 增加灵活性，避免过度确定）
    const result = await agent.think(userMsg, { maxTokens: 2500, temperature: 0.6 });

    // 检查是否有工具调用
    const toolCalls = result.tool_calls || [];
    if (toolCalls.length > 0) {
      Logger.info('orchestrator', `intent 阶段调用 ${toolCalls.length} 个工具`,
        toolCalls.map(t => t.tool).join(', '));

      // 执行工具调用
      toolResults = [];
      for (const call of toolCalls) {
        try {
          const toolResult = await _executeIntentTool(call.tool, call.params);
          toolResults.push({
            tool: call.tool,
            success: toolResult.success,
            data: toolResult.data,
            error: toolResult.error
          });
        } catch (e) {
          toolResults.push({
            tool: call.tool,
            success: false,
            error: e.message
          });
        }
      }

      // 记录本轮回复（告诉用户正在查询）
      if (result.reply && round === 0) {
        agent.session.addRound(currentMessage, result.reply, result.decisions || {});
      }

      // 继续下一轮，把工具结果喂给 LLM
      continue;
    }

    // 没有工具调用，正常处理
    // v2 架构：完全信任 LLM 的抽取结果，不再做正则兜底（避免覆盖 LLM 的正确判断）
    const decisions = result.decisions || {};

    // ===== 调试日志 =====
    Logger.info('orchestrator', `intent LLM 返回 [round ${round}]`, {
      replyLength: (result.reply || '').length,
      replyPreview: (result.reply || '').substring(0, 80),
      decisions: JSON.stringify(decisions).substring(0, 200),
      confirmedByUser: result.confirmedByUser,
      readyForPhase3: result.readyForPhase3,
      needsConfirmation: result.needsConfirmation,
    });
    // ====================

    agent.session.addRound(currentMessage, result.reply || '', decisions);

    // 检查是否所有必填项已收集（cities 也作为必填项，由 LLM 负责输出）
    const missing = _checkMissing(agent.session.decisions);

    // ===== 调试日志 =====
    Logger.info('orchestrator', `_checkMissing 结果: [${missing.join(', ')}]`);
    // ====================

    // 用户已确认需求，先返回提示（告诉用户需要等多久），不立即生成
    // 下一轮对话（UI自动触发）再实际生成方案
    if (result.confirmedByUser === true || (result.readyForPhase3 === true && result.needsConfirmation !== true)) {
      Logger.info('orchestrator', '需求已确认，返回生成提示，下一轮进入阶段三');

      // 阶段二：更新画像（后台异步，不阻塞返回）
      agent.profile.updateFromSession(agent.session, (prompt) =>
        agent.chat(prompt, { maxTokens: 3000, timeoutMs: 90000 })
      ).catch(e => Logger.warn('orchestrator', '画像更新失败（不影响生成）:', e.message));

      // 标记为待生成状态，下一轮进入阶段三
      agent.session.current._pendingGeneration = true;

      return {
        type: 'ready_to_generate',
        reply: result.reply || '好的，马上为你生成方案～',
        action: 'generate',
        phase: 'INTENT',
        missing: [],
      };
    }

    // 还有缺失项，或正在确认需求 → 继续追问/确认
    return {
      type: 'reply',
      reply: result.reply || '我没太听清，能再说一下吗？',
      action: result.needsConfirmation ? 'confirm' : 'ask',
      phase: 'INTENT',
      missing,
    };
  }

  // 超过最大工具轮次，直接返回当前状态
  const missing = _checkMissing(agent.session.decisions);
  return {
    type: 'reply',
    reply: '查了一下，信息有点多。你倾向哪种出行方式呢？我好继续给你做方案。',
    action: 'ask',
    phase: 'INTENT',
    missing,
  };
}

/**
 * 执行 intent 阶段的工具调用
 */
async function _executeIntentTool(toolName, params) {
  switch (toolName) {
    case 'searchTrain': {
      const res = await flyaiTools.searchTrain(params.from, params.to, params.date || '');
      if (!res.success) return { success: false, error: res.error };
      const trains = res.data.options?.slice(0, 5) || [];
      return {
        success: true,
        data: {
          trains: trains.map(t => ({
            车次: t.trainNo || '未知',
            出发: t.departureStation + ' ' + (t.departureTime?.substring?.(11, 16) || ''),
            到达: t.arrivalStation + ' ' + (t.arrivalTime?.substring?.(11, 16) || ''),
            时长: t.durationHours ? t.durationHours.toFixed(1) + '小时' : '未知',
            价格: t.price ? '¥' + t.price : '未知',
            座位: t.seatType || ''
          }))
        }
      };
    }
    case 'searchFlight': {
      const res = await flyaiTools.searchFlight(params.from, params.to, params.date || '');
      if (!res.success) return { success: false, error: res.error };
      const flights = res.data.options?.slice(0, 5) || [];
      return {
        success: true,
        data: {
          flights: flights.map(f => ({
            航班: f.flightNo || f.transportName || '未知',
            出发: f.departureStation + ' ' + (f.departureTime?.substring?.(11, 16) || ''),
            到达: f.arrivalStation + ' ' + (f.arrivalTime?.substring?.(11, 16) || ''),
            时长: f.durationHours ? f.durationHours.toFixed(1) + '小时' : '未知',
            价格: f.price ? '¥' + f.price : '未知',
            舱位: f.seatType || ''
          }))
        }
      };
    }
    case 'searchPOI': {
      const res = await flyaiTools.searchPOI(params.city, { keyword: params.keyword || '' });
      if (!res.success) return { success: false, error: res.error };
      const pois = res.data.pois?.slice(0, 5) || [];
      return {
        success: true,
        data: {
          pois: pois.map(p => ({
            名称: p.name || '未知',
            门票: p.ticketPriceText || '免费',
            地址: p.address || '',
            简介: p.description || ''
          }))
        }
      };
    }
    default:
      return { success: false, error: `未知工具: ${toolName}` };
  }
}

/**
 * 阶段三：初稿生成（v4 架构：LLM 规划 → 真实数据验证 → LLM 整合）
 *
 * 流程：
 *   1. 基于 decisions.cities 生成单城市段
 *   2. LLM 生成整体规划（交通框架/景点选择/行程顺序/住宿策略/预算分配）
 *   3. 用 FlyAI/高德验证规划中的每个细节点（精准查询，不再机械查全部）
 *   4. LLM 整合规划+真实数据，并验证符合用户需求/预算
 *
 * v4 改进（相对 v3）：
 *   - 先规划再查询：LLM 先有全局视角，避免无目标查询
 *   - 有目标的验证：根据规划中的具体细节做精准查询
 *   - 需求验证闭环：整合后 LLM 回头验证目的地/天数/预算/场景/交通
 *   - 风险提示前置：规划阶段识别高反/山路等风险
 *
 * 降级链路：
 *   - 整体规划失败 → 降级到 v3 流程（_fetchRealDataForPlan + _llmComposeFullPlan）
 *   - LLM 整合失败 → 降级到 _llmGenerateOnly
 *   - 真实数据查询全部失败 → source 标记为 llm_only
 */
async function _phaseExplorer(agent, message, onProgress) {
  agent.setRole('explorer');
  agent.session.setPhase('EXPLORER');

  const decisions = agent.session.decisions;

  if (onProgress) onProgress('正在分析你的行程路线...');

  // ========== 第 1 步：基于 cities 数组生成单城市段 ==========
  let segments = _buildSegmentsFromCities(decisions);
  if (!segments || segments.length === 0) {
    Logger.warn('orchestrator', 'cities 为空，使用 destination 作为单城市兜底');
    segments = [{
      from: decisions.startCity || '出发地',
      to: decisions.destination || '',
      days: decisions.days || 3,
      cities: [decisions.destination || ''],
      style: '',
      segmentIndex: 0,
    }];
  }
  Logger.info('orchestrator', `行程拆分为 ${segments.length} 段`, segments);

  // ========== 第 2 步：LLM 生成整体规划 ==========
  if (onProgress) onProgress('AI 正在规划整体行程框架...');
  let plan;
  try {
    plan = await _llmGenerateOverallPlan(decisions, segments);
    Logger.info('orchestrator', '整体规划生成完成', {
      attractions: plan.attractionsByCity?.length || 0,
      interCity: plan.transportFramework?.interCity?.length || 0,
      accommodations: plan.accommodationStrategy?.length || 0,
    });
  } catch (e) {
    Logger.error('orchestrator', '整体规划生成失败，降级到 v3 流程', e.message);
    // 降级：直接走 v3 的查数据+编排
    const realData = await _fetchRealDataForPlan(segments, decisions, onProgress);
    let finalDraft;
    let source = 'llm_with_real_data';
    let failed = false;
    try {
      finalDraft = await _llmComposeFullPlan(decisions, segments, realData, onProgress);
    } catch (e2) {
      finalDraft = await _llmGenerateOnly(decisions, realData);
      source = 'llm_only';
      failed = true;
    }
    agent.session.setDraft(finalDraft);
    agent.session.setPhase('ORCHESTRATOR');
    return {
      type: 'draft',
      reply: failed ? '⚠️ AI 编排遇到问题，已用基础模式生成。' : '✅ 方案生成好了！看看有什么想调整的？',
      draft: finalDraft,
      action: 'draft',
      phase: 'EXPLORER',
      source,
    };
  }

  // ========== 第 3 步：用真实数据验证规划细节 ==========
  if (onProgress) onProgress('正在查询交通、景点、酒店的真实信息...');
  const verifiedData = await _verifyPlanWithRealData(plan, decisions, onProgress);

  // ========== 第 4 步：LLM 整合 + 需求验证 ==========
  if (onProgress) onProgress('AI 正在整合完整方案并验证需求...');
  let finalDraft;
  let source = 'llm_with_real_data';
  let llmIntegrateFailed = false;
  try {
    finalDraft = await _llmIntegrateAndValidate(decisions, plan, verifiedData, segments, onProgress);
  } catch (e) {
    Logger.error('orchestrator', 'LLM 整合失败，降级到纯 LLM 生成', e.message);
    // Bug C1 修复：适配 v4 verifiedData 到 _llmGenerateOnly 期望的 realData 结构
    const adaptedRealData = {
      transport: verifiedData.transportVerified || [],
      hotel: verifiedData.accommodationsVerified || [],
      poi: verifiedData.attractionsVerified || [],
      errors: verifiedData.errors || [],
    };
    finalDraft = await _llmGenerateOnly(decisions, adaptedRealData);
    source = 'llm_only';
    llmIntegrateFailed = true;
  }

  agent.session.setDraft(finalDraft);
  agent.session.setPhase('ORCHESTRATOR');

  // Bug M2 修复：replyText 需准确反映 v4 四种场景，避免"整合成功但无真实数据"时误导
  // 判断真实数据是否全部失败（容错：verifiedData 可能为 undefined）
  const hasRealData = (verifiedData?.transportVerified?.length || 0) > 0 ||
                      (verifiedData?.attractionsVerified?.length || 0) > 0 ||
                      (verifiedData?.accommodationsVerified?.length || 0) > 0;
  if (!hasRealData) source = 'llm_only';

  let replyText;
  if (llmIntegrateFailed) {
    // 场景 A：LLM 整合失败，降级到 _llmGenerateOnly
    replyText = '⚠️ AI 整合过程遇到问题，已用基础模式生成方案。看看有什么想调整的？';
  } else if (source === 'llm_with_real_data') {
    // 场景 B：完整 v4 流程成功（规划 + 验证 + 整合）
    replyText = '✅ 方案生成好了！AI 先规划整体框架，再用飞猪/高德真实数据验证每个细节，最后整合并校验符合你的需求与预算。\n\n看看有什么想调整的？比如换酒店、加景点、改时间都可以跟我说。';
  } else {
    // 场景 C：整合成功但真实数据全部失败（仍基于 LLM 整体规划，但价格/班次为 AI 估算）
    replyText = '⚠️ 真实数据查询全部失败，方案基于 AI 整体规划生成，价格/班次等可能为 AI 估算。\n\n看看有什么想调整的？';
  }

  return {
    type: 'draft',
    reply: replyText,
    draft: finalDraft,
    action: 'draft',
    phase: 'EXPLORER',
    source,
  };
}

/**
 * 基于 decisions.cities 生成单城市段
 *
 * v3 架构：
 *   - 直接基于 cities 数组生成（不调用 LLM 拆分）
 *   - 每个城市 = 1 段（便于用户深度定制风格，如丽江小资、香格里拉户外）
 *   - 保留城市的 style 字段，供 LLM 编排时参考
 *
 * @param {object} decisions - 决策数据（必须包含 cities 数组）
 * @returns {Array} [{ from, to, days, cities, style, segmentIndex }, ...]
 */
function _buildSegmentsFromCities(decisions) {
  const cities = Array.isArray(decisions.cities) ? decisions.cities : [];
  const startCity = decisions.startCity || '出发地';

  if (cities.length === 0) return [];

  // 单城市：1 段，from=startCity, to=城市
  if (cities.length === 1) {
    const c = cities[0];
    return [{
      from: startCity,
      to: typeof c === 'string' ? c : c.name,
      days: typeof c === 'string' ? (decisions.days || 1) : (c.days || 1),
      cities: [typeof c === 'string' ? c : c.name],
      style: typeof c === 'string' ? '' : (c.style || ''),
      segmentIndex: 0,
    }];
  }

  // 多城市：每城市 1 段
  return cities.map((c, i) => {
    const name = typeof c === 'string' ? c : c.name;
    const days = typeof c === 'string' ? 1 : (c.days || 1);
    const style = typeof c === 'string' ? '' : (c.style || '');
    const prevName = i === 0 ? startCity : (typeof cities[i - 1] === 'string' ? cities[i - 1] : cities[i - 1].name);
    return {
      from: prevName,
      to: name,
      days,
      cities: [name],
      style,
      segmentIndex: i,
    };
  });
}

/**
 * v4 第 2 步：LLM 生成整体规划（交通框架/景点选择/行程顺序/住宿策略/预算分配）
 *
 * LLM 基于用户需求先有全局视角，明确要查什么、查哪个城市、查什么类型
 * 输出 JSON 规划，用于指导后续真实数据验证
 *
 * @param {object} decisions - 用户决策
 * @param {Array} segments - 行程段
 * @returns {object} 整体规划对象
 */
async function _llmGenerateOverallPlan(decisions, segments) {
  const systemPrompt = [
    '你是专业的旅行规划师。基于用户需求生成整体行程规划（JSON 格式）。',
    '',
    '🔴 核心原则：',
    '1. 全局视角：先规划整体框架，再考虑细节',
    '2. 用户需求优先：交通方式/景点选择/住宿类型都要匹配用户场景（情侣/亲子/朋友）',
    '3. 合理安排：行程顺序要省时省力，避免走回头路',
    '4. 预算分配：合理分配交通/住宿/餐饮/门票/体验/储备金',
    '5. 风险识别：识别高反/山路/天气等风险并提示',
    '',
    '输出 JSON（严格按以下结构）：',
    '{',
    '  "transportFramework": {',
    '    "outbound": { "from": "出发地", "to": "首城", "mode": "plane/high_speed_rail/chartered_car/self_drive", "reason": "选择理由" },',
    '    "return": { "from": "末城", "to": "出发地", "mode": "...", "reason": "..." },',
    '    "interCity": [ { "from": "城市A", "to": "城市B", "mode": "...", "reason": "..." } ]',
    '  },',
    '  "attractionsByCity": [',
    '    { "city": "城市名", "keyAttractions": ["景点1", "景点2"], "style": "城市风格", "paceNote": "节奏说明" }',
    '  ],',
    '  "itineraryOrder": [',
    '    { "day": 1, "city": "城市名", "theme": "当日主题", "priority": "high/medium/low" }',
    '  ],',
    '  "accommodationStrategy": [',
    '    { "city": "城市名", "type": "酒店/民宿/客栈", "area": "区域", "budgetPerNight": 800, "reason": "选择理由" }',
    '  ],',
    '  "budgetAllocation": {',
    '    "transport": 8000, "accommodation": 12000, "food": 6000,',
    '    "tickets": 4000, "experiences": 3000, "reserve": 17000',
    '  },',
    '  "riskNotes": ["风险1", "风险2"]',
    '}',
    '',
    '直接输出 JSON，不要解释，不要 Markdown 代码块。',
  ].join('\n');

  const userPrompt = `用户决策：
${JSON.stringify(decisions, null, 2)}

行程段（按城市拆分）：
${JSON.stringify(segments, null, 2)}

请基于以上信息生成整体规划。注意：
1. 交通方式要符合用户偏好（decisions.transportMode）
2. 景点选择要匹配城市风格（segments.style）
3. 住宿类型要匹配用户场景（情侣偏特色民宿，亲子偏家庭房）
4. 预算分配总和要等于用户总预算
5. 行程顺序要省时省力，避免走回头路`;

  const result = await _callWithRetry([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ], { maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.4, response_format: { type: 'json_object' }, timeoutMs: 240000 });

  const parsed = _extractJson(result);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`整体规划 JSON 解析失败: ${result?.substring?.(0, 200)}`);
  }
  // Bug M4 修复：校验 JSON 关键结构，确保后续 _verifyPlanWithRealData 能正常工作
  // 必须包含的顶层字段：transportFramework / attractionsByCity / accommodationStrategy
  // （itineraryOrder / budgetAllocation / riskNotes 为辅助字段，缺失不致命）
  const missingFields = [];
  if (!parsed.transportFramework || typeof parsed.transportFramework !== 'object') missingFields.push('transportFramework');
  if (!Array.isArray(parsed.attractionsByCity)) missingFields.push('attractionsByCity');
  if (!Array.isArray(parsed.accommodationStrategy)) missingFields.push('accommodationStrategy');
  if (missingFields.length > 0) {
    throw new Error(`整体规划 JSON 结构不完整，缺失字段: ${missingFields.join(', ')}`);
  }
  return parsed;
}

/**
 * v4 第 3 步：用真实数据验证规划细节
 *
 * 根据 LLM 规划中的具体细节点做精准查询（不再机械查全部）：
 * - 大交通：去程+返程（根据 plan.transportFramework.outbound/return.mode）
 * - 城市间交通：根据 interCity.mode 查询（火车/飞机/高德路线）
 * - 景点：根据 attractionsByCity.keyAttractions 用 searchPOI 查询
 * - 住宿：根据 accommodationStrategy 用 searchHotel 查询对应城市
 *
 * 容错：单个查询失败不阻塞，记录到 errors 数组
 *
 * @param {object} plan - LLM 生成的整体规划
 * @param {object} decisions - 用户决策
 * @param {function} onProgress - 进度回调
 * @returns {object} { transportVerified, attractionsVerified, accommodationsVerified, errors }
 */
async function _verifyPlanWithRealData(plan, decisions, onProgress) {
  const verified = {
    transportVerified: [],
    attractionsVerified: [],
    accommodationsVerified: [],
    errors: [],
  };

  const tf = plan.transportFramework || {};
  // Bug M1 修复：移除未使用的 startCity 变量

  // ===== 1. 大交通：去程 =====
  const outbound = tf.outbound;
  if (outbound && outbound.from && outbound.to) {
    if (onProgress) onProgress(`查询去程交通: ${outbound.from} → ${outbound.to}...`);
    try {
      let data = null;
      if (outbound.mode === 'high_speed_rail') {
        const r = await flyaiTools.searchTrain(outbound.from, outbound.to, '');
        if (r.success) data = r.data;
        // Bug H2 修复：success=false 时记录到 errors
        else verified.errors.push(`去程交通 ${outbound.from}→${outbound.to} 查询失败: ${r.error || '无数据'}`);
      } else if (outbound.mode === 'plane') {
        const r = await flyaiTools.searchFlight(outbound.from, outbound.to, '');
        if (r.success) data = r.data;
        else verified.errors.push(`去程交通 ${outbound.from}→${outbound.to} 查询失败: ${r.error || '无数据'}`);
      }
      if (data) {
        verified.transportVerified.push({ type: 'outbound', ...outbound, success: true, data });
        Logger.info('orchestrator', `去程验证成功: ${outbound.from} → ${outbound.to}`);
      }
    } catch (e) {
      verified.errors.push(`去程交通验证失败: ${e.message}`);
      Logger.warn('orchestrator', `去程验证失败: ${e.message}`);
    }
  }

  // ===== 2. 大交通：返程 =====
  const ret = tf.return;
  if (ret && ret.from && ret.to) {
    if (onProgress) onProgress(`查询返程交通: ${ret.from} → ${ret.to}...`);
    try {
      let data = null;
      if (ret.mode === 'high_speed_rail') {
        const r = await flyaiTools.searchTrain(ret.from, ret.to, '');
        if (r.success) data = r.data;
        else verified.errors.push(`返程交通 ${ret.from}→${ret.to} 查询失败: ${r.error || '无数据'}`);
      } else if (ret.mode === 'plane') {
        const r = await flyaiTools.searchFlight(ret.from, ret.to, '');
        if (r.success) data = r.data;
        else verified.errors.push(`返程交通 ${ret.from}→${ret.to} 查询失败: ${r.error || '无数据'}`);
      }
      if (data) {
        verified.transportVerified.push({ type: 'return', ...ret, success: true, data });
        Logger.info('orchestrator', `返程验证成功: ${ret.from} → ${ret.to}`);
      }
    } catch (e) {
      verified.errors.push(`返程交通验证失败: ${e.message}`);
      Logger.warn('orchestrator', `返程验证失败: ${e.message}`);
    }
  }

  // ===== 3. 城市间交通 =====
  const interCity = tf.interCity || [];
  for (const seg of interCity) {
    if (!seg.from || !seg.to) continue;
    if (onProgress) onProgress(`查询城际交通: ${seg.from} → ${seg.to}...`);
    try {
      let data = null;
      if (seg.mode === 'high_speed_rail') {
        const r = await flyaiTools.searchTrain(seg.from, seg.to, '');
        if (r.success) data = r.data;
        else verified.errors.push(`城际交通 ${seg.from}→${seg.to} 查询失败: ${r.error || '无数据'}`);
      } else if (seg.mode === 'plane') {
        const r = await flyaiTools.searchFlight(seg.from, seg.to, '');
        if (r.success) data = r.data;
        else verified.errors.push(`城际交通 ${seg.from}→${seg.to} 查询失败: ${r.error || '无数据'}`);
      } else if (seg.mode === 'chartered_car' || seg.mode === 'self_drive') {
        // 高德驾车路线查询（tools.js 提供 directionDriving 方法）
        const r = await legacyTools.directionDriving(seg.from, seg.to);
        if (r && r.success) data = r.data;
        else verified.errors.push(`城际自驾 ${seg.from}→${seg.to} 路线查询失败: ${r?.error || '无数据'}`);
      }
      if (data) {
        verified.transportVerified.push({ type: 'interCity', ...seg, success: true, data });
        Logger.info('orchestrator', `城际验证成功: ${seg.from} → ${seg.to}`);
      }
    } catch (e) {
      verified.errors.push(`城际交通 ${seg.from}→${seg.to} 验证失败: ${e.message}`);
      Logger.warn('orchestrator', `城际验证失败: ${seg.from}→${seg.to}: ${e.message}`);
    }
  }

  // ===== 4. 景点验证 =====
  const attractions = plan.attractionsByCity || [];
  if (onProgress) onProgress('查询景点真实信息...');
  for (const cityItem of attractions) {
    const city = cityItem.city;
    // Bug L1 修复：city 为空时跳过，避免 searchPOI(undefined, ...) 无意义调用
    if (!city) continue;
    const keyAttractions = cityItem.keyAttractions || [];
    for (const attrName of keyAttractions) {
      try {
        const r = await flyaiTools.searchPOI(city, { keyword: attrName });
        if (r.success) {
          verified.attractionsVerified.push({ city, name: attrName, success: true, data: r.data });
          Logger.info('orchestrator', `景点验证成功: ${city} - ${attrName}`);
        } else {
          verified.errors.push(`景点 ${city}-${attrName} 查询失败: ${r.error || '无数据'}`);
        }
      } catch (e) {
        verified.errors.push(`景点 ${city}-${attrName} 验证失败: ${e.message}`);
        Logger.warn('orchestrator', `景点验证失败: ${city}-${attrName}: ${e.message}`);
      }
    }
  }

  // ===== 5. 住宿验证 =====
  const accommodations = plan.accommodationStrategy || [];
  if (onProgress) onProgress('查询酒店真实信息...');
  for (const acc of accommodations) {
    if (!acc.city) continue;
    try {
      const r = await flyaiTools.searchHotel(acc.city, '', '');
      if (r.success) {
        verified.accommodationsVerified.push({ ...acc, success: true, data: r.data });
        Logger.info('orchestrator', `住宿验证成功: ${acc.city}`);
      } else {
        verified.errors.push(`住宿 ${acc.city} 查询失败: ${r.error || '无数据'}`);
      }
    } catch (e) {
      verified.errors.push(`住宿 ${acc.city} 验证失败: ${e.message}`);
      Logger.warn('orchestrator', `住宿验证失败: ${acc.city}: ${e.message}`);
    }
  }

  Logger.info('orchestrator', '真实数据验证完成', {
    transport: verified.transportVerified.length,
    attractions: verified.attractionsVerified.length,
    accommodations: verified.accommodationsVerified.length,
    errors: verified.errors.length,
  });

  return verified;
}

/**
 * v4 第 4 步：LLM 整合规划+真实数据，并验证符合用户需求/预算
 *
 * 基于整体规划（骨架）+ 验证后的真实数据（血肉）整合完整方案
 * 末尾输出"需求验证"章节，逐项检查是否符合用户需求/预算
 *
 * @param {object} decisions - 用户决策
 * @param {object} plan - LLM 整体规划
 * @param {object} verifiedData - 验证后的真实数据
 * @param {Array} segments - 行程段
 * @param {function} onProgress - 进度回调
 * @returns {string} 完整方案 Markdown
 */
async function _llmIntegrateAndValidate(decisions, plan, verifiedData, segments, onProgress) {
  // Bug H1 修复：onProgress 已在 _phaseExplorer 第 4 步调用，此处不再重复
  const systemPrompt = [
    '你是专业的旅行规划师。基于整体规划+真实数据，整合完整旅行方案（Markdown）。',
    '',
    '🔴 核心原则：',
    '1. 规划优先：整体规划是骨架，真实数据是血肉',
    '2. 真实数据优先：班次/价格/门票/酒店名等用真实数据，失败项标注"（AI 估算）"',
    '3. 保留所有细节：班次号/出发时间/酒店名称/门票价格/开放时间/推荐理由',
    '4. 每日详细安排：上午/中午/下午/晚上的具体活动',
    '5. 餐厅推荐：每天推荐当地特色餐厅（含名称、菜系、人均、推荐菜），即使真实数据中没有也要用 AI 知识补充',
    '',
    '🟠 矛盾分析与决策（关键步骤）：',
    '输入数据可能包含重复或矛盾信息（如同一景点被多次推荐、交通时间冲突、',
    '酒店位置与行程不匹配、预算超支等）。你必须：',
    '1. 识别矛盾：对比整体规划与真实数据，找出不一致之处',
    '2. 剔除错误：以真实数据为准，剔除规划中不合理或已失效的安排',
    '3. 综合决策：基于用户需求优先级（预算/时间/体验质量）做取舍',
    '4. 在"## 数据决策说明"章节列明：发现了哪些矛盾、如何取舍、理由是什么',
    '',
    '🟢 替代选择（为每个关键决策提供备选）：',
    '行程中每个住宿、餐饮、景点/游玩点都必须提供 2-3 个替代选项，',
    '供用户在修改阶段逐一决策。格式要求：',
    '- 住宿：主推荐 + 2 个替代（不同价位/风格/位置）',
    '- 餐饮：主推荐 + 2 个替代（不同菜系/价位/特色）',
    '- 景点/活动：主推荐 + 1-2 个替代（备选方案，如遇闭馆/人多时替换）',
    '替代选项用"或备选："引出，简明列出名称+特色+价格差异',
    '',
    '🔵 需求验证（必须包含）：',
    '方案末尾输出"## 需求验证"章节，逐项检查：',
    '- 目的地覆盖：是否覆盖用户要求的所有城市',
    '- 天数匹配：总天数是否等于用户要求',
    '- 预算符合：总预算是否在用户预算范围内（列清明细）',
    '- 人数/场景：是否匹配用户人数和场景（如情侣/亲子）',
    '- 交通方式：是否符合用户偏好（如飞机/高铁）',
    '不达标时在章节中说明调整措施。',
    '',
    '输出格式：',
    '# {目的地} {天数}日游 方案',
    '## 行程总览（表格：天数/行程主题/目的地/住宿地点/亮点）',
    '## 交通总览（表格：区段/交通方式/班次/时间/价格/备注）',
    '## 住宿推荐（按城市分类，含真实酒店名称/类型/价格/位置/特色 + 替代选项）',
    '## 每日行程',
    '### Day N：{城市} - {主题}',
    '- 上午：景点（含开放时间、门票、游玩时长、推荐理由）',
    '  或备选：景点B（特色+价格差异）| 景点C（特色+价格差异）',
    '- 中午：餐厅推荐（含名称、菜系、人均、推荐菜）',
    '  或备选：餐厅B（菜系+人均）| 餐厅C（菜系+人均）',
    '- 下午：景点/活动（同上午格式，含备选）',
    '- 晚上：餐厅/活动推荐（含备选）',
    '- 住宿：酒店名称（或备选：酒店B / 酒店C）',
    '## 预算核算（表格：项目/预估费用/说明）',
    '## 数据决策说明（矛盾识别+取舍理由）',
    '## 需求验证（逐项检查 + 调整措施）',
    '',
    '模型支持超长上下文（1M tokens），越详细越好。直接输出 Markdown，不要 JSON，不要解释。',
  ].join('\n');

  // Bug L3 修复：对 verifiedData 字段做容错，避免 undefined 时 JSON.stringify 抛错
  const transportVerified = verifiedData?.transportVerified || [];
  const attractionsVerified = verifiedData?.attractionsVerified || [];
  const accommodationsVerified = verifiedData?.accommodationsVerified || [];
  const errorsList = verifiedData?.errors || [];

  const userPrompt = `用户决策：
${JSON.stringify(decisions, null, 2)}

整体规划（LLM 生成的骨架）：
${JSON.stringify(plan, null, 2)}

验证后的真实交通数据（去程+返程+城际，含班次/时间/价格）：
${JSON.stringify(transportVerified, null, 2)}

验证后的真实景点数据（按城市，含名称/门票/描述/开放时间）：
${JSON.stringify(attractionsVerified, null, 2)}

验证后的真实住宿数据（按城市，含酒店名称/价格/位置）：
${JSON.stringify(accommodationsVerified, null, 2)}

数据查询失败项（这些项需要用 AI 知识补充，标注"AI 估算"）：
${errorsList.length > 0 ? errorsList.join('\n') : '（无）'}

行程段（按城市拆分）：
${JSON.stringify(segments, null, 2)}

请基于以上信息整合完整方案。注意：
1. 整体规划是骨架，真实数据是血肉，不要脱离规划框架
2. 真实数据的所有细节（班次号/价格/酒店名称/景点门票）全部保留
3. 数据查询失败的项目用 AI 知识补充，标注"（AI 估算）"
4. 每天都要有详细安排，包括餐厅推荐
5. 交通安排要合理衔接（如飞机抵达后留出休整时间）
6. 预算核算要基于真实数据 + AI 估算项
7. 【矛盾分析】对比整体规划与真实数据，识别重复/矛盾信息，以真实数据为准剔除错误安排
8. 【替代选择】每个住宿、餐饮、景点都必须提供 2-3 个替代选项，用"或备选："引出
9. 【数据决策说明】在"## 数据决策说明"章节列明发现的矛盾和取舍理由
10. 末尾必须输出"## 需求验证"章节，逐项检查并说明调整措施
11. 不用担心输出长度，越详细越好`;

  return await _callAPI([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ], { maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.3, timeoutMs: 280000 });
}

/**
 * 查询真实数据（交通+酒店+景点）用于补充 LLM 编排
 *
 * v3 架构：不再调用 ai-search，改用 search-* 精准查询接口
 * - 去程+返程大交通：searchTrain 或 searchFlight
 * - 每个城市酒店：searchHotel
 * - 每个城市景点：searchPOI
 *
 * 容错原则：单个查询失败不阻塞整体流程，记录到 errors 数组
 *
 * @param {Array} segments - 行程段数组
 * @param {object} decisions - 用户决策
 * @param {function} onProgress - 进度回调
 * @returns {object} { transport: [], hotel: [], poi: [], errors: [] }
 */
async function _fetchRealDataForPlan(segments, decisions, onProgress) {
  const realData = { transport: [], hotel: [], poi: [], errors: [] };
  const transport = decisions.transportMode || '';
  const startCity = decisions.startCity;
  const cities = segments.flatMap(s => s.cities).filter(c => c);
  const firstCity = cities[0];
  const lastCity = cities[cities.length - 1];

  // Bug #4 修复：明确处理各种交通方式
  const needsFlightQuery = transport === 'plane' || transport === 'mixed';
  const needsTrainQuery = transport === 'high_speed_rail' || transport === 'mixed';
  const isSelfDrive = transport === 'self_drive';

  if (isSelfDrive) {
    Logger.info('orchestrator', '交通方式为自驾，跳过大交通查询（由高德路线规划补充）');
  } else if (!needsFlightQuery && !needsTrainQuery && transport) {
    Logger.warn('orchestrator', `未识别的交通方式: ${transport}，跳过大交通查询`);
  }

  Logger.info('orchestrator', `开始查询真实数据: ${cities.length} 个城市, 交通方式: ${transport || '未指定'}`);

  // 1. 大交通：去程
  if (firstCity && startCity && !isSelfDrive) {
    if (onProgress) onProgress(`查询去程交通: ${startCity} → ${firstCity}...`);
    try {
      if (needsTrainQuery) {
        const go = await flyaiTools.searchTrain(startCity, firstCity, '');
        if (go.success) {
          realData.transport.push({ type: '去程', from: startCity, to: firstCity, data: go.data });
          Logger.info('orchestrator', `去程交通查询成功: ${startCity} → ${firstCity}`);
        }
      }
      if (needsFlightQuery) {
        const go = await flyaiTools.searchFlight(startCity, firstCity, '');
        if (go.success) {
          realData.transport.push({ type: '去程', from: startCity, to: firstCity, data: go.data });
          Logger.info('orchestrator', `去程交通查询成功: ${startCity} → ${firstCity}`);
        }
      }
    } catch (e) {
      realData.errors.push(`去程交通查询失败: ${e.message}`);
      Logger.warn('orchestrator', `去程交通查询失败: ${e.message}`);
    }
  }

  // 2. 大交通：返程
  if (lastCity && startCity && lastCity !== startCity && !isSelfDrive) {
    if (onProgress) onProgress(`查询返程交通: ${lastCity} → ${startCity}...`);
    try {
      if (needsTrainQuery) {
        const back = await flyaiTools.searchTrain(lastCity, startCity, '');
        if (back.success) {
          realData.transport.push({ type: '返程', from: lastCity, to: startCity, data: back.data });
          Logger.info('orchestrator', `返程交通查询成功: ${lastCity} → ${startCity}`);
        }
      }
      if (needsFlightQuery) {
        const back = await flyaiTools.searchFlight(lastCity, startCity, '');
        if (back.success) {
          realData.transport.push({ type: '返程', from: lastCity, to: startCity, data: back.data });
          Logger.info('orchestrator', `返程交通查询成功: ${lastCity} → ${startCity}`);
        }
      }
    } catch (e) {
      realData.errors.push(`返程交通查询失败: ${e.message}`);
      Logger.warn('orchestrator', `返程交通查询失败: ${e.message}`);
    }
  }

  // 3. 每个城市酒店
  if (onProgress) onProgress('查询酒店数据...');
  for (const city of cities) {
    try {
      const h = await flyaiTools.searchHotel(city, '', '');
      if (h.success) {
        realData.hotel.push({ city, data: h.data });
        Logger.info('orchestrator', `${city} 酒店查询成功`);
      }
    } catch (e) {
      realData.errors.push(`${city} 酒店查询失败: ${e.message}`);
      Logger.warn('orchestrator', `${city} 酒店查询失败: ${e.message}`);
    }
  }

  // 4. 每个城市景点
  if (onProgress) onProgress('查询景点数据...');
  for (const city of cities) {
    try {
      const p = await flyaiTools.searchPOI(city, { keyword: '' });
      if (p.success) {
        realData.poi.push({ city, data: p.data });
        Logger.info('orchestrator', `${city} 景点查询成功`);
      }
    } catch (e) {
      realData.errors.push(`${city} 景点查询失败: ${e.message}`);
      Logger.warn('orchestrator', `${city} 景点查询失败: ${e.message}`);
    }
  }

  Logger.info('orchestrator', '真实数据查询完成', {
    transport: realData.transport.length,
    hotel: realData.hotel.length,
    poi: realData.poi.length,
    errors: realData.errors.length,
  });

  return realData;
}

/**
 * LLM 基于真实数据编排完整旅行方案
 *
 * v3 架构核心函数：LLM 为主，真实数据为补充
 * - 真实数据（交通班次、酒店名称、景点门票）优先使用
 * - 数据查询失败时用 AI 内部知识补充，标注"（AI 估算）"
 * - 保留所有细节（班次号、价格、开放时间等）
 *
 * @param {object} decisions - 用户决策
 * @param {Array} segments - 行程段
 * @param {object} realData - 真实数据 { transport, hotel, poi, errors }
 * @param {function} onProgress - 进度回调
 * @returns {string} 完整方案 Markdown
 */
async function _llmComposeFullPlan(decisions, segments, realData, onProgress) {
  if (onProgress) onProgress('AI 正在编排完整行程方案...');

  const systemPrompt = [
    '你是专业的旅行规划师。基于真实数据编排完整旅行方案（Markdown）。',
    '',
    '🔴 核心原则：信息完整度 > 简洁度',
    '1. **真实数据优先**：交通班次、酒店名称、景点门票等优先使用真实数据，保留原始细节（班次号、出发时间、价格等）',
    '2. **数据查询失败时**：用 AI 内部知识补充，标注"（AI 估算）"',
    '3. **不丢失细节**：班次号、出发时间、酒店名称、门票价格、开放时间、推荐理由等全部保留',
    '4. **每日详细安排**：上午/中午/下午/晚上的具体活动，每个景点都要有推荐理由和游玩时长',
    '5. **餐厅推荐**：每天都要推荐当地特色餐厅（含名称、菜系、人均、推荐菜），即使真实数据中没有也要用 AI 知识补充',
    '',
    '🟠 矛盾分析与决策：',
    '真实数据中可能包含重复或矛盾信息（如同一景点多次出现、酒店信息不一致等）。',
    '你需要综合分析，剔除错误或矛盾信息，给出最符合用户需求的方案。',
    '在"## 数据决策说明"章节列明：发现了哪些矛盾、如何取舍、理由是什么。',
    '',
    '🟢 替代选择（为每个关键决策提供备选）：',
    '行程中每个住宿、餐饮、景点/游玩点都必须提供 2-3 个替代选项，',
    '供用户在修改阶段逐一决策。格式要求：',
    '- 住宿：主推荐 + 2 个替代（不同价位/风格/位置）',
    '- 餐饮：主推荐 + 2 个替代（不同菜系/价位/特色）',
    '- 景点/活动：主推荐 + 1-2 个替代（备选方案）',
    '替代选项用"或备选："引出，简明列出名称+特色+价格差异',
    '',
    '输出格式（严格按以下结构）：',
    '# {目的地} {天数}日游 方案',
    '## 行程总览（表格：天数/行程主题/目的地/住宿地点/亮点）',
    '## 交通总览（表格：区段/交通方式/班次/时间/价格/备注）',
    '## 住宿推荐（按城市分类，含真实酒店名称/类型/价格/位置/特色 + 替代选项）',
    '## 每日行程',
    '### Day N：{城市} - {主题}',
    '- 上午：景点（含开放时间、门票、游玩时长、推荐理由）',
    '  或备选：景点B（特色+价格差异）| 景点C（特色+价格差异）',
    '- 中午：餐厅推荐（含名称、菜系、人均、推荐菜）',
    '  或备选：餐厅B（菜系+人均）| 餐厅C（菜系+人均）',
    '- 下午：景点/活动（同上午格式，含备选）',
    '- 晚上：餐厅/活动推荐（含备选）',
    '- 住宿：酒店名称（或备选：酒店B / 酒店C）',
    '## 预算核算（表格：项目/预估费用/说明）',
    '## 数据决策说明（矛盾识别+取舍理由）',
    '',
    '模型支持超长上下文（1M tokens），不用担心输出长度限制，越详细越好。',
    '直接输出 Markdown，不要 JSON，不要解释。',
  ].join('\n');

  const userPrompt = `用户决策：
${JSON.stringify(decisions, null, 2)}

行程段（按城市拆分）：
${JSON.stringify(segments, null, 2)}

真实交通数据（去程+返程，含班次/时间/价格）：
${JSON.stringify(realData.transport, null, 2)}

真实酒店数据（按城市，含名称/价格/位置）：
${JSON.stringify(realData.hotel, null, 2)}

真实景点数据（按城市，含名称/门票/描述）：
${JSON.stringify(realData.poi, null, 2)}

数据查询失败项（这些项需要用 AI 知识补充，标注"AI 估算"）：
${realData.errors.length > 0 ? realData.errors.join('\n') : '（无）'}

请基于以上信息编排完整方案。注意：
1. 真实数据的所有细节（班次号、价格、酒店名称、景点门票）全部保留
2. 数据查询失败的项目用 AI 知识补充，标注"（AI 估算）"
3. 每天都要有详细安排，包括餐厅推荐
4. 交通安排要合理衔接（如飞机抵达后留出休整时间）
5. 预算核算要基于真实数据 + AI 估算项
6. 【矛盾分析】识别真实数据中的重复/矛盾信息，综合分析后剔除错误安排
7. 【替代选择】每个住宿、餐饮、景点都必须提供 2-3 个替代选项，用"或备选："引出
8. 【数据决策说明】在"## 数据决策说明"章节列明矛盾和取舍理由
9. 不用担心输出长度，越详细越好`;

  return await _callAPI([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ], { maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.3, timeoutMs: 280000 });
}

/**
 * 极端兜底：纯 LLM 生成（v3：可携带已查到的真实数据）
 */
async function _llmGenerateOnly(decisions, realData) {
  const fallbackSystemPrompt = [
    '你是专业的旅行规划师。请根据用户提供的信息生成一份详细的旅行方案 Markdown。',
    '',
    '要求：',
    '- 使用 Markdown 格式',
    '- 包含每日行程安排',
    '- 包含交通建议',
    '- 包含住宿推荐',
    '- 包含景点介绍',
    '- 包含预算估算',
    '- 直接输出 Markdown，不要 JSON',
    '',
    '如果提供了真实数据，优先使用真实数据，标注"（真实数据）"',
    '数据查询失败或未提供的项，用 AI 知识补充，标注"（AI 估算）"',
  ].join('\n');

  let fallbackUserPrompt = `请根据以下信息生成旅行方案：\n\n${JSON.stringify(decisions, null, 2)}`;

  // Bug #2 修复：携带已查到的真实数据，避免完全丢弃
  if (realData && (realData.transport.length > 0 || realData.hotel.length > 0 || realData.poi.length > 0)) {
    fallbackUserPrompt += `\n\n# 已查到的真实数据\n`;
    if (realData.transport.length > 0) {
      fallbackUserPrompt += `\n## 交通数据\n${JSON.stringify(realData.transport, null, 2)}\n`;
    }
    if (realData.hotel.length > 0) {
      fallbackUserPrompt += `\n## 酒店数据\n${JSON.stringify(realData.hotel, null, 2)}\n`;
    }
    if (realData.poi.length > 0) {
      fallbackUserPrompt += `\n## 景点数据\n${JSON.stringify(realData.poi, null, 2)}\n`;
    }
  }

  return await _callAPI([
    { role: 'system', content: fallbackSystemPrompt },
    { role: 'user', content: fallbackUserPrompt },
  ], { maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.5, timeoutMs: 240000 });
}

/**
 * 启发式检测用户是否想开新旅程
 * 命中关键词即视为新旅程意图，弹出软提示让用户确认
 * @param {string} message - 用户消息
 * @returns {boolean} true 表示新旅程意图
 */
function _detectNewTripIntent(message) {
  if (!message) return false;
  const m = String(message).trim();
  const newTripKeywords = [
    /新开一个行程|新开行程|开新行程|新开旅程/,
    /开启新旅程|开启新行程/,
    /新规划|重新规划|重来|重新来/,
    /换一个目的地|换个目的地/,
  ];
  for (const re of newTripKeywords) {
    if (re.test(m)) return true;
  }
  return false;
}

/**
 * 阶段四：多源再加工
 */
async function _phaseOrchestrator(agent, message, onProgress) {
  // 启发式新旅程意图检测（仅在非 INTENT 阶段）
  if (agent.session.current.phase !== 'INTENT') {
    const newTrip = _detectNewTripIntent(message);
    if (newTrip) {
      const currentDest = agent.session.decisions.destination;
      const destHint = currentDest ? `你之前正在规划「${currentDest}」` : '当前会话中已有内容';
      agent.session.current._pendingNewTrip = true;
      return {
        type: 'new_trip_suggestion',
        reply: `${destHint}，是想要**开始新旅程**吗？\n\n• 回复 "确认新开" → 清空当前会话，开始新规划\n• 回复 "继续修改" → 继续调整当前方案`,
        action: 'new_trip_confirm',
        phase: agent.session.current.phase,
        currentDestination: currentDest,
      };
    }
  }

  agent.setRole('orchestrator');
  agent.session.setPhase('ORCHESTRATOR');

  let result;
  let toolData;

  // 构造带当前方案的上下文消息
  let contextParts = [];
  contextParts.push(`# 当前方案\n${agent.session.draft}`);

  // 如果有审核结果，加入上下文（帮助理解用户基于审核建议的回复）
  const reviewResult = agent.session.current._reviewResult;
  if (reviewResult && reviewResult.success) {
    const reviewSummary = {
      overallScore: reviewResult.overallScore,
      issues: reviewResult.issues || [],
      suggestions: reviewResult.suggestions || [],
      summary: reviewResult.summary || '',
    };
    contextParts.push(`# 方案审核结果（上一轮给出的审核建议）\n${JSON.stringify(reviewSummary, null, 2)}`);
  }

  contextParts.push(`# 用户修改意见\n${message}`);
  const contextMessage = contextParts.join('\n\n');

  // LLM 决策：调用哪个数据源
  let decision;
  try {
    // maxTokens 3000：modify_multi 场景 modifications 数组可能较长，1500 会截断
    decision = await agent.think(contextMessage, { maxTokens: 3000, temperature: 0.3, timeoutMs: 90000 });
    Logger.info('orchestrator', 'LLM 决策', { action: decision.action, data_source: decision.data_source });
  } catch (thinkErr) {
    Logger.warn('orchestrator', 'LLM 决策失败，使用规则兜底:', thinkErr.message);
    decision = _fallbackDecision(message, agent.session.draft);
    Logger.info('orchestrator', '规则兜底决策', { action: decision.action, data_source: decision.data_source });
  }

  // 二次校验：如果 LLM 返回的 decision 没有有效 action 或 data_source（如 JSON 解析失败走了 _extractFallbackReply），
  // 说明 LLM 输出格式不对，回退到规则匹配，确保至少能调用 llm_internal 真正修改方案
  const validActions = ['confirm', 'reject', 'view_plan', 'none', 'discuss', 'merge', 'modify_accommodation', 'modify_attraction', 'modify_transport', 'modify_dining', 'modify_pace', 'modify_multi'];
  const hasValidDecision = decision && validActions.includes(decision.action);
  if (!hasValidDecision) {
    Logger.warn('orchestrator', 'LLM 返回的 decision 无效（action 缺失或未知），回退到规则匹配', {
      action: decision?.action,
      data_source: decision?.data_source,
      replyPreview: decision?.reply?.substring?.(0, 100),
    });
    const ruleDecision = _fallbackDecision(message, agent.session.draft);
    // 保留 LLM 的自然语言回复（更自然），但用规则匹配的 action/data_source 确保方案会被修改
    decision = {
      ...ruleDecision,
      reply: decision?.reply || ruleDecision.reply,
    };
    Logger.info('orchestrator', '回退后决策', { action: decision.action, data_source: decision.data_source });
  }

  // 检查是否确认/否决
  if (decision.action === 'confirm') {
    // 如果已经是审核后的二次确认，则真正确认
    if (agent.session.current._reviewDone) {
      return await _phaseConfirm(agent);
    }
    // 否则先进行方案审核
    if (onProgress) onProgress('正在对方案进行整体审核，检查行程合理性和预算...');
    const reviewResult = await _reviewPlan(agent);
    agent.session.current._reviewDone = true;
    agent.session.current._reviewResult = reviewResult;
    return {
      type: 'review_result',
      reply: reviewResult.reply,
      review: reviewResult,
      draft: agent.session.draft,
      action: 'review',
      phase: 'ORCHESTRATOR',
    };
  }
  if (decision.action === 'reject') {
    return await _phaseReject(agent, message);
  }

  // action: view_plan — 查看当前方案
  if (decision.action === 'view_plan') {
    const reply = decision.reply || '这是当前的方案：';
    agent.session.addRound(message, reply, {});
    return {
      type: 'draft',
      reply: reply,
      draft: agent.session.draft,
      action: 'view_plan',
      phase: 'ORCHESTRATOR',
    };
  }

  // action: discuss — 讨论性回复，只回复不修改方案
  // 用户在询问/反馈/探讨，等用户确认后再合并到方案
  if (decision.action === 'discuss') {
    let reply = decision.reply || '';
    // 如果 LLM 的回复为空（如 JSON 解析失败 + think 标签占满输出），
    // 用规则匹配的默认讨论性回复兜底
    if (!reply || reply.trim().length < 5) {
      reply = '你说得有道理。让我分析一下当前的安排，给你几个建议：\n\n1. 保持原方案不变\n2. 稍作调整\n\n你觉得哪个合适？或者有其他想法？';
    }
    // 记录讨论内容到 session，供下一轮 merge 使用
    agent.session.current._pendingMerge = true;
    agent.session.current._lastDiscussion = {
      userMessage: message,
      aiReply: reply,
      timestamp: Date.now(),
    };
    agent.session.addRound(message, reply, {});
    Logger.info('orchestrator', '讨论模式：只回复不修改方案，等待用户确认合并');
    return {
      type: 'reply',
      reply: reply,
      draft: agent.session.draft,
      action: 'discuss',
      phase: 'ORCHESTRATOR',
    };
  }

  // action: none — 只是回答问题，不修改方案
  if (decision.action === 'none') {
    agent.session.addRound(message, decision.reply || '', {});
    return {
      type: 'reply',
      reply: decision.reply || '好的，我知道了。',
      draft: agent.session.draft,
      action: 'none',
      phase: 'ORCHESTRATOR',
    };
  }

  // action: merge — 用户确认把上一轮讨论的内容合并到方案
  if (decision.action === 'merge') {
    const lastDiscussion = agent.session.current._lastDiscussion;
    agent.session.current._pendingMerge = false;
    agent.session.current._lastDiscussion = null;

    // 优先用 LLM 返回的 adjustment，否则用上一轮讨论的用户消息
    const adjustment = decision.query_params?.adjustment
      || lastDiscussion?.userMessage
      || message;
    const mergeDecision = {
      ...decision,
      data_source: 'llm_internal',
      query_params: { adjustment },
    };

    if (onProgress) onProgress('正在把讨论内容合并到方案...');
    Logger.info('orchestrator', '合并讨论内容到方案', { adjustmentPreview: adjustment.substring(0, 100) });
    try {
      result = await agent.act(mergeDecision, flyaiTools, legacyTools);
    } catch (e) {
      Logger.error('orchestrator', '合并讨论内容失败:', e.message);
      result = { success: false, error: e.message, source: 'error' };
    }
    // 跳过下方的 modify_multi/llm_internal/其他数据源处理，直接走 result 统一处理
  } else if (decision.action === 'modify_multi' && Array.isArray(decision.modifications)) {
    const modifications = decision.modifications;
    Logger.info('orchestrator', `多修改点处理：共 ${modifications.length} 个修改点`);

    // 收集所有工具查询到的数据
    const toolResults = [];
    let processedCount = 0;

    for (const mod of modifications) {
      processedCount++;
      const modLabel = {
        flyai_search_hotel: '酒店',
        flyai_search_poi: '景点',
        flyai_search_train: '车次',
        flyai_search_flight: '航班',
        flyai_keyword_search: '信息',
        amap_route: '路线',
        llm_internal: '行程',
      }[mod.data_source] || '信息';

      // llm_internal 类型不需要提前查数据，跳过
      if (mod.data_source === 'llm_internal') {
        continue;
      }

      // 调用工具查询数据
      try {
        if (onProgress) onProgress(`(${processedCount}/${modifications.length}) 正在查询${modLabel}信息...`);
        const modResult = await agent.act(mod, flyaiTools, legacyTools);
        if (modResult.success && modResult.data) {
          toolResults.push({
            description: mod.description,
            data_source: mod.data_source,
            data: modResult.data,
          });
          const toolSummary = _formatToolResult(modResult.data, mod.data_source);
          if (onProgress && toolSummary) {
            onProgress(`(${processedCount}/${modifications.length}) ${modLabel}查到了！${toolSummary}`);
          }
        }
      } catch (e) {
        Logger.warn('orchestrator', `修改点 ${mod.description} 查询失败:`, e.message);
        // 单个修改点失败不影响整体，继续处理下一个
      }
    }

    // 把所有修改点 + 查询到的数据一起传给 llm_internal 整合
    if (onProgress) onProgress('正在整合所有修改到方案中...');

    // 构造完整的 adjustment 文本
    const allAdjustments = modifications.map((m, i) => `${i + 1}. ${m.description}`).join('\n');

    // 构造工具数据文本
    let toolDataText = '';
    if (toolResults.length > 0) {
      toolDataText = '\n\n# 查询到的真实数据\n' + toolResults.map((tr, i) =>
        `## ${i + 1}. ${tr.description}（来源：${tr.data_source}）\n${JSON.stringify(tr.data, null, 2)}`
      ).join('\n\n');
    }

    const multiDecision = {
      ...decision,
      data_source: 'llm_internal',
      query_params: {
        adjustment: allAdjustments + toolDataText,
      },
    };

    try {
      result = await agent.act(multiDecision, flyaiTools, legacyTools);
    } catch (e) {
      Logger.error('orchestrator', '多修改点整合失败:', e.message);
      result = { success: false, error: e.message, source: 'error' };
    }
  } else if (decision.data_source === 'llm_internal') {
    // llm_internal：直接用 LLM 修改方案
    if (onProgress) onProgress('正在调整方案...');
    result = await agent.act(decision, flyaiTools, legacyTools);
  } else {
    // 其他数据源：先调用工具查询，再把结果传给 LLM 整合
    const toolLabel = {
      flyai_search_hotel: '酒店',
      flyai_search_poi: '景点',
      flyai_search_train: '车次',
      flyai_search_flight: '航班',
      flyai_keyword_search: '信息',
      amap_route: '路线',
      llm_internal: '行程',
    }[decision.data_source] || '信息';

    if (onProgress) onProgress(`正在查询${toolLabel}信息...`);

    try {
      result = await agent.act(decision, flyaiTools, legacyTools);

      if (result.success && result.data) {
        toolData = result.data;
        // 把查询结果反馈给用户
        const toolSummary = _formatToolResult(result.data, decision.data_source);
        if (onProgress && toolSummary) {
          onProgress(`查到了！${toolSummary}\n\n正在整合到方案中...`);
        }

        // 把工具查询结果 + 用户修改意见一起传给 _llmAdjust 整合
        const enrichedDecision = {
          ...decision,
          data_source: 'llm_internal',
          query_params: {
            adjustment: `${decision.query_params?.adjustment || message}\n\n# 工具查询到的真实数据\n${JSON.stringify(toolData, null, 2)}`,
          },
        };
        result = await agent.act(enrichedDecision, flyaiTools, legacyTools);
      } else {
        // 工具查询失败，降级到 llm_internal
        Logger.warn('orchestrator', `${decision.data_source} 查询失败，降级到 llm_internal`);
        if (onProgress) onProgress('查询失败，用内部知识调整方案...');
        const fallbackDecision = {
          ...decision,
          data_source: 'llm_internal',
          query_params: { adjustment: decision.query_params?.adjustment || message },
        };
        result = await agent.act(fallbackDecision, flyaiTools, legacyTools);
      }
    } catch (e) {
      Logger.error('orchestrator', '数据源调用失败:', e.message);
      // 降级到 llm_internal
      if (onProgress) onProgress('查询出错，用内部知识调整方案...');
      const fallbackDecision = {
        ...decision,
        data_source: 'llm_internal',
        query_params: { adjustment: decision.query_params?.adjustment || message },
      };
      try {
        result = await agent.act(fallbackDecision, flyaiTools, legacyTools);
      } catch (e2) {
        result = { success: false, error: e2.message, source: 'error' };
      }
    }
  }

  // 记录轮次
  agent.session.addRound(message, decision.reply || '', {
    modification: { action: decision.action, source: decision.data_source },
  });

  // 更新方案
  let updatedDraft = agent.session.draft;
  let replyText = decision.reply || '已更新方案。';

  if (result.success && result.data) {
    // llm_internal 已经在 _llmAdjust 中更新了 draft，直接使用
    updatedDraft = result.data;
    // reply 用 decision.reply，但如果它看起来像 JSON 就用简洁提示
    if (replyText.trim().startsWith('{') || replyText.trim().startsWith('```')) {
      replyText = toolData
        ? '✅ 已查询到真实数据并整合到方案中！看看调整后的内容，还有什么想改的随时告诉我。'
        : '✅ 方案已更新！看看调整后的内容，还有什么想改的随时告诉我。';
    }
    // 方案已修改，重置审核标记，下次确认需要重新审核
    agent.session.current._reviewDone = false;
    agent.session.current._reviewResult = null;
  }

  return {
    type: 'reply',
    reply: replyText,
    draft: updatedDraft,
    action: decision.action,
    phase: 'ORCHESTRATOR',
    source: result.source || 'unknown',
  };
}

/**
 * 方案审核：检查行程合理性、预算匹配度、需求满足度
 * 返回审核结果和改进建议
 */
async function _reviewPlan(agent) {
  const draft = agent.session.draft;
  const decisions = agent.session.decisions;

  const systemPrompt = [
    '你是专业的旅行方案审核师。请对用户的旅行方案进行全面审核，检查以下方面：',
    '',
    '审核维度：',
    '1. 行程合理性：每天的景点数量是否合理？时间安排是否紧凑？是否有赶时间的问题？景点之间的距离是否合理？',
    '2. 预算匹配度：方案中的总预算是否符合用户预算要求？各分项（交通/住宿/餐饮/门票）是否合理？',
    '3. 需求满足度：是否满足用户的特殊需求（如亲子、带老人、饮食禁忌、住宿偏好等）？',
    '4. 实用性：方案中的交通建议、预约方式、注意事项是否实用？',
    '',
    '输出格式（严格 JSON，不要 Markdown 代码块）：',
    '{',
    '  "overallScore": 85,  // 整体评分（0-100）',
    '  "itineraryScore": 85,  // 行程合理性评分',
    '  "budgetScore": 90,     // 预算匹配度评分',
    '  "needsScore": 88,      // 需求满足度评分',
    '  "issues": [            // 发现的问题（数组）',
    '    { "level": "warning", "category": "行程", "description": "Day2安排了5个景点，可能比较赶" }',
    '  ],',
    '  "suggestions": [       // 改进建议（数组，按重要性排序）',
    '    "建议减少Day2的景点数量，可以把XX移到Day3"',
    '  ],',
    '  "summary": "整体方案不错，但有2个小建议..."  // 简短总结',
    '}',
    '',
    'level 取值：',
    '- "critical": 严重问题，必须修改（如严重超预算、行程完全不合理）',
    '- "warning": 需要注意的问题（如某天太赶、某个景点不适合老人）',
    '- "info": 轻微建议（如可以增加某个体验、餐饮可以更丰富）',
    '',
    '注意事项：',
    '- 问题和建议要具体，不要泛泛而谈',
    '- 如果方案很好，没有明显问题，issues 和 suggestions 可以为空数组',
    '- 评分要客观，80分以上是好方案，90分以上是优秀方案',
    '- 严格输出 JSON，不要输出多余文字',
  ].join('\n');

  const userPrompt = `请审核以下旅行方案：

# 用户需求
${JSON.stringify(decisions, null, 2)}

# 当前方案
${draft}

请输出审核结果的 JSON。`;

  try {
    const resultText = await _callWithRetry([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ], { maxTokens: 3000, temperature: 0.3, timeoutMs: 60000 });

    // 解析 JSON
    let review;
    try {
      review = JSON.parse(resultText.trim());
    } catch (parseErr) {
      // 兜底：尝试从文本中提取 JSON
      const jsonMatch = resultText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        review = JSON.parse(jsonMatch[0]);
      } else {
        throw new Error('JSON 解析失败');
      }
    }

    // 构造给用户看的回复
    const reply = _buildReviewReply(review);

    Logger.info('orchestrator', '方案审核完成', {
      overallScore: review.overallScore,
      issues: review.issues?.length || 0,
      suggestions: review.suggestions?.length || 0,
    });

    return {
      success: true,
      ...review,
      reply,
    };
  } catch (e) {
    Logger.warn('orchestrator', '方案审核失败:', e.message);
    return {
      success: false,
      overallScore: 0,
      itineraryScore: 0,
      budgetScore: 0,
      needsScore: 0,
      issues: [],
      suggestions: [],
      summary: '审核失败',
      reply: '方案审核暂时无法完成。你可以直接确认方案，或告诉我需要调整的地方。',
      error: e.message,
    };
  }
}

/**
 * 构建审核结果的用户可读回复
 */
function _buildReviewReply(review) {
  const lines = [];

  // 总体评价
  const score = review.overallScore || 0;
  let emoji = '✅';
  let levelText = '良好';
  if (score >= 90) { emoji = '🌟'; levelText = '优秀'; }
  else if (score >= 80) { emoji = '✅'; levelText = '良好'; }
  else if (score >= 60) { emoji = '⚠️'; levelText = '一般'; }
  else { emoji = '❌'; levelText = '需要改进'; }

  lines.push(`${emoji} **方案审核完成**  整体评分：**${score}分**（${levelText}）\n`);

  // 分项评分
  lines.push('| 维度 | 评分 |');
  lines.push('|------|:----:|');
  lines.push(`| 🗺️ 行程合理性 | ${review.itineraryScore || '-'}分 |`);
  lines.push(`| 💰 预算匹配度 | ${review.budgetScore || '-'}分 |`);
  lines.push(`| 🎯 需求满足度 | ${review.needsScore || '-'}分 |`);
  lines.push('');

  // 总结
  if (review.summary) {
    lines.push(`📝 **小结**：${review.summary}\n`);
  }

  // 问题列表
  const issues = review.issues || [];
  if (issues.length > 0) {
    lines.push('⚠️ **发现的问题**：\n');
    for (const issue of issues) {
      let icon = '💡';
      if (issue.level === 'critical') icon = '🔴';
      else if (issue.level === 'warning') icon = '🟡';
      else icon = '🔵';
      lines.push(`${icon} [${issue.category || '其他'}] ${issue.description}`);
    }
    lines.push('');
  }

  // 改进建议
  const suggestions = review.suggestions || [];
  if (suggestions.length > 0) {
    lines.push('💡 **改进建议**（按重要性排序）：\n');
    suggestions.forEach((s, i) => {
      lines.push(`${i + 1}. ${s}`);
    });
    lines.push('');
  }

  // 没有问题时的正面反馈
  if (issues.length === 0 && suggestions.length === 0) {
    lines.push('🎉 方案整体很棒，没有发现明显问题！\n');
  }

  // 二次确认提示
  lines.push('---');
  lines.push('**确认预订这个方案吗？** 你可以：');
  lines.push('- 回复「确认」或「没问题」→ 最终确认并保存方案');
  lines.push('- 回复具体修改意见 → 我来帮你调整');

  return lines.join('\n');
}

/**
 * LLM 决策失败时的规则兜底
 * 基于关键词匹配判断用户意图
 */
function _fallbackDecision(message, draft) {
  const msg = message.toLowerCase().trim();

  // 查看方案类
  if (/^(看看?方案|查看方案|详细方案|方案详情|现在.*什么样|目前.*方案|当前.*方案|方案.*什么样|给我看.*方案)$/.test(msg) ||
      /^看看?(行程|计划|安排)$/.test(msg) ||
      /(再(看|说|讲)一下|重新看|完整.*方案|全部.*方案)/.test(msg)) {
    return {
      reply: '好的，这是当前的完整方案：',
      action: 'view_plan',
      reasoning: '规则匹配：用户想查看当前方案',
    };
  }

  // 确认类
  if (/^(确认|没问题|就这个|好的|可以|ok|行|定了|预订|保存)$/.test(msg) ||
      /确认.*方案|方案.*确认|就这个.*方案|没问题.*方案/.test(msg)) {
    return {
      reply: '好的！',
      action: 'confirm',
      reasoning: '规则匹配：用户确认方案',
    };
  }

  // 否决/重新生成类
  if (/不满意|不行|不好|重新来|重新生成|换一个|换个方案|重做|重来/.test(msg)) {
    return {
      reply: '好的，我重新给你做一份方案～',
      action: 'reject',
      reasoning: '规则匹配：用户否决方案',
    };
  }

  // 讨论性输入识别（优先级高于 modify_*，避免讨论性输入误触发方案修改）
  // 特征：用户在陈述观点/反馈/探讨，未明确要求修改方案
  // 这类输入应走 discuss 模式，先讨论，用户确认后再合并
  const modifyVerbs = ['换', '加', '减', '移', '删', '改', '调整', '增加', '去掉', '删除', '挪'];
  const hasModifyVerb = modifyVerbs.some(v => msg.includes(v));
  const discussMarkers = [
    '没有', '不太', '感觉', '觉得', '好像', '应该', '是不是', '会不会',
    '有没有', '能不能', '可不可以', '怎么样', '如何', '不合理', '有问题',
    '可以考虑', '建议', '是不是应该', '需要不需要', '要不要',
  ];
  const hasDiscussMarker = discussMarkers.some(m => msg.includes(m));
  const hasQuestionMark = /[？?]/.test(msg);

  // 没有明确修改动词 + 包含讨论性特征词或问号 → 讨论性输入
  if (!hasModifyVerb && (hasDiscussMarker || hasQuestionMark)) {
    Logger.info('orchestrator', '规则兜底：检测到讨论性输入，走 discuss 模式');
    return {
      reply: '',  // 留空，让二次校验保留 LLM 的原始回复
      action: 'discuss',
      reasoning: '规则匹配：讨论性输入（无明确修改动词 + 讨论特征词/问号）',
    };
  }

  // 检测是否为多修改点场景
  // 1. 有数字编号（1. 2. 3. 或 1） 2）
  const hasNumbered = /(^|\n)\s*\d+[\.、\)）]/.test(msg);
  // 2. 有多个逗号/顿号分隔的修改短句
  const commaCount = (msg.match(/[，,；;]/g) || []).length;
  // 3. 统计修改类关键词出现次数
  let keywordCount = 0;
  for (const kw of modifyVerbs) {
    const re = new RegExp(kw, 'g');
    const matches = msg.match(re);
    if (matches) keywordCount += matches.length;
  }

  const isMulti = hasNumbered || (commaCount >= 2 && keywordCount >= 2) || keywordCount >= 3;

  if (isMulti) {
    Logger.info('orchestrator', '规则兜底：检测到多修改点场景，统一用 llm_internal 处理');
    return {
      reply: '好的，我来帮你做这些调整～',
      action: 'modify_pace',
      data_source: 'llm_internal',
      query_params: { adjustment: message },
      reasoning: '规则匹配：多修改点场景，统一用 llm_internal 处理',
    };
  }

  // 酒店相关
  if (/酒店|住宿|宾馆|民宿|客栈|海景房|便宜|贵|换.*住/.test(msg)) {
    return {
      reply: '好的，我帮你调整一下住宿～',
      action: 'modify_accommodation',
      data_source: 'llm_internal',
      query_params: { adjustment: message },
      reasoning: '规则匹配：修改住宿',
    };
  }

  // 景点相关（注意：不用单独的"海"字匹配，避免"上海""海边"等误触发）
  if (/景点|景区|公园|泰山|崂山|沙滩|海边|海岛|博物馆|纪念馆|换.*景点|加.*景点|减.*景点|去掉.*景点/.test(msg)) {
    return {
      reply: '好的，我帮你调整景点安排～',
      action: 'modify_attraction',
      data_source: 'llm_internal',
      query_params: { adjustment: message },
      reasoning: '规则匹配：修改景点',
    };
  }

  // 交通相关
  if (/飞机|航班|高铁|火车|车次|自驾|开车|打车|地铁|公交|交通/.test(msg)) {
    return {
      reply: '好的，我帮你看看交通安排～',
      action: 'modify_transport',
      data_source: 'llm_internal',
      query_params: { adjustment: message },
      reasoning: '规则匹配：修改交通',
    };
  }

  // 餐饮相关
  if (/餐厅|吃饭|美食|海鲜|小吃|餐饮|吃什么|推荐.*吃/.test(msg)) {
    return {
      reply: '好的，我帮你看看有什么好吃的～',
      action: 'modify_dining',
      data_source: 'llm_internal',
      query_params: { adjustment: message },
      reasoning: '规则匹配：修改餐饮',
    };
  }

  // 行程节奏/顺序调整
  if (/调整|改一下|换一下|太累|太赶|轻松|慢一点|太快|移到|挪到|改时间|改行程|行程.*调整/.test(msg)) {
    return {
      reply: '好的，我帮你调整一下行程节奏～',
      action: 'modify_pace',
      data_source: 'llm_internal',
      query_params: { adjustment: message },
      reasoning: '规则匹配：调整行程节奏',
    };
  }

  // 下雨/天气相关
  if (/下雨|雨天|天气|太热|太冷|晒/.test(msg)) {
    return {
      reply: '好的，我帮你调整一下行程，考虑天气因素～',
      action: 'modify_pace',
      data_source: 'llm_internal',
      query_params: { adjustment: message },
      reasoning: '规则匹配：天气原因调整行程',
    };
  }

  // 纯咨询/不修改方案（含问号或只是问问）
  if (/\？|\?|多少钱|几点|怎么去|在哪|远不远|需要多久|多少时间/.test(msg)) {
    return {
      reply: '这个问题我帮你查一下～',
      action: 'none',
      reasoning: '规则匹配：纯咨询问题',
    };
  }

  // 默认：当作行程调整
  return {
    reply: '好的，我帮你调整一下方案～',
    action: 'modify_pace',
    data_source: 'llm_internal',
    query_params: { adjustment: message },
    reasoning: '规则匹配：默认行程调整',
  };
}

/**
 * 阶段五：确认
 */
async function _phaseConfirm(agent) {
  Logger.info('orchestrator', '用户确认方案');

  const destination = agent.session.decisions.destination;
  const draft = agent.session.draft;
  const decisions = agent.session.decisions;

  // 捕获压缩前的会话数据（用于记忆提取，压缩后可能丢失细节）
  const sessionMdForMemory = agent.session.toMarkdown();

  // 压缩 session
  if (agent.session.roundCount > 5) {
    await agent.session.compress((prompt) => agent.chat(prompt, { maxTokens: 1000 }));
  }

  // 更新画像
  await agent.profile.updateFromSession(agent.session, (prompt) =>
    agent.chat(prompt, { maxTokens: 1500 })
  );

  // 归档
  const trip = {
    id: 't_' + Date.now(),
    params: agent.session.decisions,
    draft: agent.session.draft,
    createdAt: new Date().toISOString(),
  };

  try {
    localStorage.setItem(`trip_${trip.id}`, JSON.stringify(trip));
  } catch (e) {
    Logger.warn('orchestrator', '归档失败', e.message);
  }

  // 写入记忆：用户偏好（后台执行，不阻塞归档完成）
  if (destination && draft) {
    _saveMemories(agent, trip.id, sessionMdForMemory).catch(e =>
      Logger.warn('orchestrator', '记忆写入失败(非阻塞):', e.message)
    );
  }

  // 生成 session 标题（后台异步，不阻塞归档）
  _generateSessionTitle(agent).then(title => {
    if (title) {
      agent.session.setTitle(title);
      Logger.info('orchestrator', `Session 标题: ${title}`);
    }
  }).catch(e => Logger.warn('orchestrator', '标题生成失败(非阻塞):', e.message));

  agent.session.setPhase('CONFIRMED');

  return {
    type: 'confirmed',
    reply: '方案已确认并归档！你可以通过方案中的链接去预订。下次再来找我，我会记住你的偏好。',
    draft: agent.session.draft,
    action: 'confirmed',
    phase: 'CONFIRMED',
    tripId: trip.id,
  };
}

/**
 * 处理用户确认新开旅程
 */
async function _confirmNewTrip(agent) {
  Logger.info('orchestrator', '用户确认新开旅程');
  agent.session.newSession();
  agent.setRole('intent');
  return {
    type: 'reply',
    reply: '🆕 好的，已经为你开启新旅程！\n\n告诉我您想去哪玩吧～',
    action: 'new_trip',
    phase: 'INTENT',
  };
}

/**
 * 用 LLM 生成 session 标题（方案确认时调用）
 * @param {object} agent
 * @returns {string|null}
 */
async function _generateSessionTitle(agent) {
  const decisions = agent.session.decisions;

  if (!decisions.destination) return null;

  const systemPrompt = '你是旅行方案标题生成助手。只输出一行标题，不要其他文字。';
  const userPrompt = [
    `根据以下旅行方案的关键信息，生成一个 8-20 字的简洁标题（不要使用标点）：`,
    '',
    `目的地: ${decisions.destination || '?'}`,
    `天数: ${decisions.days || '?'}`,
    `人数: ${JSON.stringify(decisions.people || {})}`,
    `预算: ${decisions.budget || '?'}`,
    `出发地: ${decisions.startCity || '?'}`,
    '',
    `输出示例：「青岛亲子海滨三日游」「云南大理深度十日游」`,
    '',
    `直接输出标题（一行）：`,
  ].join('\n');

  try {
    const result = await _callAPI([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ], { maxTokens: 100, temperature: 0.5, timeoutMs: 30000 });
    const title = String(result).trim().split('\n')[0].slice(0, 30);
    return title || null;
  } catch (e) {
    Logger.warn('orchestrator', '标题生成失败:', e.message);
    return null;
  }
}

/**
 * 阶段五：否决/重新生成
 */
async function _phaseReject(agent, message) {
  Logger.info('orchestrator', '用户否决方案，重新整理需求');

  // 压缩 session
  const compressed = await agent.session.compress((prompt) =>
    agent.chat(prompt, { maxTokens: 1000 })
  );

  // 整理关键信息
  const decisions = agent.session.decisions;
  const summary = _buildDecisionSummary(decisions, compressed);

  agent.session.setPhase('INTENT');

  return {
    type: 'reply',
    reply: `好的，让我整理一下目前的信息，你看看哪些需要调整：\n\n${summary}\n\n直接告诉我改哪些，我重新给你生成方案。`,
    action: 'reconfigure',
    phase: 'INTENT',
    compressed,
  };
}

// ============ 辅助函数 ============

/**
 * 格式化工具查询结果为用户可读的摘要
 */
function _formatToolResult(data, dataSource) {
  if (!data) return '';

  try {
    switch (dataSource) {
      case 'flyai_search_poi': {
        const pois = data.pois || data.options || [];
        if (pois.length === 0) return '';
        return pois.slice(0, 3).map(p => {
          const name = p.name || p.label || '';
          const price = p.ticketPriceText || p.price || '';
          const addr = p.address || '';
          return `${name}${price ? `（门票${price}）` : ''}${addr ? ` ${addr}` : ''}`;
        }).join('、');
      }
      case 'flyai_search_hotel': {
        const hotels = data.hotels || data.options || [];
        if (hotels.length === 0) return '';
        return hotels.slice(0, 3).map(h => {
          const name = h.name || h.label || '';
          const price = h.price || '';
          return `${name}${price ? ` ¥${price}/晚` : ''}`;
        }).join('、');
      }
      case 'flyai_search_train': {
        const trains = data.trains || data.options || [];
        if (trains.length === 0) return '';
        return trains.slice(0, 3).map(t => {
          const code = t.code || t.trainCode || '';
          const dep = t.depTime || t.departureTime || '';
          const arr = t.arrTime || t.arrivalTime || '';
          const price = t.price || '';
          return `${code} ${dep}-${arr}${price ? ` ¥${price}` : ''}`;
        }).join('、');
      }
      case 'flyai_search_flight': {
        const flights = data.flights || data.options || [];
        if (flights.length === 0) return '';
        return flights.slice(0, 3).map(f => {
          const code = f.flightNo || f.code || '';
          const dep = f.depTime || f.departureTime || '';
          const arr = f.arrTime || f.arrivalTime || '';
          const price = f.price || '';
          return `${code} ${dep}-${arr}${price ? ` ¥${price}` : ''}`;
        }).join('、');
      }
      case 'flyai_keyword_search': {
        const items = data.items || data.options || [];
        if (items.length === 0) return '';
        return items.slice(0, 3).map(i => i.name || i.label || i.title || '').join('、');
      }
      case 'flyai_ai_search': {
        // ai-search 返回的是文本方案
        if (typeof data === 'string') return data.substring(0, 100) + '...';
        if (data?.text) return data.text.substring(0, 100) + '...';
        return '';
      }
      default:
        return '';
    }
  } catch (e) {
    Logger.warn('orchestrator', '格式化工具结果失败:', e.message);
    return '';
  }
}

/**
 * 检查缺失的必填项（v2 架构：cities 也作为必填项）
 */
function _checkMissing(decisions) {
  const missing = [];
  for (const field of REQUIRED_FIELDS) {
    const val = decisions[field];
    if (val === undefined || val === null || val === '' ||
        (typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length === 0)) {
      missing.push(field);
    }
  }
  // cities 特殊处理：必须是数组、非空，且每个元素含 name 和 days
  if (!Array.isArray(decisions.cities) || decisions.cities.length === 0) {
    if (!missing.includes('cities')) missing.push('cities');
  } else {
    for (const c of decisions.cities) {
      if (!c || !c.name || !c.days) {
        if (!missing.includes('cities')) missing.push('cities');
        break;
      }
    }
  }
  return missing;
}

/**
 * 写入记忆：用户偏好（方案确认时调用）
 * @param {object} agent - Agent 实例
 * @param {string} tripId - 归档的 trip ID
 * @param {string} sessionMd - 压缩前的会话 Markdown（避免压缩后丢失偏好细节）
 */
async function _saveMemories(agent, _tripId, sessionMd) {
  const destination = agent.session.decisions.destination;
  const draft = agent.session.draft;

  if (!destination || !draft) return;

  try {
    // 只提取用户偏好，不再生成行程摘要
    await _extractPreferences(agent, sessionMd);

    const stats = agent.memory.getStats();
    Logger.info('orchestrator', `记忆写入完成: ${stats.total} 条 (偏好 ${stats.preferences} 项)`);
  } catch (e) {
    Logger.warn('orchestrator', '记忆写入失败:', e.message);
  }
}

/**
 * 从会话中提取用户偏好并保存到 Memory
 * 传入已有偏好，让 LLM 合并更新（避免重复）
 * @param {object} agent - Agent 实例
 * @param {string} sessionMd - 会话 Markdown（优先使用压缩前数据）
 */
async function _extractPreferences(agent, sessionMd) {
  const existingPrefs = agent.memory.getPreferences();
  const sessionContent = sessionMd || agent.session.toMarkdown();

  const systemPrompt = '你是一个用户偏好提取助手。只输出 JSON，不要输出任何其他文字。';

  const userPrompt = [
    '请从以下对话会话中提取用户的旅行偏好，并与已有偏好合并，输出完整的偏好列表。',
    '',
    '## 偏好类别',
    '- dietary: 饮食偏好（如"不吃辣""海鲜过敏""喜欢清淡"）',
    '- accommodation: 住宿偏好（如"海景房""亲子酒店""预算300以内"）',
    '- transport: 交通偏好（如"偏好高铁""不喜欢自驾""晕车"）',
    '- activity: 活动偏好（如"喜欢博物馆""不喜欢爬山""亲子活动"）',
    '- pace: 行程节奏偏好（如"不要太赶""喜欢轻松""可以紧凑"）',
    '- budget: 预算偏好（如"性价比优先""不差钱"）',
    '- other: 其他偏好',
    '',
    '## 已有偏好',
    JSON.stringify(existingPrefs, null, 2),
    '',
    '## 本次会话内容',
    sessionContent.substring(0, 6000),
    '',
    '## 输出要求',
    '1. 输出合并后的完整偏好列表（包含已有 + 新提取的）',
    '2. 如果同一类别有冲突，以最新对话中的为准',
    '3. 每条偏好用简洁的自然语言描述',
    '4. 只提取用户明确表达或强烈暗示的偏好，不要编造',
    '5. 如果没有发现新偏好，返回已有偏好列表',
    '6. 严格输出 JSON 格式：{"preferences": [{"category": "dietary", "content": "不吃辣"}]}',
    '7. 不要输出 Markdown 代码块',
  ].join('\n');

  const result = await _callWithRetry([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ], { maxTokens: 2000, temperature: 0.1, timeoutMs: 60000 });

  const parsed = _extractJson(result);

  if (parsed && Array.isArray(parsed.preferences)) {
    const validPrefs = parsed.preferences.filter(p => p && p.category && p.content);
    if (validPrefs.length > 0) {
      agent.memory.savePreferences(validPrefs);
      Logger.info('orchestrator', `用户偏好已更新: ${validPrefs.length} 条`);
    }
  } else {
    Logger.warn('orchestrator', '偏好提取结果无效', result?.substring?.(0, 200));
  }
}

// v2 已移除：_updateDraft（已被 _mergeSegmentDrafts 取代）

/**
 * 构建决策摘要（重新生成时用）
 */
function _buildDecisionSummary(decisions, compressed) {
  const lines = [];

  if (decisions.destination) lines.push(`- 目的地: ${decisions.destination}`);
  if (decisions.days) lines.push(`- 天数: ${decisions.days}天`);
  if (decisions.people) {
    const p = decisions.people;
    let ppl = `${p.adults || 1}大人`;
    if (p.kids) ppl += ` ${p.kids}小孩`;
    if (p.kidsAge?.length) ppl += `（${p.kidsAge.join('、')}岁）`;
    lines.push(`- 人数: ${ppl}`);
  }
  if (decisions.budget) lines.push(`- 预算: ${decisions.budget}元`);
  if (decisions.startCity) lines.push(`- 出发地: ${decisions.startCity}`);

  const transportMap = {
    high_speed_rail: '高铁',
    plane: '飞机',
    self_drive: '自驾',
  };
  if (decisions.transportMode) {
    lines.push(`- 交通: ${transportMap[decisions.transportMode] || decisions.transportMode}`);
  }

  if (decisions.preferences) {
    const prefs = Object.entries(decisions.preferences)
      .filter(([_, v]) => v)
      .map(([k]) => k);
    if (prefs.length) lines.push(`- 偏好: ${prefs.join('、')}`);
  }

  return lines.join('\n');
}

export default { dialogAsync };
