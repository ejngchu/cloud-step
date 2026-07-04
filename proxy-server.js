/* ============================================================
 *  云途 AI · 本地 API 代理服务器
 *  解决浏览器 CORS 跨域限制
 *  运行方式：node proxy-server.js
 *  访问地址：http://localhost:3001/
 * ============================================================ */

const http = require('http');
const https = require('https');
const url = require('url');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const os = require('os');

const PORT = 3001;
const API_BASE = 'https://v2.aicodee.com/v1';

const MINIMAX_API_KEY = process.env.MINIMAX_API_KEY || 'sk-2d582088a6301debd266daa07bc1df96';
const MINIMAX_HOST = 'v2.aicodee.com';

// ============ 文件日志持久化 ============
const LOG_DIR = path.join(__dirname, 'logs');
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

/**
 * 写入文件日志（按日期分文件）
 * @param {string} level - INFO/WARN/ERROR
 * @param {string} source - 来源（proxy/flyai/llm/amap）
 * @param {string} message - 日志内容
 * @param {*} data - 附加数据
 */
function writeLog(level, source, message, data) {
  const ts = new Date().toISOString();
  const dateStr = ts.slice(0, 10); // YYYY-MM-DD
  const logFile = path.join(LOG_DIR, `server-${dateStr}.log`);
  const levelName = (level || 'INFO').toUpperCase();
  const prefix = `[${ts}] [${levelName}] [${source}]`;
  let line = `${prefix} ${message}`;
  if (data !== undefined && data !== null) {
    try {
      const dataStr = typeof data === 'string' ? data : JSON.stringify(data);
      // 限制单条日志数据长度，避免文件过大
      line += ' ' + (dataStr.length > 2000 ? dataStr.slice(0, 2000) + '...(truncated)' : dataStr);
    } catch {}
  }
  line += '\n';
  // 异步写入，不阻塞响应
  fs.appendFile(logFile, line, (err) => {
    if (err) console.error('[Logger] 写入文件失败:', err.message);
  });
}

// 包装 console，同时输出到文件
const _origLog = console.log;
const _origWarn = console.warn;
const _origError = console.error;
console.log = (...args) => { _origLog(...args); writeLog('INFO', 'proxy', args.map(a => typeof a === 'object' ? JSON.stringify(a) : a).join(' ')); };
console.warn = (...args) => { _origWarn(...args); writeLog('WARN', 'proxy', args.map(a => typeof a === 'object' ? JSON.stringify(a) : a).join(' ')); };
console.error = (...args) => { _origError(...args); writeLog('ERROR', 'proxy', args.map(a => typeof a === 'object' ? JSON.stringify(a) : a).join(' ')); };

// API 端点配置
const API_PROXY = {
  // 高德地图 API
  'amap': {
    host: 'restapi.amap.com',
    port: 443,
    protocol: 'https'
  },
  // 12306 API（通过第三方接口）
  'railway': {
    host: 'api.railway.com', // 需替换为实际 12306 接口
    port: 443,
    protocol: 'https'
  }
};

