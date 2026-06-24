/* ============================================================
 *  云途 AI · 冒烟测试（ESM 动态导入版）
 *  运行方式：node smoke-test.js
 *  测试本地 fallback 引擎的输出结构正确性
 * ============================================================ */

// 禁用网络请求，强制走本地 fallback 路径
global.fetch = function () {
  return Promise.reject(new Error('no network (smoke test)'));
};

let pass = 0, fail = 0;
function check(label, cond, detail) {
  if (cond) {
    console.log('  \u2713 ' + label + (detail ? '\uff1a' + detail : ''));
    pass++;
  } else {
    console.log('  \u2717 ' + label + (detail ? '\uff1a' + detail : ''));
    fail++;
  }
}

(async function () {
  console.log('=== \u4E91\u9014 AI \u00B7 \u5192\u70DF\u6D4B\u8BD5 ===\n');

  // 1) 加载模块
  let aiAgent, budget, dataManager, transport;
  try {
    aiAgent = await import('./js/ai/ai-agent.js');
    budget = await import('./js/engine/budget.js');
    dataManager = await import('./js/data/data-manager.js');
    transport = await import('./js/engine/transport.js');
    console.log('\u2713 \u52A0\u8F7D js/ai/ai-agent.js');
    console.log('\u2713 \u52A0\u8F7D js/engine/budget.js');
    console.log('\u2713 \u52A0\u8F7D js/data/data-manager.js');
    console.log('\u2713 \u52A0\u8F7D js/engine/transport.js');
  } catch (e) {
    console.log('\u2717 \u52A0\u8F7D\u5931\u8D25: ' + e.message);
    process.exit(1);
  }

  // 2) 验证导出
  console.log('\n--- 1. \u6A21\u5757\u5BFC\u51FA\u68C0\u67E5 ---');
  check('generateAsync', typeof aiAgent.generateAsync === 'function');
  check('modifyAsync', typeof aiAgent.modifyAsync === 'function');
  check('parseUserText', typeof aiAgent.parseUserText === 'function');
  check('getLastLlmError', typeof aiAgent.getLastLlmError === 'function');
  check('computeTotal', typeof budget.computeTotal === 'function');
  check('validate', typeof budget.validate === 'function');
  check('getDataSync', typeof dataManager.getDataSync === 'function');
  check('compareModes', typeof transport.compareModes === 'function');

  // 3) 测试 AIAgent.generateAsync（本地 fallback 路径）
  console.log('\n--- 2. generateAsync \u8F93\u51FA\u7ED3\u6784\u68C0\u67E5 ---');
  const params = {
    destination: 'qingdao-weihai',
    days: 5,
    budget: 8000,
    people: 2,
    startCity: 'shanghai',
    preferences: { hasKids: true, pace: 'balanced', useDynamicPOI: false }
  };
  const result = await aiAgent.generateAsync(params);
  check('result \u5B58\u5728', !!result);
  check('result.itinerary \u5B58\u5728', !!result.itinerary);
  check('result.source', !!result.source, result.source);

  const it = result.itinerary;
  check('itinerary.meta \u5B8C\u6574', it && it.meta && it.meta.days === 5);
  check('days \u6570\u7EC4\u6B63\u786E', it && Array.isArray(it.days) && it.days.length > 0,
    '\u5171 ' + (it ? it.days.length : 0) + ' \u5929');

  const s = result.summary;
  check('summary \u662F\u5BF9\u8C61', s && typeof s === 'object' && !Array.isArray(s),
    's.days=' + (s && s.days) + ', s.spots=' + (s && s.spots));
  check('summary.days \u662F\u6570\u5B57', s && typeof s.days === 'number' && s.days > 0, String(s && s.days));
  check('summary.spots \u662F\u6570\u5B57', s && typeof s.spots === 'number' && s.spots > 0, String(s && s.spots));
  check('summary.restaurants >= 0', s && typeof s.restaurants === 'number', String(s && s.restaurants));
  check('summary.hotels > 0', s && s.hotels > 0, String(s && s.hotels));
  check('summary.transport \u975E\u7A7A', s && s.transport && s.transport.length > 1, s && s.transport);
  check('summary.perPerson \u662F\u6570\u5B57', s && typeof s.perPerson === 'number', '\u00A5' + (s && s.perPerson));

  check('reasoning \u662F\u5B57\u7B26\u4E32\u6570\u7EC4',
    result.reasoning && Array.isArray(result.reasoning) &&
    result.reasoning.every(function (line) { return typeof line === 'string'; }),
    '\u5171 ' + (result.reasoning ? result.reasoning.length : 0) + ' \u884C');

  // 4) 预算字段检查
  console.log('\n--- 3. itinerary.budget \u5B57\u6BB5\u68C0\u67E5 ---');
  const b = it.budget;
  check('itinerary.budget \u5B58\u5728', !!b, 'total=' + (b && b.total));
  check('budget.total > 0', b && b.total > 0, '\u00A5' + Math.round(b && b.total));
  check('budget.breakdown.transport \u5408\u7406', b && b.breakdown && b.breakdown.transport > 0,
    '\u00A5' + Math.round(b && b.breakdown.transport));
  check('budget.breakdown.hotel \u5408\u7406', b && b.breakdown && b.breakdown.hotel > 0,
    '\u00A5' + Math.round(b && b.breakdown.hotel));
  check('budget.perPerson \u4E0E summary.perPerson \u4E00\u81F4',
    b && s && Math.abs((b.total / 2) - s.perPerson) < 10,
    'b.total/2=' + Math.round(b && b.total / 2) + ', s.perPerson=' + (s && s.perPerson));

  // 5) 多目的地生成测试
  console.log('\n--- 4. \u591A\u76EE\u7684\u5730\u751F\u6210\u6D4B\u8BD5 ---');
  const dests = ['chengdu', 'lijiang-dali'];
  for (const dest of dests) {
    const r = await aiAgent.generateAsync({
      destination: dest, days: 4, budget: 6000, people: 2, startCity: 'shanghai'
    });
    const ok = !!r.itinerary && Array.isArray(r.itinerary.days) && r.itinerary.days.length > 0 &&
      typeof r.summary === 'object' && r.summary.days > 0 && r.summary.spots > 0;
    check(dest + ' \u751F\u6210\u6210\u529F', ok,
      r.summary && r.summary.days + '\u5929/' + r.summary.spots + '\u666F\u70B9');
  }

  // 6) parseUserText 意图识别
  console.log('\n--- 5. parseUserText \u610F\u56FE\u8BC6\u522B ---');
  check('\u89C4\u5212\u7C7B\u610F\u56FE', aiAgent.parseUserText('\u5E2E\u6211\u89C4\u5212\u9752\u5C9B\u65C5\u884C').action === 'GENERATE');
  check('\u4FEE\u6539\u7C7B\u610F\u56FE', aiAgent.parseUserText('\u4E0B\u96E8\u4E86\u6362\u5BA4\u5185\u666F\u70B9').action === 'MODIFY');
  check('\u804A\u5929\u7C7B\u610F\u56FE', aiAgent.parseUserText('\u4ECA\u5929\u5929\u6C14\u600E\u4E48\u6837').action === 'CHAT');

  // 7) 测试新模块导入
  console.log('\n--- 6. \u65B0\u6A21\u5757\u5BFC\u5165 ---');
  let ctxMod, toolsMod, intentMod;
  try {
    ctxMod = await import('./js/ai/context.js');
    toolsMod = await import('./js/ai/tools.js');
    intentMod = await import('./js/ai/intent-agent.js');
    console.log('  \u2713 js/ai/context.js');
    console.log('  \u2713 js/ai/tools.js');
    console.log('  \u2713 js/ai/intent-agent.js');
  } catch (e) {
    console.log('  \u2717 \u65B0\u6A21\u5757\u52A0\u8F7D\u5931\u8D25: ' + e.message);
  }

  // 8) 测试 context.js
  if (ctxMod) {
    console.log('\n--- 7. context.js \u6D4B\u8BD5 ---');
    const { createTravelContext, mergeParams, isReadyForFraming, Phase } = ctxMod;

    const ctx = createTravelContext();
    check('createTravelContext', !!ctx);
    check('phase == GREETING', ctx.phase === Phase.GREETING);
    check('params \u5EFA\u7ACB', !!ctx.params);
    check('history \u4E3A\u6570\u7EC4', Array.isArray(ctx.history));

    mergeParams(ctx, { destination: '青岛', days: 3, budget: 6000, people: 3 });
    check('mergeParams 更新 destination', ctx.params.destination === '青岛');
    check('mergeParams 更新 days', ctx.params.days === 3);

    // 现在需要 transportMode 才能进入框架阶段
    mergeParams(ctx, { transportMode: 'train' });
    check('isReadyForFraming', isReadyForFraming(ctx));

    mergeParams(ctx, { scene: '亲子' });
    check('\u5B50\u5973\u573A\u666F \u81EA\u52A8\u8BBE\u7F6E relax', ctx.params.preferences.relax === true);

    const { getMissingFields } = ctxMod;
    const missing = getMissingFields(ctx);
    check('getMissingFields', Array.isArray(missing) && missing.length === 0, 'missing=' + JSON.stringify(missing));
  }

  // 9) 测试 tools.js（mock 数据，不依赖网络）
  if (toolsMod) {
    console.log('\n--- 8. tools.js \u6D4B\u8BD5 ---');
    const { toolTransport, toolAccommodation, toolAttraction, toolDining, toolGroupTour } = toolsMod;

    const transport = await toolTransport('上海', 'qingdao-weihai', 'train', 3);
    check('toolTransport \u8FD4\u56DE\u7ED3\u6784', !!transport.data);
    check('toolTransport options.length > 0', transport.data?.options?.length > 0);
    check('toolTransport \u5305\u542B高铁', transport.data?.options?.some(o => o.mode === 'high_speed_rail'));
    check('toolTransport \u8D39\u7528\u8BA1\u7B97', transport.data?.options?.[0]?.pricePerPerson > 0);

    const hotel = await toolAccommodation('qingdao-weihai', 500);
    check('toolAccommodation \u8FD4\u56DE\u7ED3\u6784', !!hotel.data);
    check('toolAccommodation hotels \u6570\u7EC4', hotel.data?.hotels?.length > 0);

    const tour = await toolGroupTour('qingdao-weihai', 3);
    check('toolGroupTour \u8FD4\u56DE\u7ED3\u6784', !!tour.data);
    check('toolGroupTour tours \u6570\u7EC4', tour.data?.tours?.length > 0);
  }

  // 10) dialogAsync 导出检查
  console.log('\n--- 9. dialogAsync \u5BFC\u51FA ---');
  check('dialogAsync \u5BFC\u51FA', typeof aiAgent.dialogAsync === 'function');

  console.log('\n====================================================');
  console.log('  \u901A\u8FC7: ' + pass + '   \u5931\u8D25: ' + fail);
  console.log(fail === 0 ? '  \uD83C\uDF89 \u5168\u90E8\u6D4B\u8BD5\u901A\u8FC7\uFF01' : '  \u26A0\uFE0F  \u6709\u5931\u8D25\u9879\uFF0C\u8BF7\u68C0\u67E5\u4E0A\u65B9\u8F93\u51FA');
  console.log('====================================================\n');
  process.exit(fail === 0 ? 0 : 1);
})();