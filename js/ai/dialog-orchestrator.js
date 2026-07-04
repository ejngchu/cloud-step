/**
 * Dialog Orchestrator - 对话编排层（派生状态架构）
 *
 * 核心设计：
 *   - 移除硬编码 phase，状态由 session 数据派生计算（_deriveState）
 *   - LLM 单点决策（[DECISION] 标记）+ Action 执行器（_executeAction）
 *   - 状态作为软提示注入 LLM 上下文，不限制 action 执行
 *   - 按 action 分组处理（轻量级/工具/重量级/流程类）
 *
 * 对外暴露 dialogAsync()，被 main.js 调用
 */

import { Agent } from './agent.js';
import * as flyaiTools from './flyai-tools.js';
import * as legacyTools from './tools.js';
import { Logger } from './logger.js';
import { _callAPI, _callWithRetry, _extractJson, MAX_OUTPUT_TOKENS } from './llm-client.js';

// 必填关键信息（cities 由 LLM 完成抽取/推荐/合理性检查/days 分配）
const REQUIRED_FIELDS = ['destination', 'days', 'people', 'budget', 'startCity', 'transportMode', 'cities'];

// 有效 action 枚举（用于二次校验）
// 精简原则：代码执行相同的 action 合并
// - collect_info 涵盖所有"只回复不修改方案"的场景（原 collect_info + none）
// - modify_plan 涵盖所有"修改方案"的场景（原 modify_plan + modify_multi + merge），通过 adjustment/modifications 字段区分
const VALID_ACTIONS = [
  'collect_info', 'generate_plan', 'modify_plan', 'confirmed_modify_plan',
  'query_data', 'discuss', 'confirm', 'view_plan', 'reject', 'new_trip',
];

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

// ============================================================
// 对话主入口（派生状态 + Action 执行器）
// ============================================================

/**
 * 对话主入口
 * @param {object} options - { message, onProgress? }
 * @param {function} options.onProgress - 流式回调，接收中间消息文本
 * @returns {object} { type, reply, action, state, draft? }
 */
export async function dialogAsync(options = {}) {
  let { message, onProgress } = options;
  if (typeof onProgress !== 'function') onProgress = () => {};
  const agent = await getAgent();
  const startTime = Date.now();  // 记录总处理时间，UI 显示给用户

  // 1. 派生状态（纯计算，不存储）
  const state = _deriveState(agent.session);
  Logger.info('orchestrator', `dialogAsync [state=${state}] msg="${message?.substring(0, 50)}..."`);

  try {
    // 2. 构造上下文（含状态提示，减少 LLM 元决策负担）
    const context = _buildContext(agent, message, state);

    // 3. LLM 决策（状态预选参数）
    const params = _selectParams(state, null);
    let decision;
    try {
      decision = await agent.think(context, params);
      Logger.info('orchestrator', `LLM 决策 [state=${state} action=${decision.action || '(none)'}]`, {
        replyLength: decision.reply ? decision.reply.length : 0,
        replyPreview: decision.reply ? decision.reply.substring(0, 100) : '(empty)',
        tool: decision.tool || '(none)',
        hasAdjustment: !!decision.adjustment,
      });
    } catch (thinkErr) {
      Logger.warn('orchestrator', 'LLM 决策失败，使用规则兜底:', thinkErr.message);
      decision = _fallbackDecision(message, agent.session.draft);
    }

    // 4. 二次校验：action 无效时走兜底
    if (!decision.action || !VALID_ACTIONS.includes(decision.action)) {
      Logger.warn('orchestrator', `action 无效或缺失，回退规则匹配`, { action: decision.action });
      const ruleDecision = _fallbackDecision(message, agent.session.draft);
      decision = { ...ruleDecision, reply: decision?.reply || ruleDecision.reply };
    }

    // 5. 执行 action
    const result = await _executeAction(agent, decision, message, state, onProgress);
    result.duration = Date.now() - startTime;  // 附加总处理时间（ms），UI 显示给用户
    return result;

  } catch (e) {
    Logger.error('orchestrator', `dialogAsync 异常 [state=${state}]`, `${e.message} | stack: ${e.stack?.split('\n').slice(0, 5).join(' || ')}`);
    const result = _handleError(e, state);
    result.duration = Date.now() - startTime;
    return result;
  }
}

/**
 * 派生状态（不存储，纯计算）
 *
 * 状态：gathering_info / ready_to_generate / plan_ready / confirmed
 *
 * @param {object} session - SessionStore 实例
 * @returns {string}
 */
function _deriveState(session) {
  const cur = session.current;
  // 已确认归档
  if (cur.confirmed) return 'confirmed';
  // 已生成方案
  if (cur.currentDraft) return 'plan_ready';
  // 必填项齐全，待生成
  const missing = _checkMissing(cur.keyDecisions);
  if (missing.length === 0) return 'ready_to_generate';
  // 收集信息中
  return 'gathering_info';
}

/**
 * 构造完整上下文（含状态提示）
 *
 * 将派生状态、当前方案、审核结果、讨论内容、用户消息组装为完整上下文
 *
 * @param {object} agent - Agent 实例
 * @param {string} message - 用户消息
 * @param {string} state - 派生状态
 * @returns {string} 组合后的上下文文本
 */
