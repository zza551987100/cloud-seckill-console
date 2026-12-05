'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const API_BASE = 'https://act-api.cloud.tencent.com';
const DEFAULT_GOODS_PARAM = {
  BlueprintId: 'LINUX_UNIX',
  area: 1,
  ddocUnionConnect: 0,
  goodsNum: 1,
  imageId: 'lhbp-eqora508',
  scenario: '0',
  timeSpanUnit: '12m',
  zone: '',
  regionId: 8,
  type: 'bundle_budget_mc_lg4_01',
};
const REGION_NAMES = { 1: '广州', 4: '上海', 8: '北京' };
const DEFAULT_ACTIVITY_IDS = [166111704417621, 164461404341040];

const CODE_OK = 0;
const CODE_NOT_STARTED = 1101001;
const CODE_ALREADY_BOUGHT = 1100106;
const CODE_NO_QUALIFY = 1100107;
const CODE_BAD_PARAM = 1100109;
const CODE_RATE_LIMIT = 408;
const CODE_BUSY = 1100205;
const CODE_RATE_LIMIT_API = 1101408;
const CODE_CONCURRENT = 1100110;
const CODE_SOLD_OUT = 1100136;
const CODE_FACE_VERIFY = 1100202;
const CODE_NO_PERMISSION = 600026;

const NO_RETRY_CODES = new Set([
  CODE_ALREADY_BOUGHT, CODE_NO_QUALIFY, CODE_BAD_PARAM,
  CODE_SOLD_OUT, CODE_FACE_VERIFY, CODE_NO_PERMISSION,
]);

const CODE_DESC = {
  [CODE_NOT_STARTED]: '秒杀尚未开始',
  [CODE_ALREADY_BOUGHT]: '实名主体已有付费记录，不满足新用户条件',
  [CODE_NO_QUALIFY]: '账号不满足活动参与条件',
  [CODE_BAD_PARAM]: '商品参数不匹配',
  [CODE_RATE_LIMIT]: '访问频率限制',
  [CODE_BUSY]: '服务端排队',
  [CODE_CONCURRENT]: '同账号已有订单正在处理',
  [CODE_SOLD_OUT]: '商品已售罄',
  [CODE_FACE_VERIFY]: '账号需要人脸核身',
  [CODE_NO_PERMISSION]: '账号没有创建实例权限',
  [CODE_RATE_LIMIT_API]: '接口层限流',
};

const CSRF_HOOK_JS = `
window.__latestCsrf = null;
window.__csrfHits = 0;
(() => {
  const pick = headers => {
    if (!headers) return null;
    try { if (typeof headers.get === 'function') return headers.get('x-csrf-token'); } catch {}
    if (Array.isArray(headers)) {
      for (const item of headers) if (String(item?.[0] || '').toLowerCase() === 'x-csrf-token') return item[1];
      return null;
    }
    for (const key of Object.keys(headers)) if (key.toLowerCase() === 'x-csrf-token') return headers[key];
    return null;
  };
  const originalFetch = window.fetch;
  window.fetch = function (...args) {
    try {
      const token = pick(args[1]?.headers);
      if (token) { window.__latestCsrf = String(token); window.__csrfHits++; }
    } catch {}
    return originalFetch.apply(this, args);
  };
  const originalSet = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (key, value) {
    try {
      if (String(key).toLowerCase() === 'x-csrf-token') { window.__latestCsrf = String(value); window.__csrfHits++; }
    } catch {}
    return originalSet.apply(this, arguments);
  };
})();
`;

