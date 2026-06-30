/**
 * Memory - Agent 记忆系统
 *
 * 设计理念：
 * - 记忆而非缓存：永久存储用户偏好和行程记忆，跨会话积累
 * - LLM 提取：从对话中自动提取结构化偏好，而非正则匹配
 * - 注入上下文：记忆自动注入 system prompt，让 Agent 更懂用户
 *
 * 记忆类型：
 * 1. preference  - 用户偏好（永久，从对话中自动提取）
 *
 * 存储位置：localStorage['yuntu_memory']
 * 参考：Mem0（记忆提取+冲突检测）、LlamaIndex FactExtraction（事实抽取）
 */

import { Logger } from '../logger.js';

const STORAGE_KEY = 'yuntu_memory';

const TYPE_PREFERENCE = 'preference';

export class Memory {
  constructor() {
    this.entries = this._load();
  }

  /**
   * 从 localStorage 加载记忆
   */
  _load() {
    try {
      const data = localStorage.getItem(STORAGE_KEY);
      const parsed = data ? JSON.parse(data) : {};
      // 兼容老版本：清理 trip_summary 类型（已废弃）
      for (const key of Object.keys(parsed)) {
        if (parsed[key]?.type === 'trip_summary') {
          delete parsed[key];
        }
      }
      return parsed;
    } catch (e) {
      Logger.warn('memory-store', 'load 失败:', e.message);
      return {};
    }
  }

  /**
   * 保存到 localStorage
   */
  _save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.entries));
    } catch (e) {
      Logger.error('memory-store', 'save 失败:', e.message);
    }
  }

  /**
   * 写入一条记忆
   * @param {string} type - 记忆类型：preference
   * @param {string} key - 类型内的唯一标识
   * @param {*} content - 记忆内容（任意结构）
   * @param {object} metadata - 元数据 { destination, tripId, category, ... }
   */
  remember(type, key, content, metadata = {}) {
    const fullKey = `${type}:${key}`;
    const existing = this.entries[fullKey];

    this.entries[fullKey] = {
      type,
      key,
      content,
      metadata: {
        ...metadata,
        createdAt: existing?.metadata?.createdAt || Date.now(),
        updatedAt: Date.now(),
      },
    };

    this._save();
    Logger.info('memory-store', `写入: ${fullKey}`);
  }

  /**
   * 按类型和过滤条件读取记忆
   * @param {string} type - 记忆类型
   * @param {object} filters - 元数据过滤条件
   * @returns {Array} 匹配的记忆条目数组
   */
  recall(type, filters = {}) {
    return Object.values(this.entries)
      .filter(e => e.type === type)
      .filter(e => Object.entries(filters).every(([k, v]) => e.metadata?.[k] === v));
  }

  /**
   * 读取单条记忆
   * @param {string} type - 记忆类型
   * @param {string} key - 类型内的唯一标识
   * @returns {object|null}
   */
  recallOne(type, key) {
    return this.entries[`${type}:${key}`] || null;
  }

  /**
   * 关键词搜索记忆
   * @param {string} query - 搜索关键词
   * @param {object} filters - { type, destination }
   * @returns {Array} 匹配的记忆条目
   */
  search(query, filters = {}) {
    const q = String(query || '').toLowerCase().trim();
    if (!q) return [];

    return Object.values(this.entries).filter(e => {
      if (filters.type && e.type !== filters.type) return false;
      if (filters.destination && e.metadata?.destination !== filters.destination) return false;
      try {
        return JSON.stringify(e.content).toLowerCase().includes(q);
      } catch {
        return false;
      }
    });
  }

  // ===== 偏好记忆 =====

  /**
   * 获取所有用户偏好
   * @returns {Array} [{ category, content }]
   */
  getPreferences() {
    const entry = this.recallOne(TYPE_PREFERENCE, 'all');
    return entry?.content || [];
  }

  /**
   * 保存用户偏好（整体替换）
   * @param {Array} preferences - [{ category, content }]
   */
  savePreferences(preferences) {
    this.remember(TYPE_PREFERENCE, 'all', preferences, {
      count: preferences.length,
    });
  }

  /**
   * 获取偏好记忆的 Markdown（用于注入 system prompt）
   * @returns {string}
   */
  getPreferencesMarkdown() {
    const prefs = this.getPreferences();
    if (prefs.length === 0) return '';

    const grouped = {};
    for (const p of prefs) {
      const cat = p.category || '其他';
      if (!grouped[cat]) grouped[cat] = [];
      grouped[cat].push(p.content);
    }

    const categoryLabels = {
      dietary: '饮食偏好',
      accommodation: '住宿偏好',
      transport: '交通偏好',
      activity: '活动偏好',
      pace: '行程节奏',
      budget: '预算偏好',
      other: '其他',
    };

    const lines = ['## 用户偏好记忆（从历史对话中自动提取）'];
    for (const [cat, items] of Object.entries(grouped)) {
      const label = categoryLabels[cat] || cat;
      lines.push(`### ${label}`);
      for (const item of items) {
        lines.push(`- ${item}`);
      }
    }
    return lines.join('\n');
  }

  // ===== 调试 & 维护 =====

  /**
   * 获取所有记忆条目（调试用）
   */
  listAll() {
    return Object.entries(this.entries).map(([key, entry]) => ({
      key,
      type: entry.type,
      content: entry.content,
      metadata: entry.metadata,
    }));
  }

  /**
   * 获取记忆统计
   * @returns {object} { total, preferences }
   */
  getStats() {
    const all = Object.values(this.entries);
    const prefEntry = all.find(e => e.type === TYPE_PREFERENCE);
    return {
      total: all.length,
      preferences: prefEntry?.content?.length || 0,
    };
  }

  /**
   * 清空记忆
   * @param {string|null} type - 指定类型清空，null 清空全部
   */
  clear(type = null) {
    if (type) {
      for (const key of Object.keys(this.entries)) {
        if (this.entries[key].type === type) {
          delete this.entries[key];
        }
      }
    } else {
      this.entries = {};
    }
    this._save();
    Logger.info('memory-store', `已清空${type ? ` ${type}` : '全部'}记忆`);
  }
}

export default Memory;
