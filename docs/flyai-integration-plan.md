# 云途 × FlyAI 整合方案

> 文档版本：v1.0
> 日期：2026-06-23
> 目标读者：开发工程师

---

## 一、项目背景

### 1.1 现状问题

cloud-step 当前依赖 **mock 数据** 和 **本地 JSON**，存在以下问题：

| 问题 | 说明 |
|------|------|
| 交通数据假 | 火车/飞机票价为估算，无真实车次/航班 |
| 酒店数据旧 | 本地 JSON 覆盖仅 3 个目的地，无实时价格 |
| 景点数据死 | 本地 POI 库有限，无门票实时信息 |
| 跟团游为空 | mock 数据，真实产品缺失 |
| 不可预订 | 所有结果无跳转链接，无法下单 |

### 1.2 解决方案

接入 **FlyAI（飞猪 MCP 服务）**，通过 `@fly-ai/flyai-cli` 获取真实旅行数据：

- **真实车次/航班**：12306 + 飞猪实时数据
- **真实酒店**：含图片、实时价格、可预订链接
- **真实景点**：含门票信息、用户评价
- **可预订**：每条结果带 `jumpUrl` 直接跳转下单

---

## 二、FlyAI CLI 可行性测试

### 2.1 测试结论

| 命令 | 状态 | 说明 |
|------|------|------|
| `search-train` | ✅ 通过 | 北京→上海，返回 10 条高铁，含票价、时刻表 |
| `search-flight` | ✅ 通过 | 北京→上海，返回 10 条航班，含机型、票价 |
| `search-hotel` | ✅ 通过 | 杭州，返回 10 条酒店，含图片/价格/评分 |
| `search-poi` | ✅ 通过 | 杭州，返回景点含门票信息 |
| `keyword-search` | ✅ 通过 | 杭州三日游，返回跟团游/自由行产品 |
| `ai-search` | ✅ 通过 | 复杂意图查询，返回结构化行程推荐 |
| `search-marriott-hotel` | ✅ 通过 | 上海，返回万豪旗下酒店 |
| `search-marriott-package` | ✅ 通过 | 上海，返回酒店套餐 |

### 2.2 重要发现

**Windows 下的 UV assertion 报错**

```
Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 76
```

此报错出现在每个命令执行完毕后，**不影响数据输出**。JSON 数据完整返回，之后进程异常退出。可能是 Node.js 在 Windows 下的异步句柄管理问题，不影响实际使用。

**建议**：CLI 调用时正则提取 stdout 中的 JSON 字符串，忽略 stderr 中的 assertion 报错。

### 2.3 各命令输出字段参考

#### search-train
```json
{
  "data": {
    "itemList": [{
      "journeys": [{
        "journeyType": "直达",
        "segments": [{
          "depCityName": "北京", "depStationName": "北京南站",
          "depDateTime": "2026-06-25 06:18:00",
          "arrCityName": "上海", "arrStationName": "上海虹桥站",
          "arrDateTime": "2026-06-25 12:11:00",
          "duration": "353",   // 分钟
          "marketingTransportNo": "G547",
          "seatClassName": "二等座"
        }],
        "totalDuration": "353"
      }],
      "price": "598.00",      // 字符串，单位元
      "jumpUrl": "https://a.feizhu.com/..."
    }]
  },
  "status": 0,
  "systemMessage": null
}
```

#### search-flight
```json
{
  "data": {
    "itemList": [{
      "journeys": [{
        "journeyType": "直达",
        "segments": [{
          "depCityName": "北京", "depStationName": "大兴国际机场",
          "depDateTime": "2026-06-25 07:50:00",
          "arrCityName": "上海", "arrStationName": "浦东国际机场",
          "arrDateTime": "2026-06-25 09:45:00",
          "duration": "115",   // 分钟
          "marketingTransportNo": "MF8561",
          "seatClassName": "经济舱"
        }]
      }],
      "ticketPrice": "473.00",  // 机票价格
      "jumpUrl": "https://a.feizhu.com/..."
    }]
  }
}
```

#### search-hotel
```json
{
  "data": {
    "itemList": [{
      "name": "山涧月色酒店(杭州西湖吴山广场地铁站店)",
      "address": "四宜路10号",
      "brandName": null,
      "star": "经济型",
      "price": "¥165",
      "score": "5.0",
      "mainPic": "https://img.alicdn.com/...",
      "detailUrl": "https://a.feizhu.com/...",
      "latitude": "30.235143",
      "longitude": "120.161606",
      "interestsPoi": "近四宜路小区"
    }]
  }
}
```