module.exports = function createTencentApiMode(deps) {
  const { browserMode, event, persist, adjustedNow, validateTarget } = deps;
  const resources = new Map();

  function validateActivityUrl(url) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') throw new Error('活动地址必须使用 HTTPS');
    if (!/(?:^|\.)tencent\.com$/i.test(parsed.hostname)) throw new Error('腾讯专用模式只支持腾讯云官方域名');
    return parsed;
  }
  function normalizeRegions(value) {
    const list = Array.isArray(value) ? value : String(value || '').split(',');
    const result = [...new Set(list.map(Number).filter(n => Number.isInteger(n) && n > 0 && n <= 10000))];
    if (!result.length) throw new Error('请至少选择一个有效地域');
    return result.slice(0, 8);
  }
  function attachCsrfSniffer(page) {
    page._csrfSniff = null;
    page.on('request', request => {
      try {
        const token = request.headers()['x-csrf-token'];
        if (token) page._csrfSniff = String(token);
      } catch {}
    });
  }
  async function csrfFromSkey(page) {
    try {
      return await page.evaluate(`() => {
        const cookie = (document.cookie || '').split(';');
        let skey = null;
        for (const item of cookie) {
          const index = item.indexOf('=');
          if (index < 0) continue;
          const name = item.slice(0, index).trim();
          if (name === 'skey' || name === 'p_skey') { skey = item.slice(index + 1); break; }
        }
        if (!skey) return null;
        let hash = 5381;
        for (let i = 0; i < skey.length; i++) hash += (hash << 5) + skey.charCodeAt(i);
        return String(2147483647 & hash);
      }`);
    } catch { return null; }
  }
  async function ensureCsrf(page, force = false) {
    if (!force) {
      try {
        const current = await page.evaluate('() => window.__latestCsrf || null');
        if (current) return current;
      } catch {}
      if (page._csrfSniff) {
        await page.evaluate(v => { window.__latestCsrf = v; }, page._csrfSniff).catch(() => {});
        return page._csrfSniff;
      }
    }
    const calculated = await csrfFromSkey(page);
    if (calculated) {
      await page.evaluate(v => { window.__latestCsrf = v; }, calculated).catch(() => {});
      return calculated;
    }
    return page._csrfSniff || null;
  }
  function isCsrfError(result) {
    return typeof result?.code === 'string' && result.code.toUpperCase().includes('CSRF');
  }
  function isLoginError(result) {
    return typeof result?.code === 'string' && /NOT[-_]?LOGIN|LOGIN/i.test(result.code);
  }
  async function apiPostOnce(page, endpoint, body) {
    return page.evaluate(async ({ url, body, csrf }) => {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf || '' },
          credentials: 'include',
          body: JSON.stringify(body),
        });
        return await response.json();
      } catch (error) {
        return { code: -1, msg: String(error?.message || error) };
      }
    }, { url: `${API_BASE}${endpoint}`, body, csrf: await ensureCsrf(page) });
  }
  async function apiPost(page, endpoint, body) {
    const result = await apiPostOnce(page, endpoint, body);
    if (!isCsrfError(result)) return result;
    await page.waitForTimeout(300);
    await ensureCsrf(page, true);
    return apiPostOnce(page, endpoint, body);
  }
  async function syncTime(page) {
    const samples = [];
    for (let i = 0; i < 7; i++) {
      const start = Date.now();
      const result = await apiPost(page, '/dianshi/get-now', {});
      const end = Date.now();
      const server = Number(result?.data);
      if (result?.code === CODE_OK && Number.isFinite(server) && server > 0) {
        samples.push({ rtt: end - start, offset: server - Math.floor((start + end) / 2) });
      }
      await page.waitForTimeout(50);
    }
    if (!samples.length) throw new Error('无法从 get-now 接口完成服务器对时');
    const bestRtt = Math.min(...samples.map(item => item.rtt));
    const near = samples.filter(item => item.rtt <= bestRtt + 20).sort((a, b) => a.offset - b.offset);
    const offset = near[Math.floor(near.length / 2)].offset;
    return { offsetMs: offset, bestRttMs: bestRtt, samples: samples.length };
  }
  async function discoverActivityId(page) {
    try {
      return await page.evaluate(() => {
        const html = document.documentElement.innerHTML;
        let match = html.match(/"big_activity_id"\s*:\s*"?(\d{12,20})"?/);
        if (match) return Number(match[1]);
        match = html.match(/"activity_id"\s*:\s*(\d{12,20})/);
        return match ? Number(match[1]) : 0;
      });
    } catch { return 0; }
  }
  async function fetchPrice(page, activityId, actId, productType, regionId, goodsParam) {
    const result = await apiPost(page, '/dianshi/query-price', {
      activity_id: Number(activityId),
      goods: [{ act_id: Number(actId), type: productType, goods_param: { ...goodsParam, regionId } }],
      preview: 0,
    });
    if (result?.code !== CODE_OK) return null;
    return (result.data || []).find(item => Number(item?.act_id) === Number(actId)) || null;
  }
  function rankCandidate(sale, price, productType, expectedPriceFen) {
    const byType = (sale?.product_name || '') === productType;
    const byName = /轻量|lighthouse/i.test(sale?.goods_name || '');
    const byPrice = Number(price?.real_cost) === Number(expectedPriceFen);
    if (byType && byPrice) return 0;
    if (byType) return 1;
    if (byPrice && byName) return 2;
    if (byPrice) return 3;
    if (byName) return 4;
    return 9;
  }
  async function discoverGoods(page, task) {
    const discovered = await discoverActivityId(page);
    const candidates = [discovered, ...DEFAULT_ACTIVITY_IDS].filter((value, index, all) => Number(value) > 0 && all.indexOf(value) === index);
    const now = Date.now();
    for (const activityId of candidates) {
      const result = await apiPost(page, '/dianshi/query-seckill-by-date', {
        activity_id: Number(activityId), preview: 0, seckill_type: 'block', goods_type: 'goods', days: 7,
      });
      if (result?.code !== CODE_OK) continue;
      const sessions = [];
      for (const [date, day] of Object.entries(result.data?.flashResult || {})) {
        for (const sale of day || []) {
          const start = new Date(`${date}T${sale.start_time}+08:00`).getTime();
          if (Number.isFinite(start)) sessions.push({ date, sale, start });
        }
      }
      sessions.sort((a, b) => a.start - b.start);
      const chosen = sessions.find(item => item.start > now) || sessions.at(-1);
      if (!chosen) continue;
      const sales = (chosen.sale.sales || []).filter(item => item?.act_id).slice(0, 12);
      const scored = [];
      for (const sale of sales) {
        const goodsParam = { ...DEFAULT_GOODS_PARAM, regionId: task.regions[0] };
        const price = await fetchPrice(page, activityId, sale.act_id, sale.product_name || task.productType, task.regions[0], goodsParam);
        scored.push({
          rank: rankCandidate(sale, price, task.productType, task.expectedPriceFen),
          goods: {
            act_id: Number(sale.act_id), activity_id: Number(activityId),
            type: sale.product_name || task.productType, name: sale.goods_name || '自动发现商品',
            goods_param: goodsParam, price,
          },
        });
      }
      scored.sort((a, b) => a.rank - b.rank);
      if (!scored.length) continue;
      const goods = scored[0].goods;
      if (goods.price && Number(goods.price.real_cost) !== task.expectedPriceFen) {
        goods.priceWarning = `价格校验不一致：实际 ${Number(goods.price.real_cost) / 100} 元，目标 ${task.expectedPriceFen / 100} 元`;
      }
      return {
        goods,
        session: {
          id: chosen.sale.id, activityId, date: chosen.date,
          start: new Date(chosen.start).toISOString(),
          started: chosen.start <= now,
        },
      };
    }
    throw new Error('自动发现秒杀商品失败，活动页可能已更换或接口结构已变化');
  }
  function blocked(value) {
    if (value === null || value === undefined) return false;
    if (typeof value === 'boolean') return !value;
    const number = Number(value);
    return Number.isFinite(number) ? number === 0 : false;
  }
  async function checkQualify(page, goods, regions) {
    const result = await apiPost(page, '/dianshi/check-available', {
      activity_id: goods.activity_id,
      goods: [{ act_id: goods.act_id, region_id: regions }],
      preview: 0,
    });
    if (result?.code !== CODE_OK || !Array.isArray(result.data) || !result.data[0]) {
      return { ok: false, error: `code=${result?.code ?? 'unknown'} ${String(result?.msg || '').slice(0, 120)}` };
    }
    const item = result.data[0];
    const quota = {};
    for (const [region, skus] of Object.entries(item.quota || {})) {
      quota[region] = Object.values(skus || {}).reduce((sum, info) => sum + Number(info?.available || 0), 0);
    }
    return { ok: true, userAvailable: item.user_available, idcardAvailable: item.idcard_available, totalNum: item.total_num, quota };
  }
  async function doGoods(page, goods, regionId, preview) {
    const goodsParam = { ...goods.goods_param, regionId };
    return apiPost(page, '/dianshi/do-goods', {
      activity_id: goods.activity_id,
      goods: [{ act_id: goods.act_id, type: goods.type, goods_param: goodsParam }],
      agent_channel: { fromChannel: '', fromSales: '', fromUrl: '', isAgentClient: false },
      preview: Number(preview),
    });
  }
  async function saveScreenshot(task, page) {
    try {
      const dir = path.join(process.env.DATA_DIR || '/opt/seckill-console/data', 'screenshots');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, `${task.id}.png`);
      await page.screenshot({ path: file, type: 'png', fullPage: false });
      fs.chmodSync(file, 0o600);
      task.screenshot = path.basename(file);
    } catch {}
  }
  async function prepare(task) {
    if (resources.has(task.id)) return;
    validateActivityUrl(task.url);
    await validateTarget(task.url);
    if (!browserMode.hasSession('tencent')) throw new Error('请先保存腾讯云登录态');
    const opened = await browserMode.openProviderContext('tencent');
    const resource = { ...opened, page: null };
    resources.set(task.id, resource);
    try {
      await resource.context.addInitScript(CSRF_HOOK_JS);
      resource.page = await resource.context.newPage();
      resource.page.setDefaultTimeout(30000);
      attachCsrfSniffer(resource.page);
      await resource.page.goto(task.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      if (/login|passport|signin/i.test(new URL(resource.page.url()).pathname)) throw new Error('腾讯云登录态已失效，请重新扫码');
      let csrf = null;
      for (let i = 0; i < 50; i++) {
        csrf = await ensureCsrf(resource.page);
        if (csrf) break;
        await resource.page.waitForTimeout(200);
      }
      if (!csrf) throw new Error('未捕获到 CSRF Token，无法调用活动接口');
      task.serverTime = await syncTime(resource.page);
      task.monoFire = performance.now() + Math.max(0, task.fireAt - task.serverTime.offsetMs - adjustedNow());
      const discovered = await discoverGoods(resource.page, task);
      task.discovery = {
        activityId: discovered.goods.activity_id, actId: discovered.goods.act_id,
        name: discovered.goods.name, sessionStart: discovered.session.start,
        price: discovered.goods.price ? Number(discovered.goods.price.real_cost) / 100 : null,
        warning: discovered.goods.priceWarning || null,
      };
      task.availability = await checkQualify(resource.page, discovered.goods, task.regions);
      if (!task.availability.ok && /NOT[-_]?LOGIN|登陆态|登录态/i.test(task.availability.error || '')) {
        throw new Error('腾讯云登录态无效，请重新扫码保存，并确认页面已显示账号信息');
      }
      if (task.availability.ok && (blocked(task.availability.userAvailable) || blocked(task.availability.idcardAvailable))) {
        throw new Error('资格预检不通过，已提前停止本场');
      }
      task.preview = await doGoods(resource.page, discovered.goods, task.regions[0], 1);
      if (isLoginError(task.preview)) throw new Error('腾讯云登录态无效，请重新扫码保存');
      if (NO_RETRY_CODES.has(Number(task.preview?.code))) {
        throw new Error(`预检返回 ${task.preview.code}：${CODE_DESC[task.preview.code] || String(task.preview.msg || '不可继续').slice(0, 160)}`);
      }
      resource.goods = discovered.goods;
      task.preparedAt = new Date().toISOString();
      task.prepareNote = '服务器对时、商品发现、价格校验和资格预检已完成；到点只发送一次真实请求';
      persist();
      event('tencent', `任务 ${task.name} 已完成腾讯专用预检`, task.id);
    } catch (err) {
      await closeResource(task.id);
      throw err;
    }
  }
  async function closeResource(id) {
    const resource = resources.get(id);
    if (!resource) return;
    resources.delete(id);
    try { await resource.context.close(); } catch {}
    try { await resource.browser.close(); } catch {}
  }
  async function execute(task) {
    let resource = resources.get(task.id);
    if (!resource) {
      await prepare(task);
      resource = resources.get(task.id);
    }
    const waitMs = task.fireAt - task.serverTime.offsetMs - Date.now();
    if (waitMs > 0) await resource.page.waitForTimeout(waitMs);
    if (task.status === 'cancelled') { await closeResource(task.id); return; }
    const started = performance.now();
    const result = await doGoods(resource.page, resource.goods, task.regions[0], 0);
    const durationMs = Math.round(performance.now() - started);
    await saveScreenshot(task, resource.page);
    await closeResource(task.id);
    const code = Number(result?.code);
    const data = result?.data || {};
    const success = code === CODE_OK;
    const fatal = NO_RETRY_CODES.has(code);
    task.status = success ? 'accepted' : 'rejected';
    task.result = {
      label: success ? '腾讯下单成功，请在1小时内付款' : fatal ? '腾讯返回终止性业务码' : '腾讯请求未成交',
      detail: success ? `订单凭证：${(data.deal_names || []).join(', ') || '见控制台'}；请到大促订单页核对并付款。` : `${CODE_DESC[code] || '未识别返回码'}：${String(result?.msg || '').slice(0, 220)}`,
      code: result?.code, message: result?.msg, durationMs,
      dealNames: data.deal_names || [], bigDealNo: data.big_deal_no || null, seqId: data.seqId || null,
      serverTimeOffsetMs: task.serverTime.offsetMs,
    };
    event('result', `任务 ${task.name}：${task.result.label}`, task.id);
    persist();
  }
  async function cancelTask(id) {
    await closeResource(id);
  }
  async function shutdown() {
    for (const id of [...resources.keys()]) await closeResource(id);
  }
  return { validateActivityUrl, normalizeRegions, prepare, execute, cancelTask, shutdown,
    _apiPost: apiPost, _syncTime: syncTime, _discoverGoods: discoverGoods, _checkQualify: checkQualify, _doGoods: doGoods };
};
