# 云途架构设计文档

> 文档版本：v1.0
> 日期：2026-06-23
> 目标读者：开发工程师
> 关联文档：[flyai-integration-plan.md](./flyai-integration-plan.md)

---

## 一、设计目标

构建一个 **轻量化 Agent 驱动的旅行规划系统**，通过自然对话理解用户需求，调用真实数据源（FlyAI / 高德）生成智能可用的旅行方案。

**核心设计原则**：

| 原则 | 说明 |
|-----|------|
| **小而精** | 1 个 Agent + 3 个 Role，避免过度拆分 |
| **真实数据** | 优先 FlyAI / 高德，失败再 fallback |
| **可观测** | 统一日志 + trace，调试简单 |
| **可扩展** | 工具/数据源即插即用 |
| **轻量化** | 不引第三方库，localStorage 替代 DB |

---

## 二、核心架构

### 2.1 三层架构

```
┌──────────────────────────────────────────────────────────┐
│  浏览器 (ES Modules)                                      │
│                                                            │
│  main.js → handleChatMessage()                            │
│       │                                                    │
│       ▼                                                    │
│  ┌──────────────────────────────────────────┐             │
│  │  Layer 1: Agent 编排层                    │             │
│  │  ┌────────────────────────────────┐       │             │
│  │  │  1 个 Agent（agent.js）        │       │             │
│  │  │  角色: intent/explorer/        │       │             │
│  │  │        orchestrator            │       │             │
│  │  └────────────────────────────────┘       │             │
│  └──────────────────────────────────────────┘             │
│       │                                                    │
│       ▼                                                    │
│  ┌──────────────────────────────────────────┐             │
│  │  Layer 2: 数据存储层                       │             │
│  │  ├─ ProfileStore  (USER.md)              │             │
│  │  ├─ SessionStore  (session JSON)         │             │
│  │  └─ Memory        (memory JSON)          │             │
│  └──────────────────────────────────────────┘             │
│       │                                                    │
│       ▼                                                    │
│  ┌──────────────────────────────────────────┐             │
│  │  Layer 3: 工具层                          │             │
│  │  ├─ flyai-tools (FlyAI CLI 封装)         │             │
│  │  ├─ tools (高德 / 本地 / mock)            │             │
│  │  └─ llm-orchestrator (LLM 调度)          │             │
│  └──────────────────────────────────────────┘             │
│                                                            │
│  proxy-server.js                                          │
│    ├─ /api/flyai/* (FlyAI CLI 代理)                       │
│    └─ /api/amap/* (高德 API 代理)                         │
└──────────────────────────────────────────────────────────┘
```

### 2.2 关键决策

| 决策点 | 选择 | 理由 |
|-------|------|------|
| Agent 数量 | **1 个 Agent + 3 个 Role** | 共享状态/上下文，串行执行无并行需求 |
| 存储方案 | **localStorage + 内存** | 无 DB 依赖，纯前端可运行 |
| 框架 | **自研轻量级** | 不引第三方，约 200 行代码 |
| 数据源 | **FlyAI 优先 + 高德补充** | FlyAI 覆盖广，高德补足自驾路线 |
| LLM 决策 | **每个 Role 1 个 prompt** | 简化复杂度 |

---

## 三、Agent 设计

### 3.1 Agent 基类

```javascript
// js/ai/agent.js
class Agent {
  constructor() {
    this.role = 'intent';       // 当前角色
    this.context = {};          // 共享 context
    this.profile = new ProfileStore();
    this.session = new SessionStore();
    this.memory = new Memory();   // from ./stores/memory-store.js
    this.logger = new Logger();
    
    // 加载系统初始化文件
    this.AGENTS = null;  // /AGENTS.md
    this.SOUL = null;    // /SOUL.md
  }
  
  // 切换角色
  setRole(role) {
    this.role = role;
    this.logger.info('agent', `切换角色: ${role}`);
  }
  
  // LLM 决策（核心）
  async think(userMessage) {
    const prompt = this._buildPrompt(userMessage);
    return await this._callLLM(prompt);
  }
  
  // 执行工具调用
  async act(decision) {
    // 根据 data_source 字段调用对应工具
    return await this._dispatch(decision);
  }
  
  // 构造 prompt（角色化 + 记忆注入）
  _buildPrompt(userMessage) {
    const rolePrompt = this._loadRolePrompt(this.role);
    return `
