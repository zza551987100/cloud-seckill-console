const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const createBrowserMode = require('./browser-mode');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-mode-test-'));
  const key = crypto.randomBytes(32);
  const encrypt = value => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.');
  };
  const decrypt = value => {
    const [iv, tag, data] = value.split('.').map(item => Buffer.from(item, 'base64'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  };
  const mode = createBrowserMode({
    dataDir: dir, encrypt, decrypt, event: () => {}, persist: () => {}, adjustedNow: () => Date.now(),
    validateTarget: async url => { const host = new URL(url).hostname; if (!/(?:^|\.)(?:tencent|aliyun)\.com$/i.test(host)) throw Error('bad host'); },
  });
  try {
    for (const provider of ['aliyun', 'tencent']) {
      const status = await mode.startLogin(provider);
      assert.equal(status.active, true);
      assert.equal(status.provider, provider);
      const image = await mode.loginScreenshot();
      assert.ok(image?.length > 1000, 'login screenshot should not be empty');
      fs.writeFileSync(`${provider}-login-test.png`, image);
      assert.equal(await mode.typeLogin('123456'), true);
      await assert.rejects(() => mode.saveLogin(), /登录尚未完成|没有拿到|重定向到登录页/);
      await mode.cancelLogin();
      assert.equal(mode.loginStatus().active, false);
    }
    const { chromium } = require('playwright-core');
    const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE_PATH, args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage();
      await page.setContent('<div>其他商品<button>立即抢购</button></div><div>2核2G 轻量应用服务器<button id="target">立即抢购</button></div>');
      const task = { status: 'running', buttonText: '立即抢购', productKeyword: '2核2G', waitButtonMs: 3000 };
      const clicked = await mode._clickWhenReady(page, task);
      assert.equal(clicked.found, true);
      assert.equal(await page.getAttribute('#target', 'data-clicked'), null);
      assert.equal(await page.evaluate(() => window.clicked), undefined);
      await page.evaluate(() => document.getElementById('target').addEventListener('click', () => { window.clicked = true; }));
      await mode._clickWhenReady(page, task);
      assert.equal(await page.evaluate(() => window.clicked), true);
      await page.setContent('<div id="host"></div>');
      const dynamic = { status: 'running', buttonText: '立即购买', productKeyword: '', waitButtonMs: 3000 };
      const pending = mode._clickWhenReady(page, dynamic);
      await page.waitForTimeout(200);
      await page.evaluate(() => { const host = document.getElementById('host'); host.innerHTML = '<button id="later">立即购买</button>'; document.getElementById('later').onclick = () => { window.laterClicked = true; }; });
      await pending;
      assert.equal(await page.evaluate(() => window.laterClicked), true);
      await page.setContent('<button id="top" onclick="window.topClicked=true">立即购买</button><div style="height:1200px"></div><button id="bottom" style="position:fixed;right:10px;bottom:10px;width:160px;height:44px" onclick="window.bottomClicked=true">立即购买</button>');
      const confirm = await mode._clickConfirmButton(page, { id: 'confirm-test', status: 'running', confirmButtonText: '立即购买' }, page.url());
      assert.equal(confirm.found, true);
      assert.equal(await page.evaluate(() => window.bottomClicked), true);
      assert.equal(await page.evaluate(() => window.topClicked), undefined);
    } finally { await browser.close(); }
    console.log('PASS: real Chromium launch, both QR login pages, encrypted sessions, keyword selection, delayed button click');
  } finally {
    await mode.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exit(1); });
