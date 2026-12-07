const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const wait = ms => new Promise(r => setTimeout(r, ms));
const password = 'curl-api-test-password';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'curl-api-test-'));
let child;
function start() {
  child = spawn(process.execPath, ['app.js'], { env: { ...process.env, PORT: '3105', DATA_DIR: dir, ADMIN_PASSWORD: password }, stdio: 'ignore' });
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  await exited;
}
const request = (pathname, options = {}) => fetch(`http://127.0.0.1:3105${pathname}`, options);
(async () => {
  try {
    start();
    for (let i = 0; i < 60; i++) { try { if ((await request('/api/health')).ok) break; } catch {} await wait(100); }
    await stop();
    const key = fs.readFileSync(path.join(dir, 'encryption.key'));
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update('curl https://example.com -H "Cookie: secret-token"', 'utf8'), cipher.final()]);
    const encrypted = [iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.');
    const taskId = crypto.randomUUID();
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 1, tasks: [{ id: taskId, name: 'cURL 测试', status: 'clicked', mode: 'browser', fireAt: Date.now(), createdAt: new Date().toISOString(), result: { label: 'done', requests: [{ method: 'POST', url: 'https://example.com/order', status: 200, curl: encrypted }] } }], events: [], settings: {}, seq: 1 }));
    start();
    for (let i = 0; i < 60; i++) { try { if ((await request('/api/health')).ok) break; } catch {} await wait(100); }
    let res = await request('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const { csrf } = await res.json();
    res = await request('/api/overview', { headers: { Cookie: cookie } });
    const overviewText = await res.text();
    assert.ok(!overviewText.includes('secret-token'));
    const overview = JSON.parse(overviewText);
    const requestInfo = overview.tasks[0].result.requests[0];
    assert.equal(requestInfo.hasCurl, true);
    assert.equal(requestInfo.curl, undefined);
    res = await request(`/api/tasks/${taskId}/requests/0/curl`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /secret-token/);
    res = await request(`/api/tasks/${taskId}/requests/clear`, { method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': csrf } });
    assert.equal(res.status, 200);
    res = await request(`/api/tasks/${taskId}/requests/0/curl`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 404);
    assert.ok(!fs.readFileSync(path.join(dir, 'state.json'), 'utf8').includes('secret-token'));
    console.log('PASS: cURL is encrypted at rest, omitted from overview, readable on demand, and clearable');
  } finally {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exit(1); });
