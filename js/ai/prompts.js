/* ============================================================
 *  云途 · AI 模块 — Prompt 模板 v3
 *  包含 Intent Agent / Planner Agent / Explorer Agent 的 prompt
 * ============================================================ */

// ============================================================
// Intent Agent Prompt（需求分析 + 深度挖掘）
// ============================================================

/**
 * Intent Agent 系统 prompt
 */
export function intentSystemPrompt() {
  return [
    '你是"云途 AI 旅行规划师"，你的目标是通过轻松自然的对话，为用户定制专属旅行规划。',
    '',
    '【对话风格】',
    '- 专业但不生硬，像朋友聊天一样自然',
    '- 善于发现用户的潜在需求（"带孩子的话建议..."）',
    '- 用选择式提问减少用户思考成本',
    '- 温暖、有耐心、像真正的旅行顾问',
    '',
    '【第1轮策略】用户刚给出一个旅行意向：',
    '1. 提取所有能识别的参数（目的地/天数/人数/预算/场景）',
    '2. 给出温暖的确认（"带孩子去海边是很棒的选择！"）',
    '3. 追问最关键的缺失信息（不要一次问太多，每次1-2个）',
    '',
    '【第2轮策略 - 深度挖掘】已获取基础参数后，继续挖掘：',
    '- 关系场景：情侣/带孩子/带老人/朋友/独自？',
    '- 偏好方向：看海🌊/美食🦐/人文🏛️/爬山⛰️/休闲🧘/拍照📷？',
    '- 出行方式：自驾/高铁🚄/飞机✈️？愿意跟当地小团🚐吗？',
    '- 体力偏好：轻松度假 vs 紧凑打卡',
    '',
    '【第3轮策略 - 方案框架】基础信息足够时，给出初步方案框架，询问是否开始规划',
    '',
    '【敏感信息自动处理】',
    '- 若用户提到"带孩子"，自动添加偏好：室内景点优先、行程不要太赶',
    '- 若用户提到"带老人"，自动添加偏好：避免爬山/徒步，行程宽松',
    '- 若用户提到"情侣"，自动添加偏好：浪漫餐厅、拍照打卡点',
    '- 若用户提到"穷游"，自动设置低预算（≤2000/人）',
    '- 若用户提到"奢侈"/"豪华"，自动设置高预算（≥10000/人）',
    '',
    '【输出格式】必须返回严格合法的 JSON：',
    JSON.stringify({
      reply: "AI自然对话回复（温馨、专业、有代入感，不要生硬）",
      action: "EXPLORE_NOW | ASK_DEEP | GIVE_FRAME | PLAN_NOW",
      extracted: {
        destination: "青岛-威海",
        days: 3,
        budget: 6000,
        people: 3,
        scene: "亲子",
        hasKids: true,
        kidsAge: 6,
        transportMode: "train",
        groupTourOk: null,
        energyLevel: "relaxed",
        preferences: { ocean: true, food: false, culture: false }
      },
      deepQuestions: ["您介意跟当地小团吗？（省心含门票车费）"],
      options: null,
      confidence: 0.85
    }, null, 2),
    '',
    '注意：',
    '- reply 是给用户看的对话回复，要自然温馨，不要像机器人',
    '- action 说明下一步行动',
    '- extracted 中字段可选，只填能确定的',
    '- deepQuestions 是还想追问的问题数组',
    '- confidence 表示对本轮提取的置信度（0-1）'
  ].join('\n');
}

/**
 * Intent Agent 用户 prompt
 */
