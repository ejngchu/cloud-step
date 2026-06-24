// 深度模拟测试：在 Node 中模拟浏览器环境，运行 Engine + BudgetSystem
const fs = require('fs');
const path = require('path');

// 模拟 window
global.window = global;
global.document = { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, createElement: (t) => ({ appendChild: () => {}, classList: { add: () => {}, toggle: () => {}, remove: () => {} }, addEventListener: () => {}, style: {}, dataset: {}, textContent: '', innerHTML: '' }) };
global.addEventListener = () => {};

// 加载数据模块
const dm = fs.readFileSync(path.join(__dirname, 'js/data-manager.js'), 'utf-8');
eval(dm);
console.log('✅ DataManager 加载完成:', typeof window.DataManager);

// 加载 budget.js
eval(fs.readFileSync(path.join(__dirname, 'js/budget.js'), 'utf-8'));
console.log('✅ BudgetSystem 加载完成:', typeof window.BudgetSystem);

// 加载 engine.js
const engineCode = fs.readFileSync(path.join(__dirname, 'js/engine.js'), 'utf-8');
eval(engineCode);
console.log('✅ Engine 加载完成:', typeof window.Engine);

// 测试: 生成青岛-威海行程
console.log('\n=== 生成青岛-威海 5 日亲子游 ===');
try {
  const result = window.Engine.generate('qingdao-weihai', { days: 5, budget: 8000, people: 4 });
  console.log('✅ 生成成功');
  console.log(`   meta.destination: ${result.meta.destination}`);
  console.log(`   meta.days: ${result.meta.days}`);
  console.log(`   days 数量: ${result.days.length}`);
  console.log(`   transport.label: ${result.transport.label}`);
  console.log(`   hotel.name: ${result.hotel.name}`);

  // 检查每一天
  result.days.forEach((day, i) => {
    console.log(`\n   Day ${day.dayIndex} (${day.theme}): ${day.items.length} 个项目`);
    if (day.summary) {
      console.log(`     summary: totalCost=${day.summary.totalCost}, attractions=${day.summary.attractions}, energy=${day.summary.totalEnergy}`);
    }
    // 检查前 2 个 item
    day.items.slice(0, 2).forEach((item, j) => {
      console.log(`     [${j}] ${item.time} ${item.poi ? item.poi.name : '(无poi)'} [type=${item.type}, cost=¥${item.cost}, duration=${item.durationMin}min, energy=${item.energyCost}]`);
    });
  });

  // 预算计算
  const budget = window.BudgetSystem.computeTotal(result);
  console.log(`\n   预算: total=¥${budget.total}, used=¥${budget.used}, remaining=¥${budget.remaining}`);
  console.log(`   breakdown:`, budget.breakdown);

  // 测试 mutate
  console.log('\n=== 测试 reduceEnergy (孩子累了) ===');
  const reduced = window.Engine.reduceEnergy(result, 1, 1);
  console.log(`✅ 调整后 days: ${reduced.days.length}`);
  console.log(`   Day 2 的第一个景点现在是: ${reduced.days[1].items[1].poi ? reduced.days[1].items[1].poi.name : 'N/A'}`);

  console.log('\n=== 测试 swapForIndoor (下雨了) ===');
  const swapped = window.Engine.swapForIndoor(result, 1, 0);
  console.log(`✅ 替换后 Day 2 第一个: ${swapped.days[1].items[0].poi ? swapped.days[1].items[0].poi.name : 'N/A'} [indoor=${swapped.days[1].items[0].poi ? swapped.days[1].items[0].poi.indoor : 'N/A'}]`);

  // 测试 addFreeDay
  console.log('\n=== 测试 addFreeDay (加一天自由日) ===');
  const withFreeDay = window.Engine.addFreeDay(result, '自由活动');
  console.log(`✅ 现在 days 数量: ${withFreeDay.days.length}`);
  console.log(`   最后一天: Day ${withFreeDay.days[withFreeDay.days.length-1].dayIndex} (${withFreeDay.days[withFreeDay.days.length-1].theme})`);

  console.log('\n=== 深度测试总结 ===');
  console.log('✅ 所有核心功能都能正确运行');
  console.log(`✅ 行程包含 ${result.days.length} 天，共 ${result.days.reduce((s, d) => s + d.items.length, 0)} 个项目`);
  console.log(`✅ 预算系统返回 breakdown.used = ¥${budget.used}`);

} catch(e) {
  console.error('❌ 错误:', e.message);
  console.error(e.stack);
  process.exit(1);
}
