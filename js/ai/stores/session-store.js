/**
 * SessionStore - 多轮会话管理
 *
 * 存储格式：JSON
 * 存储位置：localStorage['session_{id}']
 *
 * 参考：
 * - LangGraph Checkpointer（状态持久化）
 * - LangChain SummarizationMiddleware（消息压缩）
 * - OpenClaw Thread（会话隔离）
 */

import { _extractJson } from '../llm-client.js';
import { Logger } from '../logger.js';

const SESSION_PREFIX = 'session_';
const ACTIVE_SESSION_KEY = 'yuntu_active_session';
const MAX_ROUNDS_BEFORE_COMPRESS = 50;  // 1M tokens 上下文，可以放到 50 轮再压缩

/**
 * 深合并工具：将 source 深合并到 target
 * - 数组整体替换（如 cities）
 * - 普通对象递归合并
 * - 原始值直接覆盖
 * @param {object} target
 * @param {object} source
 */
function _deepMerge(target, source) {
  if (!target || typeof target !== 'object') return;
  if (!source || typeof source !== 'object') return;
  for (const k of Object.keys(source)) {
    const sv = source[k];
    if (Array.isArray(sv)) {
      target[k] = sv.slice();  // 数组整体替换（拷贝避免共享引用）
    } else if (sv && typeof sv === 'object') {
      if (!target[k] || typeof target[k] !== 'object' || Array.isArray(target[k])) {
        target[k] = {};
      }
      _deepMerge(target[k], sv);
    } else {
      target[k] = sv;
    }
  }
}

/**
 * 派生 session 状态（纯函数，不依赖实例）
 *
 * 状态：gathering_info / ready_to_generate / plan_ready / confirmed
 * 与 dialog-orchestrator.js 的 _deriveState 保持一致逻辑
 *
 * @param {object} data - session raw data（localStorage 中存储的格式）
 * @returns {string}
 */
function _deriveSessionState(data) {
  if (!data) return 'gathering_info';
  // 已确认归档
  if (data.confirmed === true) return 'confirmed';
  // 已生成方案
  if (data.currentDraft) return 'plan_ready';
  // 必填项齐全，待生成
  const kd = data.keyDecisions || {};
  const required = ['destination', 'days', 'people', 'budget', 'startCity', 'transportMode', 'cities'];
  const missing = required.filter(f => {
    const v = kd[f];
    if (v == null) return true;
    if (typeof v === 'string' && v.trim() === '') return true;
    if (Array.isArray(v) && v.length === 0) return true;
    if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) return true;
    return false;
  });
  if (missing.length === 0) return 'ready_to_generate';
  // 收集信息中
  return 'gathering_info';
}

export class SessionStore {
  constructor() {
    this.current = this._loadOrCreate();
  }

