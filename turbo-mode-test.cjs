const assert = require('node:assert/strict');
const createTurboMode = require('./turbo-mode');

(async () => {
  const events = [];
  let persisted = 0;
  const mode = createTurboMode({
    decrypt: value => value,
    event: (...args) => events.push(args),
    persist: () => { persisted++; },
    adjustedNow: () => Date.now(),
    validateTarget: async () => {},
  });
  try {
    for (const host of ['cloud.tencent.com', 'www.aliyun.com']) {
      const task = {
        id: `test-${host}`, name: `测试 ${host}`, url: `https://${host}/`, method: 'GET',
        headers: {}, body: '', fireAt: Date.now() + 15000, status: 'scheduled',
      };
      await mode.prepare(task);
      assert.ok(task.preparedAt);
      assert.match(task.prepareNote, /HTTP\/2 已预连接/);
      const first = await mode.execute(task);
      assert.equal(first.protocol, 'h2');
      assert.equal(first.connectionReused, true);
      assert.ok(first.status >= 200 && first.status < 400, `unexpected status ${first.status}`);
      assert.ok(first.durationMs >= 0);
      assert.ok(first.peerAddress);
      const second = await mode.execute(task);
      assert.equal(second.connectionReused, true);
      assert.ok(second.connectionAgeMs >= first.connectionAgeMs);
      mode.cancelTask(task.id);
      console.log(`PASS: ${host} HTTP/2 preconnect, request, reuse, timing (${first.durationMs}ms)`);
    }
    assert.ok(persisted >= 2);
    assert.ok(events.some(item => item[0] === 'prepare'));
  } finally { await mode.shutdown(); }
})().catch(error => { console.error(error); process.exit(1); });