function _buildContext(agent, message, state) {
  const parts = [];

  // 状态提示（减少 LLM 元决策负担）
  // 注意：view_plan 的触发条件在所有状态都适用——用户说"展示/查看/看看/显示方案"时，
  //   如果上下文中有"当前方案"段落 → 选 view_plan
  //   如果没有"当前方案"段落 → 选 collect_info 告知用户还没有方案
  //   绝对不要在有方案时选 generate_plan 重新生成
  const stateHints = {
    gathering_info:    '当前进度：需求收集中。推荐 action: collect_info / query_data',
    ready_to_generate: '当前进度：需求已确认，待生成方案。推荐 action: generate_plan / collect_info（继续确认）',
    plan_ready:        '当前进度：已生成方案。推荐 action: modify_plan / discuss / view_plan / confirm / reject / query_data。重要：用户说"展示/查看/看看/显示方案"时必须选 view_plan，绝对不要选 generate_plan！',
    confirmed:         '当前进度：方案已确认。推荐 action: new_trip',
  };
  parts.push(`# ${stateHints[state] || ''}`);

  // 当前方案（如果有）
  if (agent.session.draft) {
    parts.push(`# 当前方案\n${agent.session.draft}`);
  }

  // 审核结果（如果有，帮助理解用户基于审核建议的回复）
  const reviewResult = agent.session.current._reviewResult;
  if (reviewResult && reviewResult.success) {
    parts.push(`# 方案审核结果（上一轮给出的审核建议）\n${JSON.stringify({
      overallScore: reviewResult.overallScore,
      issues: reviewResult.issues || [],
      suggestions: reviewResult.suggestions || [],
      summary: reviewResult.summary || '',
    }, null, 2)}`);
  }

  // 上一轮讨论（如果有，供 merge 判断）
  const lastDiscussion = agent.session.current._lastDiscussion;
  if (lastDiscussion) {
    parts.push(`# 上一轮讨论内容\n用户: ${lastDiscussion.userMessage}\nAI: ${lastDiscussion.aiReply}`);
  }

  // 用户消息
  parts.push(`# 用户消息\n${message}`);

  return parts.join('\n\n');
}

/**
 * 参数预选（状态基础 + action 覆盖）
 *
 * @param {string} state - 派生状态
 * @param {string|null} action - action 类型（可选，用于覆盖参数）
 * @returns {object} { temperature, maxTokens, timeoutMs }
 */
function _selectParams(state, action) {
  const STATE_PARAMS = {
    gathering_info:    { temperature: 0.6, maxTokens: 16000, timeoutMs: 180000 },
    ready_to_generate: { temperature: 0.4, maxTokens: 16000, timeoutMs: 180000 },
    plan_ready:        { temperature: 0.3, maxTokens: 16000, timeoutMs: 180000 },
    confirmed:         { temperature: 0.5, maxTokens: 16000, timeoutMs: 180000 },
  };
  const ACTION_PARAMS = {
    generate_plan: { temperature: 0.4, maxTokens: 16000, timeoutMs: 300000 },
    modify_plan:   { temperature: 0.3, maxTokens: 16000, timeoutMs: 180000 },
  };
  const base = STATE_PARAMS[state] || STATE_PARAMS.gathering_info;
  const override = action ? ACTION_PARAMS[action] : null;
  return { ...base, ...(override || {}) };
}

// ============================================================
// Action 执行器（统一路由器，按 action 分组）
// ============================================================

/**
 * 执行 action（统一路由器）
 *
 * 按 action 复杂度分组，共享错误处理逻辑：
 * - 轻量级（collect_info / discuss / view_plan）
 * - 工具调用（query_data）
 * - 重量级（generate_plan / modify_plan）
 * - 流程类（confirm / reject / new_trip）
 *
 * @param {object} agent - Agent 实例
 * @param {object} decision - LLM 决策结果
 * @param {string} message - 用户原始消息
 * @param {string} state - 派生状态
 * @param {function} onProgress - 进度回调
 * @returns {object} { type, reply, action, state, draft? }
 */
async function _executeAction(agent, decision, message, state, onProgress) {
  const { action } = decision;

  if (['collect_info', 'discuss', 'view_plan'].includes(action)) {
    return _handleLightAction(agent, decision, message, state);
  }
  if (action === 'query_data') {
    return await _handleQueryData(agent, decision, message, state);
  }
  if (['generate_plan', 'modify_plan', 'confirmed_modify_plan'].includes(action)) {
    return await _handleHeavyAction(agent, decision, message, state, onProgress);
  }
  if (['confirm', 'reject', 'new_trip'].includes(action)) {
    return await _handleFlowAction(agent, decision, message, state, onProgress);
  }

  Logger.warn('orchestrator', `未知 action: ${action}，走 discuss 兜底`);
  return _handleLightAction(agent, { ...decision, action: 'discuss' }, message, state);
}

/**
 * 轻量级 action 处理（collect_info / discuss / view_plan）
 * 只回复不修改方案
 */
function _handleLightAction(agent, decision, message, state) {
  const { action, reply, decisions } = decision;

  // 记录本轮（含状态快照，便于回溯调试）
  agent.session.addRound(message, reply || '', decisions || {}, { state, action });

  // view_plan：返回当前方案（reply 简短，方案由 draft 字段展示）
  if (action === 'view_plan') {
    const currentDraft = agent.session.draft;

    // 诊断日志：记录 draft 实际状态（查明为何有时不显示方案内容）
    //   - draftLength: 0 说明 currentDraft 为空（状态不一致）
    //   - draftPreview: 前 100 字符（确认内容是否正确）
    //   - sessionId: 确认是否读对了 session
    Logger.info('orchestrator', `view_plan 诊断`, {
      sessionId: agent.session.current?.id,
      draftLength: currentDraft?.length || 0,
      draftPreview: currentDraft ? currentDraft.substring(0, 100) : '(empty)',
      replyLength: (reply || '').length,
    });

    // Guard：reply 过长（>200 字符）说明 LLM 把方案写在了 reply 里（违反 prompt 规则）
    //   截短为简短引导语，方案由 draft 字段走 addDraftWithCopy 展示（可折叠）
    //   避免方案被 addBot 显示为不可折叠的纯文本
    let finalReply = reply || '这是当前的方案：';
    if (finalReply.length > 200) {
      Logger.warn('orchestrator', `view_plan: reply 过长（${finalReply.length}字符），LLM 可能将方案写在了 reply，已截短`);
      finalReply = '这是当前的方案：';
    }

    return {
      type: 'draft',
      reply: finalReply,
      draft: currentDraft,
      action: 'view_plan',
      state,
    };
  }

  // discuss：记录讨论内容，等待用户确认后 modify_plan 合并
  // 不返回 draft（方案未变，避免 UI 重复显示方案）
  if (action === 'discuss') {
    let finalReply = reply;
    // discuss 的 reply 必须有实质建议（不能只是"好的，我帮你调整～"）
    // 检测：reply 太短（<30字符）或没有给出具体选项/分析
    const hasSubstance = finalReply && finalReply.trim().length >= 30 &&
      (/\d[.、)]/.test(finalReply) || finalReply.includes('建议') || finalReply.includes('选项') ||
       finalReply.includes('推荐') || finalReply.includes('可以') || finalReply.includes('你看'));
    if (!hasSubstance) {
      finalReply = `你提的需求我理解了。让我分析一下，给你几个建议：\n\n1. 保持原方案不变\n2. 根据你的需求稍作调整\n\n你觉得哪个合适？或者有更具体的想法可以直接告诉我，说「就这样改」我就执行。`;
    }
    agent.session.current._lastDiscussion = {
      userMessage: message,
      aiReply: finalReply,
      timestamp: Date.now(),
    };
    Logger.info('orchestrator', '讨论模式：只回复不修改方案，等待用户确认合并');
    return {
      type: 'reply',
      reply: finalReply,
      action: 'discuss',
      state,
    };
  }

  // collect_info：回复用户（含信息收集、纯咨询等所有不修改方案的场景）
  return {
    type: 'reply',
    reply: reply || '好的，我知道了。',
    action: 'ask',
    state,
  };
}

