'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const dns = require('node:dns/promises');
const net = require('node:net');
const createBrowserMode = require('./browser-mode');
const createTurboMode = require('./turbo-mode');
const createTencentApiMode = require('./tencent-api-mode');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || '/opt/seckill-console/data';
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 128 * 1024;
const SESSION_TTL = 12 * 60 * 60 * 1000;
const loginAttempts = new Map();
const preparingTasks = new Set();
let runningTaskId = null;
let timeOffsetMs = 0;
let lastNtp = null;
let ntpPromise = null;

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
const keyPath = path.join(DATA_DIR, 'encryption.key');
if (!fs.existsSync(keyPath)) {
  fs.writeFileSync(keyPath, crypto.randomBytes(32), { mode: 0o600 });
}
const encryptionKey = fs.readFileSync(keyPath);
const statePath = path.join(DATA_DIR, 'state.json');
const authPath = path.join(DATA_DIR, 'auth.json');
const sessionsPath = path.join(DATA_DIR, 'sessions.json');

function loadSessions() {
  const data = loadJson(sessionsPath, {});
  const now = Date.now();
  return new Map(Object.entries(data).filter(([, value]) => typeof value?.csrf === 'string' && Number(value?.expires) > now));
}
function saveSessions() {
  const tmp = `${sessionsPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 });
  fs.renameSync(tmp, sessionsPath);
}
let sessions = loadSessions();

function defaultState() {
  return { version: 1, tasks: [], events: [], settings: { webhookUrl: '' }, seq: 0 };
}
function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
let state = loadJson(statePath, defaultState());
function persist() {
  const tmp = `${statePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, statePath);
}
function saveAuth(auth) {
  fs.writeFileSync(authPath, JSON.stringify(auth), { mode: 0o600 });
}
function ensureAuth() {
  let auth = loadJson(authPath, null);
  if (auth) return auth;
  const password = process.env.ADMIN_PASSWORD;
  if (!password || password.length < 12) throw new Error('ADMIN_PASSWORD must be at least 12 characters');
  const salt = crypto.randomBytes(16).toString('hex');
  auth = { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex'), created: new Date().toISOString() };
  saveAuth(auth);
  return auth;
}
let auth = ensureAuth();

function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}
function decrypt(payload) {
  const [iv, tag, data] = payload.split('.').map(v => Buffer.from(v, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
function safeEqual(a, b) {
  const aa = crypto.createHash('sha256').update(String(a)).digest();
  const bb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(aa, bb);
}
function verifyPassword(password) {
  const hash = crypto.scryptSync(String(password), auth.salt, 64);
  return safeEqual(hash.toString('hex'), auth.hash);
}
function beijingString(date = new Date()) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(date).replaceAll('/', '-');
}
function adjustedNow() { return Date.now() + timeOffsetMs; }
function publicResult(result) {
  if (!result) return null;
  return {
    ...result,
    requests: Array.isArray(result.requests)
      ? result.requests.map((request, index) => ({ index, method: request.method, url: request.url, status: request.status, hasCurl: Boolean(request.curl) }))
      : undefined,
  };
}
function publicTask(task) {
  return {
    id: task.id, name: task.name, status: task.status, fireAt: task.fireAt,
    beijingTime: beijingString(new Date(task.fireAt)), method: task.method,
    host: task.host, headerNames: task.headerNames, retries: task.retries,
    retryDelayMs: task.retryDelayMs, webhookConfigured: Boolean(task.webhookUrl),
    createdAt: task.createdAt, preparedAt: task.preparedAt || null,
    startedAt: task.startedAt || null, finishedAt: task.finishedAt || null,
    result: publicResult(task.result), error: task.error || null,
    mode: task.mode || 'http', provider: task.provider || null,
    buttonText: task.buttonText || null, confirmButtonText: task.confirmButtonText || null, productKeyword: task.productKeyword || null,
    refreshLeadMs: task.refreshLeadMs ?? null, waitButtonMs: task.waitButtonMs ?? null,
    browserStrategy: task.browserStrategy || null,
    screenshotAvailable: Boolean(task.screenshot),
    regions: task.regions || null, expectedPriceFen: task.expectedPriceFen ?? null,
    productType: task.productType || null, serverTime: task.serverTime || null,
    discovery: task.discovery || null, availability: task.availability || null,
  };
}
function event(type, message, taskId = null) {
  state.events.unshift({ id: crypto.randomUUID(), at: new Date().toISOString(), type, message, taskId });
  state.events = state.events.slice(0, 300);
  persist();
}
function json(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > MAX_BODY) { reject(new Error('请求内容过大')); req.destroy(); }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}
function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
}
function getSession(req) {
  const cookie = (req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith('sid='));
  if (!cookie) return null;
  const token = cookie.slice(4);
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const session = sessions.get(hash);
  if (!session || session.expires < Date.now()) { sessions.delete(hash); return null; }
  session.expires = Date.now() + SESSION_TTL;
  return { token, ...session };
}
function requireAuth(req, res, csrf = false) {
  const session = getSession(req);
  if (!session) { json(res, 401, { error: '登录已失效，请重新登录' }); return null; }
  if (csrf && req.headers['x-csrf-token'] !== session.csrf) { json(res, 403, { error: '安全校验失败，请刷新页面' }); return null; }
  return session;
}
function clientIp(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }

