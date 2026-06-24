/* ============================================================
 *  美团 API 深度测试
 *  验证 token，探索各业务线 API
 * ============================================================ */

const https = require('https');

const MEITUAN_TOKEN = '831ad6957b9d535cbb12f55ae6f55d1b97d4910311c2c9dd8e4ce167610b87de';

const testCases = [
  // 开放平台 OAuth 接口
  {
    name: '[OAuth] 查询授权信息 POST',
    host: 'openapi.meituan.com',
    path: '/oauth/getApprovalInfo',
    method: 'POST',
    body: 'access_token=' + MEITUAN_TOKEN,
    contentType: 'application/x-www-form-urlencoded'
  },
  {
    name: '[OAuth] 获取用户信息 POST',
    host: 'openapi.meituan.com',
    path: '/oauth/userinfo',
    method: 'POST',
    body: 'access_token=' + MEITUAN_TOKEN,
    contentType: 'application/x-www-form-urlencoded'
  },

  // 外卖开放平台
  {
    name: '[外卖] 门店列表',
    host: 'waimaiopen.meituan.com',
    path: '/api/v1/poi/list?access_token=' + MEITUAN_TOKEN,
    method: 'GET',
  },
  {
    name: '[外卖] 订单列表',
    host: 'waimaiopen.meituan.com',
    path: '/api/v1/order/list?access_token=' + MEITUAN_TOKEN,
    method: 'GET',
  },

  // 到店餐饮
  {
    name: '[到店餐饮] 门店查询',
    host: 'api-open-cater.meituan.com',
    path: '/api/v1/poi/query?appAuthToken=' + MEITUAN_TOKEN,
    method: 'GET',
  },

  // 美团团购（酒店/景点可能在这里）
  {
    name: '[团购] 商品列表',
    host: 'api-open.dianping.com',
    path: '/api/v1/deal/list?access_token=' + MEITUAN_TOKEN,
    method: 'GET',
  },

  // 酒店 API
  {
    name: '[酒店] 酒店搜索',
    host: 'hotel.open.meituan.com',
    path: '/api/v1/hotel/search?cityId=1&access_token=' + MEITUAN_TOKEN,
    method: 'GET',
  },
];

function testCase(tc) {
  return new Promise((resolve) => {
    const options = {
      hostname: tc.host,
      port: 443,
      path: tc.path,
      method: tc.method,
      headers: {}
    };

    if (tc.contentType) {
      options.headers['Content-Type'] = tc.contentType;
    }
    if (tc.body) {
      options.headers['Content-Length'] = Buffer.byteLength(tc.body);
    }

    const startTime = Date.now();
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        const duration = Date.now() - startTime;
        let parsed = null;
        try {
          parsed = JSON.parse(data);
        } catch (e) {
          parsed = data.substring(0, 200);
        }
        resolve({
          name: tc.name,
          status: res.statusCode,
          duration: duration + 'ms',
          data: parsed
        });
      });
    });

    req.on('error', (e) => {
      resolve({
        name: tc.name,
        error: e.message,
        data: null
      });
    });

    if (tc.body) {
      req.write(tc.body);
    }
    req.end();
  });
}

async function main() {
  console.log('=== 美团 API 深度测试 ===');
  console.log('Token:', MEITUAN_TOKEN.substring(0, 30) + '...');
  console.log('');

  for (const tc of testCases) {
    console.log(`测试: ${tc.name}`);
    const result = await testCase(tc);
    if (result.error) {
      console.log('  ❌ 错误:', result.error);
    } else {
      console.log('  状态码:', result.status, '| 耗时:', result.duration);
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