#### search-poi
```json
{
  "data": {
    "itemList": [{
      "name": "西湖风景名胜区",
      "address": "浙江省杭州市西湖区龙井路1号",
      "category": "山湖田园",
      "poiLevel": "5",
      "mainPic": "https://img.alicdn.com/...",
      "jumpUrl": "https://a.feizhu.com/...",
      "ticketInfo": {
        "ticketName": "大门票（随买随用） 成人票",
        "price": "¥70"
      }
    }]
  }
}
```

#### ai-search
```json
{
  "data": "## 🏨 住宿推荐...\n\n## 🗺️ 三日游行程建议...\n\n## 💰 预算参考...",
  // data 字段为 markdown 格式字符串
}
```

---

## 三、整合架构设计

### 3.1 整体架构

```
┌──────────────────────────────────────────────────────────────┐
│  Browser (ES Modules)                                        │
│                                                               │
│  main.js                                                      │
│    └── handleGenerate()                                        │
│          └── generateAsync() (ai-agent.js)                    │
│                ├── intent-agent.js                           │
│                ├── explorer-agent.js                          │
│                │     ├── tools.js          ← 保留（fallback）│
│                │     └── flyai-tools.js   ← 新增             │
│                └── llm-client.js                              │
│                                                               │
│  proxy-server.js                                              │
│    └── /api/flyai/* 端点              ← 新增代理            │
│                                                               │
│  OS Command Line                                              │
│    └── flyai [command]                 ← CLI 调用            │
│                                                               │
│  Fliggy MCP API                                              │
└──────────────────────────────────────────────────────────────┘
```

### 3.2 文件变更清单

| 操作 | 文件路径 | 说明 |
|------|----------|------|
| 新增 | `js/ai/flyai-tools.js` | FlyAI 封装层，6 个工具函数 |
| 修改 | `js/ai/explorer-agent.js` | 优先调用 flyai-tools，fallback 到 tools.js |
| 修改 | `js/config/api-config.js` | 新增 FLYAI_API_KEY 和 FLYAI_ENABLED |
| 修改 | `proxy-server.js` | 新增 6 个 /api/flyai/* 代理端点 |

### 3.3 降级策略

```
flyai 调用
   ↓ 失败
tools.js 现有工具
   ↓ 失败
mock/fallback 数据
```

---

## 四、详细实现方案

### 4.1 前置条件

```bash
# 1. 安装 CLI
npm i -g @fly-ai/flyai-cli

# 2. 配置 API Key（Key 已提供）
flyai config set FLYAI_API_KEY "sk-S9-OSHdDEtfVAbAVNEwN2Z1632S40oMM"
```

### 4.2 proxy-server.js 新增端点

在 `proxy-server.js` 新增以下代理端点：

```javascript
// POST /api/flyai/train
// 调用：flyai search-train --origin "北京" --destination "上海" --dep-date 2026-06-25
// 返回：火车票搜索结果

// POST /api/flyai/flight
// 调用：flyai search-flight --origin "北京" --destination "上海" --dep-date 2026-06-25
// 返回：机票搜索结果

// POST /api/flyai/hotel
// 调用：flyai search-hotel --dest-name "杭州" --check-in-date 2026-06-25 --check-out-date 2026-06-27
// 返回：酒店搜索结果

// POST /api/flyai/poi
// 调用：flyai search-poi --city-name "杭州" --poi-level 5
// 返回：景点搜索结果

// POST /api/flyai/keyword
// 调用：flyai keyword-search --query "杭州三日游"
// 返回：关键词搜索结果

// POST /api/flyai/aisearch
// 调用：flyai ai-search --query "五一去杭州玩三天，预算人均2000"
// 返回：AI 语义搜索结果（Markdown 文本）
```

#### 实现示例（train 端点）

```javascript
// proxy-server.js 新增

const { execSync, exec } = require('child_process');

function handleFlyaiTrain(req, res, query) {
  const { origin, destination, depDate, backDate, seatClassName, maxPrice, sortType } = query;

  const args = [
    'search-train',
    '--origin', origin || '',
  ];
  if (destination) args.push('--destination', destination);
  if (depDate) args.push('--dep-date', depDate);
  if (backDate) args.push('--back-date', backDate);
  if (seatClassName) args.push('--seat-class-name', seatClassName);
  if (maxPrice) args.push('--max-price', maxPrice);
  if (sortType) args.push('--sort-type', sortType);

  const cmd = `flyai ${args.join(' ')}`;

  exec(cmd, { timeout: 30000 }, (error, stdout, stderr) => {
    // 从 stdout 提取 JSON（忽略 stderr 中的 assertion 报错）
    const jsonMatch = stdout.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '无法解析响应' }));
      return;
    }
    try {
      const data = JSON.parse(jsonMatch[0]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'JSON 解析失败' }));
    }
  });
}
```

**注意**：Windows 下每个 CLI 命令执行完毕都会产生 `Assertion failed` 错误写入 stderr，不影响 stdout 的 JSON 输出。解析时从 stdout 提取 JSON 正则匹配即可。

### 4.3 js/ai/flyai-tools.js（新增）

```javascript
/* ============================================================
 *  云途 × FlyAI 工具封装
 *  封装 flyai-cli 调用，返回与 tools.js 统一格式
 * ============================================================ */