function tokenizeCurl(input) {
  const tokens = [];
  let current = '', quote = null, escaped = false, active = false;
  for (const ch of input) {
    if (escaped) { current += ch; escaped = false; active = true; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; active = true; continue; }
    if (quote) { if (ch === quote) quote = null; else current += ch; active = true; continue; }
    if (ch === '"' || ch === "'") { quote = ch; active = true; continue; }
    if (/\s/.test(ch)) { if (active) { tokens.push(current); current = ''; active = false; } continue; }
    current += ch; active = true;
  }
  if (quote || escaped) throw new Error('cURL 引号或转义不完整');
  if (active) tokens.push(current);
  return tokens;
}
function parseCurl(input) {
  if (typeof input !== 'string' || input.length > 60000) throw new Error('请粘贴有效的 cURL 请求');
  const tokens = tokenizeCurl(input.trim());
  if (!tokens.length || !/(^|[/\\])curl(\.exe)?$/i.test(tokens[0])) throw new Error('cURL 必须以 curl 开头');
  const config = { method: null, url: '', headers: [], body: '' };
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '-X' || t === '--request') config.method = String(tokens[++i] || '').toUpperCase();
    else if (t === '-H' || t === '--header') config.headers.push(String(tokens[++i] || ''));
    else if (t === '-d' || t === '--data' || t === '--data-raw' || t === '--data-binary') config.body = String(tokens[++i] ?? '');
    else if (t === '--url') config.url = String(tokens[++i] || '');
    else if (t === '-u' || t === '--user') throw new Error('请使用请求头认证，不支持 -u 参数');
    else if (t.startsWith('http://') || t.startsWith('https://')) { if (!config.url) config.url = t; }
    else if (t === '--compressed' || t === '-s' || t === '-S' || t === '-i' || t === '-k') continue;
    else if (t.startsWith('-')) throw new Error(`不支持的 cURL 参数：${t}`);
  }
  let url;
  try { url = new URL(config.url); } catch { throw new Error('cURL 中缺少有效 URL'); }
  if (url.protocol !== 'https:') throw new Error('只允许 HTTPS 请求');
  if (url.username || url.password) throw new Error('URL 中不能包含账号密码');
  if (!/^(?:[a-z0-9-]+\.)*(?:tencent|aliyun)\.com$/i.test(url.hostname)) throw new Error('目标必须是腾讯云或阿里云官方域名');
  const headers = {};
  for (const raw of config.headers) {
    const idx = raw.indexOf(':');
    if (idx < 1) throw new Error('请求头格式不正确');
    const name = raw.slice(0, idx).trim();
    const value = raw.slice(idx + 1).trim();
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new Error('请求头名称不合法');
    if (['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'expect'].includes(name.toLowerCase())) throw new Error(`请求头 ${name} 由程序自动管理`);
    if (/[\r\n]/.test(value)) throw new Error('请求头不能包含换行');
    headers[name] = value;
  }
  if (!config.method) config.method = config.body ? 'POST' : 'GET';
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(config.method)) throw new Error('不支持的请求方法');
  if (!['GET', 'HEAD'].includes(config.method) && !headers['Content-Type'] && config.body) headers['Content-Type'] = 'application/json';
  return { method: config.method, url: url.toString(), host: url.hostname, headers, body: config.body };
}

