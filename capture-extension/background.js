'use strict';

const STORAGE_KEY = 'capturedRequests';
const MAX_REQUESTS = 60;
const bodies = new Map();
let writeQueue = Promise.resolve();

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  await chrome.storage.session.remove(STORAGE_KEY);
});
chrome.runtime.onStartup.addListener(async () => {
  await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
});

function isCloudUrl(url) {
  try {
    const host = new URL(url).hostname;
    return /(?:^|\.)(?:tencent|aliyun)\.com$/i.test(host);
  } catch { return false; }
}

function updateRequests(mutator) {
  writeQueue = writeQueue.then(async () => {
    const data = await chrome.storage.session.get(STORAGE_KEY);
    const requests = data[STORAGE_KEY] || [];
    mutator(requests);
    await chrome.storage.session.set({ [STORAGE_KEY]: requests.slice(0, MAX_REQUESTS) });
  }).catch(error => console.warn('保存抓包记录失败', error));
  return writeQueue;
}

const INTERESTING_GET_RE = /(?:order|purchase|buy|submit|create|seckill|flash|deal|snatch|settle|trade|confirm|benefit|discount|common-buy)/i;
const IGNORED_ASSET_RE = /\.(?:js|css|png|jpe?g|gif|svg|webp|woff2?|ttf|ico)(?:\?|$)|(?:mmstat|retcode|beacon|arms-retcode)\./i;

function shouldCapture(details) {
  if (IGNORED_ASSET_RE.test(details.url)) return false;
  if (['POST', 'PUT', 'PATCH'].includes(details.method)) {
    return ['xmlhttprequest', 'other', 'main_frame', 'sub_frame'].includes(details.type);
  }
  if (details.method === 'GET') {
    return ['xmlhttprequest', 'main_frame', 'sub_frame'].includes(details.type) && INTERESTING_GET_RE.test(details.url);
  }
  return false;
}

chrome.webRequest.onBeforeRequest.addListener(details => {
  if (!shouldCapture(details)) return;
  let body = '';
  if (details.requestBody) {
    if (details.requestBody.raw) {
      const chunks = details.requestBody.raw.map(item => {
        const bytes = item.bytes ? new Uint8Array(item.bytes) : new Uint8Array();
        return bytes;
      });
      const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      if (length <= 131072) {
        const all = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.length; }
        body = new TextDecoder('utf-8').decode(all);
      }
    } else if (details.requestBody.formData) {
      const params = new URLSearchParams();
      for (const [key, values] of Object.entries(details.requestBody.formData)) {
        for (const value of values || []) params.append(key, value);
      }
      body = params.toString();
    }
  }
  const record = {
    id: details.requestId,
    url: details.url,
    method: details.method,
    body,
    headers: [],
    cookies: [],
    status: null,
    startedAt: details.timeStamp,
  };
  bodies.set(details.requestId, record);
  updateRequests(requests => {
    const existing = requests.findIndex(item => item.id === record.id);
    if (existing >= 0) requests.splice(existing, 1);
    requests.unshift(record);
  });
}, { urls: ['https://*.tencent.com/*', 'https://*.aliyun.com/*'] }, ['requestBody']);

chrome.webRequest.onBeforeSendHeaders.addListener(async details => {
  const bodyRecord = bodies.get(details.requestId);
  if (!bodyRecord) return;
  const skipped = new Set(['host', 'content-length', 'connection', 'accept-encoding', 'transfer-encoding', 'expect', ':authority']);
  const headers = (details.requestHeaders || []).filter(item => !skipped.has(item.name.toLowerCase()));
  let cookies = headers.filter(item => item.name.toLowerCase() === 'cookie').map(item => item.value).join('; ');
  if (!cookies) {
    try {
      const list = await chrome.cookies.getAll({ url: details.url });
      cookies = list.map(item => `${item.name}=${item.value}`).join('; ');
    } catch {}
  }
  bodyRecord.headers = headers;
  bodyRecord.cookies = cookies;
  updateRequests(requests => {
    const record = requests.find(item => item.id === details.requestId);
    if (!record) return;
    record.headers = headers;
    record.cookies = cookies;
  });
}, { urls: ['https://*.tencent.com/*', 'https://*.aliyun.com/*'] }, ['requestHeaders', 'extraHeaders']);

chrome.webRequest.onCompleted.addListener(details => {
  if (!bodies.has(details.requestId)) return;
  updateRequests(requests => {
    const record = requests.find(item => item.id === details.requestId);
    if (record) record.status = details.statusCode;
  });
  bodies.delete(details.requestId);
}, { urls: ['https://*.tencent.com/*', 'https://*.aliyun.com/*'] });

chrome.webRequest.onErrorOccurred.addListener(details => {
  if (!bodies.has(details.requestId)) return;
  updateRequests(requests => {
    const record = requests.find(item => item.id === details.requestId);
    if (record) record.status = -1;
  });
  bodies.delete(details.requestId);
}, { urls: ['https://*.tencent.com/*', 'https://*.aliyun.com/*'] });