const server = http.createServer((req, res) => {
  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;
  const query = parsedUrl.query;

  // CORS 预检请求统一处理
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
    });
    res.end();
    return;
  }

  // 静态资源
  if (pathname === '/' || pathname === '/index.html') {
    const html = fs.readFileSync('./index.html', 'utf-8');
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
    return;
  }

  // 根目录下的 HTML 测试页面（如 test-dialog.html）
  if (pathname.endsWith('.html') && pathname.split('/').length === 2) {
    const rootDir = path.resolve('.');
    const filePath = path.resolve('.' + pathname);
    if (!filePath.startsWith(rootDir)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(content);
    } catch (e) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    }
    return;
  }

  if (pathname.startsWith('/js/') || pathname.startsWith('/css/') || pathname.startsWith('/data/') || pathname.startsWith('/assets/')) {
    // 防止路径穿越：解析最终路径并确保在允许的根目录内
    const rootDir = path.resolve('.');
    const filePath = path.resolve('.' + pathname);
    if (!filePath.startsWith(rootDir)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    try {
      const content = fs.readFileSync(filePath);
      const ext = pathname.split('.').pop();
      const contentType = {
        'js': 'application/javascript',
        'css': 'text/css',
        'json': 'application/json',
        'html': 'text/html',
        'png': 'image/png',
        'jpg': 'image/jpeg',
        'svg': 'image/svg+xml',
        'md': 'text/markdown; charset=utf-8'
      }[ext] || 'application/octet-stream';
      // 调试阶段：js/html/css 等静态资源禁用缓存，确保浏览器每次加载最新代码
      // （避免修改 agent.js 后浏览器仍使用旧缓存，导致修复不生效）
      const cacheHeaders = {};
      if (ext === 'js' || ext === 'html' || ext === 'css') {
        cacheHeaders['Cache-Control'] = 'no-cache, no-store, must-revalidate';
        cacheHeaders['Pragma'] = 'no-cache';
        cacheHeaders['Expires'] = '0';
      }
      res.writeHead(200, { 'Content-Type': contentType, ...cacheHeaders });
      res.end(content);
    } catch (e) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    }
    return;
  }

  // LLM API 代理
  if (pathname.startsWith('/zen/')) {
    proxyHttps(req, res, 'opencode.ai', 443, pathname + (query ? '?' + new URLSearchParams(query).toString() : ''));
    return;
  }

  // MiniMax LLM API 代理（统一路由：前端走 /api/llm/* → minnimax.chat/v1/*）
  // 服务端注入 Authorization 头，前端无需也无法读取 Key
  if (pathname.startsWith('/api/llm/')) {
    const llmPath = pathname.replace('/api/llm/', '/') + (query ? '?' + new URLSearchParams(query).toString() : '');
    proxyLlm(req, res, llmPath);
    return;
  }

  // 高德地图 API 代理
  if (pathname.startsWith('/api/amap/')) {
    const amapPath = pathname.replace('/api/amap/', '/v3/') + (query ? '?' + new URLSearchParams(query).toString() : '');
    proxyHttps(req, res, 'restapi.amap.com', 443, amapPath);
    return;
  }

  // 12306 火车票查询代理（模拟）
  if (pathname.startsWith('/api/railway/query')) {
    handleRailwayQuery(req, res, query);
    return;
  }

  // FlyAI CLI 代理
  if (pathname.startsWith('/api/flyai/')) {
    handleFlyaiRequest(req, res, query, pathname);
    return;
  }

  // GET /api/logs — 查看服务端日志（支持 ?file=server-2026-06-25.log&lines=200）
  if (pathname === '/api/logs' && req.method === 'GET') {
    const file = query.file || '';
    const lines = parseInt(query.lines) || 200;
    try {
      let content;
      if (file) {
        const safeName = path.basename(file);
        if (!/^[\w.-]+\.log$/.test(safeName)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid filename' }));
          return;
        }
        const filePath = path.join(LOG_DIR, safeName);
        content = fs.readFileSync(filePath, 'utf-8');
        const allLines = content.split('\n').filter(Boolean);
        content = allLines.slice(-lines).join('\n');
      } else {
        const files = fs.readdirSync(LOG_DIR)
          .filter(f => f.endsWith('.log'))
          .map(f => {
            const stat = fs.statSync(path.join(LOG_DIR, f));
            return { name: f, size: stat.size, mtime: stat.mtime.toISOString() };
          })
          .sort((a, b) => b.mtime.localeCompare(a.mtime));
        content = JSON.stringify(files, null, 2);
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end(content);
    } catch (e) {
      res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // AGENTS.md / SOUL.md 静态文件
  if (pathname === '/AGENTS.md' || pathname === '/SOUL.md') {
    try {
      const content = fs.readFileSync('.' + pathname, 'utf-8');
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      res.end(content);
    } catch (e) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

/**
 * MiniMax LLM API 代理（注入服务端保存的 API Key）
 * 注意：LLM 请求耗时较长（30-180s），需设置足够大的超时
 */
function proxyLlm(req, res, llmPath) {
  const startTime = Date.now();
  const reqId = startTime.toString(36);

  // 收集请求体（用于计算真实 content-length，避免 chunked 传输问题）
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const bodyLen = body.length;

    const headers = {
      'Authorization': 'Bearer ' + MINIMAX_API_KEY,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Accept': 'application/json',
    };

    // 仅透传必要的请求头
    // 注意：不透传 accept-encoding，避免上游返回 gzip 压缩响应导致 proxy-server 无法解析日志
    const passthroughHeaders = ['user-agent'];
    for (const [key, value] of Object.entries(req.headers)) {
      const lk = key.toLowerCase();
      if (passthroughHeaders.includes(lk)) headers[key] = value;
    }

    const options = {
      hostname: MINIMAX_HOST,
      port: 443,
      path: '/v1' + llmPath,
      method: req.method,
      headers,
    };

    // 解析请求体的关键字段（max_tokens / model / messages 摘要），用于诊断截断
    let reqInfo = { maxTokens: null, model: null, msgCount: 0, lastMsgLen: 0 };
    try {
      const reqJson = JSON.parse(body.toString('utf-8'));
      reqInfo.maxTokens = reqJson.max_tokens ?? null;
      reqInfo.model = reqJson.model || null;
      reqInfo.msgCount = Array.isArray(reqJson.messages) ? reqJson.messages.length : 0;
      const lastMsg = reqJson.messages?.[reqJson.messages.length - 1];
      reqInfo.lastMsgLen = lastMsg?.content?.length || 0;
      reqInfo.hasJsonFmt = !!reqJson.response_format;
    } catch (e) {
      reqInfo.parseError = e.message;
    }
    console.log(`[LLM Proxy #${reqId}] → ${req.method} ${options.path} | body: ${bodyLen} bytes | max_tokens=${reqInfo.maxTokens} | msgs=${reqInfo.msgCount} | lastMsgLen=${reqInfo.lastMsgLen} | jsonFmt=${reqInfo.hasJsonFmt}`);

    const proxyReq = https.request(options, (proxyRes) => {
      const duration = Date.now() - startTime;
      console.log(`[LLM Proxy #${reqId}] ← ${proxyRes.statusCode} | ${duration}ms | headers:`, JSON.stringify(proxyRes.headers).substring(0, 200));

      const corsHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      };

      // 收集完整响应体后再发送（避免 chunked 传输被前端 fetch 误判截断）
      const respChunks = [];
      proxyRes.on('data', chunk => respChunks.push(chunk));
      proxyRes.on('end', () => {
        const respBody = Buffer.concat(respChunks);
        const respHeaders = { ...proxyRes.headers, ...corsHeaders };
        // 用实际收到的 body 长度替换 content-length，确保前端能完整读取
        respHeaders['content-length'] = String(respBody.length);
        delete respHeaders['transfer-encoding']; // 已缓冲完整 body，不再需要 chunked
        if (!res.headersSent) {
          res.writeHead(proxyRes.statusCode, respHeaders);
          res.end(respBody);
          console.log(`[LLM Proxy #${reqId}] 响应完成 | body: ${respBody.length} bytes`);

          // 解析响应体的 finish_reason / usage，诊断是否因 max_tokens 截断
          try {
            const respJson = JSON.parse(respBody.toString('utf-8'));
            const choice = respJson.choices?.[0];
            const usage = respJson.usage || {};
            const content = choice?.message?.content || '';
            const finishReason = choice?.finish_reason;
            console.log(`[LLM Proxy #${reqId}] finish_reason=${finishReason} | usage: prompt=${usage.prompt_tokens} completion=${usage.completion_tokens} total=${usage.total_tokens} | contentLen=${content.length}`);
            if (finishReason === 'length') {
              console.warn(`[LLM Proxy #${reqId}] ⚠️ 输出被截断（finish_reason=length）！当前 max_tokens=${reqInfo.maxTokens}，实际输出 completion_tokens=${usage.completion_tokens}`);
            }
            // 429 限流时保存完整请求体到文件，方便手动复现测试
            if (proxyRes.statusCode === 429) {
              try {
                const reqBodyPath = path.join(LOG_DIR, `429-request-${reqId}-${Date.now()}.json`);
                fs.writeFileSync(reqBodyPath, body.toString('utf-8'));
                console.warn(`[LLM Proxy #${reqId}] ⚠️ 429 限流！请求体已保存到: ${reqBodyPath}`);
              } catch (e) {
                console.error(`[LLM Proxy #${reqId}] 保存 429 请求体失败:`, e.message);
              }
            }
            // 记录响应内容首尾，用于判断方案是否完整
            const previewHead = content.substring(0, 120).replace(/\n/g, ' ');
            const previewTail = content.substring(Math.max(0, content.length - 200)).replace(/\n/g, ' ');
            console.log(`[LLM Proxy #${reqId}] 内容开头: ${previewHead}`);
            console.log(`[LLM Proxy #${reqId}] 内容结尾: ${previewTail}`);
          } catch (e) {
            console.warn(`[LLM Proxy #${reqId}] 响应体 JSON 解析失败，无法记录 finish_reason:`, e.message);
          }
        }
      });
      proxyRes.on('error', (e) => {
        console.error(`[LLM Proxy #${reqId}] 上游响应读取错误:`, e.message);
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ error: { message: 'Upstream response error: ' + e.message } }));
        }
      });
    });

    // LLM 请求可能需要 5-10 分钟（长行程生成 + MiniMax-M3 推理模型思考时间长），设 600s 超时
    proxyReq.setTimeout(600000, () => {
      console.error(`[LLM Proxy #${reqId}] 请求超时（600s）`);
      proxyReq.destroy(new Error('LLM upstream timeout (600s)'));
    });

    proxyReq.on('error', (e) => {
      const duration = Date.now() - startTime;
      console.error(`[LLM Proxy #${reqId}] 错误 (${duration}ms):`, e.message);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: { message: 'LLM proxy error: ' + e.message, code: 502 } }));
      }
    });

    // 发送已收集的请求体
    proxyReq.write(body);
    proxyReq.end();
  });

  // 处理客户端中断（浏览器 ERR_ABORTED 时触发）
  req.on('error', (e) => {
    console.error(`[LLM Proxy #${reqId}] 客户端请求错误:`, e.message);
  });
}