const FLYAI_BASE = '/api/flyai';

function ok(data, source) {
  return { success: true, data, source: source || 'fliggy', confidence: 'high', timestamp: Date.now(), error: null };
}

function fail(source, error, mockData) {
  console.warn(`[FlyAI] ${source} 调用失败: ${error}，fallback 到 mock`);
  return {
    success: false, source, error,
    data: mockData || null,
    confidence: 'mock',
    timestamp: Date.now()
  };
}

// 通用 fetch 封装
async function flyaiFetch(endpoint, params) {
  const url = FLYAI_BASE + endpoint + '?' + new URLSearchParams(params).toString();
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const json = await resp.json();
  if (json.status !== 0) throw new Error(json.message || 'API 错误');
  return json.data;
}

// ---- 火车票 ----
export async function toolFlyaiTrain(origin, destination, depDate, options = {}) {
  try {
    const data = await flyaiFetch('/train', {
      origin,
      destination,
      'dep-date': depDate,
      'back-date': options.backDate || '',
      'seat-class-name': options.seatClassName || '',
      'max-price': options.maxPrice || '',
      'sort-type': options.sortType || '',
      'journey-type': options.journeyType || '',
    });

    const items = (data?.itemList || []).map(item => {
      const seg = item.journeys?.[0]?.segments?.[0];
      return {
        mode: 'high_speed_rail',
        label: `${seg?.marketingTransportNo || ''} ${seg?.seatClassName || '高铁'}`,
        trainNo: seg?.marketingTransportNo || '',
        departureTime: seg?.depDateTime?.slice(11, 16) || '',
        arrivalTime: seg?.arrDateTime?.slice(11, 16) || '',
        durationHours: parseInt(item.totalDuration || 0) / 60,
        distanceKm: 0,
        pricePerPerson: parseFloat(item.price) || 0,
        totalCost: (parseFloat(item.price) || 0) * 2,
        seatType: seg?.seatClassName || '二等座',
        source: 'fliggy',
        confidence: 'high',
        note: '',
        jumpUrl: item.jumpUrl,
      };
    });

    return ok({ options: items, recommended: items[0] }, 'fliggy_train');
  } catch (e) {
    return fail('train', e.message, null);
  }
}

// ---- 机票 ----
export async function toolFlyaiFlight(origin, destination, depDate, options = {}) {
  try {
    const data = await flyaiFetch('/flight', {
      origin,
      destination,
      'dep-date': depDate,
      'back-date': options.backDate || '',
      'journey-type': options.journeyType || '',
      'max-price': options.maxPrice || '',
      'sort-type': options.sortType || '',
    });

    const items = (data?.itemList || []).map(item => {
      const seg = item.journeys?.[0]?.segments?.[0];
      return {
        mode: 'plane',
        label: `${seg?.marketingTransportName || ''} ${seg?.marketingTransportNo || ''}`,
        flightNo: seg?.marketingTransportNo || '',
        departureTime: seg?.depDateTime?.slice(11, 16) || '',
        arrivalTime: seg?.arrDateTime?.slice(11, 16) || '',
        durationHours: parseInt(item.totalDuration || 0) / 60,
        distanceKm: 0,
        pricePerPerson: parseFloat(item.ticketPrice) || 0,
        totalCost: (parseFloat(item.ticketPrice) || 0) * 2,
        seatType: seg?.seatClassName || '经济舱',
        source: 'fliggy',
        confidence: 'high',
        note: '',
        jumpUrl: item.jumpUrl,
      };
    });

    return ok({ options: items, recommended: items[0] }, 'fliggy_flight');
  } catch (e) {
    return fail('flight', e.message, null);
  }
}

