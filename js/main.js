/* ============================================================
 *  云途 · 主入口（main.js）
 *  串联所有 ESM 模块，替代原有的 app.js
 * ============================================================ */

import { getState, setItinerary, setLastResult, setGenerating, isGenerating } from './state.js';
import { generateAsync, modifyAsync, parseUserText, getLastLlmError } from './ai/ai-agent.js';
import { dialogAsync } from './ai/dialog-orchestrator.js';
import { ask } from './ai/llm-client.js';
import { computeTotal } from './engine/budget.js';
import { generate as legacyGenerate } from './engine/planner.js';
import { getDestinations } from './data/data-manager.js';
import { cityNameCN } from './constants.js';
import { render as renderOverview } from './ui/overview.js';
import { init as initChat, addUser, addBot, addThinking, addProgress, onSend, onQuickAction } from './ui/chat.js';

const state = getState();

// ---- 初始化 ----
function init() {
  console.log('[App] 初始化中...');
  initParamControls();
  initChat();
  onSend(handleChatMessage);
  onQuickAction(handleQuickAction);

  setTimeout(() => {
    addBot('🤖 <strong>云途 · AI 旅行规划师</strong>\n\n' +
      '告诉我您想去哪玩、玩几天、多少人、预算多少，我来帮您定制专属行程！\n\n' +
      '示例：<em>"带孩子去海边玩几天" / "青岛3天亲子游，2大1小，预算6000"</em>');
  }, 300);

  const genBtn = document.getElementById('generateBtn');
  if (genBtn) {
    genBtn.addEventListener('click', () => handleGenerate(readParamsFromUI()));
  }

  // 首次不自动生成，等待用户点击按钮
  console.log('[App] 初始化完成');
}

// ---- 参数控件 ----
function initParamControls() {
  const destSel = document.getElementById('destSelect');
  if (!destSel) return;
  const dests = getDestinations();
  destSel.innerHTML = dests.map(d => '<option value="' + d.id + '">' + d.name + '</option>').join('');
  destSel.value = dests[0].id;
  destSel.addEventListener('change', () => {
    const dest = dests.find(d => d.id === destSel.value);
    if (!dest) return;
    const daysInput = document.getElementById('daysInput');
    const budgetInput = document.getElementById('budgetInput');
    if (daysInput && dest.defaultDays) daysInput.value = dest.defaultDays;
    if (budgetInput && dest.defaultBudget) budgetInput.value = dest.defaultBudget;
  });
}

function readParamsFromUI() {
  const destSel = document.getElementById('destSelect');
  const daysSel = document.getElementById('daysInput');
  const budgetIn = document.getElementById('budgetInput');
  const peopleIn = document.getElementById('peopleInput');
  const startIn = document.getElementById('startCityInput');
  const dynamicChk = document.getElementById('useDynamicPOI');
  const prefs = {};
  if (dynamicChk) prefs.useDynamicPOI = dynamicChk.checked;
  const kidsChk = document.getElementById('hasKids');
  if (kidsChk) prefs.hasKids = kidsChk.checked;
  return {
    destination: destSel?.value || 'qingdao-weihai',
    days: daysSel ? parseInt(daysSel.value, 10) : 5,
    budget: budgetIn ? parseInt(budgetIn.value, 10) : 8000,
    people: peopleIn ? parseInt(peopleIn.value, 10) : 2,
    startCity: startIn?.value || 'shanghai',
    preferences: prefs
  };
}

