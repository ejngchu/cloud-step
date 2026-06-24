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
const API_BASE = 'https://opencode.ai';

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
      res.writeHead(200, { 'Content-Type': contentType });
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