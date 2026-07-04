/**
 * Agent - 轻量化 Agent 基类
 *
 * 设计理念（派生状态架构）：1 个 Agent + 1 个统一 Role（planner）
 * 状态由 session 数据派生计算，不存储 phase；LLM 通过 action 决策状态流转
 * 共享状态：AGENTS.md / SOUL.md / USER.md / Session / Memory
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
    this.role = 'planner';  // 统一角色架构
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
   * 切换角色（统一架构：仅 planner）
   * 兼容旧调用：传入其他角色名会被忽略并记录日志
   */
  setRole(role) {
    if (role && role !== 'planner') {
      this.logger.info('agent', `统一角色架构，忽略角色切换请求: ${role} → planner`);
    }
    this.role = 'planner';
    if (typeof this.session.setRole === 'function') {
      this.session.setRole('planner');
    }
  }

  /**
   * 加载角色 prompt（统一加载 role-planner.md）
   */
  async _loadRolePrompt(role) {
    const r = 'planner';  // 强制统一角色
    if (this._rolePrompts[r]) return this._rolePrompts[r];
    const md = await _loadMarkdown(`/js/ai/prompts/role-${r}.md`);
    this._rolePrompts[r] = md;
    return md;
  }

  /**
   * 构造完整 system prompt
   *
   * 设计原则（派生状态架构）：
   *   - system prompt 只放"长期记忆"：统一 planner 角色、用户画像、用户偏好、已确认的 keyDecisions 摘要
   *   - 不再塞入完整 sessionMd（避免与 history messages 重复）
   *   - 多轮对话流通过 _buildHistoryMessages() 注入到 messages 数组
   *   - 派生状态由 dialog-orchestrator 注入到 user message 中（作为软提示）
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
   * 派生状态架构：
   *   - messages = [system, ...history, user]  ← 注入完整历史对话
   *   - 输出格式：自然语言回复 + [DECISION]...[/DECISION] 决策块
   *   - 移除 response_format（MiniMax-M3 不支持 json_object）
   *   - 优先 [DECISION] 标记提取，保留 JSON 兼容路径
   *
   * @param {string} userMessage - 用户输入（含状态提示上下文）
   * @param {object} options - { temperature, maxTokens, timeoutMs }
   * @returns {object} { reply, action?, tool?, params?, adjustment?, decisions?, modifications? }
   */
  async think(userMessage, options = {}) {
    const systemPrompt = await this._buildSystemPrompt();

    // 构造标准对话流：system → 历史对话 → 当前用户消息
    const messages = [
      { role: 'system', content: systemPrompt },
      ...this._buildHistoryMessages(),
      { role: 'user', content: userMessage },
    ];

    // 移除 response_format（MiniMax-M3 不支持），改用 [DECISION] 标记提取
    // maxTokens 必须 >= 16000：LLM 需要输出自然语言回复 + [DECISION] 块
    // 3000 太小会导致 [DECISION] 块被截断，解析失败走兜底
    const config = {
      maxTokens: options.maxTokens || 16000,
      temperature: options.temperature ?? 0.6,
      timeoutMs: options.timeoutMs || 180000,
    };

    const startTime = Date.now();
    this.logger.info('agent', `think 调用 [${this.role}]`, {
      message: userMessage.substring(0, 100),
      historyRounds: this.session.current?.rounds?.length || 0,
      temperature: config.temperature,
    });

    try {
      let rawText = await _callWithRetry(messages, config);
      let duration = Date.now() - startTime;
      this.logger.info('agent', `think 完成 [${this.role}] ${duration}ms`);

      // 1. 优先尝试 [DECISION] 标记提取
      let { reply, decision } = this._extractDecision(rawText);
      if (decision && decision.action) {
        this.logger.info('agent', `[DECISION] 解析成功: action=${decision.action}`, {
          tool: decision.tool || '-',
          hasModifications: !!decision.modifications,
        });
        return { reply, ...decision };
      }

      // 2. [DECISION] 块缺失但 LLM 有回复 → 追加提醒，让 LLM 补充决策（重试一次）
      //    符合"决策交给 LLM"原则：不写正则推断，只给 LLM 一次纠正机会
      if (!decision && reply && reply.trim().length > 0) {
        this.logger.warn('agent', '[DECISION] 块缺失，追加提醒重试一次');
        const retryMessages = [
          ...messages,
          { role: 'assistant', content: rawText },
          { role: 'user', content: '你刚才的回复缺少 [DECISION] 决策块。请根据你刚才的回复内容，补充输出 [DECISION] 块标注你的决策（必须包含 action 字段）。只需输出 [DECISION]...[/DECISION] 块，不要重复回复内容。' },
        ];
        try {
          const retryText = await _callWithRetry(retryMessages, config);
          this.logger.info('agent', `think 重试完成 [${this.role}] ${Date.now() - startTime}ms`);
          const retryResult = this._extractDecision(retryText);
          if (retryResult.decision && retryResult.decision.action) {
            // 重试成功：用第一次的 reply + 重试得到的 decision
            this.logger.info('agent', `[DECISION] 重试解析成功: action=${retryResult.decision.action}`);
            return { reply, ...retryResult.decision };
          }
          // 重试仍无 [DECISION]，用重试结果继续走兼容路径
          this.logger.warn('agent', '[DECISION] 重试仍缺失，走兜底');
        } catch (retryErr) {
          this.logger.warn('agent', '[DECISION] 重试调用失败，走兜底', retryErr.message);
        }
      }

      // 3. 兼容路径：LLM 偶尔输出 JSON 时仍能解析
      try {
        const parsed = _extractJson(rawText);
        if (parsed && typeof parsed === 'object' && (parsed.action || parsed.reply)) {
          this.logger.info('agent', `JSON 兼容解析成功: action=${parsed.action || '(none)'}`);
          return parsed;
        }
      } catch (parseErr) {
        // 忽略，走兜底
      }

      // 4. 兜底：从文本提取 reply（[DECISION] 块缺失或解析失败）
      const fallback = this._extractFallbackReply(rawText);
      if (!fallback.reply && reply) {
        fallback.reply = reply;
      }
      this.logger.warn('agent', '决策解析失败，使用兜底回复', {
        reply: fallback.reply?.substring?.(0, 100),
      });
      return fallback;
    } catch (e) {
      const duration = Date.now() - startTime;
      this.logger.error('agent', `think 失败 [${this.role}] ${duration}ms`, e.message);
      throw e;
    }
  }

  /**
   * 从 LLM 输出中提取 [DECISION]...[/DECISION] 决策块并解析
   *
   * 格式：
   *   <自然语言回复给用户的内容>
   *
   *   [DECISION]
   *   action: <动作类型>
   *   tool: <工具名>（可选）
   *   params: <key=value, key=value>（可选）
   *   adjustment: <修改意见>（可选）
   *   decisions: <JSON 子串>（可选）
   *   modifications:（可选，modify_plan 多修改点时用）
   *   - action | tool | params | description
   *   [/DECISION]
   *
   * @param {string} content - LLM 原始输出
   * @returns {{reply:string, decision:object|null}} reply 为自然语言部分，decision 为解析后的对象（无 [DECISION] 块时为 null）
   */
  _extractDecision(content) {
    if (!content || typeof content !== 'string') {
      return { reply: '', decision: null };
    }

    // 二次保险：剥离 <think>...</think>（llm-client 应已处理，这里防御性二次清理）
    let text = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

    // 提取 [DECISION]...[/DECISION] 块
    const decisionMatch = text.match(/\[DECISION\]([\s\S]*?)\[\/DECISION\]/i);
    if (!decisionMatch) {
      return { reply: text, decision: null };
    }

    const block = decisionMatch[1].trim();
    // reply = 移除决策块后的文本
    const reply = text.replace(/\[DECISION\][\s\S]*?\[\/DECISION\]/i, '').trim();

    const decision = this._parseDecisionBlock(block);
    return { reply, decision };
  }

  /**
   * 解析 [DECISION] 块内的键值对
   *
   * 支持：
   * - 单行键值对：`key: value`
   * - 多行 modifications 块：`modifications:\n- a | b | c | d\n- e | f | g | h`
   */
  _parseDecisionBlock(block) {
    const decision = {};
    const lines = block.split('\n');
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const kvMatch = line.match(/^(\w+):\s*(.*)$/);

      if (kvMatch) {
        const key = kvMatch[1];
        const value = kvMatch[2].trim();

        if (key === 'modifications') {
          // 收集后续以 "-" 开头的行
          const modLines = [];
          i++;
          while (i < lines.length && lines[i].trim().startsWith('-')) {
            modLines.push(lines[i].trim());
            i++;
          }
          decision.modifications = this._parseModifications(modLines.join('\n'));
          continue;  // i 已自增
        }

        this._assignDecisionValue(decision, key, value);
      }
      i++;
    }

    return decision;
  }

  /**
   * 将解析出的键值对赋值到 decision 对象
   */
  _assignDecisionValue(decision, key, value) {
    if (!value) return;
    switch (key) {
      case 'action':
        decision.action = value.trim();
        break;
      case 'tool':
        decision.tool = value.trim();
        break;
      case 'params':
        decision.params = this._parseParams(value);
        break;
      case 'adjustment':
        decision.adjustment = value;
        break;
      case 'decisions':
        // JSON 子串（collect_info / generate_plan 时用）
        try {
          decision.decisions = JSON.parse(value);
        } catch {
          decision.decisions = { _raw: value };
        }
        break;
      // modifications 已在 _parseDecisionBlock 中单独处理
    }
  }

  /**
   * 解析 params 字符串 "key=value, key=value" 为对象
   *
   * 示例："cityName=北京, keyword=慕田峪长城" → { cityName: "北京", keyword: "慕田峪长城" }
   */
  _parseParams(value) {
    if (!value || typeof value !== 'string') return {};
    const params = {};
    // 按逗号分割（params 内不会含逗号，modifications 用 | 分隔）
    const parts = value.split(',');
    for (const part of parts) {
      const eqMatch = part.match(/^\s*([^=]+?)\s*=\s*(.*)$/);
      if (eqMatch) {
        const k = eqMatch[1].trim();
        let v = eqMatch[2].trim().replace(/^["']|["']$/g, '');
        // 尝试转数字
        if (/^\d+$/.test(v)) v = parseInt(v, 10);
        else if (/^\d+\.\d+$/.test(v)) v = parseFloat(v);
        params[k] = v;
      }
    }
    return params;
  }

  /**
   * 解析多修改点格式
   *
   * 格式：
   *   - action | data_source | params | description
   *   - action | data_source | params | description
   *
   * 示例：
   *   - modify_attraction | flyai_search_poi | cityName=北京,keyword=慕田峪 | 把Day3换成慕田峪
   */
  _parseModifications(block) {
    if (!block) return [];
    const mods = [];
    const lines = block.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('-')) continue;
      const content = trimmed.replace(/^-\s*/, '');
      // 按 "|" 分割（params 内用逗号，不冲突）
      const parts = content.split('|').map(p => p.trim());
      if (parts.length >= 1 && parts[0]) {
        mods.push({
          action: parts[0] || '',
          data_source: parts[1] || '',
          query_params: parts[2] ? this._parseParams(parts[2]) : {},
          description: parts[3] || '',
        });
      }
    }
    return mods;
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
      maxTokens: options.maxTokens || 16000,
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
   * LLM 内部知识调整（重排行程/改时间/合并讨论结果）
   * 直接调用 LLM API，绕过角色 system prompt
   *
   * 设计理念（派生状态架构）：
   *   - think() 和 _llmAdjust 是两次独立的 LLM 调用
   *   - think() 负责决策（输出 [DECISION] 块）
   *   - _llmAdjust 负责执行（把当前方案 + 修改意见 + 讨论上下文整合，输出完整更新后方案）
   *   - adjustment 包含完整的修改上下文（用户需求 + AI 建议 + 工具数据），让 LLM 理解如何整合
   *
   * @param {object} decision - { query_params: { adjustment }, toolData? }
   *   - adjustment: 完整的修改上下文（可能包含讨论上下文、用户需求、AI 建议等）
   *   - toolData: 工具查询的真实数据数组（可选）
   */
  async _llmAdjust(decision) {
    const draft = this.session.draft;
    const adjustment = decision.query_params?.adjustment || decision.intent || decision.reasoning || '';
    const toolData = decision.toolData || [];

    const systemPrompt = [
      '你是专业的旅行规划师。请根据修改意见和讨论上下文，整合更新已有的行程方案。',
      '',
      '核心要求：',
      '1. 输出完整的调整后方案 Markdown（不是只输出修改部分，是完整方案）',
      '2. 保持原有方案的整体结构和格式',
      '3. 根据修改意见中的具体要求，调整方案对应部分',
      '4. 不要精简或删减原有内容！原有的预算明细、交通信息、酒店推荐、餐饮推荐等详细信息必须保留',
      '5. 如果原方案有表格、列表等格式，保持相同格式',
      '6. 新增内容要与原方案风格一致',
      '7. 直接输出 Markdown，不要输出重复内容、JSON、XML 或任何工具调用格式',
      '8. 原有的注意事项/实用贴士必须完整保留，包括具体的预约方式（如微信小程序名称）、购票渠道等细节',
      '9. 餐饮推荐必须包含人均消费价格；景点之间的交通（打车/地铁/公交）必须标注大致费用',
      '10. 如果修改意见包含多个修改点，必须一次性处理所有修改点，不要遗漏任何一个！',
      '11. 如果提供了「工具查询的真实数据」，必须优先使用这些真实数据（门票价格、地址、酒店价格等），不要编造',
      '12. 修改意见中可能包含「讨论上下文」（用户原始需求 + AI 建议），请理解完整上下文后进行整合',
      '13. 不要只复述修改意见，要实际修改方案中的对应内容（如车次、酒店、景点、餐饮等）',
    ].join('\n');

    // 工具查询的真实数据（如有）
    const toolDataContext = toolData.length > 0
      ? '\n\n# 工具查询的真实数据（请优先使用这些数据，不要编造）\n' + JSON.stringify(toolData, null, 2)
      : '';

    const userPrompt = `请根据以下修改意见调整行程方案：

# 当前方案
${draft}

# 修改意见
${adjustment}${toolDataContext}

请输出调整后的完整方案 Markdown（必须保留原有所有详细信息，只修改用户要求调整的部分）：`;

    // 直接调用 LLM API，不使用角色 system prompt
    // maxTokens=16000：maxTokens 是上限不是目标，真正生成时间由方案实际大小决定
    //   - 8000 对 10 天多城市方案可能截断；16000 够大部分方案且留余量
    //   - prompt 第 7 条"不要输出重复内容"抑制 LLM 生成冗余内容
    //   - 真正超时通常是 _callAPI AbortController < LLM 实际生成时间
    // timeoutMs=540000（9分钟）：proxy-server 超时 600s 留 60s 余量
    //   MiniMax-M3 推理模型思考时间长，方案调整需充足时间
    const result = await _callAPI([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ], { maxTokens: 16000, temperature: 0.5, timeoutMs: 540000 });

    // 直接更新 session 中的方案
    this.session.setDraft(result);
    return { success: true, data: result, source: 'llm_internal', confidence: 'medium' };
  }

  /**
   * LLM 整合修改建议（不修改方案，只把工具结果整合成建议展示给用户确认）
   *
   * 与 _llmAdjust 的区别：
   *   - _llmAdjust：输出完整方案 + setDraft（真正修改方案）
   *   - _llmPropose：只输出"修改建议"（如车次选项、景点对比），不修改 draft
   *
   * 使用场景：
   *   - modify_plan（未确认）：查到车次/景点/酒店后，把结果整合成建议给用户选择
   *   - 用户确认后 → confirmed_modify_plan → _llmAdjust（真正修改方案）
   *
   * @param {object} decision - { query_params: { adjustment }, toolData? }
   */
  async _llmPropose(decision) {
    const draft = this.session.draft;
    const adjustment = decision.query_params?.adjustment || decision.intent || decision.reasoning || '';
    const toolData = decision.toolData || [];

    const systemPrompt = [
      '你是专业的旅行规划师。用户提出了方案修改需求，系统已查询到相关真实数据。',
      '请基于真实数据 + 当前方案，给用户提供修改建议（不是直接修改方案）。',
      '',
      '核心要求：',
      '1. 输出"修改建议"（不是完整方案），让用户可以对比选择',
      '2. 如果查到了车次/景点/酒店等数据，列出选项让用户选择（含关键信息：时间/价格/特色）',
      '3. 给出明确的推荐意见（如"推荐 G634，因为下午到达时间合适"）',
      '4. 结尾提示用户："请告诉我选哪个，或说明你的其他想法"',
      '5. 不要输出完整的修改后方案（那是确认后的工作）',
      '6. 如果工具查询失败，说明失败原因，用 AI 知识给建议',
    ].join('\n');

    const toolDataContext = toolData.length > 0
      ? '\n\n# 工具查询的真实数据\n' + JSON.stringify(toolData, null, 2)
      : '';

    const userPrompt = `用户的修改需求：${adjustment}${toolDataContext}

# 当前方案（供参考，不要输出完整方案）
${draft ? draft.substring(0, 2000) : '（暂无方案）'}${draft && draft.length > 2000 ? '...(方案较长已截断)' : ''}

请基于以上信息给出修改建议：`;

    const result = await _callAPI([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ], { maxTokens: 4000, temperature: 0.5, timeoutMs: 120000 });

    return { success: true, data: result, source: 'llm_internal', confidence: 'medium' };
  }
}

export default Agent;
