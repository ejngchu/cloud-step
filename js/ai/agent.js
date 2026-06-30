/**
 * Agent - 轻量化 Agent 基类
 *
 * 设计理念：1 个 Agent + 3 个 Role（intent / explorer / orchestrator）
 * 共享状态：AGENTS.md / SOUL.md / USER.md / Session / Memory
 *
 * 参考：
 * - LangGraph（角色切换 + 状态管理）
 * - OpenClaw（Agent 身份 + 工具调用）
 */

import { ProfileStore } from './stores/profile-store.js';
import { SessionStore } from './stores/session-store.js';
import { Memory } from './stores/memory-store.js';
import { Logger } from './logger.js';
import { _callAPI, _callWithRetry, _extractJson, MAX_OUTPUT_TOKENS } from './llm-client.js';

// 系统 prompt 缓存
let _agentsMd = null;
let _soulMd = null;

async function _loadMarkdown(url) {
  try {
    const resp = await fetch(url);
    if (!resp.ok) return '';
    return await resp.text();
  } catch (e) {
    Logger.warn('agent', `加载 ${url} 失败:`, e.message);
    return '';
  }
}

export class Agent {
  constructor() {
    this.role = 'intent';
    this.profile = new ProfileStore();
    this.session = new SessionStore();
    this.memory = new Memory();
    this.logger = Logger;

    // 系统 prompt（懒加载）
    this._rolePrompts = {}; // role → markdown prompt 缓存
  }

  /**
   * 初始化：加载 AGENTS.md / SOUL.md
   */
  async init() {
    if (_agentsMd === null) {
      _agentsMd = await _loadMarkdown('/AGENTS.md');
    }
    if (_soulMd === null) {
      _soulMd = await _loadMarkdown('/SOUL.md');
    }
    this.logger.info('agent', `初始化完成，当前角色: ${this.role}`);
  }

  /**
   * 切换角色
   */
  setRole(role) {
    if (!['intent', 'explorer', 'orchestrator'].includes(role)) {
      this.logger.error('agent', `未知角色: ${role}`);
      return;
    }
    this.role = role;
    this.session.setRole(role);
    this.logger.info('agent', `切换角色: ${role}`);
  }

  /**
   * 加载角色 prompt
   */
  async _loadRolePrompt(role) {
    if (this._rolePrompts[role]) return this._rolePrompts[role];
    const md = await _loadMarkdown(`/js/ai/prompts/role-${role}.md`);
    this._rolePrompts[role] = md;
    return md;
  }

  /**
   * 构造完整 system prompt
   *
   * 设计原则（v2 架构）：
   *   - system prompt 只放"长期记忆"：角色定义、用户画像、用户偏好、已确认的 keyDecisions 摘要
   *   - 不再塞入完整 sessionMd（避免与 history messages 重复，浪费 token 也容易让 LLM 困惑）
   *   - 多轮对话流通过 _buildHistoryMessages() 注入到 messages 数组
   */
  async _buildSystemPrompt() {
    const rolePrompt = await this._loadRolePrompt(this.role);
    const userProfile = this.profile.load();

    // 注入记忆：仅用户偏好
    const prefMemory = this.memory.getPreferencesMarkdown();

    // keyDecisions 摘要（替代完整 sessionMd，减少 system prompt token 消耗）
    const keyDecisions = this.session.decisions || {};
    const decisionsSummary = Object.keys(keyDecisions).length > 0
      ? JSON.stringify(keyDecisions, null, 2)
      : '（暂无）';

    return `# 系统指令

${_soulMd || ''}

${_agentsMd || ''}

# 当前用户画像
${userProfile}
${prefMemory ? '\n' + prefMemory + '\n' : ''}
# 已确认的需求信息（keyDecisions 摘要，详细对话见 messages 历史）
${decisionsSummary}

# 当前角色指令
${rolePrompt}
`;
  }

  /**
   * 构造历史对话 messages
   *
   * 把 session.rounds 转为标准的 [{role:'user'},{role:'assistant'},...] 格式
   * 让 LLM 看到完整的对话流，避免"重复询问已提供信息"的问题
   *
   * 注意：1M tokens 上下文窗口足够，无需截断
   *
   * @returns {Array<{role:string,content:string}>}
   */
  _buildHistoryMessages() {
    const rounds = this.session.current?.rounds || [];
    const messages = [];
    for (const r of rounds) {
      // 用户消息
      if (r.user) {
        messages.push({ role: 'user', content: r.user });
      }
      // AI 回复：LLM 的回复是 JSON 对象，这里取 reply 字段作为对话内容
      // 如果回复本身就是字符串，直接使用
      if (r.ai) {
        let aiContent = r.ai;
        // 如果 ai 是 JSON 字符串，尝试提取 reply 字段
        if (typeof aiContent === 'string' && aiContent.trim().startsWith('{')) {
          try {
            const parsed = JSON.parse(aiContent);
            if (parsed.reply && typeof parsed.reply === 'string') {
              aiContent = parsed.reply;
            }
          } catch {
            // 解析失败，保留原始字符串
          }
        }
        messages.push({ role: 'assistant', content: aiContent });
      }
    }
    return messages;
  }

