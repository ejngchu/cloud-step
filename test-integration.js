// 快速集成测试脚本 - 模拟浏览器环境
const fs = require('fs');
const path = require('path');

console.log('\n=== 云途 · AI 旅行规划师 - 集成测试 ===\n');

// 1) 测试数据 JSON 文件
const destFiles = ['qingdao-weihai', 'chengdu', 'lijiang-dali'];
const allValid = destFiles.every(f => {
  const p = path.join(__dirname, 'data', f + '.json');
  if (!fs.existsSync(p)) { console.log(`❌ ${f}.json 不存在`); return false; }
  try {
    const json = JSON.parse(fs.readFileSync(p, 'utf-8'));
    if (!json.pois || !Array.isArray(json.pois)) { console.log(`❌ ${f}.json 缺少 pois 数组`); return false; }
    // 验证前 5 个 POI 字段完整性
    const sample = json.pois.slice(0, 5);
    const missing = sample.some(p => !p.name || !p.type || p.lat == null || p.lng == null || p.price == null);
    if (missing) { console.log(`❌ ${f}.json 部分 POI 缺少关键字段`); return false; }
    console.log(`✅ ${f}.json: ${json.pois.length} 个 POI, 字段完整`);
    return true;
  } catch(e) { console.log(`❌ ${f}.json 解析失败: ${e.message}`); return false; }
});

// 2) 测试 JS 文件语法
const jsFiles = ['data-manager.js', 'budget.js', 'engine.js', 'map.js', 'ui-overview.js', 'ui-day.js', 'chat.js', 'app.js'];
const jsOk = jsFiles.every(f => {
  const p = path.join(__dirname, 'js', f);
  try {
    new Function(fs.readFileSync(p, 'utf-8')); // 语法检查
    console.log(`✅ ${f}: 语法 OK`);
    return true;
  } catch(e) { console.log(`❌ ${f}: ${e.message}`); return false; }
});

// 3) 测试 CSS 文件存在性
const cssFiles = ['app.css', 'overview.css', 'day-detail.css', 'chat.css', 'map.css'];
const cssOk = cssFiles.every(f => {
  const p = path.join(__dirname, 'css', f);
  if (!fs.existsSync(p)) { console.log(`❌ ${f} 不存在`); return false; }
  console.log(`✅ ${f}: 存在`);
  return true;
});

// 4) 测试 index.html
const htmlPath = path.join(__dirname, 'index.html');
if (fs.existsSync(htmlPath)) {
  const html = fs.readFileSync(htmlPath, 'utf-8');
  const requiredTags = [
    'data-manager.js', 'budget.js', 'engine.js', 'map.js',
    'ui-overview.js', 'ui-day.js', 'chat.js', 'app.js',
    'app.css', 'overview.css', 'day-detail.css', 'chat.css', 'map.css',
    'chatBody', 'dayCards', 'dayDetail', 'summaryCards'
  ];
  const tagsOk = requiredTags.every(t => html.includes(t));
  console.log(tagsOk ? `✅ index.html: 所有必需 DOM/资源引用都存在` : '❌ index.html 缺少必需标记');
} else {
  console.log('❌ index.html 不存在');
}

console.log('\n=== 测试总结 ===');
console.log(`JSON 数据: ${allValid ? '✅ 通过' : '❌ 失败'}`);
console.log(`JS 语法:   ${jsOk ? '✅ 通过' : '❌ 失败'}`);
console.log(`CSS 文件:  ${cssOk ? '✅ 通过' : '❌ 失败'}`);
console.log(`HTML 入口: ${fs.existsSync(htmlPath) && fs.readFileSync(htmlPath, 'utf-8').includes('data-manager.js') ? '✅ 通过' : '❌ 失败'}`);
console.log('\n测试完成！');