// ---- 生成行程（核心）- 含防抖锁 ----
async function handleGenerate(params) {
  if (isGenerating()) return;
  setGenerating(true);

  params = (params && Object.keys(params).length > 0) ? params : readParamsFromUI();
  state.lastDestination = params.destination;

  const thinkingEl = addThinking();
  const useDynamic = params.preferences?.useDynamicPOI;
  const destCN = cityNameCN(params.destination);
  const prefix = useDynamic
    ? '🤖 AI agent 启用中：结合本地 POI + 实时热点为你规划 '
    : '🤖 AI agent 启用中：基于真实 POI 为你规划 ';
  addBot(prefix + params.days + ' 天 ' + params.people + ' 人 · ' + destCN + ' 行程…');

  let result;
  let llmFailed = false;
  let llmErrorInfo = null;

  try {
    result = await generateAsync(params);
    if (result?.itinerary?.meta) {
      const src = result.itinerary.meta.source;
      if (src !== 'llm' && src !== 'llm-revised' && src !== 'llm-modified') {
        llmFailed = true;
        llmErrorInfo = result.llmError || null;
      }
    }
  } catch (err) {
    console.error('[App] 规划失败:', err);
    result = { itinerary: legacyGenerate(params.destination, params), summary: {}, reasoning: ['使用 Legacy Engine 生成'], source: 'fallback' };
    llmFailed = true;
    llmErrorInfo = { message: err?.message || '未知错误', stage: 'app_crash', name: 'Error' };
  }

  // 安全更新状态（即使 UI 渲染失败也不影响锁释放）
  setLastResult(result);
  setItinerary(result.itinerary);
  state.view = 'overview';
  state.dayIndex = null;

  if (thinkingEl) thinkingEl.remove();

  try {
    refreshAllUI();
    if (result?.reasoning?.length) {
      const reasonHtml = '<div style="font-weight:700;margin-bottom:6px;">🧠 AI 决策说明</div>' +
        result.reasoning.map(r => '<div style="line-height:1.7;">· ' + r + '</div>').join('');
      addBot(reasonHtml);
    }
    addBot(_formatSummary(result));
    if (llmFailed) addBot(_buildLlmErrorHtml(llmErrorInfo));
    // 生成完成后显示提示
    addBot('你也可以随时在这里用自然语言告诉我你的需求，例如「<i>如果下雨怎么办？</i>」「<i>孩子太累了，减少景点</i>」「<i>帮我换成本地老店</i>」。');
  } catch (uiErr) {
    console.error('[App] UI 渲染失败:', uiErr);
    addBot('⚠️ 行程已生成但界面渲染出错，请刷新页面。错误：' + (uiErr?.message || '未知'));
  }

  setGenerating(false);
}

// ---- Chat 消息处理 ----
function handleChatMessage(text) {
  const thinking = addThinking();
  let progressMsg = null;
  let progressStarted = false;

  function onProgress(msg) {
    if (!msg || !msg.trim()) return;

    if (!progressStarted) {
      // 第一条进度消息：移除 thinking，创建进度消息
      if (thinking) thinking.remove();
      progressMsg = addProgress(msg);
      progressStarted = true;
    } else {
      // 后续进度消息：追加内容
      if (progressMsg) {
        progressMsg.update(msg);
      }
    }
  }

  // 使用新的多阶段对话编排
  dialogAsync({ message: text, onProgress }).then(res => {
    if (thinking) thinking.remove();
    if (progressMsg) {
      progressMsg.remove();
      progressMsg = null;
    }

    if (res.type === 'error') {
      addBot('⚠️ ' + res.reply);
      return;
    }

    if (res.type === 'reply') {
      // AI 回复（追问/确认/修改结果）
      addBot(res.reply);
      // 如果有更新后的方案，显示（转义防 XSS）
      if (res.draft) {
        addBot('<details><summary>📋 当前方案（点击展开）</summary>\n\n<pre style="white-space:pre-wrap;word-wrap:break-word;">' + _escapeHtml(res.draft) + '</pre>\n\n</details>');
      }
      return;
    }

    if (res.type === 'draft') {
      // 初稿/修改后的方案
      addBot(res.reply);
      if (res.draft) {
        addBot('<details open><summary>📋 行程方案</summary>\n\n<pre style="white-space:pre-wrap;word-wrap:break-word;">' + _escapeHtml(res.draft) + '</pre>\n\n</details>');
      }
      return;
    }

    if (res.type === 'review_result') {
      // 方案审核结果
      addBot(res.reply);
      // 如果有更新后的方案，显示
      if (res.draft) {
        addBot('<details><summary>📋 当前方案（点击展开）</summary>\n\n<pre style="white-space:pre-wrap;word-wrap:break-word;">' + _escapeHtml(res.draft) + '</pre>\n\n</details>');
      }
      return;
    }

    if (res.type === 'confirmed') {
      // 方案已确认
      addBot(res.reply);
      // 同时展示完整方案（折叠状态）
      if (res.draft) {
        addBot('<details><summary>📋 已确认的完整方案（点击展开）</summary>\n\n<pre style="white-space:pre-wrap;word-wrap:break-word;">' + _escapeHtml(res.draft) + '</pre>\n\n</details>');
      }
      return;
    }

    // 默认回复
    addBot(res.reply || '好的，我来帮您规划～');
  }).catch(err => {
    if (thinking) thinking.remove();
    if (progressMsg) {
      progressMsg.remove();
      progressMsg = null;
    }
    console.error('[dialogAsync error]', err);
    addBot('⚠️ 出错了，请稍后重试。');
  });
}