/**
 * HTTPS 代理
 */
function proxyHttps(req, res, hostname, port, path) {
  const options = {
    hostname,
    port,
    path,
    method: req.method,
    headers: {}
  };

  for (const [key, value] of Object.entries(req.headers)) {
    if (key === 'host' || key === 'origin' || key === 'referer') continue;
    options.headers[key] = value;
  }

  const proxyReq = https.request(options, (proxyRes) => {
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    };
    const headers = { ...proxyRes.headers, ...corsHeaders };
    res.writeHead(proxyRes.statusCode, headers);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (e) => {
    console.error('[Proxy] HTTPS 代理错误:', e.message);
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('Proxy error: ' + e.message);
  });

  req.pipe(proxyReq);
}

/**
 * 12306 火车票查询（模拟）
 * 实际需要对接真实 API，这里返回模拟数据
 */
function handleRailwayQuery(req, res, query) {
  const { from, to, date } = query;

  console.log('[Railway] 查询请求:', from, '→', to, '日期:', date);

  // 模拟火车票数据（实际应调用 12306 API）
  const mockTrains = [
    {
      train_no: 'G4567',
      train_type: '高铁',
      departure_time: '08:00',
      arrival_time: '12:30',
      duration_hours: 4.5,
      price: 340,
      seat_type: '二等座',
      from_station: from,
      to_station: to
    },
    {
      train_no: 'D9876',
      train_type: '动车',
      departure_time: '09:30',
      arrival_time: '14:00',
      duration_hours: 4.5,
      price: 280,
      seat_type: '二等座',
      from_station: from,
      to_station: to
    },
    {
      train_no: 'K1234',
      train_type: '普快',
      departure_time: '10:00',
      arrival_time: '18:00',
      duration_hours: 8,
      price: 120,
      seat_type: '硬座',
      from_station: from,
      to_station: to
    }
  ];

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };

  res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders });
  res.end(JSON.stringify({
    success: true,
    data: mockTrains,
    source: 'mock',
    note: '（模拟数据，实际需对接 12306 API）'
  }));
}

