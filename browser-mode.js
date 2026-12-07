'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LOGIN_URLS = {
  tencent: 'https://cloud.tencent.com/login',
  aliyun: 'https://account.aliyun.com/login/login.htm',
};
const PROVIDER_NAMES = { tencent: '腾讯云', aliyun: '阿里云' };

module.exports = function createBrowserMode(deps) {
  const { dataDir, encrypt, decrypt, event, persist, adjustedNow, validateTarget } = deps;
  const prepared = new Map();
  let activeLogin = null;
  let loginBusy = false;

  function playwright() {
    return require('playwright-core');
  }
  function providerForUrl(url) {
    const hostname = new URL(url).hostname;
    if (/(?:^|\.)aliyun\.com$/i.test(hostname)) return 'aliyun';
    if (/(?:^|\.)tencent\.com$/i.test(hostname)) return 'tencent';
    throw new Error('浏览器模式只支持腾讯云和阿里云官方域名');
  }
  async function validateBrowserUrl(url) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') throw new Error('活动地址必须使用 HTTPS');
    const provider = providerForUrl(url);
    await validateTarget(url);
    return provider;
  }
  function sessionFile(provider) {
    if (!PROVIDER_NAMES[provider]) throw new Error('未知云厂商');
    return path.join(dataDir, `browser-session-${provider}.enc`);
  }
  function storageStateFor(provider) {
    const saved = JSON.parse(decrypt(fs.readFileSync(sessionFile(provider), 'utf8')));
    return saved.storageState || saved;
  }
  function savedSessions() {
    const result = {};
    for (const provider of Object.keys(PROVIDER_NAMES)) {
      try {
        const stat = fs.statSync(sessionFile(provider));
        result[provider] = { savedAt: stat.mtime.toISOString() };
      } catch { result[provider] = null; }
    }
    return result;
  }
  function hasSession(provider) { return Boolean(savedSessions()[provider]); }
  function findHeadlessShell() {
    const root = process.env.PLAYWRIGHT_BROWSERS_PATH;
    if (!root || !fs.existsSync(root)) return null;
    const queue = [root];
    while (queue.length) {
      const directory = queue.shift();
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) { queue.push(full); continue; }
        if (entry.name === 'chrome-headless-shell' || entry.name === 'headless_shell') return full;
      }
    }
    return null;
  }
  async function launch() {
    const { chromium } = playwright();
    return chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || findHeadlessShell() || undefined,
      args: [
        '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
        '--renderer-process-limit=1', '--disable-extensions', '--disable-background-networking',
        '--disable-component-update', '--disable-default-apps', '--disable-sync',
        '--mute-audio', '--no-first-run', '--window-size=1024,720',
      ],
    });
  }
  async function newContext(browser, storageState) {
    return browser.newContext({
      viewport: { width: 1024, height: 720 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      storageState,
      ignoreHTTPSErrors: false,
    });
  }
  async function openProviderContext(provider) {
    if (!PROVIDER_NAMES[provider]) throw new Error('未知云厂商');
    if (!hasSession(provider)) throw new Error(`请先保存${PROVIDER_NAMES[provider]}登录态`);
    const browser = await launch();
    let context;
    const tempState = path.join(dataDir, `browser-state-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`);
    try {
      fs.writeFileSync(tempState, JSON.stringify(storageStateFor(provider)), { mode: 0o600 });
      context = await newContext(browser, tempState);
      fs.rmSync(tempState, { force: true });
      return { browser, context };
    } catch (err) {
      try { await context?.close(); } catch {}
      try { await browser.close(); } catch {}
      try { fs.rmSync(tempState, { force: true }); } catch {}
      throw err;
    }
  }
  async function closeActiveLogin() {
    if (!activeLogin) return;
    const current = activeLogin;
    activeLogin = null;
    try { await current.context.close(); } catch {}
    try { await current.browser.close(); } catch {}
  }
  async function loginScreenshot() {
    if (!activeLogin) return null;
    if (Date.now() - activeLogin.startedAt > 10 * 60 * 1000) {
      await closeActiveLogin();
      return null;
    }
    try {
      if (activeLogin.page.isClosed()) { await closeActiveLogin(); return null; }
      return await activeLogin.page.screenshot({ type: 'png', fullPage: false });
    } catch { return null; }
  }
  function loginStatus() {
    return {
      active: Boolean(activeLogin),
      provider: activeLogin?.provider || null,
      startedAt: activeLogin?.startedAt || null,
      url: activeLogin?.page?.url() || activeLogin?.loginUrl || null,
      saved: savedSessions(),
    };
  }
  async function startLogin(provider) {
    if (!LOGIN_URLS[provider]) throw new Error('请选择腾讯云或阿里云');
    if (loginBusy) throw new Error('正在启动浏览器，请稍候');
    loginBusy = true;
    try {
      await closeActiveLogin();
      const browser = await launch();
      let context;
      try {
        context = await newContext(browser);
        const page = await context.newPage();
        activeLogin = { browser, context, page, provider, startedAt: Date.now(), loginUrl: LOGIN_URLS[provider] };
        await page.goto(LOGIN_URLS[provider], { waitUntil: 'domcontentloaded', timeout: 45000 });
        if (provider === 'tencent') {
          try { await page.getByText('微信', { exact: true }).first().click({ timeout: 4000 }); } catch {}
        }
        await page.waitForTimeout(1800);
        event('browser', `${PROVIDER_NAMES[provider]}登录浏览器已打开，等待扫码`);
        return loginStatus();
      } catch (err) {
        try { await context?.close(); } catch {}
        try { await browser.close(); } catch {}
        activeLogin = null;
        throw err;
      }
    } finally { loginBusy = false; }
  }
  async function clickLogin(normalizedX, normalizedY) {
    if (!activeLogin) throw new Error('登录浏览器未打开');
    const x = Number(normalizedX), y = Number(normalizedY);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) throw new Error('点击坐标无效');
    const viewport = activeLogin.page.viewportSize();
    await activeLogin.page.mouse.click(viewport.width * x, viewport.height * y);
    await activeLogin.page.waitForTimeout(500);
  }
  async function validateLogin(context, provider) {
    const checkUrl = provider === 'tencent' ? 'https://console.cloud.tencent.com/' : 'https://home.console.aliyun.com/';
    let response;
    try {
      response = await context.request.get(checkUrl, { timeout: 20000, failOnStatusCode: false, maxRedirects: 5 });
    } catch (err) {
      throw new Error(`无法验证${PROVIDER_NAMES[provider]}登录状态：${err.message}`);
    }
    const finalUrl = response.url();
    if (/login|passport|signin|oauth|account\.aliyun\.com\/login/i.test(finalUrl)) {
      throw new Error(`${PROVIDER_NAMES[provider]}登录尚未完成，验证请求仍被重定向到登录页`);
    }
    return true;
  }
  async function validateStoredState(browser, storageState, provider) {
    const context = await browser.newContext({
      viewport: { width: 1024, height: 720 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      storageState,
    });
    try {
      await validateLogin(context, provider);
      if (provider === 'tencent') {
        const page = await context.newPage();
        await page.goto('https://cloud.tencent.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
        const cookies = await context.cookies('https://cloud.tencent.com');
        const skey = cookies.find(cookie => cookie.name === 'skey' || cookie.name === 'p_skey')?.value || '';
        let hash = 5381;
        for (let i = 0; i < skey.length; i++) hash += (hash << 5) + skey.charCodeAt(i);
        const token = String(2147483647 & hash);
        const result = await page.evaluate(async csrf => {
          try {
            const response = await fetch('https://act-api.cloud.tencent.com/user/get-info', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf },
              credentials: 'include',
              body: '{}',
            });
            return await response.json();
          } catch (error) { return { code: -1, msg: String(error?.message || error) }; }
        }, token);
        if (Number(result?.code) !== 0) {
          throw new Error(`腾讯账号校验未通过：${result?.code ?? 'unknown'} ${String(result?.msg || '').slice(0, 120)}`);
        }
      }
    } finally {
      await context.close();
    }
  }
  async function saveLogin() {
    if (!activeLogin) throw new Error('登录浏览器未打开');
    const current = activeLogin;
    const cookies = await current.context.cookies();
    const names = new Set(cookies.map(cookie => cookie.name));
    if (current.provider === 'tencent' && !names.has('skey') && !names.has('p_skey')) {
      throw new Error('腾讯云登录尚未完成：没有拿到 skey。请等页面显示账号信息后再保存');
    }
    if (current.provider === 'tencent' && !names.has('uin')) {
      throw new Error('腾讯云登录尚未完成：没有拿到 uin。请确认扫码成功后稍等几秒再保存');
    }
    if (current.provider === 'aliyun' && !cookies.some(cookie => /login_aliyunid|aliyun_login/i.test(cookie.name))) {
      throw new Error('阿里云登录尚未完成：没有拿到登录 Cookie。请等页面进入账号状态后再保存');
    }
    await validateLogin(current.context, current.provider);
    const storageState = await current.context.storageState();
    await validateStoredState(current.browser, storageState, current.provider);
    const payload = encrypt(JSON.stringify({ savedAt: new Date().toISOString(), loginUrl: current.loginUrl, storageState }));
    const file = sessionFile(current.provider);
    fs.writeFileSync(file, payload, { mode: 0o600 });
    await closeActiveLogin();
    event('browser', `${PROVIDER_NAMES[current.provider]}登录态已加密保存`);
    return savedSessions();
  }
  async function typeLogin(text, submit = false) {
    if (!activeLogin) throw new Error('登录浏览器未打开');
    const value = String(text ?? '');
    if (!value || value.length > 128 || /[\r\n\x00-\x1f]/.test(value)) throw new Error('请输入有效的验证码或文字');
    const page = activeLogin.page;
    const input = page.locator('input:visible:not([type="hidden"]):not([disabled])').first();
    if (await input.count()) await input.focus().catch(() => {});
    await page.keyboard.type(value, { delay: 30 });
    if (submit) await page.keyboard.press('Enter');
    await page.waitForTimeout(500);
    return true;
  }
  async function cancelLogin() {
    await closeActiveLogin();
    event('browser', '登录浏览器已关闭');
  }
  async function prepare(task) {
    if (prepared.has(task.id)) return;
    const provider = await validateBrowserUrl(task.url);
    if (!hasSession(provider)) throw new Error(`请先保存${PROVIDER_NAMES[provider]}登录态`);
    const browser = await launch();
    try {
      const stateFile = path.join(dataDir, `browser-state-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`);
      fs.writeFileSync(stateFile, JSON.stringify(storageStateFor(provider)), { mode: 0o600 });
      const context = await newContext(browser, stateFile);
      fs.rmSync(stateFile, { force: true });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const resource = { browser, context, page, refreshPage: null };
      prepared.set(task.id, resource);
      await page.goto(task.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      if (/login|passport|signin/i.test(new URL(page.url()).pathname)) throw new Error('登录态可能已失效，请重新扫码保存');
      if (task.browserStrategy === 'auto') {
        resource.refreshPage = await context.newPage();
        resource.refreshPage.setDefaultTimeout(15000);
        await resource.refreshPage.goto(task.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
      await page.waitForTimeout(1200);
      task.provider = provider;
      task.preparedAt = new Date().toISOString();
      task.prepareNote = task.browserStrategy === 'auto'
        ? '已打开两个活动页面：一个监控按钮自动解锁，一个到点刷新；任意页面命中后只点击一次'
        : task.browserStrategy === 'refresh'
          ? '浏览器已提前打开活动页；到点立即刷新并点击'
          : '浏览器已提前打开活动页；到点监控按钮自动解锁并点击';
      task.monoFire = performance.now() + Math.max(0, task.fireAt - adjustedNow());
      persist();
      event('prepare', `任务 ${task.name} 的浏览器已完成提前准备`, task.id);
    } catch (err) {
      prepared.delete(task.id);
      try { await browser.close(); } catch {}
      throw err;
    }
  }
  async function cancelTask(taskId) {
    const resource = prepared.get(taskId);
    if (!resource) return;
    prepared.delete(taskId);
    try { await resource.context.close(); } catch {}
    try { await resource.browser.close(); } catch {}
  }
  async function clickWhenReady(page, task, options = {}) {
    const deadline = adjustedNow() + task.waitButtonMs;
    const refreshPoints = options.refreshPoints || [];
    const race = options.race || null;
    let refreshIndex = 0;
    const marker = `qoder-seckill-${task.id || crypto.randomUUID()}-${crypto.randomBytes(4).toString('hex')}`;
    while (adjustedNow() < deadline) {
      if (task.status === 'cancelled') throw new Error('任务已取消');
      if (race?.claimed) throw new Error('RACE_LOST');
      const nextRefresh = refreshIndex < refreshPoints.length ? refreshPoints[refreshIndex] : deadline;
      const sliceMs = Math.max(25, Math.min(400, deadline - adjustedNow(), nextRefresh - adjustedNow()));
      const result = await page.evaluate(({ buttonText, productKeyword, marker, sliceMs }) => new Promise(resolve => {
        const normalize = value => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
        const wanted = normalize(buttonText);
        const keyword = normalize(productKeyword);
        const visible = element => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          const cls = typeof element.className === 'string' ? element.className : '';
          return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
            && !element.disabled && element.getAttribute('aria-disabled') !== 'true'
            && !/\b(?:disabled|is-disabled|ant-btn-disabled|next-btn-disabled)\b/i.test(cls);
        };
        const findTarget = () => {
          const candidates = [...document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]')].filter(visible);
          const scored = candidates.map(element => {
            const own = normalize(element.innerText || element.value || element.getAttribute('aria-label'));
            if (!own.includes(wanted)) return null;
            let score = 0;
            if (keyword) {
              let node = element;
              for (let depth = 0; depth < 7 && node; depth++, node = node.parentElement) {
                if (normalize(node.textContent).includes(keyword)) { score += 20 - depth; break; }
              }
              if (!score) return null;
            }
            if (/售罄|抢光|已结束|coming|disabled/.test(own)) score -= 50;
            return { element, score, text: own.slice(0, 80) };
          }).filter(Boolean).sort((a, b) => b.score - a.score);
          const target = scored[0];
          if (!target) return null;
          target.element.setAttribute('data-qoder-seckill-target', marker);
          target.element.scrollIntoView({ block: 'center', inline: 'center' });
          return { found: true, text: target.text };
        };
        const immediate = findTarget();
        if (immediate) return resolve(immediate);
        let settled = false;
        let observer = null;
        let intervalId = null;
        let timerId = null;
        const done = value => {
          if (settled) return;
          settled = true;
          observer?.disconnect();
          clearInterval(intervalId);
          clearTimeout(timerId);
          resolve(value);
        };
        const check = () => {
          const hit = findTarget();
          if (hit) done(hit);
        };
        if (document.body || document.documentElement) {
          observer = new MutationObserver(check);
          observer.observe(document.body || document.documentElement, {
            childList: true, subtree: true, attributes: true,
            attributeFilter: ['disabled', 'aria-disabled', 'class', 'style'],
          });
        }
        intervalId = setInterval(check, 25);
        timerId = setTimeout(() => done({ found: false }), sliceMs);
      }), { buttonText: task.buttonText, productKeyword: task.productKeyword || '', marker, sliceMs });
      if (result.found) {
        if (race?.claimed) throw new Error('RACE_LOST');
        if (race) race.claimed = true;
        try {
          await page.locator(`[data-qoder-seckill-target="${marker}"]`).click({ timeout: 2000 });
          return { ...result, strategy: options.strategy || 'unlock' };
        } finally {
          await page.locator(`[data-qoder-seckill-target="${marker}"]`).evaluateAll(elements => elements.forEach(element => element.removeAttribute('data-qoder-seckill-target'))).catch(() => {});
        }
      }
      if (refreshIndex < refreshPoints.length && adjustedNow() >= refreshPoints[refreshIndex]) {
        refreshIndex++;
        event('browser', `任务 ${task.name} 的${options.strategy === 'refresh' ? '刷新页面' : '解锁页面'}按钮暂未出现，执行兜底补充刷新`, task.id);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
      }
    }
    throw new Error(`等待 ${task.waitButtonMs / 1000} 秒后仍未找到可点击的购买按钮`);
  }
  async function clickConfirmButton(page, task, originalUrl) {
    if (!task.confirmButtonText) return { found: false, skipped: true };
    const deadline = adjustedNow() + 8000;
    const marker = `qoder-confirm-${task.id || crypto.randomUUID()}`;
    while (adjustedNow() < deadline) {
      if (task.status === 'cancelled') throw new Error('任务已取消');
      if (page.url() !== originalUrl && /order|pay|checkout|confirm|billing|待支付|收银台/.test(page.url())) return { found: false, navigated: true };
      const result = await page.evaluate(({ buttonText, marker }) => {
        const normalize = value => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
        const wanted = normalize(buttonText);
        const visible = element => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          const cls = typeof element.className === 'string' ? element.className : '';
          return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && !element.disabled && element.getAttribute('aria-disabled') !== 'true' && !/\b(?:disabled|is-disabled|ant-btn-disabled|next-btn-disabled)\b/i.test(cls);
        };
        const candidates = [...document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]')].filter(visible);
        const matches = candidates.map(element => {
          const own = normalize(element.innerText || element.value || element.getAttribute('aria-label'));
          if (!own.includes(wanted)) return null;
          if (/售罄|抢光|已结束|disabled/.test(own)) return null;
          const rect = element.getBoundingClientRect();
          return { element, top: rect.top, text: own.slice(0, 80) };
        }).filter(Boolean).sort((a, b) => b.top - a.top);
        const target = matches[0];
        if (!target) return { found: false };
        target.element.setAttribute('data-qoder-confirm-target', marker);
        target.element.scrollIntoView({ block: 'center', inline: 'center' });
        return { found: true, text: target.text };
      }, { buttonText: task.confirmButtonText, marker });
      if (result.found) {
        try {
          await page.locator(`[data-qoder-confirm-target="${marker}"]`).click({ timeout: 2000 });
          return result;
        } finally {
          await page.locator(`[data-qoder-confirm-target="${marker}"]`).evaluateAll(elements => elements.forEach(element => element.removeAttribute('data-qoder-confirm-target'))).catch(() => {});
        }
      }
      await page.waitForTimeout(30);
    }
    return { found: false, timedOut: true };
  }
  async function execute(task) {
    let resource = prepared.get(task.id);
    let tempState = null;
    let winnerPage = null;
    const requests = [];
    const capturePromises = [];
    const strategy = ['auto', 'unlock', 'refresh'].includes(task.browserStrategy) ? task.browserStrategy : 'auto';
    try {
      if (!resource) {
        const provider = await validateBrowserUrl(task.url);
        if (!hasSession(provider)) throw new Error(`请先保存${PROVIDER_NAMES[provider]}登录态`);
        const browser = await launch();
        tempState = path.join(dataDir, `browser-state-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`);
        fs.writeFileSync(tempState, JSON.stringify(storageStateFor(provider)), { mode: 0o600 });
        const context = await newContext(browser, tempState);
        fs.rmSync(tempState, { force: true });
        tempState = null;
        const page = await context.newPage();
        page.setDefaultTimeout(15000);
        resource = { browser, context, page, refreshPage: null };
        await page.goto(task.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        if (strategy === 'auto') {
          resource.refreshPage = await context.newPage();
          resource.refreshPage.setDefaultTimeout(15000);
          await resource.refreshPage.goto(task.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        }
      }
      const { context } = resource;
      const quoteShell = value => `'${String(value).replaceAll("'", "'\\''")}'`;
      const buildCurl = (request, headers, fallbackCookie) => {
        const lines = [`curl ${quoteShell(request.url())}`, `  -X ${quoteShell(request.method())}`];
        let hasCookie = false;
        for (const [name, value] of Object.entries(headers || {})) {
          if (/^(?:host|content-length|connection|accept-encoding|transfer-encoding|expect|:authority|:method|:path|:scheme)$/i.test(name)) continue;
          if (name.toLowerCase() === 'cookie') hasCookie = true;
          lines.push(`  -H ${quoteShell(`${name}: ${value}`)}`);
        }
        if (!hasCookie && fallbackCookie) lines.push(`  -H ${quoteShell(`Cookie: ${fallbackCookie}`)}`);
        const postData = request.postData();
        if (postData && postData.length <= 8192) lines.push(`  --data-raw ${quoteShell(postData)}`);
        return lines.join(' \\\n');
      };
      const interestingGetRe = /(?:order|purchase|buy|submit|create|seckill|flash|deal|snatch|settle|trade|confirm|benefit|discount|common-buy)/i;
      const ignoredAssetRe = /\.(?:js|css|png|jpe?g|gif|svg|webp|woff2?|ttf|ico)(?:\?|$)|(?:mmstat|retcode|beacon|arms-retcode)\./i;
      const attachCapture = page => {
        const requestMap = new WeakMap();
        page.on('request', request => {
          try {
            const url = request.url();
            if (ignoredAssetRe.test(url) || requests.length >= 25) return;
            const method = request.method();
            const isPostLike = ['POST', 'PUT', 'PATCH'].includes(method);
            const isKeyGet = method === 'GET' && interestingGetRe.test(url);
            if (!isPostLike && !isKeyGet) return;
            const entry = { method, url, status: null, curl: null };
            requestMap.set(request, entry);
            requests.push(entry);
            const pending = (async () => {
              const headers = await request.allHeaders().catch(() => request.headers());
              let fallbackCookie = '';
              if (!Object.keys(headers || {}).some(name => name.toLowerCase() === 'cookie')) {
                const cookies = await context.cookies(url).catch(() => []);
                fallbackCookie = cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
              }
              entry.curl = encrypt(buildCurl(request, headers, fallbackCookie));
            })().catch(() => {});
            capturePromises.push(pending);
          } catch {}
        });
        page.on('response', response => {
          try {
            const entry = requestMap.get(response.request());
            if (entry) entry.status = response.status();
          } catch {}
        });
      };
      [resource.page, resource.refreshPage].filter(Boolean).forEach(attachCapture);
      const delayMs = task.fireAt - adjustedNow();
      if (delayMs > 0) await resource.page.waitForTimeout(delayMs);
      if (task.status === 'cancelled') throw new Error('任务已取消');
      const reloadStarted = performance.now();
      const fallbackRefresh = [task.fireAt + 2000, task.fireAt + 4500];
      let clicked;
      if (strategy === 'auto' && resource.refreshPage) {
        const race = { claimed: false };
        event('browser', `任务 ${task.name} 同时监控自动解锁页面和到点刷新页面`, task.id);
        const unlockAttempt = clickWhenReady(resource.page, task, { race, strategy: 'unlock', refreshPoints: [] });
        const refreshAttempt = (async () => {
          await resource.refreshPage.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
          return clickWhenReady(resource.refreshPage, task, { race, strategy: 'refresh', refreshPoints: fallbackRefresh });
        })();
        clicked = await Promise.any([unlockAttempt, refreshAttempt]);
        winnerPage = clicked.strategy === 'refresh' ? resource.refreshPage : resource.page;
      } else if (strategy === 'refresh') {
        event('browser', `任务 ${task.name} 已到点，立即刷新活动页`, task.id);
        await resource.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
        clicked = await clickWhenReady(resource.page, task, { strategy: 'refresh', refreshPoints: fallbackRefresh });
        winnerPage = resource.page;
      } else {
        event('browser', `任务 ${task.name} 已到点，监控按钮自动解锁`, task.id);
        clicked = await clickWhenReady(resource.page, task, { strategy: 'unlock', refreshPoints: fallbackRefresh });
        winnerPage = resource.page;
      }
      const clickElapsedMs = Math.round(performance.now() - reloadStarted);
      event('browser', `任务 ${task.name} 已在${clicked.strategy === 'refresh' ? '刷新页面' : '解锁页面'}点击购买按钮：${clicked.text}`, task.id);
      const firstStepUrl = winnerPage.url();
      await winnerPage.waitForTimeout(400);
      const confirmation = await clickConfirmButton(winnerPage, task, firstStepUrl);
      const confirmElapsedMs = Math.round(performance.now() - reloadStarted);
      if (confirmation.found) event('browser', `任务 ${task.name} 已点击第二步按钮：${confirmation.text}`, task.id);
      else if (confirmation.timedOut) event('browser', `任务 ${task.name} 未找到第二步按钮，继续检查页面结果`, task.id);
      await winnerPage.waitForTimeout(4000);
      if (task.status === 'cancelled') throw new Error('任务已取消');
      await Promise.allSettled(capturePromises);
      const screenshotDir = path.join(dataDir, 'screenshots');
      fs.mkdirSync(screenshotDir, { recursive: true, mode: 0o700 });
      const screenshot = path.join(screenshotDir, `${task.id}.png`);
      await winnerPage.screenshot({ path: screenshot, fullPage: false, type: 'png' });
      fs.chmodSync(screenshot, 0o600);
      const finalUrl = winnerPage.url();
      const title = await winnerPage.title();
      const text = (await winnerPage.locator('body').innerText({ timeout: 5000 }).catch(() => '')).replace(/\s+/g, ' ').slice(0, 1500);
      const orderLike = /order|pay|checkout|confirm|billing|待支付|立即支付|确认订单|支付订单/.test(`${finalUrl} ${title} ${text}`);
      task.screenshot = path.basename(screenshot);
      task.status = orderLike ? 'accepted' : 'clicked';
      task.result = {
        label: orderLike ? '已进入订单/支付页面，请尽快支付' : confirmation.found ? '已完成两步点击，请人工核对' : '已点击购买，请人工核对结果',
        detail: orderLike ? '浏览器已进入订单或支付相关页面，请自行确认并付款。' : confirmation.found ? `已点击“${confirmation.text}”，请查看截图并到控制台核对订单。` : '按钮已点击，但未自动判定是否下单成功，请查看截图并到控制台核对。',
        finalUrl, title, textPreview: text, requests,
        timings: { clickElapsedMs, confirmElapsedMs },
        clickedSteps: confirmation.found ? 2 : 1,
        browserStrategy: strategy,
        winningStrategy: clicked.strategy,
        confirmStatus: confirmation.found ? 'clicked' : confirmation.navigated ? 'navigated' : confirmation.skipped ? 'skipped' : 'not_found',
      };
    } catch (err) {
      await Promise.allSettled(capturePromises);
      if (task.status !== 'cancelled') {
        task.status = 'failed';
        task.error = err.message;
        task.result = { label: '浏览器任务失败', detail: err.message, requests, browserStrategy: strategy };
      }
      const screenshotPage = winnerPage || resource?.page;
      if (screenshotPage && !screenshotPage.isClosed() && task.status !== 'cancelled') {
        try {
          const screenshotDir = path.join(dataDir, 'screenshots');
          fs.mkdirSync(screenshotDir, { recursive: true, mode: 0o700 });
          const screenshot = path.join(screenshotDir, `${task.id}.png`);
          await screenshotPage.screenshot({ path: screenshot, fullPage: false, type: 'png' });
          fs.chmodSync(screenshot, 0o600);
          task.screenshot = path.basename(screenshot);
        } catch {}
      }
    } finally {
      prepared.delete(task.id);
      if (resource) {
        try { await resource.context.close(); } catch {}
        try { await resource.browser.close(); } catch {}
      }
      if (tempState) { try { fs.rmSync(tempState, { force: true }); } catch {} }
    }
  }
  function screenshotFile(task) {
    if (!task?.screenshot || !/^[a-f0-9-]+\.png$/i.test(task.screenshot)) return null;
    const file = path.join(dataDir, 'screenshots', task.screenshot);
    try { fs.accessSync(file, fs.constants.R_OK); return file; } catch { return null; }
  }
  async function shutdown() {
    await closeActiveLogin();
    for (const id of [...prepared.keys()]) await cancelTask(id);
  }
  return {
    providerForUrl, validateBrowserUrl, savedSessions, hasSession,
    startLogin, loginStatus, loginScreenshot, clickLogin, saveLogin, cancelLogin, typeLogin,
    prepare, execute, cancelTask, screenshotFile, shutdown, openProviderContext,
    _clickWhenReady: clickWhenReady,
    _clickConfirmButton: clickConfirmButton,
    _getActiveLogin: () => activeLogin,
  };
};