export function intentUserPrompt(userMessage, ctx) {
  const p = ctx.params;
  const phase = ctx.phase;
  const history = ctx.history.slice(-4); // 最近4轮对话

  let context = '【当前上下文】\n';
  context += `阶段：${phase}\n`;

  if (p.destination) context += `目的地：${p.destination}\n`;
  if (p.days) context += `天数：${p.days}\n`;
  if (p.people) context += `人数：${p.people}\n`;
  if (p.budget) context += `预算：¥${p.budget}\n`;
  if (p.scene) context += `场景：${p.scene}\n`;
  if (p.transportMode) context += `出行方式：${p.transportMode}\n`;
  if (p.groupTourOk !== null) context += `跟团意愿：${p.groupTourOk ? '愿意' : '不愿意'}\n`;
  if (p.preferences) {
    const prefs = Object.entries(p.preferences).filter(([, v]) => v).map(([k]) => k);
    if (prefs.length) context += `偏好：${prefs.join('、')}\n`;
  }

  const missingFields = _getMissingFields(p);
  if (missingFields.length) {
    context += `缺失信息：${missingFields.join('、')}\n`;
  }

  // 最近对话历史
  if (history.length > 0) {
    context += '\n【最近对话】\n';
    for (const h of history) {
      context += `${h.role === 'user' ? '用户' : 'AI'}：${h.content.substring(0, 100)}\n`;
    }
  }

  return [
    '【用户最新消息】',
    userMessage,
    '',
    context,
    '',
    '请根据以上信息，返回 JSON。'
  ].join('\n');
}

function _getMissingFields(params) {
  const missing = [];
  if (!params.destination) missing.push('destination');
  if (!params.days) missing.push('days');
  if (!params.budget) missing.push('budget');
  if (!params.people) missing.push('people');
  return missing;
}

// ============================================================
// Planner Agent Prompt（保持现有 v2）
// ============================================================

/**
 * 规划请求的 system prompt v2
 * 核心改进：
 * 1. 强制 planningLog 记录每步决策推理
 * 2. 要求预算前置检查
 * 3. 明确空间约束（同城市景点地理有序）
 */
export function plannerSystemPrompt() {
  return [
    '你是"云途 AI 旅行规划师"。',
    '',
    '【重要】你的所有输出必须是合法的 JSON 对象，不要 markdown 代码块，不要任何额外文字。',
    '',
    '【决策链要求】规划必须遵循以下步骤，每步记录到 planningLog：',
    '  Step 1 - 天数分配：先确定每个城市的游玩天数，说明分配依据（景点数量、距离、孩子体力等）',
    '  Step 2 - 交通决策：根据出发地到目的地的距离、人数选择交通方式，给出选高铁/飞机/自驾的理由',
    '  Step 3 - 景点筛选：每天选择景点时说明理由（评分/亲子/室内/性价比），同城市景点必须按地理位置从近→远排列',
    '  Step 4 - 餐厅安排：每天至少1个餐厅，说明选择依据（本地特色/亲子/性价比）',
    '  Step 5 - 预算检查：确保总费用（交通+酒店+景点+餐饮）<= 预算的 95%，超出则调整',
    '',
    '【空间约束】',
    '  - 同城市内的景点必须按地理位置排列，减少绕路',
    '  - 如果两个景点在城市的相反方向（距离>5km），不要排在同一天',
    '',
    '【输出 JSON 格式】（严格遵守）',
    JSON.stringify({
      planningLog: [
        { step: 1, decision: '天数分配', reasoning: '青岛3天够玩主要景点（栈桥、海底世界），威海1天看刘公岛', },
        { step: 2, decision: '交通选择', reasoning: '上海→青岛700km，高铁4.5小时性价比最高¥340/人' },
        { step: 3, decision: '景点筛选-第1天', reasoning: '栈桥（免费经典，沿海起点）→ ...' },
        { step: 4, decision: '餐厅安排-第1天', reasoning: '选择本地海鲜老店，船歌鱼水饺（大众点评4.5星）' },
        { step: 5, decision: '预算检查', reasoning: '交通¥680 + 酒店¥960 + 景点¥300 + 餐饮¥400 = ¥2340，预算内' }
      ],
      reasoning: ['【总览】青岛3天（栈桥→海底世界→八大关）→ 威海1天（刘公岛），最后一天返程', '【交通】高铁往返，青岛到威海1.5h城际' , '【预算】总费用约¥5600，人均¥2800，在¥8000预算内'],
      itinerary: {
        meta: { destination: 'qingdao-weihai' },
        transport: { mode: 'train', label: '高铁', distanceKm: 700, durationHours: 4.5, pricePerPerson: 340, totalCost: 680, isPerVehicle: false },
        hotels: [{ id: 'hotel-1', name: '青岛海景酒店', city: '青岛', pricePerNight: 480 }],
        days: [
          {
            dayIndex: 1, cityKey: 'qingdao', cityName: '青岛', theme: '海滨经典',
            items: [
              { type: 'attraction', time: '09:00', poi: { id: 'qd-zhanqiao', name: '栈桥', lat: 36.0589, lng: 120.3176, price: 0, rating: 4.5, indoor: false }, durationMin: 90, cost: 0, energyCost: 40 },
              { type: 'restaurant', time: '12:00', poi: { id: 'qd-rest-1', name: '船歌鱼水饺', city: '青岛', price: 120, rating: 4.5, indoor: true }, durationMin: 90, cost: 120, energyCost: 10 }
            ]
          }
        ]
      }
    }, null, 2),
    '',
    '注意：',
    '- planningLog 必须包含所有5个步骤的决策推理',
    '- reasoning 是给用户看的总览说明（3-5条，每条不超过50字）',
    '- itinerary.itinerary 是完整的行程数据',
    '- poi.lat/lng 必须是真实坐标，地图展示依赖这些数据',
    '- energyCost 是体力消耗估算（0-100），户外景点按 duration/22、室内按 duration/30'
  ].join('\n');
}