# ${this.SOUL}
# ${this.AGENTS}

# 当前用户画像
${this.profile.load()}

# 用户偏好记忆
${this.memory.getPreferencesMarkdown()}

# 当前会话上下文
${this.session.toMarkdown()}

# 角色指令
${rolePrompt}

# 用户输入
${userMessage}
    `.trim();
  }
  
  async _loadRolePrompt(role) {
    const resp = await fetch(`/js/ai/prompts/role-${role}.md`);
    return await resp.text();
  }
}
```

### 3.2 三个角色

| 角色 | 阶段 | LLM 任务 | Prompt |
|------|------|---------|--------|
| **intent** | 1-2 | 多轮对话、追问、画像收集 | role-intent.md |
| **explorer** | 3 | 构建 FlyAI 查询、解析初稿 | role-explorer.md |
| **orchestrator** | 4-5 | 修改意见→数据源调度 | role-orchestrator.md |

**切换流程**：

```javascript
// 阶段一/二
agent.setRole('intent');
const reply = await agent.think(userMessage);

// 阶段三
agent.setRole('explorer');
const draft = await agent.think(buildQuery(profile, params));

// 阶段四/五
agent.setRole('orchestrator');
const modification = await agent.think(userMessage);
```

---

## 四、数据存储层

### 4.1 ProfileStore（用户画像）

**存储位置**：`localStorage['USER.md']`
**格式**：纯 Markdown
**特点**：
- LLM 友好（直接喂给 LLM 即可理解）
- 人类可读（用户可手动编辑）
- 不固定 schema，灵活扩展

**USER.md 模板**：

```markdown
# 用户画像 - {称呼}

## 基础信息
- 称呼: 游客
- 所在城市: 未知
- 联系方式: 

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
- 

## 备注
```

**ProfileStore API**：

```javascript
// js/ai/stores/profile-store.js
class ProfileStore {
  static KEY = 'USER.md';
  
  load() {
    return localStorage.getItem(ProfileStore.KEY) || this._default();
  }
  
  save(content) {
    localStorage.setItem(ProfileStore.KEY, content);
  }
  
  // 从 session 中更新画像
  async updateFromSession(session) {
    const oldProfile = this.load();
    const newProfile = await llmExtract(oldProfile, session);
    this.save(newProfile);
  }
  
  _default() {
    return `# 用户画像\n\n## 基础信息\n- 称呼: 游客\n- 所在城市: 未知\n\n## 家庭情况\n- 配偶: 无\n- 子女: 无\n\n## 旅行偏好\n- 交通方式: 待了解\n- 住宿: 待了解\n- 餐饮: 待了解\n`;
  }
}
```

### 4.2 SessionStore（多轮会话）

**存储位置**：`localStorage['session_{id}.json']`
**格式**：JSON
**特点**：
- 参考 LangGraph Checkpointer 机制
- 持久化到 localStorage，刷新不丢失
- 提供 compress() 用于重新生成前压缩

**Session 结构**：

```javascript
{
  id: 's_20260623_xxxxx',
  userId: 'default',
  title: '青岛亲子海滨三日游',    // 人类可读标题（LLM 生成或 _autoTitle）
  createdAt: 1234567890,
  updatedAt: 1234567890,
  phase: 'PLANNING',  // 当前阶段
  rounds: [
    {
      user: '想去青岛玩3天',
      ai: '好的！这次是和家人还是朋友？',
      decisions: { destination: '青岛', days: 3 },
      ts: 1234567890
    },
    // ... 后续轮次
  ],
  keyDecisions: {
    destination: '青岛',
    days: 3,
    people: { adults: 2, kids: 1, kidsAge: [6] },
    budget: 6000,
    startCity: '上海',
    transportMode: 'high_speed_rail',
    preferences: { see: 'sea', food: 'seafood_ok' }
  },
  currentDraft: '...',  // 当前方案 markdown
  compressed: null       // 压缩后的上下文摘要
}
```

**SessionStore API**：

```javascript
// js/ai/stores/session-store.js
class SessionStore {
  constructor() {
    this.current = this._loadOrCreate();
  }
  
