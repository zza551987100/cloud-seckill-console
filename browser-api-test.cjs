const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const wait = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-api-test-'));
  const password = 'browser-api-test-password';
  const child = spawn(process.execPath, ['app.js'], { env: { ...process.env, PORT: '3102', DATA_DIR: dir, ADMIN_PASSWORD: password, CHROMIUM_EXECUTABLE_PATH: 'C:/Program Files/Google/Chrome/Application/chrome.exe' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', d => logs += d);
  child.stderr.on('data', d => logs += d);
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch('http://127.0.0.1:3102/api/health')).ok) break; } catch {} await wait(100); }
    let res = await fetch('http://127.0.0.1:3102/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const { csrf } = await res.json();
    const headers = { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf };
    res = await fetch('http://127.0.0.1:3102/api/browser/login/start', { method: 'POST', headers, body: JSON.stringify({ provider: 'aliyun' }) });
    assert.equal(res.status, 200, await res.text());
    res = await fetch('http://127.0.0.1:3102/api/browser/login/screenshot', { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.ok(Buffer.from(await res.arrayBuffer()).length > 1000);
    res = await fetch('http://127.0.0.1:3102/api/browser/login/save', { method: 'POST', headers });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /登录尚未完成/);
    res = await fetch('http://127.0.0.1:3102/api/tasks', { method: 'POST', headers, body: JSON.stringify({
      name: '未登录拒绝测试', mode: 'browser', scheduledAt: new Date(Date.now() + 3600000).toISOString(),
      url: 'https://www.aliyun.com/benefit/select/cloud-discount', buttonText: '立即抢购', refreshLeadMs: 1000, waitButtonMs: 90000,
    }) });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /请先保存/);
    res = await fetch('http://127.0.0.1:3102/api/browser/login/cancel', { method: 'POST', headers });
    assert.equal(res.status, 200);
    console.log('PASS: browser login API, QR screenshot, incomplete-login rejection, session requirement');
  } finally {
    child.kill('SIGTERM');
    await wait(1000);
    fs.rmSync(dir, { recursive: true, force: true });
    if (logs.includes('Error')) console.error(logs);
  }
})().catch(error => { console.error(error); process.exit(1); });