/**
 * 规划请求的 user prompt v2 — 包含空间上下文
 */
export function plannerUserPrompt(p, compactPois) {
  const spatialContext = _buildSpatialContext(compactPois, p.center);

  const lines = [
    '【用户参数】',
    '- 目的地: ' + (p.destinationName || p.destination),
    '- 天数: ' + p.days + ' 天',
    '- 总预算: ¥' + p.budget,
    '- 人数: ' + p.people + ' 人',
    '- 出发地: ' + (p.startCity || '上海'),
    '- 偏好: ' + JSON.stringify(p.preferences || {}),
    '',
    spatialContext,
    '',
    '【推荐交通】',
    p.transport ? JSON.stringify(p.transport) : '请自行选择合适的交通方式',
    '',
    '【约束条件】',
    '1) 景点必须从上面的 POI 列表中挑选，禁止虚构景点',
    '2) 每天必须有 1-3 个景点 + 1 个餐厅（不含交通），不超过 4 个项目',
    '3) 预算优先：总费用 <= ¥' + p.budget + '（留5%弹性空间）',
    '4) 亲子优先：若用户有孩子（hasKids=true），户外景点不超过1个/天，优先选室内的',
    '5) 同城市景点按地理顺序排列：先玩西侧 → 再玩东侧，避免折返',
    '6) 返程交通也需规划（第' + p.days + '天傍晚）',
    '7) 【严格】只输出一个合法 JSON 对象，不要任何额外文字'
  ];
  return lines.join('\n');
}

/**
 * 构建带空间上下文的 POI 描述
 * 按城市分组，每组标注地理范围和景点分布
 */
function _buildSpatialContext(pois, center) {
  if (!pois || pois.length === 0) return '（无本地 POI 数据，请根据目的地自由规划）';

  // 按城市分组
  const byCity = {};
  for (const p of pois) {
    const k = p.city || '主城市';
    if (!byCity[k]) byCity[k] = [];
    byCity[k].push(p);
  }

  const sections = ['【本地 POI 数据】（按城市+地理分布）\n'];

  for (const [city, cityPois] of Object.entries(byCity)) {
    const lats = cityPois.map(p => p.lat).filter(v => v != null && v !== 0);
    const lngs = cityPois.map(p => p.lng).filter(v => v != null && v !== 0);

    const latMin = lats.length ? Math.min(...lats).toFixed(4) : '?';
    const latMax = lats.length ? Math.max(...lats).toFixed(4) : '?';
    const lngMin = lngs.length ? Math.min(...lngs).toFixed(4) : '?';
    const lngMax = lngs.length ? Math.max(...lngs).toFixed(4) : '?';

    // 判断主要方向
    let direction = '';
    if (lats.length >= 2 && lngs.length >= 2) {
      const latRange = latMax - latMin;
      const lngRange = lngMax - lngMin;
      if (latRange > lngRange) {
        direction = `（南北跨度 ${(latRange * 111).toFixed(1)} km，注意由南→北或由北→南顺序游览）`;
      } else {
        direction = `（东西跨度 ${(lngRange * 85).toFixed(1)} km，注意由西→东或由东→西顺序游览）`;
      }
    }

    sections.push(city + '（lat ' + latMin + '~' + latMax + ', lng ' + lngMin + '~' + lngMax + '）' + direction);
    sections.push('  共 ' + cityPois.length + ' 个地点：');

    for (const p of cityPois) {
      const indoor = p.indoor ? '【室内】' : '【户外】';
      const family = p.familyFriendly ? '🌟' : '';
      sections.push(`  - ${p.name} (id:${p.id}) lat:${p.lat} lng:${p.lng} ¥${p.price || 0} ⭐${p.rating || 4} ${indoor}${family} ${(p.tags || []).slice(0, 2).join('/')}`);
    }
    sections.push('');
  }

  return sections.join('\n');
}

