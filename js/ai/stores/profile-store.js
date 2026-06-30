/**
 * ProfileStore - 用户画像管理（USER.md）
 *
 * 存储格式：纯 Markdown（LLM 友好、人类可读）
 * 存储位置：localStorage['USER.md']
 *
 * 参考：OpenClaw Mem0 的长期记忆机制
 */

import { Logger } from '../logger.js';

const STORAGE_KEY = 'USER.md';

const DEFAULT_PROFILE = `# 用户画像

## 基础信息
- 称呼: 游客
- 所在城市: 未知

## 家庭情况
- 配偶: 无
- 子女: 无
- 老人: 无
- 宠物: 无

## 旅行偏好
- 交通方式: 待了解
- 住宿类型: 待了解
- 餐饮偏好: 待了解
- 行程节奏: 中等
- 必玩类型: 
- 避免: 

## 历史行程
（暂无）

## 备注
（暂无）
`;

export class ProfileStore {
  /**
   * 加载用户画像
   * @returns {string} Markdown 格式的用户画像
   */
  load() {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      return stored || DEFAULT_PROFILE;
    } catch (e) {
      Logger.warn('profile-store', 'load 失败，使用默认画像:', e.message);
      return DEFAULT_PROFILE;
    }
  }

  /**
   * 保存用户画像
   * @param {string} content - Markdown 格式内容
   */
  save(content) {
    try {
      localStorage.setItem(STORAGE_KEY, content);
    } catch (e) {
      Logger.error('profile-store', 'save 失败:', e.message);
    }
  }

  /**
   * 从 session 更新画像（调用 LLM 提取新偏好）
   * @param {object} session - SessionStore 实例或 session 数据
   * @param {function} llmCall - LLM 调用函数 (prompt) => string
   */
  async updateFromSession(session, llmCall) {
    const oldProfile = this.load();
    const sessionData = typeof session.toMarkdown === 'function'
      ? session.toMarkdown()
      : JSON.stringify(session, null, 2);

    const prompt = `你是一个用户画像管理助手。

# 当前用户画像
${oldProfile}

# 本次会话的关键信息
${sessionData}

# 你的任务
根据本次会话中的信息，更新用户画像。
规则：
1. 保留原有结构（## 标题不变）
2. 只更新有变化的字段
3. 新增的偏好要补充到对应章节
4. 历史行程追加一行（格式：- YYYY-MM 目的地X日（场景）- 反馈: 满意/不满意）
5. 保持 Markdown 格式
6. 直接输出更新后的完整画像，不要加任何解释

请输出更新后的用户画像：`;

    try {
      const updated = await llmCall(prompt);
      if (updated && updated.trim()) {
        this.save(updated.trim());
        Logger.info('profile-store', '画像已更新');
        return updated.trim();
      }
    } catch (e) {
      Logger.warn('profile-store', 'LLM 更新失败，保留旧画像:', e.message);
    }
    return oldProfile;
  }

  /**
   * 重置为默认画像
   */
  reset() {
    this.save(DEFAULT_PROFILE);
  }

  /**
   * 检查画像是否存在
   */
  exists() {
    return !!localStorage.getItem(STORAGE_KEY);
  }
}

export default ProfileStore;