  addRound(userMsg, aiMsg, decisions = {}) {
    this.current.rounds.push({
      user: userMsg,
      ai: aiMsg.substring(0, 300),  // 摘要而非全文
      decisions,
      ts: Date.now()
    });
    Object.assign(this.current.keyDecisions, decisions);
    this._save();
  }
  
  // 压缩：重新生成前调用
  async compress() {
    const prompt = `
请将以下多轮对话压缩为结构化摘要：

${this.current.rounds.map((r, i) => 
  `第${i+1}轮: 用户"${r.user}" → AI"${r.ai}" | 决策: ${JSON.stringify(r.decisions)}`
).join('\n')}

请返回 JSON：
{
  "destination": "...",
  "days": ...,
  "people": {...},
  "budget": ...,
  "startCity": "...",
  "transportMode": "...",
  "preferences": {...},
  "modifications": [...],
  "summary": "一句话总结"
}
    `;
    this.current.compressed = await callLLM(prompt);
    this._save();
    return this.current.compressed;
  }
  
  // ===== 多 Session 管理 =====
  
  // 列出所有 session（含元数据）
  listAll() {
    const sessions = [];
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('session_')) {
        const s = JSON.parse(localStorage.getItem(key));
        sessions.push({
          id: s.id,
          title: s.title || '（未命名）',
          destination: s.keyDecisions?.destination || '未知',
          phase: s.phase,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          isActive: s.id === this.current.id
        });
      }
    }
    return sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  
  // 切换到指定 session
  switchTo(sessionId) {
    const raw = localStorage.getItem(`session_${sessionId}`);
    if (!raw) throw new Error(`Session ${sessionId} 不存在`);
    this.current = JSON.parse(raw);
    this._save();
  }
  
  // 删除 session（若删除当前 session，自动激活最近一个）
  delete(sessionId) {
    localStorage.removeItem(`session_${sessionId}`);
    if (this.current.id === sessionId) {
      const sessions = this.listAll();
      if (sessions.length > 0) {
        this.switchTo(sessions[0].id);
      } else {
        this.current = this._create();
      }
    }
  }
  
  // 创建新 session（归档当前，开始新 session）
  newSession() {
    this.current = this._create();
    this._save();
    return this.current;
  }
  
  // 设置人类可读标题
  setTitle(title) {
    this.current.title = title;
    this._save();
  }
  
  // 从 keyDecisions 生成占位标题（LLM 未生成时备用）
  _autoTitle() {
    const d = this.current.keyDecisions;
    if (!d.destination) return '新旅程';
    const parts = [d.destination];
    if (d.days) parts.push(`${d.days}日`);
    if (d.transportMode === 'high_speed_rail') parts.push('高铁');
    else if (d.transportMode === 'plane') parts.push('飞机');
    else if (d.transportMode === 'self_drive') parts.push('自驾');
    parts.push('游');
    return parts.join('');
  }
  
  toMarkdown() {
    return `# Session ${this.current.id}

## 关键决策
${Object.entries(this.current.keyDecisions).map(([k,v]) => `- ${k}: ${JSON.stringify(v)}`).join('\n')}

## 对话轮次
${this.current.rounds.map((r, i) => `${i+1}. ${r.user} → ${JSON.stringify(r.decisions)}`).join('\n')}

${this.current.compressed ? `## 压缩摘要\n${JSON.stringify(this.current.compressed, null, 2)}` : ''}
    `;
  }
  
  _save() {
    this.current.updatedAt = Date.now();
    localStorage.setItem(`session_${this.current.id}`, JSON.stringify(this.current));
  }
  
  _loadOrCreate() {
    // 优先加载最新 session，没有则创建
    const loaded = SessionStore.loadLatest();
    return loaded || this._create();
  }
  
  static loadLatest() {
    const keys = Object.keys(localStorage).filter(k => k.startsWith('session_'));
    if (!keys.length) return null;
    const latestKey = keys.sort().pop();
    return JSON.parse(localStorage.getItem(latestKey));
  }
}
```

**压缩时机**：
- 重新生成方案前（阶段五）
- 轮次 > 10 时（避免 token 超限）
- 显式调用 compress()

### 4.3 Memory（持久记忆）

**存储位置**：`localStorage['yuntu_memory']`
**格式**：JSON Map
**特点**：
- **永久存储**：无 TTL 过期，无 LRU 淘汰
- 仅存储用户偏好（preference），不再存储行程总结
- 偏好以单条 `preference:all` 存储，内容为数组
- 通过 `getPreferencesMarkdown()` 注入系统 prompt
- 纯 localStorage，无需 DB

**记忆类型**：

| 类型 | key 规则 | 内容 | 写入时机 |
|------|---------|------|---------|
| `preference` | `preference:all` | 用户偏好数组（从对话中 LLM 提取） | 阶段五确认时 |

**Memory API**：

```javascript
// js/ai/stores/memory-store.js
// agent.js 中通过 import { Memory } from './stores/memory-store.js' 引入

class Memory {
  static KEY = 'yuntu_memory';
  
  constructor() {
    this.entries = this._load();
  }
  
  // 通用写入：按 type + key 存储（永久，不淘汰）
  remember(type, key, content, metadata = {}) {
    this.entries[`${type}:${key}`] = {
      type,
      key,
      content,            // 任意结构
      metadata,
      ts: Date.now()
    };
    this._save();
  }
  
  // 通用读取：按 type 过滤，可选 filters 匹配字段
  recall(type, filters = {}) {
    return Object.values(this.entries)
      .filter(e => e.type === type)
      .filter(e => Object.entries(filters).every(([k, v]) => e[k] === v));
  }
  
  // 读取单条
  recallOne(type, key) {
    return this.entries[`${type}:${key}`] || null;
  }
  
  // 关键词搜索
  search(query, filters = {}) {
    return Object.values(this.entries)
      .filter(e => Object.entries(filters).every(([k, v]) => e[k] === v))
      .filter(e => e.key.includes(query) || JSON.stringify(e.content).includes(query));
  }
  
  // ===== 偏好专用 =====
  getPreferences() {
    const entry = this.recallOne('preference', 'all');
    return entry ? entry.content : [];
  }
  
  savePreferences(prefs) {
    this.remember('preference', 'all', prefs);
  }
  
  // ===== 注入系统 prompt =====
  getPreferencesMarkdown() {
    const prefs = this.getPreferences();
    if (!prefs.length) return '（暂无偏好记忆）';
    return prefs.map(p => `- ${p}`).join('\n');
  }
  
  // ===== 运维 =====
  getStats() { /* 返回各 type 数量 */ }
  listAll() { /* 列出全部条目 */ }
  clear(type) { /* 按 type 清空 */ }
}
```

**使用场景**：

```javascript
// 阶段五：用户确认方案后写入偏好记忆
async _saveMemories() {
  // 从对话中提取用户偏好（LLM）
  const prefs = await this._llmExtractPreferences(this.session.current);
  this.memory.savePreferences(prefs);
}

// 系统提示词构建时注入偏好（_buildPrompt 中调用）
this.memory.getPreferencesMarkdown();
```

**写入时机说明**：
- ❌ 阶段三（初稿生成）：不写入记忆
- ❌ 阶段四（多源再加工）：不写入记忆
- ✅ 阶段五（用户确认）：写入偏好（仅 preference）

**参考来源**：
- **OpenClaw Mem0**：记忆暴露为工具（memory_search）
- **MemSearch**：透明可控的记忆系统
- **AI Agent Context Engineering**：长期记忆注入 system prompt

---

## 五、五阶段对话流程

### 5.1 阶段一：画像收集

```javascript
// Role: intent
async phase1_collectProfile(userMessage) {
  this.agent.setRole('intent');
  const result = await this.agent.think(userMessage);
  
  // LLM 决策：
  // - 提取关键信息（destination/days/people/budget/startCity/transportMode）
  // - 判断是否需要继续追问
  // - 判断是否准备好进入阶段三
  
  // 写入 session
  this.session.addRound(userMessage, result.reply, result.decisions);
  
  return result;  // { reply, decisions, readyForPhase3 }
}
```

**Role Prompt (role-intent.md)**：

```markdown
# Role: Intent Agent（需求理解）

## 你的职责
- 与用户多轮对话，理解旅行需求
- 提取关键信息：目的地、天数、人数、预算、出发地、交通方式
- 加载用户画像，避免重复询问
- 关键信息确认（生成方案前必填项）

## 必填关键信息（生成方案前必须确认）
- 目的地
- 天数
- 人数（含儿童年龄）
- 预算
- 出发地
- 交通方式

## 你的工具
- ProfileStore (load/save)
- SessionStore (addRound)

## 输出格式（JSON）
{
  "reply": "回复给用户的话",
  "decisions": {
    "destination": "...",
    "days": 3,
    "people": {...},
    "budget": 6000,
    "startCity": "...",
    "transportMode": "..."
  },
  "missing": ["还要询问的字段"],
  "readyForPhase3": true/false
}

## 语气
轻松自然，不要机器人感。用"我""你"，不用"用户""系统"。
```

### 5.2 阶段二：画像固化

```javascript
// Role: intent
async phase2_updateProfile() {
  // 从 session 中提取新信息，更新到 USER.md
  await this.profile.updateFromSession(this.session.current);
  this.logger.info('profile', 'USER.md 已更新');
}
```

**触发时机**：阶段一完成后自动触发。

### 5.3 阶段三：初稿生成

```javascript
// Role: explorer
async phase3_generateDraft() {
  this.agent.setRole('explorer');
  const decisions = this.session.current.keyDecisions;
  const query = this._buildFlyaiQuery(decisions);
  const result = await this.agent.think(query);
  
  // 调用 FlyAI ai-search
  const draft = await flyaiTools.aiSearch(result.query);
  
  // 解析初稿
  const parsed = this._parseDraft(draft);
  
  // 更新 session（记忆在阶段五确认时写入）
  this.session.current.currentDraft = draft;
  this._save();
  
  return { draft, parsed };
}

_buildFlyaiQuery(decisions) {
  const parts = [];
  if (decisions.startCity) parts.push(`${decisions.startCity}出发`);
  if (decisions.destination) parts.push(`${decisions.destination}${decisions.days}日游`);
  if (decisions.people?.adults) parts.push(`${decisions.people.adults}大`);
  if (decisions.people?.kids) parts.push(`${decisions.people.kids}小`);
  if (decisions.transportMode === 'high_speed_rail') parts.push('高铁出行');
  if (decisions.transportMode === 'plane') parts.push('飞机出行');
  if (decisions.budget) parts.push(`预算${decisions.budget}元`);
  return parts.join(' ');
}
```

**Role Prompt (role-explorer.md)**：

```markdown
# Role: Explorer Agent（初稿生成）

## 你的职责
- 根据用户决策构建 FlyAI ai-search 查询
- 解析返回的 Markdown 方案
- 拆解为住宿/景点/餐饮分类返回（不写入记忆）

## 你的工具
- flyaiTools.aiSearch(query)
- flyaiTools.searchHotel/POI/...

## 输出格式
{
  "query": "上海出发 青岛3日游 2大1小 高铁出行 预算6000元",
  "draft": "...",
  "parsed": {
    "hotels": [...],
    "attractions": [...],
    "dining": [...]
  }
}
```

### 5.4 阶段四：多源再加工

```javascript
// Role: orchestrator
async phase4_modify(userMessage) {
  this.agent.setRole('orchestrator');
  const decision = await this.agent.think(userMessage);
  
  // LLM 决策：调用哪个数据源
  // decision.data_source: 'flyai_search_hotel' / 'amap_route' / 'llm_internal' / ...
  // decision.query_params: { ... }
  
  const result = await this.agent.act(decision);
  
  // 更新 draft
  this._updateDraft(result);
  
  return result;
}

async _dispatch(decision) {
  const { data_source, query_params } = decision;
  
  switch (data_source) {
    case 'flyai_search_hotel':
      return await flyaiTools.searchHotel(query_params);
    case 'flyai_search_poi':
      return await flyaiTools.searchPOI(query_params);
    case 'flyai_search_train':
      return await flyaiTools.searchTrain(query_params);
    case 'amap_route':
      return await amapTools.direction(query_params);
    case 'llm_internal':
      // FlyAI 失败时的兜底：用 LLM 内部知识调整
      return await this._llmAdjust(decision);
    default:
      throw new Error(`未知数据源: ${data_source}`);
  }
}
```

**Role Prompt (role-orchestrator.md)**：

```markdown
# Role: Orchestrator Agent（多源调度）

## 你的职责
- 接收用户对当前方案的修改意见
- LLM 决策：调用哪个数据源
- 执行数据源调用，更新方案

## 可用数据源
- `flyai_search_train`: 火车票（search-train）
- `flyai_search_flight`: 机票（search-flight）
- `flyai_search_hotel`: 酒店（search-hotel）
- `flyai_search_poi`: 景点（search-poi）
- `flyai_keyword_search`: 关键词搜索（keyword-search）
- `amap_route`: 高德自驾路线
- `llm_internal`: LLM 内部知识（重排行程/改时间，FlyAI 失败时兜底）

## 决策原则
| 用户修改类型 | 数据源 |
|------------|--------|
| 换更便宜的酒店 | flyai_search_hotel |
| 加一个景点 | flyai_search_poi + amap_route |
| Day1 行程太满 | llm_internal |
| 推荐餐厅 | flyai_keyword_search |
| 几点的车 | flyai_search_train |

## 输出格式
{
  "intent": "用户想做什么",
  "action": "modify_accommodation/modify_attraction/...",
  "data_source": "flyai_search_hotel",
  "query_params": { ... },
  "reasoning": "为什么选这个数据源"
}
```

### 5.5 阶段四增强：新旅程检测

在 orchestrator 角色中，`_phaseOrchestrator` 会在处理用户消息前先调用 `_detectNewTripIntent()` 检测用户是否想开启新旅程。

```javascript
// Role: orchestrator
_detectNewTripIntent(userMessage) {
  const keywords = ['新开旅程', '重新规划', '换个目的地', '新的旅行', '换个地方',
                    '重新开始', '再来一个', '新行程', '不要这个了', '换个方案'];
  const matched = keywords.some(kw => userMessage.includes(kw));
  if (!matched) return null;
  return { type: 'new_trip_intent', message: userMessage };
}

async _confirmNewTrip() {
  // 归档当前 session，创建新 session
  this.session.newSession();
  // 重置到 INTENT 阶段
  this.setRole('intent');
  this.logger.info('agent', '已创建新旅程，重置到画像收集阶段');
  return '好的，让我们重新开始规划！请告诉我你想去哪里？';
}
```

检测到新旅程意图时，先展示软提示确认；用户确认后调用 `_confirmNewTrip()`。

### 5.6 阶段五：确认/重新生成

```javascript
// Role: orchestrator
async phase5_confirm() {
  // 用户确认 → 归档
  // 用户否决 → 重新生成
  
  if (userConfirmed) {
    // 1. 压缩 session
    await this.session.compress();
    
    // 2. 更新 profile
    await this.profile.updateFromSession(this.session.current);
    
    // 3. 写入偏好记忆
    await this._saveMemories();
    
    // 4. 异步生成 LLM 标题（不阻塞确认流程）
    this._generateSessionTitle();
    
    // 5. 归档到 trip history
    const trip = {
      id: 't_' + Date.now(),
      params: this.session.current.keyDecisions,
      draft: this.session.current.currentDraft,
      createdAt: new Date()
    };
    localStorage.setItem(`trip_${trip.id}`, JSON.stringify(trip));
    
    // 6. 打开预订链接
    this._openBookings(this.session.current.currentDraft);
    
    return { status: 'archived', tripId: trip.id };
  } else {
    // 1. 压缩 session
    const compressed = await this.session.compress();
    
    // 2. 与用户确认关键信息
    return { status: 'reconfigure', compressed };
    // 之后直接到阶段三（不再重复阶段一）
  }
}

// LLM 生成人类可读的 session 标题
async _generateSessionTitle() {
  const d = this.session.current.keyDecisions;
  if (!d.destination) {
    this.session.setTitle(this.session._autoTitle());
    return;
  }
  const prompt = `根据以下旅行信息生成一个简短的中文标题（如"青岛亲子海滨三日游"）：
目的地: ${d.destination}
天数: ${d.days || '?'}天
人数: ${d.people?.adults || 0}大${d.people?.kids || 0}小
交通: ${d.transportMode || '未知'}
偏好: ${JSON.stringify(d.preferences || {})}

只返回标题文本，不要引号、不要解释。`;
  try {
    const title = await this._callLLM(prompt);
    this.session.setTitle(title.trim());
  } catch {
    // LLM 失败时用占位标题
    this.session.setTitle(this.session._autoTitle());
  }
}
```

---

## 六、文件清单

| 操作 | 文件 | 作用 |
|-----|------|------|
| **新增** | `js/ai/agent.js` | 单一 Agent 类（约 200 行） |
| **新增** | `js/ai/stores/profile-store.js` | USER.md 管理 |
| **新增** | `js/ai/stores/session-store.js` | Session 管理 |
| **新增** | `js/ai/stores/memory-store.js` | Memory 持久记忆管理（偏好） |
| **新增** | `js/ai/llm-orchestrator.js` | Orchestrator LLM 决策 |
| **新增** | `js/ai/logger.js` | 统一日志 |
| **新增** | `js/ai/flyai-tools.js` | FlyAI 6 工具封装 |
| **新增** | `js/ai/prompts/role-intent.md` | 阶段一/二 prompt |
| **新增** | `js/ai/prompts/role-explorer.md` | 阶段三 prompt |
| **新增** | `js/ai/prompts/role-orchestrator.md` | 阶段四/五 prompt |
| **新增** | `AGENTS.md` | 系统工作流程 |
| **新增** | `SOUL.md` | 人设语气 |
| **新增** | `docs/cloud-step-architecture.md` | 本文档 |
| **修改** | `proxy-server.js` | + `/api/flyai/*` 端点 |
| **修改** | `js/main.js` | 集成 Agent |
| **删除** | `js/ai/intent-agent.js` | 并入 agent.js |
| **删除** | `js/ai/explorer-agent.js` | 并入 agent.js |

---

## 七、调试与可观测性

### 7.1 统一日志

```javascript
// js/ai/logger.js
class Logger {
  info(source, message, data) {
    console.log(`[${new Date().toISOString()}] [INFO] [${source}]`, message, data || '');
  }
  warn(source, message, data) {
    console.warn(`[${new Date().toISOString()}] [WARN] [${source}]`, message, data || '');
  }
  error(source, message, data) {
    console.error(`[${new Date().toISOString()}] [ERROR] [${source}]`, message, data || '');
  }
}
```

### 7.2 Trace 机制

每个 Agent 操作记录到 session.rounds：
- 角色切换
- LLM 调用耗时
- 数据源调用结果
- 错误堆栈

### 7.3 调试面板（v2）

URL 参数 `?debug=1` 启用调试面板，显示：
- 当前 Phase
- Session 关键决策
- Memory 记忆（偏好X项）
- 最近 20 条 trace

### 7.4 test-dialog.html UI

测试对话页面提供以下交互控件：

- **"新建旅程"按钮**：触发 `_detectNewTripIntent()` → `_confirmNewTrip()`，创建新 session 并重置到 INTENT 阶段
- **"旅程历史"按钮**：打开模态框，调用 `session.listAll()` 展示所有历史 session，支持：
  - 查看 session 详情（标题、目的地、阶段、时间戳）
  - 切换（`session.switchTo()`）
  - 删除（`session.delete()`，若删除当前 session 则自动激活最近一个）
- **调试面板**：Memory 区域显示为"偏好X项"（不再显示行程计数）

---

## 八、测试方案

### 8.1 单元测试

```javascript
// 测试 ProfileStore
const p = new ProfileStore();
p.save('# 测试');
assert(p.load() === '# 测试');

// 测试 Memory
const m = new Memory();
m.savePreferences(['偏好海景房', '不吃辣']);
assert(m.getPreferences().length === 2);

// 测试 SessionStore
const s = new SessionStore();
s.addRound('青岛3天', '好的', {destination: '青岛'});
assert(s.current.keyDecisions.destination === '青岛');
```

### 8.2 集成测试

```bash
# 1. 启动代理
node proxy-server.js

# 2. 测试 FlyAI
curl "http://localhost:3001/api/flyai/train?origin=上海&destination=青岛&dep-date=2026-06-25"

# 3. 浏览器测试
http://localhost:3001/
# 输入："去青岛玩3天，2大1小，预算6000"
# 观察：多轮对话 → 关键信息确认 → FlyAI 初稿 → 修改
```

### 8.3 smoke-test 覆盖

- 三个 Store 的 CRUD
- Agent 角色切换
- FlyAI 各端点
- 高德 API
- LLM 调用（mock 模式）

---

## 九、风险与回退策略

| 风险 | 影响 | 回退策略 |
|------|------|---------|
| FlyAI 不可用 | 初稿无法生成 | tools.js mock 估算 + 飞猪跳转链接 |
| 高德 API 失效 | 自驾路线失败 | 本地 haversine 距离估算 |
| localStorage 满 | 记忆写入失败 | 提示用户清理浏览器存储 |
| LLM 调用失败 | 对话中断 | 错误信息 + 重试按钮 |
| USER.md 被破坏 | 画像丢失 | 自动重建为默认模板 |

---

## 十、参考资源

### 10.1 调研参考

- **LangChain Short-term Memory**: https://docs.langchain.com/oss/python/langchain/short-term-memory
- **LangGraph Checkpointer**: 状态持久化机制
- **OpenClaw Mem0**: 记忆暴露为工具（memory_search）
- **OpenClaw MemSearch**: https://github.com/zilliztech/memsearch
- **AI Agent Context Engineering**: Memory/Session 架构

### 10.2 文档关联

- [flyai-integration-plan.md](./flyai-integration-plan.md) - FlyAI 整合方案
- [AGENTS.md](../AGENTS.md) - 系统工作流程
- [SOUL.md](../SOUL.md) - 人设语气
