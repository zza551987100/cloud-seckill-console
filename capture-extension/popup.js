'use strict';

const $ = id => document.getElementById(id);
const STORAGE_KEY = 'capturedRequests';
let requests = [];

function score(record) {
  const text = `${record.url} ${record.body || ''}`.toLowerCase();
  let value = 0;
  if (/(?:order|purchase|buy|submit|create|seckill|flash|deal|snatch|settle|trade|common-buy|benefit)/.test(text)) value += 5;
  if (record.method === 'POST') value += 2;
  if (/(?:goods|deal|activity|sku|instance|server)/.test(text)) value += 2;
  if (record.cookies) value += 1;
  if (record.status === 200) value += 1;
  if (record.status === null) value += 2;
  return value;
}
function sorted() {
  return [...requests].sort((a, b) => {
    const diff = score(b) - score(a);
    return diff || b.startedAt - a.startedAt;
  });
}
function quote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}
function toCurl(record) {
  const lines = [`curl ${quote(record.url)}`, `  -X ${quote(record.method)}`];
  for (const header of record.headers || []) {
    if (/^(?:host|content-length|connection|accept-encoding|transfer-encoding|expect|:authority)$/i.test(header.name)) continue;
    if (/^cookie$/i.test(header.name) && record.cookies) continue;
    lines.push(`  -H ${quote(`${header.name}: ${header.value}`)}`);
  }
  if (record.cookies) lines.push(`  -H ${quote(`Cookie: ${record.cookies}`)}`);
  if (record.body) lines.push(`  --data-raw ${quote(record.body)}`);
  return lines.join(' \\\n');
}
function provider(url) {
  try { return /(?:^|\.)aliyun\.com$/i.test(new URL(url).hostname) ? '阿里云' : '腾讯云'; } catch { return '云厂商'; }
}
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
function render() {
  const list = sorted();
  $('count').textContent = requests.length;
  $('bestButton').disabled = !list.length;
  $('status').textContent = requests.length ? '按可能性排序，点击任意记录可单独复制。' : '等待请求… 请保持活动页面打开，然后点击一次购买。';
  $('requestList').innerHTML = list.length ? list.slice(0, 30).map((record, index) => {
    let pathname = record.url;
    try { const url = new URL(record.url); pathname = `${url.hostname}${url.pathname}${url.search}`; } catch {}
    return `<button class="request" type="button" data-index="${index}">
      <span class="request-top"><span class="method">${escapeHtml(record.method)}</span><span>${provider(record.url)}</span><span class="score">匹配度 ${score(record)}</span></span>
      <span class="path">${escapeHtml(pathname)}</span>
      <span class="meta">${new Date(record.startedAt).toLocaleTimeString('zh-CN', { hour12: false })} · ${record.status === null ? '等待响应' : record.status === -1 ? '请求失败' : `HTTP ${record.status}`} · ${record.cookies ? '已获取登录态' : '未获取 Cookie'}</span>
    </button>`;
  }).join('') : '<div class="empty">还没有捕获到下单相关请求。<br>请先在活动页面点击一次购买。</div>';
}
async function load() {
  try {
    const data = await chrome.storage.session.get(STORAGE_KEY);
    requests = data[STORAGE_KEY] || [];
  } catch { requests = []; }
  render();
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}
function toast(message, error = false) {
  document.querySelector('.toast')?.remove();
  const node = document.createElement('div');
  node.className = `toast${error ? ' error' : ''}`;
  node.textContent = message;
  document.body.appendChild(node);
  setTimeout(() => node.remove(), 2200);
}
async function copyRequest(record) {
  if (!record) return;
  const curl = toCurl(record);
  if (curl.length > 60000) { toast('请求过大，无法复制', true); return; }
  const ok = await copyText(curl);
  toast(ok ? 'cURL 已复制，请粘贴到调度台' : '复制失败，请检查剪贴板权限', !ok);
}
$('bestButton').addEventListener('click', () => copyRequest(sorted()[0]));
$('requestList').addEventListener('click', event => {
  const button = event.target.closest('[data-index]');
  if (!button) return;
  copyRequest(sorted()[Number(button.dataset.index)]);
});
$('clearButton').addEventListener('click', async () => {
  await chrome.storage.session.remove(STORAGE_KEY);
  requests = [];
  render();
  toast('抓包记录已清空');
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes[STORAGE_KEY]) {
    requests = changes[STORAGE_KEY].newValue || [];
    render();
  }
});
void load();
