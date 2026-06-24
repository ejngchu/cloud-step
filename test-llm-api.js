/* ============================================================
 *  云途 AI · LLM API 连通性测试（两组配置）
 *  运行方式：node test-llm-api.js
 * ============================================================ */

const CONFIGS = [
  {
    label: 'MiniMax-M3 (minnimax.chat)',
    base: 'https://minnimax.chat/v1',
    key: 'gw-8206c42f-7d37-4cc1-85ea-eb49141d2a81',
    model: 'MiniMax-M3'
  },
  {
    label: 'mimo-v2.5-free (opencode.ai)',
    base: 'https://opencode.ai/zen/v1',
    key: 'sk-PF4o36mOOK8rvXVJUDm8a21J346LK0CWep34vuEFT8bbTtT3FloAtYi8ZlGpFB1X',
    model: 'mimo-v2.5-free'
  }
];

let totalPass = 0, totalFail = 0;

function check(label, cond, detail) {
  if (cond) {
    console.log('  \u2713 ' + label + (detail ? '\uff1a' + detail : ''));
    totalPass++;
  } else {
    console.log('  \u2717 ' + label + (detail ? '\uff1a' + detail : ''));
    totalFail++;
  }
}

async function callAPI(cfg, messages, opts) {
  opts = opts || {};
  const body = {
    model: cfg.model,
    messages: messages,
    temperature: typeof opts.temperature === 'number' ? opts.temperature : 0.4,
    max_tokens: opts.maxTokens || 500,
    stream: false
  };
  if (opts.responseFormat) body.response_format = { type: opts.responseFormat };

  const resp = await fetch(cfg.base + '/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + cfg.key,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error('HTTP ' + resp.status + ': ' + text.substring(0, 300));
  }

  return await resp.json();
}

function extractContent(data) {
  if (data.choices && data.choices[0]) {
    const c = data.choices[0];
    let content = null;
    if (c.message && typeof c.message.content === 'string' && c.message.content) content = c.message.content;
    else if (c.message && c.message.reasoning) content = c.message.reasoning;  // MiMo
    else if (c.text) content = c.text;
    // 剥离 <think> 标签
    if (typeof content === 'string') {
      content = content.replace(/<think[\s\S]*?<\/think>/g, '').trim();
    }
    if (content) return content;
  }
  if (data.reply) return data.reply;
  return JSON.stringify(data);
}