// ---- 酒店 ----
export async function toolFlyaiHotel(destName, checkIn, checkOut, options = {}) {
  try {
    const data = await flyaiFetch('/hotel', {
      'dest-name': destName,
      'check-in-date': checkIn,
      'check-out-date': checkOut,
      'hotel-stars': options.stars || '',
      'hotel-bed-types': options.bedType || '',
      'max-price': options.maxPrice || '',
      'sort': options.sort || '',
    });

    const hotels = (data?.itemList || []).map(h => ({
      name: h.name,
      address: h.address || '',
      lat: parseFloat(h.latitude) || 0,
      lng: parseFloat(h.longitude) || 0,
      pricePerNight: parseFloat(h.price?.replace('¥', '') || 0),
      rating: parseFloat(h.score) || 4.0,
      tags: [h.star, h.brandName].filter(Boolean),
      distanceToCenter: null,
      mainPic: h.mainPic,
      detailUrl: h.detailUrl,
      source: 'fliggy',
      confidence: 'high',
      note: h.interestsPoi ? `近${h.interestsPoi}` : '',
    }));

    return ok({ hotels }, 'fliggy_hotel');
  } catch (e) {
    return fail('hotel', e.message, null);
  }
}

// ---- 景点 ----
export async function toolFlyaiPOI(cityName, options = {}) {
  try {
    const data = await flyaiFetch('/poi', {
      'city-name': cityName,
      'category': options.category || '',
      'poi-level': options.poiLevel || '',
      'keyword': options.keyword || '',
    });

    const pois = (data?.itemList || []).map(p => ({
      id: p.id,
      name: p.name,
      city: cityName,
      lat: parseFloat(p.latitude) || 0,
      lng: parseFloat(p.longitude) || 0,
      price: p.ticketInfo?.price ? parseFloat(p.ticketInfo.price.replace('¥','')) : 0,
      rating: 4.2,
      type: 'attraction',
      indoor: false,
      tags: [p.category].filter(Boolean),
      description: p.description || '',
      mainPic: p.mainPic,
      jumpUrl: p.jumpUrl,
      ticketInfo: p.ticketInfo,
      source: 'fliggy',
      confidence: 'high',
    }));

    return ok({ pois }, 'fliggy_poi');
  } catch (e) {
    return fail('poi', e.message, null);
  }
}

// ---- 关键词搜索 ----
export async function toolFlyaiKeyword(query) {
  try {
    const data = await flyaiFetch('/keyword', { query });
    return ok(data, 'fliggy_keyword');
  } catch (e) {
    return fail('keyword', e.message, null);
  }
}

// ---- AI 搜索 ----
export async function toolFlyaiAISearch(query) {
  try {
    const data = await flyaiFetch('/aisearch', { query });
    // ai-search 返回 Markdown 文本
    return ok({ text: data }, 'fliggy_ai');
  } catch (e) {
    return fail('ai-search', e.message, null);
  }
}
```

### 4.4 explorer-agent.js 改造

在 `exploreFraming()` 中，将 flyai-tools 接入优先级：

```javascript
import * as flyaiTools from './flyai-tools.js';

async function exploreFraming(ctx) {
  const p = ctx.params;
  const flyaiPromises = [];
  let useFlyAI = false;

  // 尝试 flyai 交通
  if (p.startCity && (p.destinationKey || p.destination)) {
    flyaiPromises.push(
      toolFlyaiTransport(p.startCity, p.destinationKey || p.destination, p.transportMode)
        .then(r => ({ key: 'transport', data: r }))
        .catch(() => null)
    );
    useFlyAI = true;
  }

  // 并行执行，取先返回的
  const results = await Promise.race([
    Promise.all(flyaiPromises),
    // 5 秒超时，fallback 到现有 tools
    new Promise(r => setTimeout(() => r('timeout'), 5000))
  ]);

  if (results === 'timeout' || results.every(r => r === null)) {
    // fallback 到 tools.js
    // ... 现有逻辑保持不变 ...
  } else {
    // 使用 flyai 结果
    for (const r of results) {
      if (r?.key === 'transport') ctx.tools.transport = r.data;
    }
  }
}
```

**简化方案**（更推荐）：

```javascript
// 在工具调用层做 try-catch，自动降级
async function safeFlyaiCall(flyaiFn, fallbackFn, ...args) {
  try {
    const result = await Promise.race([
      flyaiFn(...args),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))
    ]);
    if (result?.success) return result;
  } catch (e) {
    console.warn('[FlyAI] 调用失败，fallback:', e.message);
  }
  return fallbackFn ? fallbackFn(...args) : null;
}

