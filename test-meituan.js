/* ============================================================
 *  美团 API 测试脚本
 *  验证 token 有效性，探索可用接口
 * ============================================================ */

const https = require('https');

const MEITUAN_TOKEN = '831ad6957b9d535cbb12f55ae6f55d1b97d4910311c2c9dd8e4ce167610b87de';

// 测试的端点列表
const testEndpoints = [
  {
    name: 'OAuth - 获取用户信息',
    path: '/oauth/userinfo',
    method: 'GET',
    params: { access_token: MEITUAN_TOKEN }
  },
  {
    name: '商家 - 店铺列表',
    path: '/poi/getbaseinfo',
    method: 'GET',
    params: { access_token: MEITUAN_TOKEN }
  },
  {
    name: '酒店 - 搜索',
    path: '/hotel/search',
    method: 'GET',
    params: { access_token: MEITUAN_TOKEN, city: '青岛' }
  },
];

function testEndpoint(endpoint) {
  return new Promise((resolve) => {
    const queryStr = new URLSearchParams(endpoint.params).toString();
    const options = {
      hostname: 'openapi.meituan.com',
      port: 443,
      path: endpoint.path + '?' + queryStr,
      method: endpoint.method,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      }
    };

    const startTime = Date.now();
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        const duration = Date.now() - startTime;
        try {
          const json = JSON.parse(data);
          resolve({
            name: endpoint.name,
            status: res.statusCode,
            duration: duration + 'ms',
            data: json
          });
        } catch (e) {
          resolve({
            name: endpoint.name,
            status: res.statusCode,
            duration: duration + 'ms',
            data: data.substring(0, 200)
          });
        }
      });
    });

    req.on('error', (e) => {
      resolve({
        name: endpoint.name,
        error: e.message,
        data: null
      });
    });

    req.end();
  });
}

async function main() {
  console.log('=== 美团 API 测试开始 ===');
  console.log('Token:', MEITUAN_TOKEN.substring(0, 20) + '...');
  console.log('');

  for (const ep of testEndpoints) {
    console.log(`测试: ${ep.name} (${ep.path})`);
    const result = await testEndpoint(ep);
    if (result.error) {
      console.log('  ❌ 错误:', result.error);
    } else {
      console.log('  状态码:', result.status);
      console.log('  耗时:', result.duration);
      if (typeof result.data === 'object') {
        console.log('  响应:', JSON.stringify(result.data).substring(0, 300));
      } else {
        console.log('  响应:', String(result.data).substring(0, 300));
      }
    }
    console.log('');
  }

  console.log('=== 测试结束 ===');
}

main();
