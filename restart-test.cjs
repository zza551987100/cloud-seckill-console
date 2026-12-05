const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const wait = ms => new Promise(r => setTimeout(r, ms));
const password = 'restart-test-password-123';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seckill-restart-'));
let child;
function start() {
  child = spawn(process.execPath, ['app.js'], { env: { ...process.env, PORT: '3101', DATA_DIR: dir, ADMIN_PASSWORD: password }, stdio: 'ignore' });
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM'); await exited;
}
async function request(pathname, options = {}) {
  return fetch(`http://127.0.0.1:3101${pathname}`, options);
}
(async () => {
  try {
    start();
    for (let i = 0; i < 50; i++) { try { if ((await request('/api/health')).ok) break; } catch {} await wait(100); }
    let res = await request('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const { csrf } = await res.json();
    const future = new Date(Date.now() + 3600000).toISOString();
    res = await request('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf }, body: JSON.stringify({ name: '重启恢复测试', scheduledAt: future, cURL: "curl 'https://cloud.tencent.com/act/test'" }) });
    assert.equal(res.status, 201);
    const id = (await res.json()).task.id;
    await stop();
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    state.tasks.find(t => t.id === id).status = 'running';
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
    start();
    for (let i = 0; i < 50; i++) { try { if ((await request('/api/health')).ok) break; } catch {} await wait(100); }
    res = await request('/api/overview', { headers: { Cookie: cookie } });
    assert.equal(res.status, 200, 'admin session should survive service restart');
    const task = (await res.json()).tasks.find(t => t.id === id);
    assert.equal(task.status, 'failed');
    assert.match(task.error, /不会自动重发/);
    console.log('PASS: admin session survives restart; in-flight task is marked unknown without resending');
  } finally { await stop(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch(err => { console.error(err); process.exit(1); });