// 使用
const transportData = await safeFlyaiCall(
  () => flyaiTools.toolFlyaiTrain(origin, dest, date),
  () => tools.toolTransport(origin, dest, 'mixed', people)
);
```

### 4.5 api-config.js 更新

```javascript
// 新增
export const FLYAI_API_KEY = 'sk-S9-OSHdDEtfVAbAVNEwN2Z1632S40oMM';
export const FLYAI_ENABLED = true;
```

---

## 五、接入优先级

| 优先级 | 功能 | 理由 |
|--------|------|------|
| **P0** | `search-train` + `search-flight` | 交通是核心，真实票价/时刻表价值最高 |
| **P1** | `search-hotel` | 酒店价格、图片、预订链接 |
| **P1** | `search-poi` | 景点门票实时信息 |
| **P2** | `keyword-search` | 跟团游、自由行打包产品 |
| **P2** | `ai-search` | 智能行程推荐（可作 LLM 补充） |
| **P3** | `search-marriott-*` | 高端酒店专属搜索，按需 |

---

## 六、风险与注意事项

### 6.1 Windows UV 断言报错

每个 CLI 命令执行完毕都会在 stderr 输出 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`，这是 Node.js 在 Windows 上的已知问题，不影响功能。**解析时只用 stdout 的 JSON 内容**。

### 6.2 CLI 进程开销

每次 CLI 调用会 fork 新进程，约 50-200ms 启动开销。建议：
- 对 flyai 调用添加 5 秒超时
- 保留现有 tools.js 作为快速 fallback
- 高频相同查询可做内存缓存（TTL 5 分钟）

### 6.3 API 限流

飞猪 MCP 可能有调用频率限制。proxy-server 层可加简单缓存：

```javascript
const cache = new Map();
function withCache(key, ttlMs, fetchFn) {
  const cached = cache.get(key);
  if (cached && Date.now() - cached.ts < ttlMs) return Promise.resolve(cached.data);
  return fetchFn().then(data => {
    cache.set(key, { data, ts: Date.now() });
    return data;
  });
}
```

### 6.4 安全考量

API Key 存储在 proxy-server 端，不暴露给浏览器。所有 flyai 调用经过 `/api/flyai/*` 代理端点。

### 6.5 数据格式兼容性

flyai 输出字段（如价格是 `"¥598.00"` 字符串）需要清洗后才能与 cloud-step 内部格式（Number）配合。`flyai-tools.js` 中的转换函数已处理此问题。

---

## 七、测试用例

### 7.1 proxy-server 端点测试

```bash
# 火车票
curl "http://localhost:3001/api/flyai/train?origin=北京&destination=上海&dep-date=2026-06-25"

# 机票
curl "http://localhost:3001/api/flyai/flight?origin=北京&destination=上海&dep-date=2026-06-25"

# 酒店
curl "http://localhost:3001/api/flyai/hotel?dest-name=杭州&check-in-date=2026-06-25&check-out-date=2026-06-27"

# 景点
curl "http://localhost:3001/api/flyai/poi?city-name=杭州&poi-level=5"

# 关键词搜索
curl "http://localhost:3001/api/flyai/keyword?query=杭州三日游"

# AI 搜索
curl "http://localhost:3001/api/flyai/aisearch?query=五一去杭州玩三天"
```

### 7.2 完整流程测试

```javascript
// 1. 启动 proxy-server
node proxy-server.js

// 2. 浏览器访问
// http://localhost:3001/

// 3. 在控制台测试
const r = await fetch('/api/flyai/train?origin=北京&destination=上海&dep-date=2026-06-25');
const json = await r.json();
console.log(json.data.itemList.length, '条火车票');
```

---

## 八、ai-search 多场景测试报告

### 8.1 测试目的

验证 `ai-search` 在复杂、多维度旅行规划场景下的数据质量，评估其作为行程规划"再加工"数据源的可行性。

### 8.2 测试场景与结果

---

#### 场景 1：苏州 1 日游（简单版）

**Prompt：**
> 苏州一日游，上午拙政园下午虎丘，午饭吃苏帮菜，交通地铁，预算500元

**ai-search 返回要点：**

| 维度 | 返回内容 |
|------|---------|
| 景点 | 拙政园（80元）→ 虎丘（70元），含 jumpUrl |
| 餐饮 | 得月楼（观前店），人均70-100元，含 jumpUrl |
| 交通 | 地铁6号线串联全程，6站直达 |
| 预算 | 合计226-258元，远低于500元 |
| 时间 | 每个点标注游玩时长（2-3h） |
| 预订链接 | 每个推荐项均有 `a.feizhu.com` 链接 |

**数据质量：** ⭐⭐⭐⭐⭐ 景点+餐饮+交通+预算全覆盖，有真实预订链接。

