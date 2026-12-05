const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const createTencentApiMode = require('./tencent-api-mode');

(async () => {
  const mode = createTencentApiMode({
    browserMode: {}, event: () => {}, persist: () => {}, adjustedNow: () => Date.now(), validateTarget: async () => {},
  });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE_PATH, args: ['--no-sandbox'] });
  try {
    const context = await browser.newContext();
    await context.addCookies([{ name: 'skey', value: 'test-skey', domain: '.tencent.com', path: '/' }]);
    await context.addInitScript(`window.__latestCsrf = null;`);
    const page = await context.newPage();
    const serverOffset = 123;
    await page.route('**/act-api.cloud.tencent.com/**', route => {
      const url = route.request().url();
      let body = {};
      if (url.endsWith('/dianshi/get-now')) body = { code: 0, msg: 'ok', data: Date.now() + serverOffset };
      else if (url.endsWith('/dianshi/query-seckill-by-date')) body = { code: 0, data: { flashResult: {
        '2026-12-01': [{ id: 7, start_time: '10:00:00', end_time: '10:00:30', sales: [{
          act_id: 123456789012345, product_name: 'lighthouse_v5', goods_name: '轻量4核4G3M',
        }] }],
      } } };
      else if (url.endsWith('/dianshi/query-price')) body = { code: 0, data: [{ act_id: 123456789012345, real_cost: 3800 }] };
      else if (url.endsWith('/dianshi/check-available')) body = { code: 0, data: [{ user_available: 1, idcard_available: 1, total_num: 1, quota: { 8: { sku: { available: 3 } } } }] };
      else if (url.endsWith('/dianshi/do-goods')) body = { code: 1101001, msg: '抱歉，秒杀尚未开始' };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body), headers: { 'access-control-allow-origin': 'https://cloud.tencent.com', 'access-control-allow-credentials': 'true' } });
    });
    await page.route('https://cloud.tencent.com/act/pro/test', route => route.fulfill({
      status: 200, contentType: 'text/html',
      body: '<html><body><script>var x={"big_activity_id":"166111704417621"};</script></body></html>',
    }));
    await page.goto('https://cloud.tencent.com/act/pro/test');
    assert.ok(await mode._apiPost(page, '/dianshi/get-now', {}).then(r => r.code === 0));
    const time = await mode._syncTime(page);
    assert.ok(Math.abs(time.offsetMs - serverOffset) <= 20, `offset ${time.offsetMs}`);
    const task = { regions: [8], productType: 'lighthouse_v5', expectedPriceFen: 3800 };
    const discovered = await mode._discoverGoods(page, task);
    assert.equal(discovered.goods.act_id, 123456789012345);
    assert.equal(discovered.goods.activity_id, 166111704417621);
    assert.equal(discovered.goods.price.real_cost, 3800);
    const qualify = await mode._checkQualify(page, discovered.goods, [8]);
    assert.equal(qualify.ok, true);
    assert.equal(qualify.quota['8'], 3);
    const preview = await mode._doGoods(page, discovered.goods, 8, 1);
    assert.equal(preview.code, 1101001);
    console.log(`PASS: Tencent server time (+${time.offsetMs}ms), activity/product discovery, price check, qualification, preview`);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