function sntp(server) {
  return new Promise((resolve, reject) => {
    const client = dgram.createSocket('udp4');
    const packet = Buffer.alloc(48);
    packet[0] = 0x1b;
    const started = process.hrtime.bigint();
    const finish = (err, value) => { try { client.close(); } catch {} err ? reject(err) : resolve(value); };
    client.once('error', err => finish(err));
    client.once('message', msg => {
      if (msg.length < 48) return finish(new Error('NTP 响应无效'));
      const seconds = msg.readUInt32BE(40);
      const fraction = msg.readUInt32BE(44);
      const remote = (seconds - 2208988800) * 1000 + Math.floor(fraction * 1000 / 4294967296);
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      finish(null, remote + elapsedMs / 2 - Date.now());
    });
    client.send(packet, 123, server, () => {
      setTimeout(() => finish(new Error('NTP 超时')), 3000).unref();
    });
  });
}
async function syncTime() {
  if (ntpPromise) return ntpPromise;
  ntpPromise = (async () => {
    const errors = [];
    for (const server of ['ntp.aliyun.com', 'pool.ntp.org', 'time.windows.com']) {
      try {
        const offset = await sntp(server);
        if (Math.abs(offset) > 60000) throw new Error('时间偏差过大，已拒绝应用');
        timeOffsetMs = offset;
        lastNtp = { server, offsetMs: Math.round(offset), at: new Date().toISOString() };
        event('time', `时间校准完成，服务器 ${server}，偏差 ${Math.round(offset)}ms`);
        return lastNtp;
      } catch (err) { errors.push(`${server}: ${err.message}`); }
    }
    event('time', `NTP 校准失败，暂用系统时间：${errors.join('；')}`);
    return null;
  })().finally(() => { ntpPromise = null; });
  return ntpPromise;
}
async function validateTarget(url) {
  const hostname = new URL(url).hostname;
  const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length) throw new Error('无法解析目标域名');
  for (const item of addresses) {
    const address = item.address;
    if (net.isIP(address) === 4) {
      const p = address.split('.').map(Number);
      if (p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && (p[1] === 168 || p[1] === 0)) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127)) throw new Error('目标地址不允许访问内网');
    }
  }
  return addresses.map(x => x.address);
}
async function prepareTask(task) {
  try {
    if (task.mode === 'tencent') {
      await tencentApiMode.prepare(task);
      return;
    }
    if (task.mode === 'browser') {
      await browserMode.prepare(task);
      return;
    }
    if (task.mode === 'turbo') {
      await turboMode.prepare(task);
      return;
    }
    await validateTarget(task.url);
    try {
      const warm = await fetch(`https://${task.host}/`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(5000) });
      await warm.body?.cancel();
    } catch {}
    task.preparedAt = new Date().toISOString();
    task.prepareNote = '目标域名和配置已校验；已尝试预热 TLS 连接，未提前发送业务请求';
    task.monoFire = performance.now() + Math.max(0, task.fireAt - adjustedNow());
    persist();
    event('prepare', `任务 ${task.name} 已完成发送前检查`, task.id);
  } catch (err) {
    task.error = `发送前检查失败：${err.message}`;
    if (task.mode !== 'http') {
      task.status = 'failed';
      task.result = { label: task.mode === 'tencent' ? '腾讯专用预检失败' : task.mode === 'turbo' ? '极速连接准备失败' : '浏览器准备失败', detail: task.error };
      task.finishedAt = new Date().toISOString();
      event('result', `任务 ${task.name}：${task.result.label}`, task.id);
      persist();
      return;
    }
    task.monoFire = performance.now() + 1000;
    persist();
  }
}
function summarizeResponse(text) {
  const summary = { bodyPreview: text.slice(0, 1200) };
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === 'object') {
      for (const key of ['code', 'msg', 'message']) if (obj[key] !== undefined) summary[key] = String(obj[key]).slice(0, 200);
      if (obj.data && typeof obj.data === 'object') {
        for (const key of ['deal_names', 'big_deal_no', 'seqId', 'orderId', 'orderNo']) {
          if (obj.data[key] !== undefined) summary[key] = JSON.stringify(obj.data[key]).slice(0, 300);
        }
      }
    }
  } catch {}
  return summary;
}
function providerName(task) {
  return /(?:^|\.)aliyun\.com$/i.test(task.host) ? '阿里云' : '腾讯云';
}
async function postWebhook(task) {
  if (!task.webhookUrl) return;
  try {
    const url = new URL(task.webhookUrl);
    if (url.protocol !== 'https:') throw new Error('Webhook 必须使用 HTTPS');
    await validateTarget(url.toString());
    await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `[秒杀助手] ${task.name}：${task.result?.label || task.status}。请到${providerName(task)}控制台核对订单并自行支付。` }),
      signal: AbortSignal.timeout(5000), redirect: 'error',
    });
  } catch (err) { event('webhook', `任务 ${task.name} 通知失败：${err.message}`, task.id); }
}
const browserMode = createBrowserMode({
  dataDir: DATA_DIR, encrypt, decrypt, event, persist, adjustedNow, validateTarget,
});
const turboMode = createTurboMode({ decrypt, event, persist, adjustedNow, validateTarget });
const tencentApiMode = createTencentApiMode({ browserMode, event, persist, adjustedNow, validateTarget });