  /**
   * LLM 决策（核心方法）
   *
   * v2 架构：
   *   - messages = [system, ...history, user]  ← 注入完整历史对话
   *   - temperature 默认 0.6（intent 需要一定灵活性，避免过度确定）
   *
   * @param {string} userMessage - 用户输入
   * @param {object} options - { temperature, maxTokens }
   * @returns {object} LLM 返回的 JSON 对象
   */
  async think(userMessage, options = {}) {
    const systemPrompt = await this._buildSystemPrompt();

    // 构造标准对话流：system → 历史对话 → 当前用户消息
    const messages = [
      { role: 'system', content: systemPrompt },
      ...this._buildHistoryMessages(),
      { role: 'user', content: userMessage },
    ];

    const config = {
      maxTokens: options.maxTokens || 2000,
      temperature: options.temperature || 0.6,
      response_format: { type: 'json_object' },
      timeoutMs: options.timeoutMs || 60000,
    };

    const startTime = Date.now();
    this.logger.info('agent', `think 调用 [${this.role}]`, {
      message: userMessage.substring(0, 100),
      historyRounds: this.session.current?.rounds?.length || 0,
      temperature: config.temperature,
    });

    try {
      const rawText = await _callWithRetry(messages, config);
      const duration = Date.now() - startTime;
      this.logger.info('agent', `think 完成 [${this.role}] ${duration}ms`);

      // 解析 JSON
      try {
        const parsed = _extractJson(rawText);
        // ===== 调试日志 =====
        this.logger.info('agent', `_extractJson 结果: ${JSON.stringify(parsed).substring(0, 300)}`);
        // ====================
        if (parsed && typeof parsed === 'object') {
          return parsed;
        }
      } catch (parseErr) {
        this.logger.warn('agent', `JSON 解析失败，尝试兜底提取: ${parseErr.message}`);
      }

      // JSON 解析失败的兜底：尝试从文本中提取 reply
      const fallback = this._extractFallbackReply(rawText);
      this.logger.warn('agent', 'JSON 解析失败，使用兜底回复', { reply: fallback.reply?.substring?.(0, 100) });
      return fallback;
    } catch (e) {
      const duration = Date.now() - startTime;
      this.logger.error('agent', `think 失败 [${this.role}] ${duration}ms`, e.message);
      throw e;
    }
  }