/**
 * 工具调用处理（query_data）
 * 执行工具查询，返回结果（不修改方案）
 */
async function _handleQueryData(agent, decision, message, state) {
  const { tool, params, reply } = decision;

  if (!tool) {
    Logger.warn('orchestrator', 'query_data 未指定 tool，走 discuss');
    return _handleLightAction(agent, { ...decision, action: 'discuss' }, message, state);
  }

  try {
    const toolResult = await _executeIntentTool(tool, params || {});
    agent.session.addRound(message, reply || '', {}, { state, action: 'query_data', tool });

    return {
      type: 'reply',
      reply: reply || '查到了一些信息～',
      action: 'query_data',
      toolResult,
      state,
    };
  } catch (e) {
    Logger.error('orchestrator', `[state=${state}] 工具调用失败`, e.message);
    return {
      type: 'reply',
      reply: `查询出了点问题：${e.message}。要不换个方式试试？`,
      action: 'error',
      state,
    };
  }
}

/**
 * 重量级 action 处理（generate_plan / modify_plan）
 *
 * modify_plan 统一处理三种修改场景（通过 decision 字段区分）：
 *   1. 单点修改：有 tool + params + adjustment
 *   2. 多点修改：有 modifications 数组
 *   3. 合并讨论：无上述字段但有 _lastDiscussion（系统自动注入讨论上下文）
 * 三种场景最终都调用 _executeLlmAdjust，把完整信息给 LLM 整合更新
 */
async function _handleHeavyAction(agent, decision, message, state, onProgress) {
  const { action } = decision;

  // 生成方案（独立流程）
  if (action === 'generate_plan') {
    return await _generatePlan(agent, decision, message, state, onProgress);
  }

  // ============================================================
  // modify_plan / confirmed_modify_plan 双阶段修改流程
  // ============================================================
  //
  // modify_plan（第一阶段：准备 + 建议）：
  //   1. 执行 tool 调用（查车次/景点/酒店等真实数据）
  //   2. 把工具结果 + 用户需求交给 LLM 整合成"修改建议"
  //   3. 把建议存入 _pendingModification，返回给用户确认
  //   4. 不修改方案
  //
  // confirmed_modify_plan（第二阶段：真正修改）：
  //   1. 取出 _pendingModification（包含第一次的 toolData + 用户需求 + 建议）
  //   2. 调用 _executeLlmAdjust 真正修改方案
  //   3. 更新 draft

  if (action === 'modify_plan') {
    return await _handleModifyPlanPropose(agent, decision, message, state, onProgress);
  }

  if (action === 'confirmed_modify_plan') {
    return await _handleModifyPlanConfirm(agent, decision, message, state, onProgress);
  }

  // 兜底（不应该到这里）
  Logger.warn('orchestrator', `_handleHeavyAction 未知 action: ${action}`);
  return {
    type: 'reply',
    reply: '抱歉，处理出错了，请重试。',
    action: 'error',
    state,
  };
}

/**
 * modify_plan 第一阶段：执行 tool + 整合建议 + 等待用户确认（不修改方案）
 *
 * 步骤：
 *   1. 执行 tool 调用（如有）
 *   2. 把工具结果 + 用户需求交给 LLM 整合成建议
 *   3. 存入 _pendingModification
 *   4. 返回建议给用户确认
 */
