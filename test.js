const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seckill-test-'));
  const password = 'local-test-password-123';
  const child = spawn(process.execPath, ['app.js'], { env: { ...process.env, PORT: '3100', DATA_DIR: dir, ADMIN_PASSWORD: password }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', d => logs += d);
  child.stderr.on('data', d => logs += d);
  try {
    for (let i = 0; i < 40; i++) {
      try { if ((await fetch('http://127.0.0.1:3100/api/health')).ok) break; } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    let res = await fetch('http://127.0.0.1:3100/api/overview');
    assert.equal(res.status, 401);
    res = await fetch('http://127.0.0.1:3100/');
    assert.equal(res.status, 200);
    res = await fetch('http://127.0.0.1:3100/capture-extension.zip');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/zip');
    assert.match(res.headers.get('content-disposition'), /attachment/);
    assert.equal(Buffer.from(await res.arrayBuffer()).subarray(0, 2).toString(), 'PK');
    res = await fetch('http://127.0.0.1:3100/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'wrong-password' }) });
    assert.equal(res.status, 401);
    res = await fetch('http://127.0.0.1:3100/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    assert.equal(res.status, 200);
    const session = res.headers.get('set-cookie').split(';')[0];
    const { csrf } = await res.json();
    assert.match(res.headers.get('set-cookie'), /HttpOnly/);
    assert.match(res.headers.get('set-cookie'), /Secure/);
    const when = new Date(Date.now() + 3600000).toISOString();
    res = await fetch('http://127.0.0.1:3100/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: session, 'X-CSRF-Token': csrf }, body: JSON.stringify({ name: '阿里云测试任务', scheduledAt: when, cURL: `curl 'https://www.aliyun.com/benefit/select/cloud-discount' -H 'Cookie: secret-test-cookie' -H 'x-csrf-token: secret-test-token' --data-raw '{"goods":1}'` }) });
    const createdBody = await res.text();
    assert.equal(res.status, 201, createdBody);
    const created = JSON.parse(createdBody).task;
    assert.equal(created.method, 'POST');
    assert.equal(created.host, 'www.aliyun.com');
    assert.ok(created.headerNames.includes('Cookie'));
    res = await fetch('http://127.0.0.1:3100/api/overview', { headers: { Cookie: session } });
    const data = await res.json();
    assert.ok(!JSON.stringify(data).includes('secret-test-cookie'));
    assert.ok(!JSON.stringify(data).includes('secret-test-token'));
    const stored = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
    assert.ok(!stored.includes('secret-test-cookie'));
    assert.ok(!stored.includes('secret-test-token'));
    res = await fetch('http://127.0.0.1:3100/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: session }, body: JSON.stringify({ name: 'CSRF 测试', scheduledAt: when, cURL: "curl 'https://cloud.tencent.com/act/test'" }) });
    assert.equal(res.status, 403);
    res = await fetch(`http://127.0.0.1:3100/api/tasks/${created.id}/cancel`, { method: 'POST', headers: { Cookie: session, 'X-CSRF-Token': csrf } });
    assert.equal(res.status, 200);
    res = await fetch('http://127.0.0.1:3100/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: session, 'X-CSRF-Token': csrf }, body: JSON.stringify({ name: '腾讯云测试任务', scheduledAt: when, cURL: "curl 'https://cloud.tencent.com/act/test'" }) });
    const tencentBody = await res.text();
    assert.equal(res.status, 201, tencentBody);
    const tencentTask = JSON.parse(tencentBody).task;
    assert.equal(tencentTask.host, 'cloud.tencent.com');
    await fetch(`http://127.0.0.1:3100/api/tasks/${tencentTask.id}/cancel`, { method: 'POST', headers: { Cookie: session, 'X-CSRF-Token': csrf } });
    res = await fetch('http://127.0.0.1:3100/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: session, 'X-CSRF-Token': csrf }, body: JSON.stringify({ name: '仿冒域名测试', scheduledAt: when, cURL: "curl 'https://aliyun.com.example.com/act/test'" }) });
    assert.equal(res.status, 400);
    console.log('PASS: auth, CSRF, Aliyun/Tencent allowlist, lookalike rejection, secret redaction, encryption, cancellation');
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(dir, { recursive: true, force: true });
    if (logs.includes('Error')) console.error(logs);
  }
})().catch(err => { console.error(err); process.exit(1); });