// ---- 快捷操作 ----
function handleQuickAction(action, payload) {
  if (!payload || payload.dayIndex == null || payload.itemIndex == null) {
    const actionMap = {
      'rain': '下雨了',
      'reduce_energy': '孩子累了，减少景点',
      'swap_food': '换本地老店',
      'add_free_day': '加一天自由活动',
      'increase_budget': '提高预算'
    };
    const msg = actionMap[action] || action;
    addUser('快捷操作：' + msg);
    handleChatMessage(msg);
    return;
  }

  // 带 payload 的快捷操作（如右侧行程项点击），直接走 modify 流程
  addUser('调整第 ' + (payload.dayIndex + 1) + ' 天的「' + (payload.poi?.name || '某项目') + '」');
  handleChatMessage('调整第 ' + (payload.dayIndex + 1) + ' 天的「' + (payload.poi?.name || '某项目') + '」');
}

// ---- UI 渲染 ----
function refreshAllUI() {
  const itinerary = getState().itinerary;
  if (!itinerary) return;

  const overviewEl = document.getElementById('viewOverview');
  if (overviewEl) overviewEl.hidden = false;

  renderOverview(itinerary);
}

// ---- 辅助函数 ----
function _escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function _formatSummary(result) {
  if (!result) return '';
  const s = result.summary || {};
  const lines = [];
  lines.push('<div style="font-size:14px;font-weight:700;margin-bottom:8px;color:var(--text-main);">✅ 行程规划完成</div>');
  lines.push('<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px 14px;font-size:13px;line-height:1.55;">');
  lines.push('<span>📅 行程：<strong>' + (s.days || '—') + ' 天</strong></span>');
  lines.push('<span>🏛️ 景点：<strong>' + (s.spots || 0) + ' 处</strong></span>');
  lines.push('<span>🍽️ 餐厅：<strong>' + (s.restaurants || 0) + ' 家</strong></span>');
  lines.push('<span>🏨 住宿：<strong>' + (s.hotels || 0) + ' 家</strong></span>');
  lines.push('<span>🚆 交通：<strong>' + (s.transport || '—') + '</strong></span>');
  lines.push('<span>💰 人均：<strong>' + (s.perPerson ? '¥' + Math.round(s.perPerson).toLocaleString() : '—') + '</strong></span>');
  lines.push('</div>');
  return lines.join('');
}

function _buildLlmErrorHtml(errInfo) {
  const stageLabel = { json_parse: 'JSON 解析失败', api_call: 'API 调用失败', app_crash: '应用内部错误', unknown: '未知错误' };
  const stageText = stageLabel[errInfo?.stage] || stageLabel.unknown;
  const retried = errInfo?.retried;
  const lines = [];
  lines.push('<div style="background:#fff3cd;border:1px solid #ffc107;border-radius:6px;padding:10px 14px;margin-top:8px;font-size:13px;line-height:1.7;">');
  lines.push('⚠️ <strong>AI 模型决策失败</strong>');
  if (retried) lines.push('<br>已自动重试一次（增大 token 限制），仍然失败。');
  lines.push('<br>阶段：' + stageText);
  if (errInfo?.message) {
    const shortMsg = errInfo.message.length > 150 ? errInfo.message.substring(0, 150) + '…' : errInfo.message;
    lines.push('<br>详情：<code style="font-size:11px;word-break:break-all;">' + shortMsg + '</code>');
  }
  if (errInfo?.parseError) lines.push('<br>解析错误：<code style="font-size:11px;">' + errInfo.parseError + '</code>');
  lines.push('<br><span style="color:#856404;">原因：模型 thinking 模式消耗了大量 token，导致 JSON 输出被截断。已自动重试，仍无法完成。</span>');
  lines.push('<br><button onclick="window._retryGenerate()" style="margin-top:8px;padding:4px 14px;background:#ffc107;border:none;border-radius:4px;font-size:12px;cursor:pointer;font-weight:600;">🔄 重新生成</button>');
  lines.push('</div>');
  return lines.join('');
}

// ---- 公开 API ----
window._retryGenerate = () => handleGenerate({});

// 启动
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  setTimeout(init, 0);
}