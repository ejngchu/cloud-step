/**
 * Dialog Orchestrator - 对话编排层
 *
 * 串联 5 个阶段：
 * 1. 画像收集（intent）
 * 2. 画像固化（intent → profile update）
 * 3. 初稿生成（explorer → FlyAI ai-search）
 * 4. 多源再加工（orchestrator → 调度数据源）
 * 5. 确认/重新生成（orchestrator → compress/reject）
 *
 * 对外暴露 dialogAsync()，被 main.js 调用
 */

import { Agent } from './agent.js';
import * as flyaiTools from './flyai-tools.js';
import * as legacyTools from './tools.js';
import { Logger } from './logger.js';
import { _callAPI, _extractJson } from './llm-client.js';

// 必填关键信息
const REQUIRED_FIELDS = ['destination', 'days', 'people', 'budget', 'startCity', 'transportMode'];

// 修改轮次上限
const MAX_MODIFY_ROUNDS = 5;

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
  const { message, onProgress } = options;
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
    Logger.error('orchestrator', 'dialogAsync 异常', e.message);
    return {
      type: 'error',
      reply: `抱歉，出了点问题：${e.message}。请重试一下。`,
      action: 'error',
      phase: agent.session.current.phase,
    };
  }
}

/**
 * 阶段一/二：画像收集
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

    // 调用 LLM 分析意图
    const result = await agent.think(userMsg, { maxTokens: 2500, temperature: 0.4 });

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
    const decisions = result.decisions || {};
    agent.session.addRound(currentMessage, result.reply || '', decisions);

    // 检查是否所有必填项已收集
    const missing = _checkMissing(agent.session.decisions);

    // 用户已确认需求，先返回提示（告诉用户需要等多久），不立即生成
    // 下一轮对话（UI自动触发）再实际生成方案
    if (result.confirmedByUser === true || (result.readyForPhase3 === true && result.needsConfirmation !== true)) {
      Logger.info('orchestrator', '需求已确认，返回生成提示，下一轮进入阶段三');

      // 阶段二：更新画像（后台异步，不阻塞返回）
      agent.profile.updateFromSession(agent.session, (prompt) =>
        agent.chat(prompt, { maxTokens: 1500 })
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
 * 阶段三：初稿生成
 */
async function _phaseExplorer(agent, message, onProgress) {
  agent.setRole('explorer');
  agent.session.setPhase('EXPLORER');

  const decisions = agent.session.decisions;

  // 构造 FlyAI 查询
  const query = _buildFlyaiQuery(decisions);
  Logger.info('orchestrator', `FlyAI 查询: "${query}"`);

  if (onProgress) onProgress('正在通过飞猪查询真实的交通、景点和酒店信息...');

  try {
    // 调用 FlyAI ai-search
    const result = await flyaiTools.aiSearch(query);

    if (!result.success) {
      Logger.warn('orchestrator', 'FlyAI ai-search 失败，降级到 LLM 生成');
      if (onProgress) onProgress('飞猪暂时不可用，用内部知识生成方案中...');
      // 降级：直接调用 LLM 生成（绕过角色 system prompt，避免输出 tool_call 格式）
      const fallbackSystemPrompt = [
        '你是专业的旅行规划师。请根据用户提供的信息生成一份详细的旅行方案 Markdown。',
        '',
        '要求：',
        '- 使用 Markdown 格式',
        '- 包含每日行程安排（Day1、Day2...）',
        '- 包含交通方式建议（出发地到目的地的车次/航班信息）',
        '- 包含住宿推荐（具体酒店名称、价格/晚）',
        '- 包含景点介绍（门票价格、预约方式）',
        '- 包含餐饮推荐（店名、人均消费）',
        '- 包含景点之间的交通建议（打车/地铁/公交）及大致费用',
        '- 包含预算估算（表格形式，分项列出）',
        '- 包含实用贴士（预约方式、儿童准备、交通卡等具体信息）',
        '- 内容要具体、实用，不要含糊',
        '- 直接输出 Markdown，不要使用任何工具调用格式，不要输出 XML/JSON 标签',
      ].join('\n');

      const fallbackUserPrompt = `请根据以下信息生成旅行方案：\n\n${JSON.stringify(decisions, null, 2)}`;

      const fallbackDraft = await _callAPI([
        { role: 'system', content: fallbackSystemPrompt },
        { role: 'user', content: fallbackUserPrompt },
      ], { maxTokens: 6000, temperature: 0.7, timeoutMs: 90000 });

      agent.session.setDraft(fallbackDraft);

      agent.session.setPhase('ORCHESTRATOR');
      return {
        type: 'draft',
        reply: '⚠️ FlyAI 暂时不可用，我用内部知识给你生成了一份方案（数据仅供参考，价格可能有偏差）。\n\n看看怎么样，有什么想调整的随时告诉我～',
        draft: fallbackDraft,
        action: 'draft',
        phase: 'EXPLORER',
        source: 'llm_fallback',
      };
    }

    const draft = result.data.text;
    agent.session.setDraft(draft);

    if (onProgress) onProgress('方案生成完成，整理中...');

    // 进入阶段四
    agent.session.setPhase('ORCHESTRATOR');

    return {
      type: 'draft',
      reply: '✅ 方案生成好了！数据来自飞猪（FlyAI），含真实交通、景点和酒店信息。\n\n看看有什么想调整的？比如换酒店、加景点、改时间都可以跟我说。',
      draft,
      action: 'draft',
      phase: 'EXPLORER',
      source: 'fliggy_ai',
    };
  } catch (e) {
    Logger.error('orchestrator', '初稿生成失败:', e.message);
    // 失败后回退到 INTENT 阶段，让用户可以重试
    agent.session.setPhase('INTENT');
    agent.setRole('intent');
    throw e;
  }
}