async function _handleModifyPlanPropose(agent, decision, message, state, onProgress) {
  const { tool, params, adjustment, modifications } = decision;
  const toolData = [];

  Logger.info('orchestrator', 'modify_plan 进入 Propose 阶段', {
    tool: tool || '(none)',
    hasAdjustment: !!adjustment,
    hasModifications: Array.isArray(modifications) ? modifications.length : 0,
    adjustmentPreview: (adjustment || '').substring(0, 100),
  });

  // 执行 tool 调用（场景 A/B 共用）
  // 场景 A：多点修改
  if (Array.isArray(modifications) && modifications.length > 0) {
    if (onProgress) onProgress(`正在查询 ${modifications.length} 个修改点的数据...`);
    for (const mod of modifications) {
      const modSource = mod.data_source || mod.tool;
      if (modSource && modSource !== 'llm_internal') {
        try {
          const result = await _executeIntentTool(modSource, mod.query_params || {});
          if (result.success) {
            toolData.push({ description: mod.description, data_source: modSource, data: result.data });
            const summary = _formatToolResult(result.data, modSource);
            if (onProgress && summary) onProgress(`${mod.description || ''} 查到了！${summary}`);
          }
        } catch (e) {
          Logger.warn('orchestrator', `工具 ${modSource} 失败`, e.message);
        }
      }
    }
  }
  // 场景 B：单点修改
  else if (tool && tool !== 'llm_internal') {
    if (onProgress) onProgress(`正在查询 ${tool}...`);
    try {
      const result = await _executeIntentTool(tool, params || {});
      if (result.success) {
        toolData.push({ description: adjustment || '', data_source: tool, data: result.data });
        const summary = _formatToolResult(result.data, tool);
        if (onProgress && summary) onProgress(`查到了！${summary}`);
      }
    } catch (e) {
      Logger.warn('orchestrator', `工具 ${tool} 失败`, e.message);
    }
  }

  // 构造 adjustment 文本（用于 _llmPropose 和后续 confirmed_modify_plan）
  let adjustmentText = adjustment || '';
  if (Array.isArray(modifications) && modifications.length > 0) {
    adjustmentText = modifications
      .map(m => m.description || m.query_params?.adjustment || '')
      .filter(s => s).join('\n');
  }
  // 场景 C：合并讨论
  if (!adjustmentText && !modifications) {
    const lastDiscussion = agent.session.current._lastDiscussion;
    if (lastDiscussion) {
      adjustmentText = `# 讨论上下文\n用户提出：${lastDiscussion.userMessage}\n\nAI 给出的建议：\n${lastDiscussion.aiReply}`;
    }
  }
  // 兜底
  if (!adjustmentText) adjustmentText = message;

  // 调用 LLM 整合建议（不修改方案）
  if (onProgress) onProgress('正在整合修改建议...');
  let proposeResult;
  try {
    proposeResult = await agent._llmPropose({
      query_params: { adjustment: adjustmentText },
      toolData,
    });
    Logger.info('orchestrator', '_llmPropose 完成', {
      success: proposeResult.success,
      dataLength: proposeResult.data ? proposeResult.data.length : 0,
      dataPreview: proposeResult.data ? proposeResult.data.substring(0, 200) : '(empty)',
    });
  } catch (e) {
    Logger.error('orchestrator', '_llmPropose 调用失败', e.message);
    proposeResult = { success: false, data: `抱歉，整合建议时出错了：${e.message}` };
  }

  const proposal = proposeResult.success ? proposeResult.data : '抱歉，整合建议时出错了，请重试。';

  // 存入 _pendingModification（供 confirmed_modify_plan 使用）
  agent.session.current._pendingModification = {
    adjustment: adjustmentText,
    toolData,
    proposal,
    message,  // 用户原始消息
    timestamp: Date.now(),
  };

  // 记录本轮（addRound 但不 setDraft）
  agent.session.addRound(message, proposal, {}, { state, action: 'modify_plan' });

  Logger.info('orchestrator', 'modify_plan 建议：展示给用户确认，等待 confirmed_modify_plan');
  return {
    type: 'reply',
    reply: proposal,
    action: 'modify_plan',
    state,
  };
}

/**
 * confirmed_modify_plan 第二阶段：用户确认后，真正修改方案
 *
 * 取出 _pendingModification（包含第一次的 toolData + 用户需求），
 * 调用 _executeLlmAdjust 真正修改方案。
 */
async function _handleModifyPlanConfirm(agent, decision, message, state, onProgress) {
  const pending = agent.session.current._pendingModification;

  // 优先使用 pending（modify_plan 第一阶段保存的完整信息）
  if (pending) {
    agent.session.current._pendingModification = null;
    Logger.info('orchestrator', '用户已确认修改（来自 modify_plan），开始执行方案调整');
    return await _executeLlmAdjust(
      agent,
      decision,
      pending.adjustment,
      pending.message || message,
      state,
      onProgress,
      pending.toolData || []
    );
  }

  // 没有 _pendingModification（用户从 discuss 直接确认，或 LLM 跳过了 modify_plan）
  // 此时用 decision 中的 adjustment + 上下文中的讨论内容直接执行修改
  Logger.info('orchestrator', 'confirmed_modify_plan 但没有 _pendingModification，用 decision 中的 adjustment 直接执行');

  // 构造 adjustment：优先用 decision.adjustment，其次用 _lastDiscussion，最后从历史对话提取
  let adjustmentText = decision.adjustment || '';
  if (!adjustmentText) {
    const lastDiscussion = agent.session.current._lastDiscussion;
    if (lastDiscussion) {
      adjustmentText = `# 讨论上下文\n用户提出：${lastDiscussion.userMessage}\n\nAI 给出的建议：\n${lastDiscussion.aiReply}\n\n用户确认：${message}`;
      agent.session.current._lastDiscussion = null;
    } else {
      // 兜底：从最近 3 轮对话中提取修改相关上下文（防止 LLM 漏输出 adjustment）
      const rounds = agent.session.current?.rounds || [];
      const recentRounds = rounds.slice(-3);
      if (recentRounds.length >= 2) {
        const contextParts = recentRounds.map(r => {
          const userMsg = r.user || '';
          const aiMsg = r.ai || '';
          return `用户：${userMsg}\n\nAI：${aiMsg}`;
        });
        adjustmentText = `# 最近对话上下文（供参考）\n${contextParts.join('\n\n---\n\n')}\n\n# 用户确认\n${message}`;
        Logger.info('orchestrator', 'confirmed_modify_plan 无 adjustment 无 _lastDiscussion，从历史对话提取上下文', {
          roundsUsed: recentRounds.length,
          adjustmentLength: adjustmentText.length,
        });
      } else {
        adjustmentText = message;
      }
    }
  }

  return await _executeLlmAdjust(
    agent,
    decision,
    adjustmentText,
    message,
    state,
    onProgress,
    []
  );
}