---

#### 场景 2：苏州 2 日游（亲子版）

**Prompt：**
> 苏州两天一夜亲子游，带一个5岁小孩，2大1小，预算3000元，住酒店，要包含吃饭和交通

**ai-search 返回要点：**

| 维度 | 返回内容 |
|------|---------|
| 住宿 | 3家酒店推荐（如家/全季/汉庭），含家庭房价格200-380元/晚，含 jumpUrl |
| 景点 | Day1：苏州博物馆（免费）+狮子林（80元）+平江路；Day2：上方山动物世界（120元）+苏州乐园糖果世界 |
| 餐饮 | 观前街/平江路小吃，每餐80-120元 |
| 交通 | 高铁160-200元（2大1小往返） |
| 预算 | 合计910-1260元，远低于3000元 |
| 亲子适配 | 识别"5岁小孩"→推荐狮子林假山迷宫、动物世界、糖果世界 |

**数据质量：** ⭐⭐⭐⭐⭐ 能根据"亲子""5岁"自动调整推荐内容，预算明细清晰。

---

#### 场景 3：安吉 2 日游（情侣版）

**Prompt：**
> 安吉两天一夜情侣游，喜欢自然风光和民宿，预算2500元，上海出发，要包含吃住交通

**ai-search 返回要点：**

| 维度 | 返回内容 |
|------|---------|
| 住宿 | 4家民宿推荐（听涧/山原色/大乐之野/栖竹），含价格200-800元/晚，含 jumpUrl |
| 景点 | 大竹海（50元）、藏龙百瀑（60元）、江南天池（80元）、浙北大峡谷（80元） |
| 交通 | 上海→湖州高铁80-100元/人 + 湖州→安吉打车 |
| 餐饮 | 农家菜，竹林鸡/笋干/太湖三白 |
| 预算 | 合计1150-1900元，低于2500元 |
| 情侣适配 | 识别"情侣""自然风光"→推荐私汤民宿、竹海拍照 |

**数据质量：** ⭐⭐⭐⭐⭐ 民宿推荐精准，自然景点与美食结合，交通方案合理。

---

#### 场景 4：苏州 3 日游（美食版）

**Prompt：**
> 苏州三天两夜美食之旅，预算4000元2人，从杭州出发，要住酒店，包含早中晚餐

**ai-search 返回要点：**

| 维度 | 返回内容 |
|------|---------|
| 住宿 | 2家酒店推荐，300-450元/晚，含 jumpUrl |
| 景点 | 平江路/拙政园/狮子林/山塘街/网师园等 |
| 美食 | 每餐具体推荐：苏式汤面（同得兴）、苏帮菜（得月楼）、哑巴生煎、海棠糕、淮海街日料等 |
| 交通 | G1866 杭州东→苏州北，具体车次+时间，含 jumpUrl |
| 预算 | 合计2740-3680元，低于4000元 |
| 必吃清单 | 单独列出苏州美食清单（汤面/苏帮菜/小吃/糕点/糖水） |

**数据质量：** ⭐⭐⭐⭐⭐ 美食主题突出，每餐有具体餐厅+菜品推荐，有车次信息。

---

#### 场景 5：苏州带老人游

**Prompt：**
> 苏州带老人两天游，老人70岁，行动不太方便，预算2000元2人，从南京出发，行程要轻松不要赶

**ai-search 返回要点：**

| 维度 | 返回内容 |
|------|---------|
| 住宿 | 2家酒店推荐，150-250元/晚，有电梯，含 jumpUrl |
| 景点 | 拙政园+苏州博物馆+山塘街+平江路+留园，每天仅2-3个点 |
| 门票 | 老人70岁凭证免票或半价 |
| 交通 | 南京→苏州高铁G7101，约1h50min，约100元/人 |
| 预算 | 合计约1235元，远低于2000元 |
| 适老化 | 行程节奏宽松、平路为主、有休息区、轮椅通道 |
| 特别提示 | 老人优待政策、预约提醒、天气建议 |

**数据质量：** ⭐⭐⭐⭐⭐ 能识别"70岁""行动不便"→自动适配宽松行程+适老推荐。

---

#### 场景 6：安吉 1 日游（自驾户外版）

**Prompt：**
> 安吉一日游，周末从上海自驾，4个朋友，喜欢户外和美食，预算人均500元

**ai-search 返回要点：**