async function testConfig(cfg) {
  console.log('\n========================================');
  console.log('\u914D\u7F6E: ' + cfg.label);
  console.log('Endpoint: ' + cfg.base);
  console.log('Model: ' + cfg.model);
  console.log('========================================');

  let ok = true;

  // --- 测试 1：基础问答 ---
  console.log('\n[1] \u57FA\u7840\u95EE\u7B54');
  try {
    const data = await callAPI(cfg, [
      { role: 'user', content: '\u4F60\u597D\uFF0C\u8BF7\u7528\u4E00\u53E5\u8BDD\u56DE\u7B54\uFF1A\u4F60\u662F\u4EC0\u4E48\u6A21\u578B\uFF1F' }
    ], { maxTokens: 200 });
    const content = extractContent(data);
    console.log('  \u54CD\u5E94: ' + content);
    check('\u57FA\u7840\u8FDE\u901A\u6027', !!content && content.length > 0, content.substring(0, 60));
  } catch (err) {
    check('\u57FA\u7840\u8FDE\u901A\u6027', false, err.message);
    ok = false;
  }

  if (!ok) return; // 基础不通就不继续了

  // --- 测试 2：JSON 输出 ---
  console.log('\n[2] JSON \u7ED3\u6784\u5316\u8F93\u51FA');
  try {
    const data = await callAPI(cfg, [
      { role: 'system', content: '\u4F60\u662F\u65C5\u884C\u89C4\u5212\u52A9\u624B\u3002\u4F60\u7684\u6240\u6709\u8F93\u51FA\u5FC5\u987B\u662F\u5408\u6CD5\u7684 JSON \u5BF9\u8C61\uFF0C\u4E0D\u80FD\u6709\u4EFB\u4F55\u989D\u5916\u7684\u6587\u5B57\u3002' },
      { role: 'user', content: '\u8FD4\u56DE\u9752\u5C9B\u4E00\u65E5\u6E38 JSON\uFF1A{"city":"\u9752\u5C9B","spots":[{"name":"\u666F\u70B9\u540D","price":0}],"restaurant":{"name":"\u9910\u5385\u540D","price":80}}' }
    ], { maxTokens: 800, responseFormat: 'json_object' });
    const content = extractContent(data);
    let parsed = null;
    try {
      const firstBrace = content.indexOf('{');
      const firstBracket = content.indexOf('[');
      let s = firstBrace;
      if (s < 0 || (firstBracket >= 0 && firstBracket < s)) s = firstBracket;
      if (s >= 0) {
        const openCh = content[s], closeCh = openCh === '{' ? '}' : ']';
        let depth = 0, inStr = false, esc = false;
        for (let i = s; i < content.length; i++) {
          const ch = content[i];
          if (esc) { esc = false; continue; }
          if (ch === '\\') { esc = true; continue; }
          if (ch === '"') { inStr = !inStr; continue; }
          if (inStr) continue;
          if (ch === openCh) depth++;
          else if (ch === closeCh) {
            depth--;
            if (depth === 0) {
              parsed = JSON.parse(content.substring(s, i + 1));
              break;
            }
          }
        }
      }
    } catch (ex) { console.log('  JSON \u89E3\u6790\u5931\u8D25: ' + ex.message); }
    check('JSON \u89E3\u6790\u6210\u529F', !!parsed, parsed ? JSON.stringify(parsed).substring(0, 80) : '');
    check('city \u5B57\u6BB5', parsed && !!parsed.city, parsed && parsed.city);
    check('spots \u6570\u7EC4', parsed && Array.isArray(parsed.spots), parsed && 'length=' + (parsed.spots||[]).length);
    check('restaurant \u5B57\u6BB5', parsed && !!parsed.restaurant, parsed && parsed.restaurant && parsed.restaurant.name);
  } catch (err) {
    check('JSON \u8F93\u51FA', false, err.message);
  }

  // --- 测试 3：模拟 plannerRequest ---
  console.log('\n[3] \u6A21\u62DF plannerRequest \u884C\u7A0B\u89C4\u5212');
  try {
    const userPrompt = [
      '\u7528\u6237\u53C2\u6570\uFF1A',
      '  destination: qingdao-weihai',
      '  destinationName: \u9752\u5C9B-\u5A01\u6D77',
      '  days: 3, budget: \u00A55000, people: 2, startCity: shanghai',
      '  preferences: {"hasKids":true,"pace":"balanced"}',
      '',
      '\u8BF7\u8FD4\u56DE\u4E25\u683C\u7684 JSON \u5BF9\u8C61\uFF0C\u683C\u5F0F\uFF1A{"reasoning":["\u8BF4\u660E1","\u8BF4\u660E2"],"itinerary":{"days":[{"dayIndex":1,"cityKey":"qingdao","cityName":"\u9752\u5C9B","theme":"\u6D77\u666F\u4E00\u65E5\u6E38","items":[]}]}}'
    ].join('\n');

    const data = await callAPI(cfg, [
      { role: 'system', content: '\u4F60\u662F\u65C5\u884C\u89C4\u5212\u5E08\u3002\u53EA\u80FD\u8FD4\u56DE\u5408\u6CD5\u7684 JSON \u5BF9\u8C61\uFF0C\u4E0D\u8981\u5305\u542B\u4EFB\u4F55\u601D\u8003\u8FC7\u7A0B\u6216\u989D\u5916\u6587\u5B57\u3002JSON \u5FC5\u987B\u4F7F\u7528\u53CC\u5F15\u53F7\uFF0C\u4E0D\u80FD\u88AB\u622A\u65AD\u3002' },
      { role: 'user', content: userPrompt }
    ], { maxTokens: 4000, responseFormat: 'json_object' });
    const content = extractContent(data);
    let parsed = null;
    try {
      const firstBrace = content.indexOf('{');
      const firstBracket = content.indexOf('[');
      let s = firstBrace;
      if (s < 0 || (firstBracket >= 0 && firstBracket < s)) s = firstBracket;
      if (s >= 0) {
        const openCh = content[s], closeCh = openCh === '{' ? '}' : ']';
        let depth = 0, inStr = false, esc = false;
        for (let i = s; i < content.length; i++) {
          const ch = content[i];
          if (esc) { esc = false; continue; }
          if (ch === '\\') { esc = true; continue; }
          if (ch === '"') { inStr = !inStr; continue; }
          if (inStr) continue;
          if (ch === openCh) depth++;
          else if (ch === closeCh) {
            depth--;
            if (depth === 0) {
              parsed = JSON.parse(content.substring(s, i + 1));
              break;
            }
          }
        }
      }
    } catch (ex) { console.log('  JSON \u89E3\u6790\u5931\u8D25: ' + ex.message); }
    if (!parsed) console.log('  \u539F\u59CB\u5185\u5BB9(\u524D500\u5B57\u7B26):', content.substring(0, 500));
    check('plannerRequest \u89E3\u6790\u6210\u529F', !!parsed);
    check('reasoning \u5B57\u6BB5', parsed && (Array.isArray(parsed.reasoning) || (parsed.itinerary && Array.isArray(parsed.itinerary.reasoning))), parsed && 'has reasoning');
    check('itinerary \u5B57\u6BB5', parsed && (parsed.itinerary || (parsed.days && parsed.days.length)));
    const daysArr = (parsed && parsed.itinerary && Array.isArray(parsed.itinerary.days) && parsed.itinerary.days)
      || (parsed && Array.isArray(parsed.days) && parsed.days)
      || (parsed && parsed.days && Array.isArray(parsed.days) && parsed.days);
    check('days \u5B57\u6BB5', Array.isArray(daysArr), daysArr && daysArr.length + ' \u5929');
  } catch (err) {
    check('plannerRequest', false, err.message);
  }

  // --- 测试 4：自由问答 ---
  console.log('\n[4] \u81EA\u7531\u95EE\u7B54 (Chat)');
  try {
    const data = await callAPI(cfg, [
      { role: 'system', content: '\u56DE\u7B54\u7B80\u6D01\uFF0C\u4E0D\u8D85\u8FC7 100 \u5B57\u3002' },
      { role: 'user', content: '\u9752\u5C9B\u6700\u597D\u7684\u65C5\u6E38\u5B63\u8282\u662F\u4EC0\u4E48\u65F6\u5019\uFF1F' }
    ], { maxTokens: 200 });
    const content = extractContent(data);
    console.log('  \u54CD\u5E94: ' + content);
    check('\u81EA\u7531\u95EE\u7B54', !!content && content.length > 10, content.substring(0, 60));
  } catch (err) {
    check('\u81EA\u7531\u95EE\u7B54', false, err.message);
  }
}

(async function () {
  console.log('==============================================');
  console.log('  \u4E91\u9014 AI \u00B7 LLM API \u8FDE\u901A\u6027\u6D4B\u8BD5 (\u4E24\u7EC4\u914D\u7F6E)');
  console.log('==============================================');

  for (const cfg of CONFIGS) {
    await testConfig(cfg);
  }

  console.log('\n====================================================');
  console.log('  \u603B\u8BA1 \u901A\u8FC7: ' + totalPass + '   \u5931\u8D25: ' + totalFail);
  console.log(totalFail === 0 ? '  \uD83C\uDF89 \u5168\u90E8\u901A\u8FC7\uFF01' : '  \u26A0\uFE0F  \u6709\u5931\u8D25\u9879');
  console.log('====================================================\n');
})();