/**
 * 生成方案（复用原 _phaseExplorer 的纯函数链路）
 *
 * 流程：LLM 整体规划 → 真实数据验证 → LLM 整合 → 需求验证
 * 降级：整体规划失败 → v3 流程（查数据+编排）；整合失败 → 纯 LLM 生成
 *
 * @param {object} agent - Agent 实例
 * @param {object} decision - LLM 决策（含 decisions 最终需求）
 * @param {string} message - 用户消息
 * @param {string} state - 派生状态（调用时为 ready_to_generate）
 * @param {function} onProgress - 进度回调
 * @returns {object} { type: 'draft', reply, draft, action, source, state }
 */
async function _generatePlan(agent, decision, message, state, onProgress) {
  const startTime = Date.now();
  const stages = [
    { name: '分析行程路线', percent: 5, dots: [true, false, false, false, false] },
    { name: 'AI 规划整体框架', percent: 30, dots: [true, true, false, false, false] },
    { name: '查询真实数据', percent: 55, dots: [true, true, true, false, false] },
    { name: 'AI 整合验证方案', percent: 85, dots: [true, true, true, true, false] },
    { name: '完成', percent: 100, dots: [true, true, true, true, true] },
  ];
  
  function _updateProgress(stageIdx, detail = '') {
    const stage = stages[stageIdx];
    const elapsed = Date.now() - startTime;

    // 时间估算：基于已耗时间 + 当前 percent 推算总时间
    let timeRemaining = '--';
    if (stageIdx > 0 && stage.percent > 0) {
      const estimatedTotal = elapsed / stage.percent * 100;
      const estimatedRemaining = estimatedTotal - elapsed;
      if (estimatedRemaining > 3000) {
        timeRemaining = estimatedRemaining < 60000
          ? `${Math.round(estimatedRemaining / 1000)}秒`
          : `${Math.round(estimatedRemaining / 60000)}分钟`;
      }
    }

    if (onProgress) {
      onProgress({
        stage: stage.name + (detail ? ` - ${detail}` : ''),
        percent: stage.percent,
        timeRemaining,
        dots: stage.dots,
      });
    }
  }

  const decisions = { ...agent.session.decisions, ...(decision.decisions || {}) };

  _updateProgress(0, '分析城市与天数');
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

  _updateProgress(1, '正在构思整体框架...');
  let plan;
  try {
    plan = await _llmGenerateOverallPlan(decisions, segments);
    Logger.info('orchestrator', '整体规划生成完成', {
      attractions: plan.attractionsByCity?.length || 0,
      interCity: plan.transportFramework?.interCity?.length || 0,
      accommodations: plan.accommodationStrategy?.length || 0,
    });
  } catch (e) {
    Logger.error('orchestrator', '整体规划失败，降级到 v3 流程', e.message);
    _updateProgress(2, '降级：查询真实数据...');
    const realData = await _fetchRealDataForPlan(segments, decisions, onProgress);
    let finalDraft;
    let source = 'llm_with_real_data';
    let failed = false;
    try {
      _updateProgress(3, '降级：AI 编排方案...');
      finalDraft = await _llmComposeFullPlan(decisions, segments, realData, onProgress);
    } catch (e2) {
      try {
        _updateProgress(3, '降级：基础模式生成...');
        finalDraft = await _llmGenerateOnly(decisions, realData);
        source = 'llm_only';
        failed = true;
      } catch (e3) {
        Logger.error('orchestrator', '所有方案生成路径都失败', e3.message);
        agent.session.addRound(message, '方案生成失败', decision.decisions || {}, { state, action: 'generate_plan', source: 'failed' });
        return {
          type: 'error',
          reply: '⚠️ 方案生成失败了，可能是网络较慢或请求超时。可以点击重试，或把需求拆简单一点再试。',
          action: 'error',
          state,
        };
      }
    }
    _updateProgress(4);
    agent.session.setDraft(finalDraft);
    agent.session.addRound(message, decision.reply || '方案生成好了！', decision.decisions || {}, { state, action: 'generate_plan', source });

    return {
      type: 'draft',
      reply: failed ? '⚠️ AI 编排遇到问题，已用基础模式生成。' : '✅ 方案生成好了！看看有什么想调整的？',
      draft: finalDraft,
      action: 'generate_plan',
      source,
      state: 'plan_ready',
    };
  }

  _updateProgress(2, `查询 ${segments.length} 个城市的数据...`);
  const verifiedData = await _verifyPlanWithRealData(plan, decisions, onProgress);

  _updateProgress(3, '整合方案并验证需求...');
  let finalDraft;
  let source = 'llm_with_real_data';
  let llmIntegrateFailed = false;
  try {
    finalDraft = await _llmIntegrateAndValidate(decisions, plan, verifiedData, segments, onProgress);
  } catch (e) {
    Logger.error('orchestrator', 'LLM 整合失败，降级到纯 LLM 生成', e.message);
    _updateProgress(3, '降级：纯 AI 生成方案...');
    const adaptedRealData = {
      transport: verifiedData?.transportVerified || [],
      hotel: verifiedData?.accommodationsVerified || [],
      poi: verifiedData?.attractionsVerified || [],
      errors: verifiedData?.errors || [],
    };
    finalDraft = await _llmGenerateOnly(decisions, adaptedRealData);
    source = 'llm_only';
    llmIntegrateFailed = true;
  }

  _updateProgress(4);
  agent.session.setDraft(finalDraft);

  const hasRealData = (verifiedData?.transportVerified?.length || 0) > 0 ||
                      (verifiedData?.attractionsVerified?.length || 0) > 0 ||
                      (verifiedData?.accommodationsVerified?.length || 0) > 0;
  if (!hasRealData) source = 'llm_only';

  let replyText;
  if (llmIntegrateFailed) {
    replyText = '⚠️ AI 整合过程遇到问题，已用基础模式生成方案。看看有什么想调整的？';
  } else if (source === 'llm_with_real_data') {
    replyText = '✅ 方案生成好了！AI 先规划整体框架，再用飞猪/高德真实数据验证每个细节，最后整合并校验符合你的需求与预算。\n\n看看有什么想调整的？比如换酒店、加景点、改时间都可以跟我说。';
  } else {
    replyText = '⚠️ 真实数据查询全部失败，方案基于 AI 整体规划生成，价格/班次等可能为 AI 估算。\n\n看看有什么想调整的？';
  }

  agent.session.addRound(message, replyText, decision.decisions || {}, { state, action: 'generate_plan', source });
  agent.session.current._reviewResult = null;

  return {
    type: 'draft',
    reply: replyText,
    draft: finalDraft,
    action: 'generate_plan',
    source,
    state: 'plan_ready',
  };
}