/**
 * 启发式检测用户是否想开新旅程
 * 命中关键词即视为新旅程意图，弹出软提示让用户确认
 * @param {string} message - 用户消息
 * @returns {string|null} '__new__' 表示新旅程意图
 */
function _detectNewTripIntent(message) {
  if (!message) return null;
  const m = String(message).trim();
  const newTripKeywords = [
    /新开一个行程|新开行程|开新行程|新开旅程/,
    /开启新旅程|开启新行程/,
    /新规划|重新规划|重来|重新来/,
    /换一个目的地|换个目的地/,
  ];
  for (const re of newTripKeywords) {
    if (re.test(m)) return '__new__';
  }
  return null;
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

  // 修改轮次较多时给出建议，但不强制阻止
  const modifyCount = agent.session.modifyRoundCount;
  if (modifyCount >= MAX_MODIFY_ROUNDS) {
    Logger.info('orchestrator', `修改轮次已达 ${modifyCount}，提示用户但不强制`);
    // 继续处理，不阻止
  }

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
    decision = await agent.think(contextMessage, { maxTokens: 1500, temperature: 0.3 });
    Logger.info('orchestrator', 'LLM 决策', { action: decision.action, data_source: decision.data_source });
  } catch (thinkErr) {
    Logger.warn('orchestrator', 'LLM 决策失败，使用规则兜底:', thinkErr.message);
    decision = _fallbackDecision(message, agent.session.draft);
    Logger.info('orchestrator', '规则兜底决策', { action: decision.action, data_source: decision.data_source });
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

  // action: none — 只是回答问题，不修改方案
  if (decision.action === 'none' || !decision.data_source) {
    agent.session.addRound(message, decision.reply || '', {});
    return {
      type: 'reply',
      reply: decision.reply || '好的，我知道了。',
      draft: agent.session.draft,
      action: 'none',
      phase: 'ORCHESTRATOR',
    };
  }

  // action: modify_multi — 多个修改点（2个及以上）
  if (decision.action === 'modify_multi' && Array.isArray(decision.modifications)) {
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
    const resultText = await _callAPI([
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

  // 检测是否为多修改点场景
  // 1. 有数字编号（1. 2. 3. 或 1） 2）
  const hasNumbered = /(^|\n)\s*\d+[\.、\)）]/.test(msg);
  // 2. 有多个逗号/顿号分隔的修改短句
  const commaCount = (msg.match(/[，,；;]/g) || []).length;
  // 3. 统计修改类关键词出现次数
  const modifyKeywords = ['换', '加', '减', '移', '改', '调整', '增加', '去掉', '删除'];
  let keywordCount = 0;
  for (const kw of modifyKeywords) {
    const re = new RegExp(kw, 'g');
    const matches = msg.match(re);
    if (matches) keywordCount += matches.length;
  }

  const isMulti = hasNumbered || (commaCount >= 2 && keywordCount >= 2) || keywordCount >= 3;

  if (isMulti) {
    Logger.info('orchestrator', '规则兜底：检测到多修改点场景，统一用 llm_internal 处理');
    return {
      reply: '好的，我来帮你做这些调整～（LLM 服务暂不可用，使用规则匹配，建议稍后重试）',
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

  // 景点相关
  if (/景点|景区|公园|山|海|沙滩|博物馆|纪念馆|换.*景点|加.*景点|减.*景点|去掉.*景点/.test(msg)) {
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
      reply: '这个问题我帮你查一下～（当前 LLM 服务暂不可用，建议直接修改方案或确认）',
      action: 'none',
      reasoning: '规则匹配：纯咨询问题',
    };
  }

  // 默认：当作行程调整
  return {
    reply: '好的，我帮你调整一下方案～（LLM 服务暂不可用，使用规则匹配，建议稍后重试）',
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
      default:
        return '';
    }
  } catch (e) {
    Logger.warn('orchestrator', '格式化工具结果失败:', e.message);
    return '';
  }
}

/**
 * 检查缺失的必填项
 */
function _checkMissing(decisions) {
  const missing = [];
  for (const field of REQUIRED_FIELDS) {
    const val = decisions[field];
    if (val === undefined || val === null || val === '' ||
        (typeof val === 'object' && Object.keys(val).length === 0)) {
      missing.push(field);
    }
  }
  return missing;
}

/**
 * 构造 FlyAI 查询
 */
function _buildFlyaiQuery(decisions) {
  const parts = [];

  if (decisions.startCity) parts.push(`${decisions.startCity}出发`);
  if (decisions.destination) parts.push(`${decisions.destination}${decisions.days}日游`);

  // 人数
  if (decisions.people) {
    const p = decisions.people;
    if (p.adults) parts.push(`${p.adults}大`);
    if (p.kids) parts.push(`${p.kids}小`);
    if (p.kidsAge?.length) parts.push(`（${p.kidsAge.join('、')}岁）`);
  }

  // 交通方式
  const transportMap = {
    high_speed_rail: '高铁出行',
    plane: '飞机出行',
    self_drive: '自驾',
  };
  if (decisions.transportMode && transportMap[decisions.transportMode]) {
    parts.push(transportMap[decisions.transportMode]);
  }

  // 预算
  if (decisions.budget) parts.push(`预算${decisions.budget}元`);

  // 偏好
  if (decisions.preferences?.seaview) parts.push('海景房');
  if (decisions.food?.seafood_ok) parts.push('能吃海鲜');

  return parts.join(' ');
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

  const result = await _callAPI([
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

/**
 * 更新方案
 */
function _updateDraft(draft, decision, result) {
  // 简单实现：在方案末尾追加修改结果
  // v2 可以用 LLM 重写对应章节
  const sourceLabel = {
    flyai_search_hotel: '酒店',
    flyai_search_poi: '景点',
    flyai_search_train: '交通',
    flyai_keyword_search: '推荐',
  }[decision.data_source] || '更新';

  let appendText = `\n\n---\n## 🔧 已调整：${sourceLabel}\n`;

  if (result.data?.options) {
    appendText += result.data.options.slice(0, 3).map(o =>
      `- ${o.label || o.name || ''} ${o.price ? '¥' + o.price : ''}`
    ).join('\n');
  } else if (result.data?.hotels) {
    appendText += result.data.hotels.slice(0, 3).map(h =>
      `- ${h.name} ¥${h.price} ${h.address || ''}`
    ).join('\n');
  } else if (result.data?.pois) {
    appendText += result.data.pois.slice(0, 3).map(p =>
      `- ${p.name} ${p.ticketPriceText || ''} ${p.address || ''}`
    ).join('\n');
  } else if (typeof result.data === 'string') {
    appendText += result.data;
  }

  return draft + appendText;
}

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