/**
 * FlyAI CLI 代理
 * 路由：/api/flyai/{train|flight|hotel|poi|keyword|aisearch}
 */
function handleFlyaiRequest(req, res, query, pathname) {
  const endpoint = pathname.replace('/api/flyai/', '');

  // 端点 → CLI 命令映射
  const cmdMap = {
    'train': 'search-train',
    'flight': 'search-flight',
    'hotel': 'search-hotel',
    'poi': 'search-poi',
    'keyword': 'keyword-search',
    'aisearch': 'ai-search',
  };

  const cliCmd = cmdMap[endpoint];
  if (!cliCmd) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 1, message: `未知端点: ${endpoint}` }));
    return;
  }

  // 构造 CLI 参数数组
  // 前端用 camelCase（cityName），CLI 用 kebab-case（--city-name），需要转换
  function camelToKebab(str) {
    return str.replace(/([a-z0-9]|(?=[A-Z]))([A-Z])/g, '$1-$2').toLowerCase();
  }

  const args = [cliCmd];
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') {
      args.push(`--${camelToKebab(key)}`);
      args.push(String(value));
    }
  }

  console.log('[FlyAI] 执行: flyai', args.join(' '));
  console.log('[FlyAI] 完整请求参数:', JSON.stringify(query));

  // ai-search 和 keyword-search 需要更长超时（可能 60s+）
  const longTimeoutEndpoints = ['aisearch', 'keyword'];
  const timeout = longTimeoutEndpoints.includes(endpoint) ? 120000 : 30000;

  // Windows 上 flyai 是 .ps1 PowerShell 脚本，需要通过 powershell.exe 执行
  const isWindows = os.platform() === 'win32';
  let cmd, cmdArgs;

  if (isWindows) {
    cmd = 'powershell.exe';
    cmdArgs = [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-Command', `flyai ${args.map(a => `"${a.replace(/"/g, '`"')}"`).join(' ')}`
    ];
  } else {
    cmd = 'flyai';
    cmdArgs = args;
  }

  const child = spawn(cmd, cmdArgs, { timeout, maxBuffer: 1024 * 1024 * 10 });
  let stdout = '';
  let stderr = '';

  child.stdout.on('data', (data) => { stdout += data.toString(); });
  child.stderr.on('data', (data) => { stderr += data.toString(); });

  child.on('error', (err) => {
    console.error('[FlyAI] 启动错误:', err.message);
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    res.writeHead(500, { 'Content-Type': 'application/json', ...corsHeaders });
    res.end(JSON.stringify({ status: 1, message: err.message }));
  });

  child.on('close', (code) => {
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    // ===== 完整响应日志 =====
    console.log('[FlyAI] 响应 - 端点:', endpoint, '| 退出码:', code);
    if (stderr.trim()) {
      console.log('[FlyAI] stderr (前500字):', stderr.trim().substring(0, 500));
    }
    const stdoutLen = stdout.trim().length;
    console.log('[FlyAI] stdout 长度:', stdoutLen, '字节');
    if (stdoutLen > 0) {
      // 对于 aisearch/keyword，记录前200字预览；对于其他，记录完整内容
      const preview = endpoint === 'aisearch' || endpoint === 'keyword'
        ? stdout.trim().substring(0, 200).replace(/\n/g, ' ')
        : stdout.trim().substring(0, 1000);
      console.log('[FlyAI] stdout 预览:', preview);
    }
    // ========================

    // stderr 的 "Assertion failed" 是已知问题，不影响 stdout
    if (code !== 0 && !stdout.trim()) {
      console.error('[FlyAI] 执行错误 (code:', code, '):', stderr.trim());
      res.writeHead(500, { 'Content-Type': 'application/json', ...corsHeaders });
      res.end(JSON.stringify({ status: 1, message: stderr.trim() || `Exit code ${code}` }));
      return;
    }

    try {
      // 尝试解析 stdout 为 JSON
      const trimmed = stdout.trim();
      let json;

      try {
        json = JSON.parse(trimmed);
      } catch (e) {
        // 解析失败，按纯文本处理（仅 aisearch/keyword）
        if (endpoint === 'aisearch' || endpoint === 'keyword') {
          console.log('[FlyAI] 纯文本响应，长度:', trimmed.length);
          res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders });
          res.end(JSON.stringify({ status: 0, data: trimmed }));
          return;
        }
        throw e;
      }

      // FlyAI CLI 统一返回结构：{ status, data, message, systemMessage }
      // 提取内部的 data 字段返回给前端，简化前端处理
      const flyaiStatus = json.status ?? 0;
      const flyaiData = json.data !== undefined ? json.data : json;
      const flyaiMessage = json.message || '';

      if (flyaiStatus !== 0) {
        console.warn('[FlyAI] API 返回错误:', flyaiMessage);
        res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders });
        res.end(JSON.stringify({ status: flyaiStatus, message: flyaiMessage, data: flyaiData }));
        return;
      }

      // ===== 成功响应日志 =====
      const dataType = typeof flyaiData;
      const dataLen = dataType === 'string' ? flyaiData.length : JSON.stringify(flyaiData).length;
      console.log('[FlyAI] 成功响应 - 端点:', endpoint, '| 数据类型:', dataType, '| 数据长度:', dataLen, '字节');
      // ========================

      res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders });
      res.end(JSON.stringify({ status: 0, data: flyaiData }));
    } catch (parseErr) {
      console.error('[FlyAI] JSON 解析失败:', parseErr.message);
      res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders });
      res.end(JSON.stringify({ status: 1, message: 'JSON 解析失败: ' + parseErr.message, raw: stdout.trim().substring(0, 500) }));
    }
  });
}

server.listen(PORT, () => {
  console.log('=== 云途 AI 代理服务器 ===');
  console.log('访问地址: http://localhost:' + PORT + '/');
  console.log('LLM API: http://localhost:' + PORT + '/zen/v1/chat/completions');
  console.log('高德 API: http://localhost:' + PORT + '/api/amap/...');
  console.log('12306 API: http://localhost:' + PORT + '/api/railway/query');
  console.log('FlyAI API: http://localhost:' + PORT + '/api/flyai/{train|flight|hotel|poi|keyword|aisearch}');
  console.log('============================');
});