/**
 * 执行 LLM 调整（复用 agent._llmAdjust，支持 toolData 真实数据注入）
 *
 * 设计说明：
 *   - think() 和 _llmAdjust 是两次独立的 LLM 调用
 *   - think() 的 reply 是给用户看的自然语言回复（含分析、选项、建议）
 *   - _llmAdjust 只接收 adjustment（明确的修改指令），不看 think() 的 reply
 *   - 避免把 think() 的自然语言回复注入 adjustment，否则 _llmAdjust 会误以为
 *     自己已经完成了调整，只输出简短确认而不输出完整方案
 *
 * @param {object} agent - Agent 实例
 * @param {object} decision - LLM 决策（含 reply/adjustment）
 * @param {string} adjustment - 修改意见文本（明确的修改指令）
 * @param {string} message - 用户原始消息
 * @param {string} state - 派生状态
 * @param {function} onProgress - 进度回调
 * @param {Array} toolData - 工具查询的真实数据数组
 * @returns {object} { type, reply, draft?, action, state }
 */
async function _executeLlmAdjust(agent, decision, adjustment, message, state, onProgress, toolData) {
  const startTime = Date.now();
  const stages = [
    { name: '分析修改需求', percent: 10, dots: [true, false, false, false] },
    { name: 'AI 整合方案', percent: 70, dots: [true, true, true, false] },
    { name: '完成', percent: 100, dots: [true, true, true, true] },
  ];
  
  function _updateProgress(stageIdx, detail = '') {
    const stage = stages[stageIdx];
    const elapsed = Date.now() - startTime;

    // 时间估算：基于已耗时间 + 当前 percent 推算总时间
    let timeRemaining = '--';
    if (stageIdx > 0 && stage.percent > 0) {
      const estimatedTotal = elapsed / stage.percent * 100;
      const estimatedRemaining = estimatedTotal - elapsed;
      if (estimatedRemaining > 3000) {
        timeRemaining = estimatedRemaining < 60000
          ? `${Math.round(estimatedRemaining / 1000)}秒`
          : `${Math.round(estimatedRemaining / 60000)}分钟`;
      }
    }

    if (onProgress) {
      onProgress({
        stage: stage.name + (detail ? ` - ${detail}` : ''),
        percent: stage.percent,
        timeRemaining,
        dots: stage.dots,
      });
    }
  }

  _updateProgress(0, adjustment.substring(0, 30) + (adjustment.length > 30 ? '...' : ''));

  const action = decision.action || 'modify_plan';

  const enrichedDecision = {
    query_params: { adjustment: adjustment || message },
    toolData,
  };

  try {
    _updateProgress(1);
    const result = await agent._llmAdjust(enrichedDecision);
    if (result.success) {
      _updateProgress(2);
      agent.session.addRound(message, decision.reply || '方案已调整～', {}, { state, action });
      agent.session.current._reviewResult = null;  // 方案已修改，清除审核标记
      agent.session.current._lastDiscussion = null;  // 方案已修改，清除讨论标记（避免干扰后续 LLM 判断）
      return {
        type: 'draft',
        reply: decision.reply || '✅ 方案已调整～看看调整后的内容，还有什么想改的随时告诉我。',
        draft: agent.session.draft,
        action,
        state: 'plan_ready',
      };
    }
  } catch (e) {
    Logger.error('orchestrator', `[state=${state}] LLM 调整失败`, e.message);
    // 超时/失败时返回明确错误提示，不用 decision.reply（可能是简短回复，用户看不出问题）
    const isTimeout = e.message.includes('超时') || e.message.includes('timeout') || e.message.includes('AbortError');
    return {
      type: 'reply',
      reply: isTimeout
        ? `⏱️ 方案调整超时了。你可以重试，或把需求拆小一点分多次调整。`
        : `⚠️ 方案调整失败：${e.message}。可以重试，或换个方式描述需求。`,
      action: 'error',
      state,
    };
  }

  // result.success === false（理论上 _llmAdjust 只会 throw 或返回 success）
  return {
    type: 'reply',
    reply: '调整遇到了点问题，要不换个方式试试？',
    action: 'error',
    state,
  };
}

/**
 * 流程类 action 处理（confirm / reject / new_trip）
 */
async function _handleFlowAction(agent, decision, message, state, onProgress) {
  const { action, reply } = decision;

  // 确认方案
  if (action === 'confirm') {
    // 已有审核结果 → 直接确认归档
    if (agent.session.current._reviewResult) {
      return await _confirmPlan(agent);
    }
    // 否则先进行方案审核
    if (agent.session.draft) {
      if (onProgress) onProgress('正在审核方案，请稍等...');
      const reviewResult = await _reviewPlan(agent);
      agent.session.current._reviewResult = reviewResult;
      return {
        type: 'review_result',
        reply: reviewResult.reply,
        review: reviewResult,
        draft: agent.session.draft,
        action: 'review',
        state,
      };
    }
    return {
      type: 'reply',
      reply: '当前还没有方案，先告诉我你的需求吧～',
      action: 'collect_info',
      state,
    };
  }

  // 否决/重新生成
  if (action === 'reject') {
    return await _rejectPlan(agent, message);
  }

  // 新开旅程
  if (action === 'new_trip') {
    agent.session.newSession();
    Logger.info('orchestrator', '用户新开旅程');
    return {
      type: 'reply',
      reply: reply || '🆕 好的，已经为你开启新旅程！\n\n告诉我您想去哪玩吧～',
      action: 'new_trip',
      state: 'gathering_info',
    };
  }
}