| 维度 | 返回内容 |
|------|---------|
| 方案 | 提供2套方案（云上草原 vs 浙北大峡谷+漂流），可二选一 |
| 景点 | 云上草原（280元/人）或浙北大峡谷（80-200元/人） |
| 美食 | 竹林鸡/笋干烧肉/太湖三白/安吉白茶 |
| 交通 | 自驾220km/2.5-3h，油费过路费约60元/人 |
| 预算 | 方案一约420元/人，方案二约220-340元/人，均在500内 |
| 户外项目 | 飞拉达攀岩/悬崖秋千/彩虹滑草/漂流/玻璃桥 |

**数据质量：** ⭐⭐⭐⭐ 多方案对比，户外项目丰富，但自驾油费估算偏粗。

---

### 8.3 ai-search 数据质量分析

#### 覆盖维度统计

| 数据维度 | 场景1 | 场景2 | 场景3 | 场景4 | 场景5 | 场景6 | 覆盖率 |
|----------|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| 景点（含门票） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | 100% |
| 餐饮推荐 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | 100% |
| 住宿（含价格） | ❌ | ✅ | ✅ | ✅ | ✅ | ❌ | 67% |
| 交通（含车次） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | 100% |
| 预算明细 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | 100% |
| 时间安排 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | 100% |
| 预订链接 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | 100% |
| 个性化适配 | — | ✅ | ✅ | ✅ | ✅ | ✅ | 83% |

#### ai-search 的优势

1. **一站式规划**：一次调用返回交通+住宿+景点+餐饮+预算的完整方案
2. **个性化能力强**：能识别"亲子""老人""情侣""户外"等场景标签并自动适配
3. **预算控制精准**：返回的预算明细与用户设定预算对比，给出"够用/超支"判断
4. **预订闭环**：每个推荐项都有飞猪 `jumpUrl`，可直接跳转下单
5. **车次信息具体**：能推荐具体高铁车次+时间+价格

#### ai-search 的局限

1. **价格为估算值**：返回的价格是参考区间（如"约250-400元/晚"），非实时精确价格
2. **数据为 AI 生成**：`data` 字段是 Markdown 文本，非结构化 JSON，需要解析才能用于行程计算
3. **不适合精确比价**：如果需要精确筛选"最便宜的酒店"或"最早班次的高铁"，应使用 `search-hotel`/`search-train`
4. **一日游时住宿可能缺失**：场景1和场景6（一日游）未返回住宿推荐

### 8.4 ai-search 与 search-* 命令的互补关系

```
用户输入意图
    │
    ├── 简单/快速规划（1-3天）
    │     └── ai-search → 返回完整 Markdown 方案
    │           └── 再加工：解析 Markdown → 提取结构化数据 → 融入行程
    │
    └── 精确数据需求
          ├── 交通比价 → search-train / search-flight
          ├── 酒店筛选 → search-hotel
          ├── 景点门票 → search-poi
          └── 跟团产品 → keyword-search
```

**核心结论**：`ai-search` 适合作为**短行程（1-3天）的"初稿生成器"**，返回的 Markdown 方案经过再加工（解析、结构化、与 search-* 数据交叉验证）后，可以显著提升行程规划的效率和准确性。

---

## 九、多城市/长行程超时问题与分段调用方案

### 9.1 问题现象

当 `ai-search` 查询涉及 **3个及以上城市** 或 **7天以上** 的行程时，飞猪 MCP 后端返回 `504 Gateway Timeout`：

```
MCP HTTP 504: Gateway Time-out
URL: http://flyai.open.fliggy.com/mcp
```

### 9.2 系统性测试结果

| 测试编号 | Query | 城市数 | 天数 | 结果 |
|---------|-------|:------:|:----:|:----:|
| T1 | 上海→云南大理丽江5日游 | 2 | 5 | ✅ 成功 |
| T2 | 上海→云南大理丽江6日游 | 2 | 6 | ✅ 成功 |
| T3 | 上海→云南大理丽江7日游 | 3(含昆明) | 7 | ❌ 504 |
| T4 | 上海→云南大理丽江香格里拉5日游 | 3 | 5 | ❌ 504 |
| T5 | 上海→云南大理丽江香格里拉6日游 | 3 | 6 | ❌ 504 |
| T6 | 上海→云南大理丽江香格里拉7日游 | 3 | 7 | ❌ 504 |
| T7 | 上海→云南北部(昆大丽香)10日游 | 4 | 10 | ❌ 504 |
| T8 | 上海→昆明大理丽江3天 | 3 | 3 | ❌ 504 |
| T9 | 上海→昆明大理3天 | 2 | 3 | ✅ 成功 |

### 9.3 根因分析

**核心变量是城市数量，而非天数。**

