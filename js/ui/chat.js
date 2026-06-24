/* ============================================================
 *  云途 · 对话面板
 * ============================================================ */

import { el } from '../utils/dom.js';

let bodyEl, inputEl, sendBtn, quickActionsEl;
let _onSendCb = null;
let _onQuickActionCb = null;

let _quickActionList = [
  { label: '突然下雨了！把户外换成室内', action: 'rain', type: 'global' },
  { label: '孩子累了，减少景点', action: 'reduce_energy', type: 'global' },
  { label: '海鲜不要网红店，换本地老店', action: 'swap_food', type: 'global' },
  { label: '加一天自由活动日', action: 'add_free_day', type: 'global' },
  { label: '提高预算 +¥2000', action: 'increase_budget', type: 'global' }
];

function makeAvatar(role) {
  const a = document.createElement('div');
  a.className = 'msg-avatar';
  a.textContent = role === 'user' ? '我' : '🧭';
  return a;
}

function scrollToBottom() {
  if (bodyEl) bodyEl.scrollTop = bodyEl.scrollHeight;
}

function renderQuickActions() {
  if (!quickActionsEl) return;
  quickActionsEl.querySelectorAll('.qa-btn').forEach(btn => btn.remove());
  for (const item of _quickActionList) {
    const btn = document.createElement('button');
    btn.className = 'qa-btn';
    btn.textContent = item.label;
    btn.addEventListener('click', () => {
      if (_onQuickActionCb) _onQuickActionCb(item.action, item.payload);
    });
    quickActionsEl.appendChild(btn);
  }
}

function handleSend() {
  const text = (inputEl?.value || '').trim();
  if (!text) return;
  addUser(text);
  inputEl.value = '';
  if (_onSendCb) _onSendCb(text);
}

export function init() {
  bodyEl = document.getElementById('chatBody');
  inputEl = document.getElementById('chatInput');
  sendBtn = document.getElementById('sendBtn');
  quickActionsEl = document.querySelector('.quick-actions');

  if (!bodyEl || !inputEl) {
    console.warn('[Chat] 未找到 chatBody / chatInput DOM');
    return;
  }

  sendBtn?.addEventListener('click', handleSend);
  inputEl.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  });

  renderQuickActions();
}

export function addUser(text) {
  if (!bodyEl) return;
  const msg = el('div', 'msg user fade-in');
  msg.appendChild(makeAvatar('user'));
  const bubble = el('div', 'bubble');
  bubble.textContent = text;
  msg.appendChild(bubble);
  bodyEl.appendChild(msg);
  scrollToBottom();
}

export function addBot(textOrHtml) {
  if (!bodyEl) return document.createElement('div');
  const msg = el('div', 'msg bot fade-in');
  msg.appendChild(makeAvatar('bot'));
  const bubble = el('div', 'bubble');
  if (typeof textOrHtml === 'string' && /<[a-z][\s\S]*>/i.test(textOrHtml)) {
    bubble.innerHTML = textOrHtml;
  } else {
    bubble.textContent = textOrHtml;
  }
  msg.appendChild(bubble);
  bodyEl.appendChild(msg);
  scrollToBottom();
  return msg;
}

export function addThinking() {
  if (!bodyEl) return document.createElement('div');
  const msg = el('div', 'msg bot fade-in');
  msg.appendChild(makeAvatar('bot'));
  const bubble = el('div', 'bubble');
  bubble.innerHTML = '<div class="typing"><span></span><span></span><span></span></div>';
  msg.appendChild(bubble);
  bodyEl.appendChild(msg);
  scrollToBottom();
  return msg;
}

/**
 * 添加可动态更新的进度消息
 * @returns {{update: function, finish: function, remove: function}}
 */
export function addProgress(initialText) {
  if (!bodyEl) {
    return { update: () => {}, finish: () => {}, remove: () => {} };
  }
  const msg = el('div', 'msg bot fade-in');
  msg.appendChild(makeAvatar('bot'));
  const bubble = el('div', 'bubble progress-bubble');
  const contentEl = el('div', 'progress-content');
  contentEl.textContent = initialText || '处理中...';
  bubble.appendChild(contentEl);
  // 闪烁光标
  const cursorEl = el('span', 'progress-cursor');
  cursorEl.textContent = '▍';
  bubble.appendChild(cursorEl);
  msg.appendChild(bubble);
  bodyEl.appendChild(msg);
  scrollToBottom();

  let lastText = initialText || '';
  let lineCount = 1;

  return {
    /**
     * 更新进度文本（追加模式：新文本换行添加）
     * @param {string} text - 新的进度文本
     * @param {boolean} replace - 是否替换全部内容（默认 false，追加）
     */
    update(text, replace = false) {
      if (!contentEl) return;
      if (replace) {
        contentEl.textContent = text;
        lastText = text;
        lineCount = text.split('\n').length;
      } else {
        // 追加模式：新内容换行添加
        if (lastText && !lastText.endsWith('\n')) {
          lastText += '\n';
        }
        lastText += text;
        contentEl.textContent = lastText;
        lineCount++;
      }
      scrollToBottom();
    },
    /**
     * 完成进度，移除光标，返回消息元素（可用于替换为最终内容）
     */
    finish() {
      if (cursorEl && cursorEl.parentNode) {
        cursorEl.parentNode.removeChild(cursorEl);
      }
      return msg;
    },
    /**
     * 移除进度消息
     */
    remove() {
      if (msg && msg.parentNode) {
        msg.parentNode.removeChild(msg);
      }
    },
    /**
     * 获取消息元素
     */
    getElement() {
      return msg;
    },
    /**
     * 获取 bubble 元素（用于替换内容）
     */
    getBubble() {
      return bubble;
    }
  };
}

export function onSend(callback) { _onSendCb = callback; }
export function onQuickAction(callback) { _onQuickActionCb = callback; }

export function setQuickActions(list) {
  _quickActionList = list || [];
  renderQuickActions();
}