  /**
   * JSON 解析失败时的兜底回复提取
   * 尝试从原始文本中提取有用的回复内容
   *
   * 策略（按优先级）：
   * 1. 提取 "reply": "..." 字段
   * 2. 从自然语言文本中提取有意义的回复段落（跳过纯推理/分析内容）
   * 3. 提取第一行非空文本
   */
  _extractFallbackReply(rawText) {
    if (!rawText) {
      return { reply: '抱歉，我没听清，能再说一遍吗？', _raw: rawText };
    }

    const text = typeof rawText === 'string' ? rawText : String(rawText);

    // 1. 尝试提取 reply 字段的值
    const replyMatch = text.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (replyMatch) {
      try {
        const reply = JSON.parse('"' + replyMatch[1] + '"');
        return { reply, _raw: rawText };
      } catch (e) {
        return { reply: replyMatch[1].replace(/\\n/g, '\n'), _raw: rawText };
      }
    }

    // 2. 从自然语言文本中提取有意义的回复段落
    //    跳过纯推理标记（如"让我想想"、"分析："等前缀行），提取真正的回复内容
    const lines = text.split('\n');
    const meaningfulLines = [];
    let foundReply = false;
    const skipPatterns = [
      /^(让我想想|我来分析|分析一下|好的，让我|首先|其次|最后|第一|第二|第三|第[一二三四五六七八九十]步)/,
      /^(思考|推理|分析|判断|决策|原因|思路)[:：]/,
      /^[-•*]\s*(思考|分析|判断|原因|思路)/,
    ];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) {
        if (foundReply && meaningfulLines.length > 0) meaningfulLines.push('');
        continue;
      }
      // 跳过代码块标记
      if (line.startsWith('```')) continue;
      // 跳过纯推理行
      if (!foundReply && skipPatterns.some(p => p.test(line))) continue;
      // 跳过 JSON 相关行
      if (line.startsWith('{') || line.startsWith('}')) continue;
      // 收集回复内容
      foundReply = true;
      meaningfulLines.push(line);
      // 限制最大长度，避免返回超长内容
      if (meaningfulLines.join('\n').length > 2000) break;
    }

    const replyContent = meaningfulLines.join('\n').trim();
    if (replyContent && replyContent.length > 5) {
      return { reply: replyContent, _raw: rawText };
    }

    // 3. 兜底：提取第一行非空文本
    const firstLine = lines.find(l => l.trim() && !l.trim().startsWith('{') && !l.trim().startsWith('```'));
    if (firstLine) {
      return { reply: firstLine.trim().replace(/^["']|["']$/g, ''), _raw: rawText };
    }

    return { reply: text, _raw: rawText };
  }

  /**
   * 自由问答（不要求 JSON 格式）
   *
   * v2 架构：同样注入历史对话，让 LLM 看到完整对话流
   *
   * @param {string} userMessage - 用户输入
   * @param {object} options - { temperature, maxTokens }
   * @returns {string} LLM 返回的文本
   */
  async chat(userMessage, options = {}) {
    const systemPrompt = await this._buildSystemPrompt();

    // 构造标准对话流：system → 历史对话 → 当前用户消息
    const messages = [
      { role: 'system', content: systemPrompt },
      ...this._buildHistoryMessages(),
      { role: 'user', content: userMessage },
    ];

    const config = {
      maxTokens: options.maxTokens || 2000,
      temperature: options.temperature || 0.7,
      timeoutMs: options.timeoutMs || 60000,
    };

    const startTime = Date.now();
    this.logger.info('agent', `chat 调用 [${this.role}]`, {
      historyRounds: this.session.current?.rounds?.length || 0,
    });

    try {
      const rawText = await _callAPI(messages, config);
      const duration = Date.now() - startTime;
      this.logger.info('agent', `chat 完成 [${this.role}] ${duration}ms`);
      return rawText;
    } catch (e) {
      this.logger.error('agent', `chat 失败 [${this.role}]`, e.message);
      throw e;
    }
  }

  /**
   * 执行工具调用（Orchestrator 角色使用）
   */
  async act(decision, flyaiTools, amapTools) {
    const { data_source, query_params } = decision;

    this.logger.info('agent', `act 调用: ${data_source}`, query_params);

    try {
      switch (data_source) {
        case 'flyai_search_train':
          return await flyaiTools.searchTrain(
            query_params.origin,
            query_params.destination,
            query_params.depDate,
            query_params
          );

        case 'flyai_search_flight':
          return await flyaiTools.searchFlight(
            query_params.origin,
            query_params.destination,
            query_params.depDate,
            query_params
          );

        case 'flyai_search_hotel':
          return await flyaiTools.searchHotel(
            query_params.destName,
            query_params.checkInDate,
            query_params.checkOutDate,
            query_params
          );

        case 'flyai_search_poi':
          return await flyaiTools.searchPOI(
            query_params.cityName,
            query_params
          );

        case 'flyai_keyword_search':
          return await flyaiTools.keywordSearch(query_params.query);

        case 'flyai_ai_search':
          return await flyaiTools.aiSearch(query_params.query);

        case 'amap_route':
          return await amapTools.directionDriving(
            query_params.origin,
            query_params.destination
          );

        case 'llm_internal':
          return await this._llmAdjust(decision);

        default:
          throw new Error(`未知数据源: ${data_source}`);
      }
    } catch (e) {
      this.logger.error('agent', `act 失败: ${data_source}`, e.message);
      return { success: false, error: e.message, source: 'error', confidence: 'none' };
    }
  }

  /**
   * LLM 内部知识调整（重排行程/改时间）
   * 直接调用 LLM API，绕过角色 system prompt（避免输出 JSON 格式）
   */
  async _llmAdjust(decision) {
    const draft = this.session.draft;
    const adjustment = decision.query_params?.adjustment || decision.intent || decision.reasoning || '';

    const systemPrompt = [
      '你是专业的旅行规划师。请根据用户的修改意见，调整已有的行程方案。',
      '',
      '严格要求：',
      '1. 输出完整的调整后方案 Markdown（不是只输出修改部分，是完整方案）',
      '2. 保持原有方案的整体结构和格式',
      '3. 只修改用户要求调整的部分，其他部分原样保留',
      '4. 不要精简或删减原有内容！原有的预算明细、交通信息、酒店推荐、餐饮推荐等详细信息必须保留',
      '5. 如果原方案有表格、列表等格式，保持相同格式',
      '6. 新增内容要与原方案风格一致',
      '7. 直接输出 Markdown，不要输出 JSON、XML 或任何工具调用格式',
      '8. 原有的注意事项/实用贴士必须完整保留，包括具体的预约方式（如微信小程序名称）、购票渠道等细节',
      '9. 餐饮推荐必须包含人均消费价格；景点之间的交通（打车/地铁/公交）必须标注大致费用',
      '10. 如果用户提出了多个修改点（如"1. 换景点 A  2. 把 B 移到其他时间"），必须一次性处理所有修改点，不要遗漏任何一个！',
    ].join('\n');

    const userPrompt = `请根据以下修改意见调整行程方案：

# 当前方案
${draft}

# 修改意见
${adjustment}

请输出调整后的完整方案 Markdown（必须保留原有所有详细信息，只修改用户要求调整的部分）：`;

    // 直接调用 LLM API，不使用角色 system prompt
    const result = await _callAPI([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ], { maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.5, timeoutMs: 280000 });

    // 直接更新 session 中的方案
    this.session.setDraft(result);
    return { success: true, data: result, source: 'llm_internal', confidence: 'medium' };
  }
}

export default Agent;
