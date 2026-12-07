const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

(async () => {
  const manifest = JSON.parse(fs.readFileSync('capture-extension/manifest.json', 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.host_permissions.sort(), ['https://*.aliyun.com/*', 'https://*.tencent.com/*']);

  const memory = {};
  const listeners = {};
  const storage = {
    session: {
      get: async key => ({ [key]: memory[key] }),
      set: async value => Object.assign(memory, value),
      remove: async key => { delete memory[key]; },
      setAccessLevel: async () => {},
    },
    onChanged: { addListener: () => {} },
  };
  const chromeBackground = {
    runtime: { onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} } },
    webRequest: {
      onBeforeRequest: { addListener: (fn) => { listeners.before = fn; } },
      onBeforeSendHeaders: { addListener: (fn) => { listeners.headers = fn; } },
      onCompleted: { addListener: (fn) => { listeners.completed = fn; } },
      onErrorOccurred: { addListener: () => {} },
    },
    cookies: { getAll: async () => [{ name: 'session', value: 'HttpOnly-secret' }] },
    storage,
  };
  vm.runInNewContext(fs.readFileSync('capture-extension/background.js', 'utf8'), { chrome: chromeBackground, URL, TextDecoder, Uint8Array, URLSearchParams, console });
  const text = JSON.stringify({ goodsId: 'test-123' });
  const bytes = new TextEncoder().encode(text);
  listeners.before({ requestId: '1', method: 'POST', type: 'xmlhttprequest', url: 'https://www.aliyun.com/api/order', timeStamp: Date.now(), requestBody: { raw: [{ bytes: bytes.buffer }] } });
  await listeners.headers({ requestId: '1', url: 'https://www.aliyun.com/api/order', requestHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Host', value: 'www.aliyun.com' }] });
  await new Promise(resolve => setTimeout(resolve, 20));
  listeners.completed({ requestId: '1', statusCode: 200 });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(memory.capturedRequests.length, 1);
  assert.equal(memory.capturedRequests[0].body, text);
  assert.equal(memory.capturedRequests[0].status, 200);
  assert.match(memory.capturedRequests[0].cookies, /HttpOnly-secret/);

  let clipboard = '';
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, { id, value: '', textContent: '', innerHTML: '', disabled: false, addEventListener: () => {}, remove: () => {} });
    return elements.get(id);
  }
  const document = {
    getElementById: element,
    querySelector: () => null,
    createElement: () => ({ remove: () => {} }),
    body: { appendChild: () => {} },
  };
  const chromePopup = { storage, storage: { ...storage, onChanged: { addListener: () => {} } } };
  const context = vm.createContext({
    chrome: chromePopup, document, navigator: { clipboard: { writeText: async value => { clipboard = value; } } },
    setTimeout: () => 0, URL, Date, console,
  });
  vm.runInContext(fs.readFileSync('capture-extension/popup.js', 'utf8'), context);
  vm.runInContext(`requests = ${JSON.stringify(memory.capturedRequests)}; render();`, context);
  assert.match(element('requestList').innerHTML, /阿里云/);
  await vm.runInContext('copyRequest(requests[0])', context);
  assert.match(clipboard, /^curl 'https:\/\/www\.aliyun\.com\/api\/order'/);
  assert.match(clipboard, /Cookie: session=HttpOnly-secret/);
  assert.match(clipboard, /--data-raw/);
  assert.ok(!clipboard.includes('Host: www.aliyun.com'));
  listeners.before({ requestId: '2', method: 'GET', type: 'main_frame', url: 'https://common-buy.aliyun.com/?commodityCode=swas&orderType=BUY', timeStamp: Date.now() });
  await listeners.headers({ requestId: '2', url: 'https://common-buy.aliyun.com/?commodityCode=swas&orderType=BUY', requestHeaders: [] });
  await new Promise(resolve => setTimeout(resolve, 20));
  listeners.completed({ requestId: '2', statusCode: 200 });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(memory.capturedRequests.length, 2);
  assert.equal(memory.capturedRequests[0].method, 'GET');
  console.log('PASS: manifest, request capture (POST + GET order), HttpOnly cookie fallback, response status, popup rendering, cURL export');
})().catch(error => { console.error(error); process.exit(1); });