// ============================================================
// 极简兜底（LLM 完全不可用时）
// ============================================================

/**
 * 规则兜底决策（LLM 不可用或 [DECISION] 解析失败时）
 *
 * 设计原则：所有意图识别交给 LLM，代码不做正则匹配。
 * 触发场景：
 *   1. LLM 完全不可用（API 异常）→ 返回友好提示，引导用户重试
 *   2. [DECISION] 块解析失败但 LLM 返回了 reply → reply 会被上层保留，此处只补 action
 * 默认走 discuss（只回复不修改方案），让 LLM 下一轮重新决策，避免正则误触发。
 */
function _fallbackDecision(message, draft) {
  return {
    reply: '抱歉，我刚才没处理明白，能再说一遍吗？',
    action: 'discuss',
  };
}

/**
 * 错误处理（状态感知）
 */
function _handleError(e, state) {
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
  return { type: 'error', reply, action: errorType, state };
}

// ============================================================
// _executeIntentTool（扩展支持所有 7 个工具）
// ============================================================

/**
 * 执行工具调用（支持所有数据源工具）
 *
 * 工具名兼容：flyai_search_train / search_train / searchTrain 均可
 *
 * @param {string} toolName - 工具名
 * @param {object} params - 工具参数
 * @returns {object} { success, data, error? }
 */
async function _executeIntentTool(toolName, params) {
  // 归一化工具名：去掉 flyai_ 前缀，统一为 snake_case
  const normalized = String(toolName || '')
    .replace(/^flyai_/, '')
    .replace(/([A-Z])/g, '_$1')
    .toLowerCase()
    .replace(/^_/, '');

  switch (normalized) {
    case 'search_train': {
      const res = await flyaiTools.searchTrain(params.from || params.origin, params.to || params.destination, params.date || params.depDate || '');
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
            座位: t.seatType || '',
          })),
        },
      };
    }

    case 'search_flight': {
      const res = await flyaiTools.searchFlight(params.from || params.origin, params.to || params.destination, params.date || params.depDate || '');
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
            舱位: f.seatType || '',
          })),
        },
      };
    }

    case 'search_poi': {
      const city = params.city || params.cityName;
      const res = await flyaiTools.searchPOI(city, { keyword: params.keyword || '' });
      if (!res.success) return { success: false, error: res.error };
      const pois = res.data.pois?.slice(0, 5) || [];
      return {
        success: true,
        data: {
          pois: pois.map(p => ({
            名称: p.name || '未知',
            门票: p.ticketPriceText || '免费',
            地址: p.address || '',
            简介: p.description || '',
          })),
        },
      };
    }

    case 'search_hotel': {
      const dest = params.destName || params.city;
      const res = await flyaiTools.searchHotel(dest, params.checkInDate || '', params.checkOutDate || '', params);
      if (!res.success) return { success: false, error: res.error };
      return { success: true, data: res.data };
    }

    case 'keyword_search': {
      const res = await flyaiTools.keywordSearch(params.query || params.keyword || '');
      if (!res.success) return { success: false, error: res.error };
      return { success: true, data: res.data };
    }

    case 'ai_search': {
      const res = await flyaiTools.aiSearch(params.query || '');
      if (!res.success) return { success: false, error: res.error };
      return { success: true, data: res.data };
    }

    case 'amap_route':
    case 'route_driving':
    case 'direction_driving': {
      const res = await legacyTools.directionDriving(params.origin || params.from, params.destination || params.to);
      if (!res || !res.success) return { success: false, error: res?.error || '路线查询失败' };
      return { success: true, data: res.data };
    }

    default:
      return { success: false, error: `未知工具: ${toolName}` };
  }
}

// ============================================================
// 纯函数：方案生成链路（保留自原 _phaseExplorer，可直接复用）
// ============================================================

