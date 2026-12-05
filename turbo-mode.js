'use strict';

const http2 = require('node:http2');
const tls = require('node:tls');
const net = require('node:net');
const dns = require('node:dns/promises');

const FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding', 'upgrade',
  'keep-alive', 'proxy-connection', 'expect', 'te', 'trailer', 'http2-settings',
]);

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
  async function connect(resource) {
    let lastError;
    for (const address of resource.addresses) {
      try {
        const connected = await connectOnce(resource.url, address);
        resource.session = connected.session;
        resource.address = connected.address;
        resource.connectedAt = Date.now();
        resource.session.on('error', err => event('turbo', `任务 ${resource.task.name} 的 HTTP/2 连接异常：${err.message}`, resource.task.id));
        resource.session.on('close', () => event('turbo', `任务 ${resource.task.name} 的 HTTP/2 连接已关闭`, resource.task.id));
        return;
      } catch (err) { lastError = err; }
    }
    throw lastError || new Error('无法建立 HTTP/2 连接');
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
      address: null, connectedAt: null, checkTimer: null,
    };
    resources.set(task.id, resource);
    try {
      await connect(resource);
      task.preparedAt = new Date().toISOString();
      task.prepareNote = `HTTP/2 已预连接至 ${resource.address}；请求已预构建，未提前发送`;
      task.monoFire = performance.now() + Math.max(0, task.fireAt - adjustedNow());
      const checkDelay = Math.max(0, task.fireAt - adjustedNow() - 5000);
      resource.checkTimer = setTimeout(async () => {
        if (!resources.has(task.id) || task.status !== 'scheduled') return;
        if (!resource.session || resource.session.closed || resource.session.destroyed) {
          try { await connect(resource); } catch (err) { event('turbo', `任务 ${task.name} 发送前重连失败：${err.message}`, task.id); }
        }
      }, checkDelay);
      resource.checkTimer.unref();
      persist();
      event('prepare', `任务 ${task.name} 的 HTTP/2 连接和请求已就绪`, task.id);
    } catch (err) {
      resources.delete(task.id);
      clearTimeout(resource.checkTimer);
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
  async function execute(task) {
    const resource = await ensure(task);
    const started = performance.now();
    const result = await new Promise((resolve, reject) => {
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
    return {
      ...result,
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
    try { resource.session?.close(); } catch {}
    setTimeout(() => { try { resource.session?.destroy(); } catch {} }, 50).unref();
  }
  async function shutdown() {
    for (const taskId of [...resources.keys()]) cancelTask(taskId);
  }
  return { validate, prepare, execute, cancelTask, shutdown };
};
