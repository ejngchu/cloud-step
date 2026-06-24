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
import { _callAPI, _extractJson } from './llm-client.js';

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
    this._agentsMd = null;
    this._soulMd = null;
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
    this._agentsMd = _agentsMd;
    this._soulMd = _soulMd;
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
   */
  async _buildSystemPrompt() {
    const rolePrompt = await this._loadRolePrompt(this.role);
    const userProfile = this.profile.load();
    const sessionMd = this.session.toMarkdown();

    // 注入记忆：仅用户偏好
    const prefMemory = this.memory.getPreferencesMarkdown();

    return `# 系统指令

${this._soulMd || ''}

${this._agentsMd || ''}

# 当前用户画像
${userProfile}
${prefMemory ? '\n' + prefMemory + '\n' : ''}
# 当前会话上下文
${sessionMd}

# 当前角色指令
${rolePrompt}
`;
  }

  /**
   * LLM 决策（核心方法）
   * @param {string} userMessage - 用户输入
   * @param {object} options - { temperature, maxTokens }
   * @returns {object} LLM 返回的 JSON 对象
   */
  async think(userMessage, options = {}) {
    const systemPrompt = await this._buildSystemPrompt();

    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ];

    const config = {
      maxTokens: options.maxTokens || 2000,
      temperature: options.temperature || 0.4,
      response_format: { type: 'json_object' },
      timeoutMs: options.timeoutMs || 60000,
    };

    const startTime = Date.now();
    this.logger.info('agent', `think 调用 [${this.role}]`, { message: userMessage.substring(0, 100) });

    try {
      const rawText = await _callAPI(messages, config);
      const duration = Date.now() - startTime;
      this.logger.info('agent', `think 完成 [${this.role}] ${duration}ms`);

      // 解析 JSON
      try {
        const parsed = _extractJson(rawText);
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
   */
  _extractFallbackReply(rawText) {
    if (!rawText) {
      return { reply: '抱歉，我没听清，能再说一遍吗？', _raw: rawText };
    }

    const text = typeof rawText === 'string' ? rawText : String(rawText);

    // 尝试提取 reply 字段的值（用正则匹配 "reply": "..." 格式）
    const replyMatch = text.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (replyMatch) {
      try {
        const reply = JSON.parse('"' + replyMatch[1] + '"');
        return { reply, _raw: rawText };
      } catch (e) {
        return { reply: replyMatch[1].replace(/\\n/g, '\n'), _raw: rawText };
      }
    }

    // 尝试提取第一行非空文本作为回复
    const firstLine = text.split('\n').find(l => l.trim() && !l.trim().startsWith('{') && !l.trim().startsWith('```'));
    if (firstLine) {
      return { reply: firstLine.trim().replace(/^["']|["']$/g, ''), _raw: rawText };
    }

    return { reply: text, _raw: rawText };
  }

  /**
   * 自由问答（不要求 JSON 格式）
   * @param {string} userMessage - 用户输入
   * @param {object} options - { temperature, maxTokens }
   * @returns {string} LLM 返回的文本
   */
  async chat(userMessage, options = {}) {
    const systemPrompt = await this._buildSystemPrompt();

    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ];

    const config = {
      maxTokens: options.maxTokens || 2000,
      temperature: options.temperature || 0.7,
      timeoutMs: options.timeoutMs || 60000,
    };

    const startTime = Date.now();
    this.logger.info('agent', `chat 调用 [${this.role}]`);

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
    const { _callAPI } = await import('./llm-client.js');
    const result = await _callAPI([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ], { maxTokens: 8000, temperature: 0.5, timeoutMs: 90000 });

    // 直接更新 session 中的方案
    this.session.setDraft(result);
    return { success: true, data: result, source: 'llm_internal', confidence: 'medium' };
  }
}

export default Agent;