async function executeTask(task) {
  if (runningTaskId) { task.monoFire = performance.now() + 1000; return; }
  runningTaskId = task.id;
  task.status = 'running';
  task.startedAt = new Date().toISOString();
  task.error = null;
  task.result = null;
  event('fire', `任务 ${task.name} 已在北京时间 ${beijingString()} 触发`, task.id);
  persist();
  if (task.mode === 'tencent') {
    try {
      await tencentApiMode.execute(task);
    } catch (err) {
      if (task.status !== 'cancelled') {
        task.status = 'failed';
        task.error = err.message;
        task.result = { label: '腾讯专用请求失败', detail: err.message };
      }
    }
    task.abort = null;
    task.finishedAt = new Date().toISOString();
    runningTaskId = null;
    event('result', `任务 ${task.name}：${task.result?.label || task.status}`, task.id);
    persist();
    await postWebhook(task);
    return;
  }
  if (task.mode === 'browser') {
    await browserMode.execute(task);
    task.abort = null;
    task.finishedAt = new Date().toISOString();
    runningTaskId = null;
    event('result', `任务 ${task.name}：${task.result?.label || task.status}`, task.id);
    persist();
    await postWebhook(task);
    return;
  }
  if (task.mode === 'turbo') {
    try {
      const result = await turboMode.execute(task);
      const summary = summarizeResponse(result.text);
      const businessCode = summary.code;
      const accepted = result.status >= 200 && result.status < 300 && (businessCode === undefined || /^(0|ok|success)$/i.test(businessCode));
      task.status = accepted ? 'accepted' : 'rejected';
      task.result = {
        label: accepted ? '极速请求已受理，待核对订单' : '极速请求被拒绝，请检查活动状态',
        detail: accepted ? `不代表已支付成功，请立即登录${providerName(task)}控制台核对订单并在活动时限内付款。` : (summary.msg || summary.message || `HTTP ${result.status}`),
        httpStatus: result.status, ...summary,
        attempts: result.attempts, durationMs: result.durationMs, protocol: result.protocol,
        connectionReused: result.connectionReused, peerAddress: result.peerAddress,
        connectionAgeMs: result.connectionAgeMs,
      };
    } catch (err) {
      task.status = 'failed';
      task.error = err.message;
      task.result = { label: '极速请求失败', detail: err.message };
    }
    task.abort = null;
    task.finishedAt = new Date().toISOString();
    runningTaskId = null;
    event('result', `任务 ${task.name}：${task.result.label}`, task.id);
    persist();
    await postWebhook(task);
    return;
  }
  const requestStarted = performance.now();
  const headers = Object.fromEntries(Object.entries(task.headers).map(([k, v]) => [k, decrypt(v)]));
  let response = null, responseText = '', networkError = null;
  for (let attempt = 0; attempt <= task.retries; attempt++) {
    const controller = new AbortController();
    task.abort = () => controller.abort();
    try {
      response = await fetch(task.url, {
        method: task.method, headers,
        body: ['GET', 'HEAD'].includes(task.method) ? undefined : decrypt(task.body),
        redirect: 'error', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
      });
      const chunks = [];
      let size = 0;
      if (response.body) {
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > 16384) { await response.body.cancel(); break; }
          chunks.push(chunk);
        }
      }
      responseText = Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8');
      networkError = null;
      break;
    } catch (err) {
      networkError = err.name === 'AbortError' ? '请求超时或已取消' : err.message;
      if (task.status === 'cancelled') break;
      if (attempt < task.retries && (!response || response.status === 429 || response.status >= 500)) {
        event('retry', `任务 ${task.name} 第 ${attempt + 1} 次请求未完成，将有限重试`, task.id);
        await new Promise(resolve => setTimeout(resolve, task.retryDelayMs * (attempt + 1)));
        if (task.status === 'cancelled') break;
      } else break;
    }
  }
  task.abort = null;
  if (task.status === 'cancelled') {
    task.finishedAt = new Date().toISOString();
    task.result = { label: '已取消', detail: '任务已由你取消；如请求已发出，请到控制台核对。' };
  } else if (!response) {
    task.status = 'failed';
    task.error = networkError || '请求未完成';
    task.result = { label: '请求失败', detail: task.error };
  } else {
    const summary = summarizeResponse(responseText);
    const businessCode = summary.code;
    const businessMsg = summary.msg || summary.message || '';
    const accepted = response.status >= 200 && response.status < 300 && (businessCode === undefined || /^(0|ok|success)$/i.test(businessCode));
    task.status = accepted ? 'accepted' : 'rejected';
    task.result = {
      label: accepted ? '请求已受理，待核对订单' : '请求被拒绝，请检查活动状态',
      httpStatus: response.status, ...summary,
      durationMs: Math.round(performance.now() - requestStarted),
      detail: accepted ? `不代表已支付成功，请立即登录${providerName(task)}控制台核对订单并在活动时限内付款。` : (businessMsg || `HTTP ${response.status}`),
    };
    summary.bodyPreview = summary.bodyPreview?.replace(/(cookie|token|password|secret)/gi, '$1=[已隐藏]');
  }
  task.finishedAt = new Date().toISOString();
  runningTaskId = null;
  event('result', `任务 ${task.name}：${task.result.label}`, task.id);
  persist();
  await postWebhook(task);
}