/**
 * 基于 decisions.cities 生成单城市段
 *
 * 每个城市 = 1 段（便于用户深度定制风格，如丽江小资、香格里拉户外）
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
 * LLM 生成整体规划（交通框架/景点选择/行程顺序/住宿策略/预算分配）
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

  // 注意：MiniMax-M3 不支持 response_format，移除该参数
  const result = await _callWithRetry([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ], { maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.4, timeoutMs: 540000 });

  const parsed = _extractJson(result);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`整体规划 JSON 解析失败: ${result?.substring?.(0, 200)}`);
  }
  // 校验 JSON 关键结构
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
 * 用真实数据验证规划细节
 *
 * 根据 LLM 规划中的具体细节点做精准查询：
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

  // ===== 1. 大交通：去程 =====
  const outbound = tf.outbound;
  if (outbound && outbound.from && outbound.to) {
    if (onProgress) onProgress(`查询去程交通: ${outbound.from} → ${outbound.to}...`);
    try {
      let data = null;
      if (outbound.mode === 'high_speed_rail') {
        const r = await flyaiTools.searchTrain(outbound.from, outbound.to, '');
        if (r.success) data = r.data;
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
 * LLM 整合规划+真实数据，并验证符合用户需求/预算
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

  // 对 verifiedData 字段做容错，避免 undefined 时 JSON.stringify 抛错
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

  // timeoutMs=540s（9分钟）：prompt 复杂 + 输出长 + MiniMax-M3 推理模型思考时间长
  //   proxy-server 超时 600s 留 60s 余量
  return await _callAPI([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ], { maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.3, timeoutMs: 540000 });
}

/**
 * 查询真实数据（交通+酒店+景点）用于补充 LLM 编排（v3 降级链路）
 *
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
 * LLM 基于真实数据编排完整旅行方案（v3 降级链路）
 *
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
  ], { maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.3, timeoutMs: 540000 });
}

/**
 * 极端兜底：纯 LLM 生成（可携带已查到的真实数据）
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
  ], { maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.5, timeoutMs: 540000 });
}

// ============================================================
// 方案审核 + 确认/否决流程
// ============================================================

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
    ], { maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.3, timeoutMs: 540000 });

    // 清理 think 标签（MiniMax-M3 推理模型可能输出 <think>...</think>）
    const cleanedText = resultText.replace(/<think>[\s\S]*?<\/think>/g, '').trim();

    // 解析 JSON（用 _extractJson 鲁棒提取，处理 markdown 代码块等场景）
    let review;
    try {
      review = _extractJson(cleanedText);
    } catch (parseErr) {
      // _extractJson 失败时，尝试正则匹配
      const jsonMatch = cleanedText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        review = JSON.parse(jsonMatch[0]);
      } else {
        throw new Error('JSON 解析失败：' + parseErr.message);
      }
    }

    const reply = _buildReviewReply(review);

    Logger.info('orchestrator', '方案审核完成', {
      overallScore: review.overallScore,
      issues: review.issues?.length || 0,
      suggestions: review.suggestions?.length || 0,
    });

    return { success: true, ...review, reply };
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

  const score = review.overallScore || 0;
  let emoji = '✅';
  let levelText = '良好';
  if (score >= 90) { emoji = '🌟'; levelText = '优秀'; }
  else if (score >= 80) { emoji = '✅'; levelText = '良好'; }
  else if (score >= 60) { emoji = '⚠️'; levelText = '一般'; }
  else { emoji = '❌'; levelText = '需要改进'; }

  lines.push(`${emoji} **方案审核完成**  整体评分：**${score}分**（${levelText}）\n`);

  lines.push('| 维度 | 评分 |');
  lines.push('|------|:----:|');
  lines.push(`| 🗺️ 行程合理性 | ${review.itineraryScore || '-'}分 |`);
  lines.push(`| 💰 预算匹配度 | ${review.budgetScore || '-'}分 |`);
  lines.push(`| 🎯 需求满足度 | ${review.needsScore || '-'}分 |`);
  lines.push('');

  if (review.summary) {
    lines.push(`📝 **小结**：${review.summary}\n`);
  }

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

  const suggestions = review.suggestions || [];
  if (suggestions.length > 0) {
    lines.push('💡 **改进建议**（按重要性排序）：\n');
    suggestions.forEach((s, i) => {
      lines.push(`${i + 1}. ${s}`);
    });
    lines.push('');
  }

  if (issues.length === 0 && suggestions.length === 0) {
    lines.push('🎉 方案整体很棒，没有发现明显问题！\n');
  }

  lines.push('---');
  lines.push('**确认预订这个方案吗？** 你可以：');
  lines.push('- 回复「确认」或「没问题」→ 最终确认并保存方案');
  lines.push('- 回复具体修改意见 → 我来帮你调整');

  return lines.join('\n');
}

/**
 * 确认方案：压缩 session → 更新画像 → 归档 → 写入记忆
 *
 * 设置 confirmed = true（派生状态变为 confirmed）
 */
async function _confirmPlan(agent) {
  Logger.info('orchestrator', '用户确认方案');

  const destination = agent.session.decisions.destination;
  const draft = agent.session.draft;

  // 捕获压缩前的会话数据（用于记忆提取，压缩后可能丢失细节）
  const sessionMdForMemory = agent.session.toMarkdown();

  // 压缩 session
  if (agent.session.roundCount > 5) {
    await agent.session.compress((prompt) => agent.chat(prompt, { maxTokens: 16000 }));
  }

  // 更新画像
  await agent.profile.updateFromSession(agent.session, (prompt) =>
    agent.chat(prompt, { maxTokens: 16000 })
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

  // 标记为已确认（派生状态变为 confirmed）
  agent.session.current.confirmed = true;
  agent.session._save();

  return {
    type: 'confirmed',
    reply: '方案已确认并归档！你可以通过方案中的链接去预订。下次再来找我，我会记住你的偏好。',
    draft: agent.session.draft,
    action: 'confirmed',
    state: 'confirmed',
    tripId: trip.id,
  };
}

/**
 * 否决/重新生成：压缩 session → 清除草稿 → 返回需求摘要
 *
 * 清除 currentDraft（派生状态回到 gathering_info 或 ready_to_generate）
 */
async function _rejectPlan(agent, message) {
  Logger.info('orchestrator', '用户否决方案，重新整理需求');

  // 压缩 session（保留摘要供参考）
  const compressed = await agent.session.compress((prompt) =>
    agent.chat(prompt, { maxTokens: 16000 })
  );

  // 清除草稿和审核标记（派生状态回到需求收集阶段）
  agent.session.setDraft('');
  agent.session.current._reviewResult = null;

  // 整理关键信息摘要
  const decisions = agent.session.decisions;
  const summary = _buildDecisionSummary(decisions, compressed);

  // 派生状态：reject 后 currentDraft 已清空，状态取决于 keyDecisions 是否齐全
  const newState = _deriveState(agent.session);

  return {
    type: 'reply',
    reply: `好的，让我整理一下目前的信息，你看看哪些需要调整：\n\n${summary}\n\n直接告诉我改哪些，我重新给你生成方案。`,
    action: 'reconfigure',
    state: newState,
    compressed,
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
    ], { maxTokens: 500, temperature: 0.5, timeoutMs: 30000 });
    const title = String(result).trim().split('\n')[0].slice(0, 30);
    return title || null;
  } catch (e) {
    Logger.warn('orchestrator', '标题生成失败:', e.message);
    return null;
  }
}

// ============================================================
// 辅助函数
// ============================================================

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
 * 检查缺失的必填项（cities 也作为必填项）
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
  ], { maxTokens: 8000, temperature: 0.1, timeoutMs: 60000 });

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
