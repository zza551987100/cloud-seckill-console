'use strict';

const http2 = require('node:http2');
const tls = require('node:tls');
const net = require('node:net');
const dns = require('node:dns/promises');

const FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding', 'upgrade',
  'keep-alive', 'proxy-connection', 'expect', 'te', 'trailer', 'http2-settings',
]);

const TERMINAL_RE = /已售罄|售罄|抢光|已结束|库存不足|不符合|没有资格|已购买|参数错误|实名|人脸|sold\s*out|no\s*stock|already\s*bought/i;
const RETRYABLE_RE = /未开始|尚未开始|未到.{0,6}时间|活动未开始|即将开始|not\s*start|not\s*open|too\s*early|排队|繁忙|系统忙|限流|频率.{0,4}过快|请稍后|busy|rate\s*limit|try\s*again/i;

module.exports = function createTurboMode(deps) {
  const { decrypt, event, persist, adjustedNow, validateTarget } = deps;
  const resources = new Map();

  function validate(task) {
    const url = new URL(task.url);
    if (url.protocol !== 'https:') throw new Error('极速模式只允许 HTTPS 请求');
    if (!/^(?:[a-z0-9-]+\.)*(?:tencent|aliyun)\.com$/i.test(url.hostname)) throw new Error('极速模式只支持腾讯云和阿里云官方域名');
    return url;
  }
  async function resolveAddresses(hostname) {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    const addresses = records.map(item => item.address).filter(address => net.isIP(address) === 4);
    if (!addresses.length) throw new Error('目标域名没有可用的 IPv4 地址');
    return [...new Set(addresses)];
  }
  function connectOnce(url, address) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let session;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          try { session?.destroy(); } catch {}
          reject(err);
        } else resolve(value);
      };
      const timer = setTimeout(() => finish(new Error('HTTP/2 连接超时')), 6000);
      try {
        session = http2.connect(`https://${url.hostname}`, {
          settings: { enablePush: false },
          createConnection: () => {
            const raw = net.connect({ host: address, port: 443 });
            raw.setTimeout(6000, () => raw.destroy(new Error('TCP 连接超时')));
            const secure = tls.connect({ socket: raw, servername: url.hostname, ALPNProtocols: ['h2'] });
            secure.once('secureConnect', () => raw.setTimeout(0));
            secure.once('error', () => {});
            return secure;
          },
        });
        session.once('connect', () => {
          if (session.alpnProtocol !== 'h2') return finish(new Error('目标服务器未协商 HTTP/2'));
          session.setTimeout(0);
          finish(null, { session, address });
        });
        session.once('error', err => finish(err));
      } catch (err) { finish(err); }
    });
  }
  function connect(resource) {
    if (resource.connecting) return resource.connecting;
    resource.connecting = (async () => {
      let lastError;
      const previous = resource.session;
      for (const address of resource.addresses) {
        try {
          const connected = await connectOnce(resource.url, address);
          resource.session = connected.session;
          resource.address = connected.address;
          resource.connectedAt = Date.now();
          resource.session.on('error', err => event('turbo', `任务 ${resource.task.name} 的 HTTP/2 连接异常：${err.message}`, resource.task.id));
          resource.session.on('close', () => event('turbo', `任务 ${resource.task.name} 的 HTTP/2 连接已关闭`, resource.task.id));
          if (previous && previous !== resource.session) { try { previous.destroy(); } catch {} }
          return;
        } catch (err) { lastError = err; }
      }
      throw lastError || new Error('无法建立 HTTP/2 连接');
    })().finally(() => { resource.connecting = null; });
    return resource.connecting;
  }
  function startKeepAlive(resource) {
    clearInterval(resource.pingTimer);
    resource.pingTimer = setInterval(() => {
      if (!resources.has(resource.task.id) || resource.task.status !== 'scheduled') {
        clearInterval(resource.pingTimer);
        return;
      }
      const s = resource.session;
      if (!s || s.closed || s.destroyed) {
        connect(resource).catch(err => event('turbo', `任务 ${resource.task.name} 保活重连失败：${err.message}`, resource.task.id));
        return;
      }
      try {
        s.ping((err) => {
          if (err && resources.has(resource.task.id) && resource.task.status === 'scheduled') {
            connect(resource).catch(() => {});
          }
        });
      } catch {
        connect(resource).catch(() => {});
      }
    }, 25000);
    resource.pingTimer.unref();
  }
  async function prepare(task) {
    if (resources.has(task.id)) return;
    const url = validate(task);
    await validateTarget(task.url);
    const addresses = await resolveAddresses(url.hostname);
    const headers = {};
    for (const [name, encrypted] of Object.entries(task.headers || {})) {
      const lower = name.toLowerCase();
      if (FORBIDDEN_HEADERS.has(lower)) continue;
      headers[lower] = decrypt(encrypted);
    }
    const body = task.body ? Buffer.from(decrypt(task.body), 'utf8') : null;
    if (body && !headers['content-type']) headers['content-type'] = 'application/json';
    if (body) headers['content-length'] = String(body.length);
    const requestHeaders = {
      ':method': task.method,
      ':path': `${url.pathname}${url.search}`,
      ':authority': url.host,
      ...headers,
    };
    const resource = {
      task, url, addresses, headers: requestHeaders, body, session: null,
      address: null, connectedAt: null, checkTimer: null, pingTimer: null, connecting: null,
    };
    resources.set(task.id, resource);
    try {
      await connect(resource);
      startKeepAlive(resource);
      task.preparedAt = new Date().toISOString();
      task.prepareNote = `HTTP/2 已预连接至 ${resource.address} 并启用保活；支持未开始短窗重试`;
      task.monoFire = performance.now() + Math.max(0, task.fireAt - adjustedNow());
      const checkDelay = Math.max(0, task.fireAt - adjustedNow() - 3000);
      resource.checkTimer = setTimeout(async () => {
        if (!resources.has(task.id) || task.status !== 'scheduled') return;
        if (!resource.session || resource.session.closed || resource.session.destroyed) {
          try { await connect(resource); } catch (err) { event('turbo', `任务 ${resource.task.name} 发送前重连失败：${err.message}`, task.id); }
        }
      }, checkDelay);
      resource.checkTimer.unref();
      persist();
      event('prepare', `任务 ${task.name} 的 HTTP/2 连接和请求已就绪`, task.id);
    } catch (err) {
      resources.delete(task.id);
      clearTimeout(resource.checkTimer);
      clearInterval(resource.pingTimer);
      try { resource.session?.destroy(); } catch {}
      throw err;
    }
  }
  async function ensure(task) {
    let resource = resources.get(task.id);
    if (!resource) {
      await prepare(task);
      resource = resources.get(task.id);
    }
    if (!resource.session || resource.session.closed || resource.session.destroyed) await connect(resource);
    return resource;
  }
  function sendOnce(resource) {
    return new Promise((resolve, reject) => {
      let stream;
      let responseHeaders = null;
      const chunks = [];
      let size = 0;
      let settled = false;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve(value);
      };
      const timer = setTimeout(() => {
        try { stream?.close(http2.constants.NGHTTP2_CANCEL); } catch {}
        finish(new Error('极速请求超时'));
      }, 12000);
      try {
        stream = resource.session.request({ ...resource.headers }, { endStream: !resource.body });
        stream.on('response', headers => { responseHeaders = headers; });
        stream.on('data', chunk => {
          size += chunk.length;
          if (size <= 16384) chunks.push(chunk);
          else stream.close(http2.constants.NGHTTP2_CANCEL);
        });
        stream.on('end', () => finish(null, {
          status: Number(responseHeaders?.[':status'] || 0),
          text: Buffer.concat(chunks).toString('utf8'),
        }));
        stream.on('error', err => finish(err));
        stream.on('aborted', () => finish(new Error('HTTP/2 请求被中断')));
        if (resource.body) {
          stream.write(resource.body);
          stream.end();
        }
      } catch (err) { finish(err); }
    });
  }
  function shouldRetryResponse(result) {
    if (!result) return true;
    const { status, text } = result;
    if (status === 401 || status === 403) return false;
    if (TERMINAL_RE.test(text || '')) return false;
    if (status === 429 || status === 502 || status === 503 || status === 504) return true;
    return RETRYABLE_RE.test(text || '');
  }
  async function execute(task) {
    let resource = await ensure(task);
    clearInterval(resource.pingTimer);
    const windowMs = Math.max(0, Math.min(5000, Number(task.turboWindowMs ?? 1500)));
    const intervalMs = Math.max(30, Math.min(500, Number(task.turboIntervalMs ?? 80)));
    const maxAttempts = Math.max(1, Math.min(20, Number(task.turboMaxAttempts ?? 12)));
    const started = performance.now();
    const deadline = Date.now() + windowMs;
    let attempts = 0;
    let lastResult = null;
    while (attempts < maxAttempts) {
      if (task.status === 'cancelled') throw new Error('任务已取消');
      attempts++;
      if (!resource.session || resource.session.closed || resource.session.destroyed) await connect(resource);
      try {
        lastResult = await sendOnce(resource);
      } catch (err) {
        if (task.status === 'cancelled') throw err;
        throw new Error(`极速请求结果未知：${err.message}。为避免重复下单未自动重发，请到控制台核对订单`);
      }
      if (!shouldRetryResponse(lastResult)) break;
      if (attempts >= maxAttempts || Date.now() >= deadline) break;
      if (attempts === 1) event('retry', `任务 ${task.name} 收到明确可重试响应，触发短窗重试`, task.id);
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    return {
      ...lastResult,
      attempts,
      durationMs: Math.round(performance.now() - started),
      connectionReused: true,
      protocol: resource.session.alpnProtocol || 'h2',
      peerAddress: resource.address,
      connectionAgeMs: Date.now() - resource.connectedAt,
    };
  }
  function cancelTask(taskId) {
    const resource = resources.get(taskId);
    if (!resource) return;
    resources.delete(taskId);
    clearTimeout(resource.checkTimer);
    clearInterval(resource.pingTimer);
    try { resource.session?.close(); } catch {}
    setTimeout(() => { try { resource.session?.destroy(); } catch {} }, 50).unref();
  }
  async function shutdown() {
    for (const taskId of [...resources.keys()]) cancelTask(taskId);
  }
  return { validate, prepare, execute, cancelTask, shutdown, _shouldRetryResponse: shouldRetryResponse };
};