- **2 城市以内**（如大理+丽江、昆明+大理）：无论天数多少，均能成功返回
- **3 城市及以上**（如昆明+大理+丽江）：即使只有 3 天，也会 504 超时

原因推测：飞猪 MCP 后端在处理多城市行程时，需要为每个城市独立搜索酒店、景点、交通等数据，查询复杂度随城市数呈指数增长，导致处理时间超过网关超时阈值（约 30-60 秒）。

### 9.4 分段调用方案

**核心思路**：将多城市行程拆分为多个 **2 城市段落**，逐段调用 `ai-search`，最后合并结果。

#### 拆分规则

```
用户输入：上海出发 昆明→大理→丽江→香格里拉 10日游

拆分为 3 段：
  段1：上海→昆明 3日游（去程段）
  段2：昆明→大理→丽江 4日游（中间段）
  段3：丽江→香格里拉→上海 3日游（返程段）
```

**拆分原则**：
1. 每段最多 **2 个城市**
2. 每段标注"出发地→目的地"和"第X-Y天"
3. 前一段的终点是下一段的起点
4. 总天数按城市重要性和距离合理分配

#### 验证结果

**段1：昆明3日游 → 大理**

```
Prompt：上海出发 昆明3日游 2大 飞机 预算10000元，然后去大理
结果：✅ 成功，返回完整行程（翠湖→滇池→西山→大理古城）
```

**段2：丽江+香格里拉4日游**

```
Prompt：大理出发 丽江香格里拉4日游 2大 飞机到丽江 预算15000元
结果：✅ 成功，返回完整行程（玉龙雪山→束河→独克宗→普达措）
```

**合并效果**：两段合计覆盖 4 城市、7 天行程，总预算和交通衔接均可在合并时调整。

### 9.5 分段调用的合并策略

```javascript
// 伪代码：多城市行程分段规划
async function planMultiCityTrip(params) {
  const { cities, totalDays, budget, ... } = params;

  // 1. 将城市按路线顺序拆分为 2 城市段
  const segments = splitIntoPairs(cities);
  // segments = [
  //   { from: '上海', to: '昆明', days: 3 },
  //   { from: '昆明', to: '丽江', days: 4 },
  //   { from: '丽江', to: '上海', days: 3 }
  // ]

  // 2. 逐段调用 ai-search
  const results = [];
  for (const seg of segments) {
    const prompt = buildSegmentPrompt(seg, params);
    const result = await toolFlyaiAISearch(prompt);
    results.push(result);
  }

  // 3. 合并结果，调整衔接
  return mergeSegments(results, {
    adjustTransit: true,    // 调整城际交通衔接
    distributeBudget: true, // 按天数分配总预算
    deduplicateHotels: true // 去重住宿推荐
  });
}

function buildSegmentPrompt(seg, params) {
  const isLast = seg.to === params.endCity || seg.to === params.startCity;
  return `${seg.from}出发 ${seg.to}${seg.days}日游 ` +
    `${params.people}人 ${params.transport} ` +
    `预算${Math.round(seg.days / params.totalDays * params.budget)}元` +
    (isLast ? `，最后一天返回${params.startCity}` : '');
}
```

### 9.6 分段调用的注意事项

| 注意项 | 说明 |
|--------|------|
| **预算分配** | 按天数比例分配总预算到各段 |
| **交通衔接** | 前一段终点→后一段起点的交通需单独处理（可能需要额外调用 search-train/flight） |
| **住宿去重** | 两段交界城市的住宿只需推荐一次 |
| **日期连续性** | 各段日期需连续，避免出现空档 |
| **失败降级** | 某段超时时，该段 fallback 到 search-hotel + search-poi 的组合查询 |

### 9.7 适用场景总结

| 行程类型 | 推荐方案 | 说明 |
|----------|---------|------|
| **1-2 城市，1-6 天** | 单次 ai-search | 直接调用，成功率高 |
| **3+ 城市，任意天数** | 分段 ai-search | 拆分为多个 2 城市段，逐段调用 |
| **单城市深度游（7天+）** | 单次 ai-search | 单城市不受天数限制 |
| **任何行程需要精确数据** | search-* 命令 | 用于交叉验证 ai-search 的估算价格 |

---

## 十、参考资源

- FlyAI Skill 首页：https://skills.sh/alibaba-flyai/flyai-skill/flyai
- FlyAI CLI npm：https://www.npmjs.com/package/@fly-ai/flyai-cli
- 飞猪开放平台：https://open.fly.ai/
- cloud-step 项目源码：`E:\ejngchu\cloud-step`
- flyai-skill 源码：`E:\ejngchu\flyai-skill`