  /**
   * 创建新 session
   *
   * 派生状态架构：不存储 phase，状态由 _deriveState() 纯计算得出
   * 状态字段：gathering_info / ready_to_generate / plan_ready / confirmed
   */
  _create() {
    const id = 's_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    return {
      id,
      title: '',                // session 标题（LLM 生成，确认时更新）
      createdAt: Date.now(),
      updatedAt: Date.now(),
      role: 'planner',           // 统一角色架构
      rounds: [],                // 对话轮次（供 LLM 理解上下文，AI回复完整保留）
      keyDecisions: {},          // 关键决策（增量合并）
      currentDraft: '',          // 当前方案 Markdown
      confirmed: false,          // 方案是否已确认归档（与 compressed 区分，reject 也会设置 compressed）
      compressed: null,          // 压缩后的上下文摘要
      uiMessages: [],            // UI 完整对话历史（供刷新后恢复界面）
      // 上下文缓存字段（非流程控制，仅辅助 LLM 决策）
      _reviewResult: null,       // 上一轮方案审核结果
      _lastDiscussion: null,     // 上一轮讨论内容（供 merge 判断）
      _pendingModification: null,  // 待确认的方案修改（modify_plan 先给建议，confirmed_modify_plan 才真正修改）
    };
  }

  /**
   * 加载或创建 session
   *
   * schema 迁移：补全旧 session 缺失的字段（含从 phase 架构迁移到派生状态架构）
   */
  _loadOrCreate() {
    try {
      // 优先恢复活跃 session
      const activeId = localStorage.getItem(ACTIVE_SESSION_KEY);
      if (activeId) {
        const data = localStorage.getItem(SESSION_PREFIX + activeId);
        if (data) {
          const parsed = JSON.parse(data);
          const defaults = this._create();
          const migrated = {
            ...defaults,
            ...parsed,
            keyDecisions: { ...parsed.keyDecisions },  // 浅拷贝避免共享引用
            rounds: Array.isArray(parsed.rounds) ? parsed.rounds : [],
            uiMessages: Array.isArray(parsed.uiMessages) ? parsed.uiMessages : [],
            // 派生状态架构字段迁移
            confirmed: parsed.confirmed === true,  // 旧 session 默认 false
            role: 'planner',  // 强制统一角色
            // 上下文缓存字段重置（避免刷新后误用旧缓存）
            _reviewResult: null,
            _lastDiscussion: null,
            _pendingModification: null,
          };
          // 清理已废弃的字段（phase + 5 个标志位）
          delete migrated.phase;
          delete migrated._pendingGeneration;
          delete migrated._pendingNewTrip;
          delete migrated._reviewDone;
          delete migrated._pendingMerge;
          Logger.info('session-store', '恢复 session:', migrated.id);
          return migrated;
        }
      }
    } catch (e) {
      Logger.warn('session-store', '恢复失败，创建新 session:', e.message);
    }
    const session = this._create();
    this._save(session);
    return session;
  }

  /**
   * 保存 session
   */
  _save(session) {
    const s = session || this.current;
    s.updatedAt = Date.now();
    try {
      localStorage.setItem(SESSION_PREFIX + s.id, JSON.stringify(s));
      localStorage.setItem(ACTIVE_SESSION_KEY, s.id);
    } catch (e) {
      Logger.error('session-store', 'save 失败:', e.message);
    }
  }

  /**
   * 添加一轮对话
   * @param {string} userMsg - 用户消息
   * @param {string} aiMsg - AI 回复（完整保留）
   * @param {object} decisions - 本轮决策（增量合并到 keyDecisions）
   * @param {object} meta - 元信息快照 { state, action, tool?, source? }（仅记录，不参与流程控制）
   */
  addRound(userMsg, aiMsg, decisions = {}, meta = {}) {
    this.current.rounds.push({
      user: userMsg || '',
      ai: aiMsg || '',  // 完整保留 LLM 回复（1M tokens 上下文无需截断）
      decisions,
      meta,  // 派生状态 + action 快照，便于回溯调试
      ts: Date.now(),
    });

    // 深合并关键决策（修复 Object.assign 浅合并导致嵌套字段丢失）
    _deepMerge(this.current.keyDecisions, decisions);

    // 轮次过多时自动压缩
    if (this.current.rounds.length > MAX_ROUNDS_BEFORE_COMPRESS && !this.current.compressed) {
      Logger.info('session-store', '轮次超过 ' + MAX_ROUNDS_BEFORE_COMPRESS + '，建议压缩');
    }

    this._save();
  }

  /**
   * 压缩上下文（重新生成方案前调用）
   * @param {function} llmCall - LLM 调用函数
   * @returns {object} 压缩后的摘要
   */
  async compress(llmCall) {
    const roundsText = this.current.rounds.map((r, i) =>
      `第${i + 1}轮: 用户"${r.user}" → AI"${r.ai}" | 决策: ${JSON.stringify(r.decisions)}`
    ).join('\n');

    const prompt = `请将以下多轮对话压缩为结构化摘要：

${roundsText}

请返回 JSON：
{
  "destination": "...",
  "days": null,
  "people": {},
  "budget": null,
  "startCity": "...",
  "transportMode": "...",
  "preferences": {},
  "modifications": [],
  "summary": "一句话总结"
}`;

    try {
      const result = await llmCall(prompt);
      let compressed;
      if (typeof result === 'string') {
        // 使用平衡括号算法（修复贪婪正则匹配错误）
        const extracted = _extractJson(result);
        if (extracted && typeof extracted === 'object') {
          compressed = extracted;
        } else {
          try {
            compressed = JSON.parse(result);
          } catch {
            compressed = { summary: result };
          }
        }
      } else {
        compressed = result;
      }
      this.current.compressed = compressed;
      // 压缩成功后截断 rounds，保留最近 10 轮（避免 localStorage 溢出）
      if (this.current.rounds.length > 10) {
        this.current.rounds = this.current.rounds.slice(-10);
      }
      this._save();
      Logger.info('session-store', '上下文已压缩');
      return compressed;
    } catch (e) {
      Logger.warn('session-store', '压缩失败:', e.message);
      // 压缩失败时降级为截断（避免完全无压缩）
      if (this.current.rounds.length > 20) {
        this.current.rounds = this.current.rounds.slice(-10);
        this._save();
        Logger.info('session-store', '压缩失败，已降级为截断');
      }
      return null;
    }
  }

  /**
   * 序列化为 Markdown（给 LLM 看）
   * 完整保留所有轮次（1M tokens 上下文足够，无需截断）
   *
   * 注：派生状态不存储，由 dialog-orchestrator 的 _deriveState() 计算
   */
  toMarkdown() {
    const s = this.current;
    let md = `# Session ${s.id}\n`;
    md += `**角色**: ${s.role} | **轮次**: ${s.rounds.length} | **已确认**: ${s.confirmed ? '是' : '否'}\n\n`;

    // 关键决策
    md += `## 关键决策\n`;
    if (Object.keys(s.keyDecisions).length > 0) {
      for (const [k, v] of Object.entries(s.keyDecisions)) {
        md += `- ${k}: ${JSON.stringify(v)}\n`;
      }
    } else {
      md += '- （暂无）\n';
    }

    // 对话轮次（完整保留所有对话）
    md += `\n## 对话轮次（必须完整阅读后再回答）\n`;
    if (s.rounds.length === 0) {
      md += '（暂无）\n';
    } else {
      s.rounds.forEach((r, i) => {
        md += `### 第 ${i + 1} 轮\n`;
        md += `**用户**: ${r.user}\n\n`;
        md += `**AI**: ${r.ai}\n\n`;
        md += `**本轮决策**: ${JSON.stringify(r.decisions)}\n`;
        if (r.meta && Object.keys(r.meta).length > 0) {
          md += `**状态快照**: ${JSON.stringify(r.meta)}\n`;
        }
        md += `\n`;
      });
    }

    // 压缩摘要
    if (s.compressed) {
      md += `\n## 压缩摘要\n\`\`\`json\n${JSON.stringify(s.compressed, null, 2)}\n\`\`\`\n`;
    }

    return md;
  }

  /**
   * 更新角色（统一架构：仅 planner）
   * 兼容旧调用：传入其他角色名会被忽略
   */
  setRole(role) {
    if (role && role !== 'planner') {
      Logger.info('session-store', `统一角色架构，忽略角色切换: ${role} → planner`);
    }
    this.current.role = 'planner';
    this._save();
  }

  /**
   * 设置当前方案
   */
  setDraft(draft) {
    this.current.currentDraft = draft;
    this._save();
  }

  /**
   * 获取轮次数
   */
  get roundCount() {
    return this.current.rounds.length;
  }

  /**
   * 获取修改轮次数（基于 rounds.meta.action 判断）
   */
  get modifyRoundCount() {
    return this.current.rounds.filter(r =>
      r.meta && r.meta.action === 'modify_plan'
    ).length;
  }

  /**
   * 获取关键决策
   */
  get decisions() {
    return this.current.keyDecisions;
  }

  /**
   * 获取当前方案
   */
  get draft() {
    return this.current.currentDraft;
  }

  /**
   * 获取 UI 对话历史
   */
  get uiMessages() {
    return this.current.uiMessages || [];
  }

  /**
   * 添加一条 UI 消息（完整内容，供刷新恢复）
   * @param {string} role - 'user' / 'bot' / 'draft' / 'system'
   * @param {string} content - 消息内容
   * @param {object} meta - 额外元数据（如 draft 内容、source 等）
   */
  addUIMessage(role, content, meta = {}) {
    if (!Array.isArray(this.current.uiMessages)) {
      this.current.uiMessages = [];
    }
    this.current.uiMessages.push({
      role,
      content,
      meta,
      ts: Date.now(),
    });
    // 防止 uiMessages 过大（最多保留 100 条）
    if (this.current.uiMessages.length > 100) {
      this.current.uiMessages = this.current.uiMessages.slice(-100);
    }
    this._save();
  }

  /**
   * 创建新 session（放弃当前）
   */
  newSession() {
    this.current = this._create();
    this._save();
    Logger.info('session-store', '新建 session:', this.current.id);
    return this.current;
  }

  /**
   * 列出所有 session（按更新时间倒序）
   * @returns {Array} 不含完整内容，仅元信息（含派生状态）
   */
  listAll() {
    const sessions = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(SESSION_PREFIX)) continue;
      try {
        const data = JSON.parse(localStorage.getItem(key));
        sessions.push({
          id: data.id,
          title: data.title || this._autoTitle(data),
          destination: data.keyDecisions?.destination || null,
          days: data.keyDecisions?.days || null,
          // 派生状态（不存储 phase，由数据计算得出）
          state: _deriveSessionState(data),
          confirmed: data.confirmed === true,
          createdAt: data.createdAt,
          updatedAt: data.updatedAt,
          isActive: data.id === localStorage.getItem(ACTIVE_SESSION_KEY),
        });
      } catch { /* skip corrupted entries */ }
    }
    return sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * 切换到指定 session（不会删除当前 session）
   * @param {string} sessionId - 目标 session ID
   * @returns {object|null}
   */
  switchTo(sessionId) {
    const raw = localStorage.getItem(SESSION_PREFIX + sessionId);
    if (!raw) return null;
    try {
      this.current = JSON.parse(raw);
      localStorage.setItem(ACTIVE_SESSION_KEY, sessionId);
      Logger.info('session-store', '切换到 session:', sessionId);
      return this.current;
    } catch (e) {
      Logger.warn('session-store', '切换失败，session 数据损坏:', e.message);
      return null;
    }
  }

  /**
   * 删除指定 session
   * @param {string} sessionId
   */
  delete(sessionId) {
    localStorage.removeItem(SESSION_PREFIX + sessionId);
    if (this.current.id === sessionId) {
      const all = this.listAll();
      if (all.length > 0) {
        this.switchTo(all[0].id);
      } else {
        this.newSession();
      }
    }
    Logger.info('session-store', '删除 session:', sessionId);
  }

  /**
   * 简单的占位标题生成（keyDecisions 不全时使用）
   * @param {object} sessionData
   * @returns {string}
   */
  _autoTitle(sessionData) {
    const d = sessionData.keyDecisions || {};
    const parts = [];
    if (d.destination) parts.push(d.destination);
    if (d.days) parts.push(`${d.days}日游`);
    return parts.join('·') || '新旅程';
  }

  /**
   * 设置 session 标题
   * @param {string} title
   */
  setTitle(title) {
    this.current.title = title;
    this._save();
  }

  /**
   * 静态方法：加载最新的 session
   */
  static loadLatest() {
    try {
      const keys = Object.keys(localStorage).filter(k => k.startsWith(SESSION_PREFIX));
      if (!keys.length) return null;
      const latestKey = keys.sort().pop();
      return JSON.parse(localStorage.getItem(latestKey));
    } catch {
      return null;
    }
  }
}

export default SessionStore;