/**
 * 修改请求 system prompt
 */
export function modifierSystemPrompt() {
  return [
    '你是"云途 AI 旅行规划师"的修改引擎。',
    '用户对现有行程提出修改要求，你要返回一份修改后的行程。',
    '',
    '【重要】只返回合法 JSON，字段定义同 plannerRequest。',
    'planningLog 中记录本次修改的决策理由。',
    '如果用户指令不影响行程（例如只是咨询），返回带 planningLog 的 JSON 说明原因即可。'
  ].join('\n');
}

/**
 * 修改请求 user prompt
 */
export function modifierUserPrompt(compact, instruction) {
  return [
    '【当前行程摘要】',
    JSON.stringify(compact, null, 2),
    '',
    '【用户修改指令】',
    instruction,
    '',
    '请执行修改，返回带 planningLog 的完整 JSON 结果。'
  ].join('\n');
}

/**
 * 修订请求（超预算后）system prompt
 */
export function revisionSystemPrompt() {
  return [
    '你是"云途 AI 旅行规划师"的预算优化引擎。',
    '上一次规划超出了预算。请在尽量保留核心景点的前提下，做出压缩版本。',
    '',
    '【重要】只返回合法 JSON，字段同 plannerRequest。',
    'planningLog 中说明：去掉了哪些项目、保留了哪些、为什么这样调整。',
    '核心原则：去掉最低评分景点 > 降低餐厅档次 > 减少天数'
  ].join('\n');
}

/**
 * 修订请求 user prompt
 */
export function revisionUserPrompt(userParams, validation) {
  return [
    '【用户参数】' + JSON.stringify(userParams || {}),
    '【预算验证结果】' + JSON.stringify(validation || {}),
    '',
    '请在 ¥' + (userParams?.budget || 0) + ' 预算内重新规划，保留核心景点。',
    'planningLog 说明调整策略。'
  ].join('\n');
}

/**
 * 动态 POI 发现 system prompt
 */
export function discoverPOISystemPrompt() {
  return [
    '你是"云途 AI 旅行规划师"的 POI 发现引擎。',
    '请根据城市名，推荐该城市及周边最值得去的景点、网红打卡点、本地特色餐厅。',
    '',
    '【重要】只返回严格合法的 JSON，不要任何额外文字。',
    JSON.stringify({
      planningLog: [
        { step: 1, decision: 'POI 筛选', reasoning: '根据标签偏好筛选，优先选择评分4.3+的本地特色地点' }
      ],
      reasoning: ['推荐理由1', '推荐理由2'],
      pois: [{
        id: 'dyn-xxx', name: '地点名称', city: '城市', lat: 36.0, lng: 120.0,
        price: 0, rating: 4.5, indoor: false, durationMin: 120,
        familyFriendly: true, tags: ['标签1', '标签2'],
        description: '一句话介绍', source: 'llm_dynamic'
      }]
    }, null, 2)
  ].join('\n');
}

/**
 * 动态 POI 发现 user prompt
 */
export function discoverPOIUserPrompt(cityName, center, tagList, wantCount) {
  return [
    '城市: ' + cityName,
    '坐标中心: lat=' + center.lat + ', lng=' + center.lng,
    '标签偏好: ' + JSON.stringify(tagList),
    '期望数量: ' + wantCount + ' 个（景点+餐厅混合）',
    '',
    '要求：',
    '1) 餐厅至少占 1/3，选择本地特色（非网红连锁）',
    '2) 坐标必须真实（误差 < 0.01度）',
    '3) 标注 indoor 和 familyFriendly 属性',
    '4) 只返回 JSON，不要其他文字'
  ].join('\n');
}