function restoreTasks() {
  let changed = false;
  for (const task of state.tasks) {
    if (task.status === 'running') {
      task.status = 'failed';
      task.error = `服务在请求执行期间重启，发送结果未知；不会自动重发，请到${providerName(task)}控制台核对。`;
      task.result = { label: '结果未知，请核对订单', detail: task.error };
      task.finishedAt = new Date().toISOString();
      event('recovery', `任务 ${task.name} 因服务重启停止，结果未知`, task.id);
      changed = true;
    } else if (task.status === 'scheduled') {
      if (task.fireAt <= adjustedNow()) {
        task.status = 'failed';
        task.error = '服务重启时任务已过期，为避免重复下单未自动发送。';
        task.result = { label: '任务已过期', detail: task.error };
        task.finishedAt = new Date().toISOString();
        event('recovery', `任务 ${task.name} 已过期，未自动补发`, task.id);
      } else {
        task.monoFire = performance.now() + Math.max(0, task.fireAt - adjustedNow());
        task.preparedAt = null;
      }
      changed = true;
    }
  }
  if (changed) persist();
}

const server = http.createServer(async (req, res) => {
  securityHeaders(res);
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/health') return json(res, 200, { ok: true, service: 'seckill-console', time: new Date().toISOString() });
  if (req.method === 'POST' && url.pathname === '/api/login') {
    const ip = clientIp(req);
    const attempt = loginAttempts.get(ip) || { count: 0, reset: Date.now() + 15 * 60 * 1000 };
    if (attempt.reset < Date.now()) { attempt.count = 0; attempt.reset = Date.now() + 15 * 60 * 1000; }
    if (attempt.count >= 8) return json(res, 429, { error: '尝试次数过多，请 15 分钟后重试' });
    try {
      const body = JSON.parse(await readBody(req));
      if (!verifyPassword(body.password || '')) {
        attempt.count++; loginAttempts.set(ip, attempt);
        return json(res, 401, { error: '管理密码不正确' });
      }
      loginAttempts.delete(ip);
      const token = crypto.randomBytes(32).toString('base64url');
      const csrf = crypto.randomBytes(32).toString('base64url');
      const hash = crypto.createHash('sha256').update(token).digest('hex');
      sessions.set(hash, { csrf, expires: Date.now() + SESSION_TTL });
      saveSessions();
      res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}`);
      return json(res, 200, { ok: true, csrf });
    } catch { return json(res, 400, { error: '登录请求无效' }); }
  }
  if (url.pathname.startsWith('/api/')) {
    const session = requireAuth(req, res, req.method !== 'GET');
    if (!session) return;
    if (req.method === 'POST' && url.pathname === '/api/logout') {
      sessions.delete(crypto.createHash('sha256').update(session.token).digest('hex'));
      saveSessions();
      res.setHeader('Set-Cookie', 'sid=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0');
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/overview') {
      return json(res, 200, {
        serverTime: new Date().toISOString(), beijingTime: beijingString(new Date(adjustedNow())),
        timeOffsetMs: Math.round(timeOffsetMs), ntp: lastNtp, runningTaskId,
        browserLogin: browserMode.loginStatus(),
        tasks: state.tasks.map(publicTask), events: state.events.slice(0, 80),
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/browser/login/start') {
      try {
        const body = JSON.parse(await readBody(req));
        const result = await browserMode.startLogin(String(body.provider || ''));
        return json(res, 200, result);
      } catch (err) { return json(res, 400, { error: err.message }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/browser/login/screenshot') {
      const image = await browserMode.loginScreenshot();
      if (!image) return json(res, 404, { error: '登录浏览器未打开或已过期' });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': image.length });
      return res.end(image);
    }
    if (req.method === 'POST' && url.pathname === '/api/browser/login/click') {
      try {
        const body = JSON.parse(await readBody(req));
        await browserMode.clickLogin(body.x, body.y);
        return json(res, 200, { ok: true });
      } catch (err) { return json(res, 400, { error: err.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/browser/login/type') {
      try {
        const body = JSON.parse(await readBody(req));
        await browserMode.typeLogin(body.text, Boolean(body.submit));
        return json(res, 200, { ok: true });
      } catch (err) { return json(res, 400, { error: err.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/browser/login/save') {
      try { return json(res, 200, { saved: await browserMode.saveLogin() }); }
      catch (err) { return json(res, 400, { error: err.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/browser/login/cancel') {
      await browserMode.cancelLogin();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/tasks') {
      try {
        if (runningTaskId) throw new Error('已有任务正在执行，请等待完成');
        if (state.tasks.some(t => t.status === 'scheduled')) throw new Error('已有待执行任务，请先取消或等待完成');
        const body = JSON.parse(await readBody(req));
        const name = String(body.name || '云服务器秒杀').trim().slice(0, 60) || '云服务器秒杀';
        const fireAt = new Date(body.scheduledAt).getTime();
        if (!Number.isFinite(fireAt)) throw new Error('请选择有效的抢购时间');
        if (fireAt < adjustedNow() + 10000) throw new Error('抢购时间必须至少晚于当前时间 10 秒');
        if (fireAt > adjustedNow() + 30 * 24 * 3600 * 1000) throw new Error('最多提前 30 天创建任务');
        const webhookUrl = String(body.webhookUrl || '').trim();
        if (webhookUrl) {
          const wh = new URL(webhookUrl);
          if (wh.protocol !== 'https:') throw new Error('Webhook 必须使用 HTTPS');
          await validateTarget(webhookUrl);
        }
        const mode = ['browser', 'turbo', 'tencent', 'http'].includes(body.mode) ? body.mode : 'http';
        const retries = mode === 'http' ? Math.max(0, Math.min(3, Number(body.retries ?? 2))) : 0;
        const retryDelayMs = Math.max(500, Math.min(10000, Number(body.retryDelayMs ?? 1500)));
        state.seq++;
        const task = {
          id: crypto.randomUUID(), name, fireAt, status: 'scheduled', createdAt: new Date().toISOString(),
          mode, retries, retryDelayMs, webhookUrl: encrypt(webhookUrl),
          monoFire: performance.now() + (fireAt - adjustedNow()),
          prepareNote: '', result: null, error: null,
        };
        if (mode === 'browser') {
          const targetUrl = String(body.url || '').trim();
          const provider = await browserMode.validateBrowserUrl(targetUrl);
          if (!browserMode.hasSession(provider)) throw new Error(`请先保存${provider === 'aliyun' ? '阿里云' : '腾讯云'}登录态`);
          const buttonText = String(body.buttonText || '').trim();
          if (!buttonText || buttonText.length > 80) throw new Error('请填写购买按钮文字，例如：立即抢购');
          const productKeyword = String(body.productKeyword || '').trim().slice(0, 120);
          const confirmButtonText = String(body.confirmButtonText ?? '立即购买').trim().slice(0, 80);
          const browserStrategy = ['auto', 'unlock', 'refresh'].includes(body.browserStrategy) ? body.browserStrategy : 'auto';
          const refreshLeadMs = 0;
          const waitButtonMs = Math.max(5000, Math.min(180000, Number(body.waitButtonMs ?? 90000)));
          Object.assign(task, {
            url: targetUrl, host: new URL(targetUrl).hostname, provider, buttonText, productKeyword,
            confirmButtonText, browserStrategy, refreshLeadMs, waitButtonMs,
            monoFire: performance.now() + Math.max(0, fireAt - adjustedNow()),
          });
        } else if (mode === 'tencent') {
          const targetUrl = String(body.url || '').trim();
          tencentApiMode.validateActivityUrl(targetUrl);
          await validateTarget(targetUrl);
          if (!browserMode.hasSession('tencent')) throw new Error('请先保存腾讯云登录态');
          Object.assign(task, {
            url: targetUrl, host: new URL(targetUrl).hostname, provider: 'tencent',
            regions: tencentApiMode.normalizeRegions(body.regionIds),
            expectedPriceFen: Math.max(1, Math.min(100000000, Math.round(Number(body.expectedPriceYuan ?? 38) * 100))),
            productType: String(body.productType || 'lighthouse_v5').trim().slice(0, 80) || 'lighthouse_v5',
          });
        } else {
          const config = parseCurl(body.cURL);
          await validateTarget(config.url);
          Object.assign(task, {
            method: config.method, url: config.url, host: config.host,
            headers: Object.fromEntries(Object.entries(config.headers).map(([k, v]) => [k, encrypt(v)])),
            headerNames: Object.keys(config.headers), body: encrypt(config.body),
          });
        }
        state.tasks.unshift(task);
        state.tasks = state.tasks.slice(0, 50);
        event('create', `已创建任务 ${name}，北京时间 ${beijingString(new Date(fireAt))} 触发`, task.id);
        persist();
        return json(res, 201, { task: publicTask(task) });
      } catch (err) { return json(res, 400, { error: err.message }); }
    }
    const cancelMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const task = state.tasks.find(t => t.id === cancelMatch[1]);
      if (!task) return json(res, 404, { error: '任务不存在' });
      if (['accepted', 'rejected', 'failed', 'cancelled'].includes(task.status)) return json(res, 400, { error: '任务已结束，无法取消' });
      task.status = 'cancelled';
      task.finishedAt = new Date().toISOString();
      task.result = { label: '已取消', detail: '未发送新的业务请求；如此前已发出，请到控制台核对。' };
      if (task.abort) task.abort();
      if (task.mode === 'tencent') await tencentApiMode.cancelTask(task.id);
      if (task.mode === 'browser') await browserMode.cancelTask(task.id);
      if (task.mode === 'turbo') turboMode.cancelTask(task.id);
      event('cancel', `任务 ${task.name} 已取消`, task.id);
      persist();
      return json(res, 200, { task: publicTask(task) });
    }
    const curlMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/requests\/(\d+)\/curl$/);
    if (req.method === 'GET' && curlMatch) {
      const task = state.tasks.find(item => item.id === curlMatch[1]);
      const request = task?.result?.requests?.[Number(curlMatch[2])];
      if (!request?.curl) return json(res, 404, { error: '抓包记录不存在或已清除' });
      try {
        const curl = decrypt(request.curl);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(curl) });
        return res.end(curl);
      } catch { return json(res, 500, { error: '抓包记录解密失败' }); }
    }
    const clearRequestsMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/requests\/clear$/);
    if (req.method === 'POST' && clearRequestsMatch) {
      const task = state.tasks.find(item => item.id === clearRequestsMatch[1]);
      if (!task?.result?.requests) return json(res, 404, { error: '没有可清除的抓包记录' });
      task.result.requests = task.result.requests.map(({ curl, ...request }) => request);
      persist();
      event('security', `任务 ${task.name} 的抓包凭据已清除`, task.id);
      return json(res, 200, { ok: true });
    }
    const screenshotMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/screenshot$/);
    if (req.method === 'GET' && screenshotMatch) {
      const task = state.tasks.find(item => item.id === screenshotMatch[1]);
      const file = task ? browserMode.screenshotFile(task) : null;
      if (!file) return json(res, 404, { error: '截图不存在' });
      const image = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': image.length });
      return res.end(image);
    }
    if (req.method === 'POST' && url.pathname === '/api/time-sync') {
      const result = await syncTime();
      return json(res, result ? 200 : 503, { ok: Boolean(result), ntp: result, beijingTime: beijingString(new Date(adjustedNow())) });
    }
    if (req.method === 'POST' && url.pathname === '/api/password') {
      try {
        const body = JSON.parse(await readBody(req));
        if (!verifyPassword(body.currentPassword || '')) return json(res, 400, { error: '当前密码不正确' });
        if (typeof body.newPassword !== 'string' || body.newPassword.length < 12 || body.newPassword.length > 128) return json(res, 400, { error: '新密码长度需为 12–128 位' });
        const salt = crypto.randomBytes(16).toString('hex');
        auth = { salt, hash: crypto.scryptSync(body.newPassword, salt, 64).toString('hex'), created: new Date().toISOString() };
        saveAuth(auth);
        sessions.clear();
        saveSessions();
        event('security', '管理密码已修改，所有会话已失效');
        return json(res, 200, { ok: true });
      } catch { return json(res, 400, { error: '请求无效' }); }
    }
    return json(res, 404, { error: '接口不存在' });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: '方法不允许' });
  let file = url.pathname === '/' ? 'index.html' : path.basename(url.pathname);
  if (!['index.html', 'app.js', 'styles.css', 'capture-extension.zip'].includes(file)) return json(res, 404, { error: '页面不存在' });
  const fullPath = path.join(PUBLIC_DIR, file);
  try {
    const data = fs.readFileSync(fullPath);
    const ext = path.extname(file);
    const headers = {
      'Content-Type': ext === '.html' ? 'text/html; charset=utf-8' : ext === '.js' ? 'text/javascript; charset=utf-8' : ext === '.css' ? 'text/css; charset=utf-8' : 'application/zip',
      'Cache-Control': 'no-cache',
    };
    if (ext === '.zip') headers['Content-Disposition'] = 'attachment; filename="capture-extension.zip"';
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch { json(res, 404, { error: '页面不存在' }); }
});

setInterval(() => {
  const now = adjustedNow();
  for (const task of state.tasks) {
    if (task.status !== 'scheduled') continue;
    const prepareLead = task.mode === 'tencent' ? 180000 : task.mode === 'browser' ? 60000 : task.mode === 'turbo' ? 45000 : 30000;
    if (!task.preparedAt && !preparingTasks.has(task.id) && task.fireAt - now <= prepareLead) {
      preparingTasks.add(task.id);
      void prepareTask(task).finally(async () => {
        preparingTasks.delete(task.id);
        if (task.status === 'cancelled') {
          if (task.mode === 'tencent') await tencentApiMode.cancelTask(task.id);
          if (task.mode === 'browser') await browserMode.cancelTask(task.id);
          if (task.mode === 'turbo') turboMode.cancelTask(task.id);
        }
      });
    }
    if (task.monoFire && performance.now() >= task.monoFire) {
      task.monoFire = null;
      void executeTask(task);
    }
  }
}, 200);
setInterval(() => { void syncTime(); }, 30 * 60 * 1000);
setInterval(() => {
  let changed = false;
  for (const [hash, session] of sessions) if (session.expires < Date.now()) { sessions.delete(hash); changed = true; }
  for (const [ip, attempt] of loginAttempts) if (attempt.reset < Date.now()) loginAttempts.delete(ip);
  if (changed) saveSessions();
}, 60 * 1000).unref();
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await tencentApiMode.shutdown();
  await browserMode.shutdown();
  await turboMode.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
restoreTasks();
server.listen(PORT, '127.0.0.1', () => {
  console.log(`seckill-console listening on 127.0.0.1:${PORT}; timezone=${beijingString()}`);
  void syncTime();
});
