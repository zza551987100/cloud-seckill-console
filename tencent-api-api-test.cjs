const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const wait = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tencent-api-api-'));
  const password = 'tencent-api-api-test-password';
  const child = spawn(process.execPath, ['app.js'], { env: { ...process.env, PORT: '3104', DATA_DIR: dir, ADMIN_PASSWORD: password, CHROMIUM_EXECUTABLE_PATH: 'C:/Program Files/Google/Chrome/Application/chrome.exe' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', d => logs += d);
  child.stderr.on('data', d => logs += d);
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch('http://127.0.0.1:3104/api/health')).ok) break; } catch {} await wait(100); }
    let res = await fetch('http://127.0.0.1:3104/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const { csrf } = await res.json();
    const headers = { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf };
    res = await fetch('http://127.0.0.1:3104/api/browser/login/start', { method: 'POST', headers, body: JSON.stringify({ provider: 'tencent' }) });
    assert.equal(res.status, 200, await res.text());
    await wait(1000);
    res = await fetch('http://127.0.0.1:3104/api/browser/login/save', { method: 'POST', headers });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /登录尚未完成/);
    res = await fetch('http://127.0.0.1:3104/api/browser/login/cancel', { method: 'POST', headers });
    assert.equal(res.status, 200);
    res = await fetch('http://127.0.0.1:3104/api/tasks', { method: 'POST', headers, body: JSON.stringify({
      name: '腾讯专用模式未登录测试', mode: 'tencent', scheduledAt: new Date(Date.now() + 3600000).toISOString(),
      url: 'https://cloud.tencent.com/act/pro/double11-202611', regionIds: [4, 8, 1], expectedPriceYuan: 38, productType: 'lighthouse_v5',
    }) });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /请先保存腾讯云登录态/);
    console.log('PASS: Tencent-specific API rejects incomplete login and requires a saved session');
  } finally {
    child.kill('SIGTERM'); await wait(1000);
    fs.rmSync(dir, { recursive: true, force: true });
    if (logs.includes('Error')) console.error(logs);
  }
})().catch(error => { console.error(error); process.exit(1); });
