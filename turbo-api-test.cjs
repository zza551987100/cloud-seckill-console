const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const wait = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-api-test-'));
  const password = 'turbo-api-test-password';
  const child = spawn(process.execPath, ['app.js'], { env: { ...process.env, PORT: '3103', DATA_DIR: dir, ADMIN_PASSWORD: password }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', d => logs += d);
  child.stderr.on('data', d => logs += d);
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch('http://127.0.0.1:3103/api/health')).ok) break; } catch {} await wait(100); }
    let res = await fetch('http://127.0.0.1:3103/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const { csrf } = await res.json();
    const headers = { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf };
    const scheduledAt = new Date(Date.now() + 12000).toISOString();
    res = await fetch('http://127.0.0.1:3103/api/tasks', { method: 'POST', headers, body: JSON.stringify({
      name: '极速调度测试', mode: 'turbo', scheduledAt, cURL: "curl 'https://cloud.tencent.com/'",
    }) });
    const created = await res.text();
    assert.equal(res.status, 201, created);
    const id = JSON.parse(created).task.id;
    let task;
    for (let i = 0; i < 100; i++) {
      await wait(500);
      const overview = await (await fetch('http://127.0.0.1:3103/api/overview', { headers: { Cookie: cookie } })).json();
      task = overview.tasks.find(item => item.id === id);
      if (['accepted', 'rejected', 'failed'].includes(task.status)) break;
    }
    assert.ok(task.preparedAt, 'turbo task should preconnect before firing');
    assert.equal(task.status, 'accepted');
    assert.equal(task.result.protocol, 'h2');
    assert.equal(task.result.connectionReused, true);
    assert.equal(task.result.httpStatus, 200);
    assert.ok(task.result.durationMs >= 0);
    console.log(`PASS: scheduled turbo task preconnected and fired over HTTP/2 in ${task.result.durationMs}ms`);
  } finally {
    child.kill('SIGTERM'); await wait(800);
    fs.rmSync(dir, { recursive: true, force: true });
    if (logs.includes('Error')) console.error(logs);
  }
})().catch(error => { console.error(error); process.exit(1); });
