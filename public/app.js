'use strict';
const $ = id => document.getElementById(id);
let csrf = '';
let overview = null;
let busy = false;
let taskMode = 'http';
let toastTimer;

function toast(message, error = false) {
  $('toast').textContent = message;
  $('toast').className = `toast${error ? ' error' : ''}`;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
}
async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && typeof options.body !== 'string') {
    options.body = JSON.stringify(options.body);
    headers['Content-Type'] = 'application/json';
  }
  if (csrf && options.method && options.method !== 'GET') headers['X-CSRF-Token'] = csrf;
  const response = await fetch(path, { ...options, headers, credentials: 'same-origin' });
  let data = {};
  let parseFailed = false;
  try { data = await response.json(); } catch { parseFailed = true; }
  if (!response.ok) {
    const fallback = response.status >= 500 ? '服务响应异常，可能刚刚重启' : `请求失败（${response.status}）`;
    throw new Error(data.error || (parseFailed ? fallback : `请求失败（${response.status}）`));
  }
  return data;
}
function showDashboard() {
  $('loginView').hidden = true;
  $('dashboard').hidden = false;
  void refresh();
  setInterval(() => { if (!document.hidden) void refresh(); }, 2000);
}
function showLogin() {
  csrf = '';
  $('dashboard').hidden = true;
  $('loginView').hidden = false;
  $('password').value = '';
  $('password').focus();
}
function formatTime(value) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(value));
}
function statusLabel(status) {
  return ({ scheduled: '待执行', running: '执行中', accepted: '待核对', clicked: '已点击', rejected: '已拒绝', failed: '失败', cancelled: '已取消' })[status] || status;
}
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
function render(data) {
  overview = data;
  const pending = data.tasks.filter(task => task.status === 'scheduled');
  const running = data.tasks.find(task => task.status === 'running');
  $('pendingCount').textContent = pending.length;
  $('serviceState').textContent = running ? '执行中' : pending.length ? '已就绪' : '空闲';
  $('serviceBadge').textContent = running ? '正在执行' : pending.length ? '任务已就绪' : '服务正常';
  $('clock').textContent = `北京时间 ${data.beijingTime.replaceAll('-', '/')}`;
  $('timeSyncText').textContent = data.ntp ? `NTP 已校准 · 偏差 ${data.ntp.offsetMs}ms` : `系统时间 · 应用偏差 ${data.timeOffsetMs}ms`;
  renderBrowserLogin(data.browserLogin);
  $('taskList').innerHTML = data.tasks.length ? data.tasks.map(task => `
    <article class="task">
      <div class="task-top"><div><h3>${escapeHtml(task.name)}</h3><div class="task-time">${escapeHtml(task.beijingTime)} · ${task.mode === 'browser' ? '浏览器自动点击' : task.mode === 'turbo' ? '极速 HTTP/2' : task.mode === 'tencent' ? '腾讯专用 API' : `${escapeHtml(task.method)} ${escapeHtml(task.host)}`}</div></div><span class="status ${escapeHtml(task.status)}">${statusLabel(task.status)}</span></div>
      ${task.result ? `<p class="task-result"><strong>${escapeHtml(task.result.label)}</strong><br>${escapeHtml(task.result.detail || '')}${task.result.httpStatus ? ` · HTTP ${task.result.httpStatus}` : ''}${task.result.attempts > 1 ? ` · 尝试 ${task.result.attempts} 次` : ''}${task.result.durationMs !== undefined ? ` · 耗时 ${task.result.durationMs}ms` : ''}${task.result.protocol ? ` · ${escapeHtml(task.result.protocol)}${task.result.connectionReused ? ' 复用' : ''}` : ''}${task.result.peerAddress ? ` · ${escapeHtml(task.result.peerAddress)}` : ''}${task.result.timings?.clickElapsedMs !== undefined ? ` · 到点到点击 ${task.result.timings.clickElapsedMs}ms` : ''}${task.result.clickedSteps === 2 ? ' · 两步点击' : ''}${task.result.code !== undefined ? ` · 业务码 ${escapeHtml(task.result.code)}` : ''}${task.result.bigDealNo ? `<br>大单号：${escapeHtml(task.result.bigDealNo)}` : task.result.big_deal_no ? `<br>活动凭证：${escapeHtml(task.result.big_deal_no)}` : ''}${task.result.dealNames?.length ? `<br>订单号：${escapeHtml(task.result.dealNames.join(', '))}` : ''}${task.result.seqId ? `<br>序列号：${escapeHtml(task.result.seqId)}` : ''}</p>` : ''}
      ${task.error && task.error !== task.result?.detail ? `<p class="task-result">${escapeHtml(task.error)}</p>` : ''}
      ${task.screenshotAvailable ? `<a class="task-link" href="/api/tasks/${task.id}/screenshot" target="_blank" rel="noopener">查看执行截图</a>` : ''}
      ${task.result?.requests?.some(r => r.hasCurl) ? `<details class="advanced"><summary>查看本次抓包记录（${task.result.requests.filter(r => r.hasCurl).length} 条）</summary>${task.result.requests.filter(r => r.hasCurl).map(r => `<div class="task-meta"><span>${escapeHtml(r.method)} ${escapeHtml(String(r.url).slice(0, 72))} · ${r.status ? `HTTP ${r.status}` : '未完成'}</span><button type="button" class="cancel" data-copy-curl="${task.id}:${r.index}">复制 cURL</button></div>`).join('')}<button type="button" class="cancel" data-clear-requests="${task.id}">清除全部抓包凭据</button></details>` : ''}
      ${task.discovery ? `<p class="task-result"><strong>预检结果</strong><br>商品：${escapeHtml(task.discovery.name || '')} · 价格：${task.discovery.price ?? '未知'}元<br>活动：${escapeHtml(task.discovery.activityId || '')} · 商品：${escapeHtml(task.discovery.actId || '')}${task.discovery.warning ? `<br>${escapeHtml(task.discovery.warning)}` : ''}</p>` : ''}
      ${task.availability?.ok ? `<p class="task-result">账号可买：${Number(task.availability.userAvailable) === 0 ? '否' : '是'} · 实名可买：${Number(task.availability.idcardAvailable) === 0 ? '否' : '是'}</p>` : ''}
      <div class="task-meta"><span>${task.mode === 'browser' ? ({ auto: '双页面自动策略', unlock: '监控按钮自动解锁', refresh: '到点立即刷新' }[task.browserStrategy] || '双页面自动策略') : task.mode === 'turbo' ? 'HTTP/2 保活预连接 · 明确响应短窗重试' : task.mode === 'tencent' ? `服务器对时 ${(task.serverTime?.offsetMs || 0) >= 0 ? '+' : ''}${task.serverTime?.offsetMs || 0}ms · 单次发送` : `网络重试 ${task.retries} 次`} · ${task.webhookConfigured ? '已配置通知' : '页面通知'}</span>${['scheduled', 'running'].includes(task.status) ? `<button class="cancel" data-cancel="${task.id}" type="button">取消任务</button>` : ''}</div>
    </article>`).join('') : '<div class="empty">暂无任务。选择 HTTP、极速、腾讯专用或浏览器模式创建任务。</div>';
  $('eventList').innerHTML = data.events.length ? data.events.map(item => `<div class="event"><time>${formatTime(item.at)}</time><span class="event-type">${escapeHtml(item.type)}</span><span class="event-message">${escapeHtml(item.message)}</span></div>`).join('') : '<div class="empty">暂无日志</div>';
}
function renderBrowserLogin(status) {
  if (!status) return;
  const names = { tencent: '腾讯云', aliyun: '阿里云' };
  if (status.active && status.provider) $('loginProvider').value = status.provider;
  $('loginShotWrap').hidden = !status.active;
  $('loginActions').hidden = !status.active;
  $('loginTyping').hidden = !status.active;
  $('startLoginButton').disabled = Boolean(status.active);
  if (status.active) {
    $('loginStatusText').textContent = `${names[status.provider] || ''}登录浏览器已打开，请扫码；截图每 2 秒刷新。`;
    $('loginShot').src = `/api/browser/login/screenshot?ts=${Date.now()}`;
  } else {
    $('loginShot').removeAttribute('src');
    $('loginStatusText').textContent = `登录态：${names.tencent}${status.saved?.tencent ? '已保存' : '未保存'} · ${names.aliyun}${status.saved?.aliyun ? '已保存' : '未保存'}`;
  }
}
async function refresh() {
  try {
    const data = await api('/api/overview');
    render(data);
  } catch (err) {
    if (/登录/.test(err.message)) showLogin();
  }
}
function defaultFireTime() {
  const beijingNow = new Date(Date.now() + 8 * 3600000);
  const date = beijingNow.toISOString().slice(0, 10);
  const minutes = beijingNow.getUTCHours() * 60 + beijingNow.getUTCMinutes();
  let target = new Date(`${date}T10:00:00+08:00`);
  if (minutes >= 600) target = new Date(`${date}T15:00:00+08:00`);
  if (minutes >= 900) {
    const tomorrow = new Date(beijingNow.getTime() + 86400000).toISOString().slice(0, 10);
    target = new Date(`${tomorrow}T10:00:00+08:00`);
  }
  $('fireDate').value = target.toISOString().slice(0, 10);
  $('fireSession').value = target.toISOString().slice(11, 19);
}

$('loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  $('loginError').textContent = '';
  try {
    const result = await api('/api/login', { method: 'POST', body: { password: $('password').value } });
    csrf = result.csrf;
    $('password').value = '';
    showDashboard();
  } catch (err) { $('loginError').textContent = err.message; }
});
$('logoutButton').addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST' }); } finally { showLogin(); }
});
$('syncButton').addEventListener('click', async () => {
  try { const data = await api('/api/time-sync', { method: 'POST' }); toast(`校准完成，当前偏差 ${data.ntp.offsetMs}ms`); await refresh(); }
  catch (err) { toast(err.message, true); }
});
function setTaskMode(mode) {
  taskMode = ['browser', 'turbo', 'tencent', 'http'].includes(mode) ? mode : 'http';
  document.querySelectorAll('.mode-button').forEach(button => button.classList.toggle('active', button.dataset.mode === taskMode));
  $('httpFields').hidden = taskMode === 'browser' || taskMode === 'tencent';
  $('browserFields').hidden = taskMode !== 'browser';
  $('tencentFields').hidden = taskMode !== 'tencent';
  $('httpRetryOptions').hidden = taskMode !== 'http';
  $('curlInput').required = taskMode === 'http' || taskMode === 'turbo';
  $('activityUrl').required = taskMode === 'browser';
  $('buttonText').required = taskMode === 'browser';
  $('tencentActivityUrl').required = taskMode === 'tencent';
  $('scheduleHint').textContent = taskMode === 'browser'
    ? '浏览器会提前打开页面，到点前自动刷新并等待购买按钮出现。'
    : taskMode === 'tencent'
      ? '提前3分钟完成服务器对时、商品发现、价格校验和资格预检；到点只发一次。'
      : taskMode === 'turbo'
        ? '提前 45 秒建立 HTTP/2 连接并预构建请求，到点直接发送，不自动重试。'
        : '建议提前 5–10 分钟创建任务。请求会在目标秒发送。';
  $('confirmText').textContent = taskMode === 'browser'
    ? '我确认这是自己的账号，并理解自动点击可能创建订单，支付需由我自行完成。'
    : taskMode === 'tencent'
      ? '我确认这是自己的账号，并理解预检通过不代表最终库存，真实请求只会发送一次。'
      : taskMode === 'turbo'
        ? '我确认这是自己的账号，并理解极速模式只发送一次，请求受理不等于下单或支付成功。'
        : '我确认这是自己的账号，并理解请求被受理不等于下单或支付成功。';
}
document.querySelectorAll('.mode-button').forEach(button => button.addEventListener('click', () => setTaskMode(button.dataset.mode)));

$('startLoginButton').addEventListener('click', async () => {
  $('startLoginButton').disabled = true;
  $('loginStatusText').textContent = '正在启动 VPS 浏览器…';
  try {
    await api('/api/browser/login/start', { method: 'POST', body: { provider: $('loginProvider').value } });
    await refresh();
    toast('登录浏览器已打开，请在截图内扫码');
  } catch (err) { $('loginStatusText').textContent = err.message; toast(err.message, true); }
  finally { $('startLoginButton').disabled = false; }
});
$('loginShot').addEventListener('click', async event => {
  const rect = event.currentTarget.getBoundingClientRect();
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  try { await api('/api/browser/login/click', { method: 'POST', body: { x, y } }); }
  catch (err) { toast(err.message, true); }
});
$('saveLoginButton').addEventListener('click', async () => {
  $('saveLoginButton').disabled = true;
  try { await api('/api/browser/login/save', { method: 'POST' }); toast('登录态已加密保存'); await refresh(); }
  catch (err) { toast(err.message, true); }
  finally { $('saveLoginButton').disabled = false; }
});
$('cancelLoginButton').addEventListener('click', async () => {
  try { await api('/api/browser/login/cancel', { method: 'POST' }); await refresh(); }
  catch (err) { toast(err.message, true); }
});
async function sendLoginText(submit) {
  const text = $('loginInput').value;
  if (!text) { toast('请输入验证码或文字', true); return; }
  try {
    await api('/api/browser/login/type', { method: 'POST', body: { text, submit } });
    $('loginInput').value = '';
    toast(submit ? '已填入并回车，请查看截图' : '已填入登录页，请查看截图');
  } catch (err) { toast(err.message, true); }
}
$('typeLoginButton').addEventListener('click', () => sendLoginText(false));
$('typeSubmitButton').addEventListener('click', () => sendLoginText(true));
$('loginInput').addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); void sendLoginText(false); }
});

$('taskForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  $('formError').textContent = '';
  if (!$('confirmBox').checked) { $('formError').textContent = '请先确认执行边界'; return; }
  busy = true;
  $('submitButton').disabled = true;
  $('submitButton').textContent = '正在校验并创建…';
  try {
    const scheduledAt = new Date(`${$('fireDate').value}T${$('fireSession').value}+08:00`).toISOString();
    const payload = {
      name: $('taskName').value, scheduledAt, mode: taskMode, webhookUrl: $('webhookUrl').value,
      retries: Number($('retries').value), retryDelayMs: Number($('retryDelay').value),
    };
    if (taskMode === 'browser') {
      Object.assign(payload, {
        url: $('activityUrl').value, buttonText: $('buttonText').value, confirmButtonText: $('confirmButtonText').value, productKeyword: $('productKeyword').value,
        browserStrategy: $('browserStrategy').value, waitButtonMs: Number($('waitButton').value) * 1000,
      });
    } else if (taskMode === 'tencent') {
      Object.assign(payload, {
        url: $('tencentActivityUrl').value,
        regionIds: [...document.querySelectorAll('.regionChoice:checked')].map(input => Number(input.value)),
        expectedPriceYuan: Number($('expectedPriceYuan').value), productType: $('productType').value,
      });
    } else payload.cURL = $('curlInput').value;
    const result = await api('/api/tasks', { method: 'POST', body: payload });
    $('curlInput').value = '';
    $('webhookUrl').value = '';
    $('confirmBox').checked = false;
    toast(`任务已创建：${result.task.beijingTime} 触发`);
    await refresh();
  } catch (err) { $('formError').textContent = err.message; }
  finally { busy = false; $('submitButton').disabled = false; $('submitButton').textContent = '创建定时任务'; }
});
$('taskList').addEventListener('click', async event => {
  const copyBtn = event.target.closest('[data-copy-curl]');
  if (copyBtn) {
    const [taskId, index] = copyBtn.dataset.copyCurl.split(':');
    try {
      const response = await fetch(`/api/tasks/${taskId}/requests/${index}/curl`, { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) {
        let data = {};
        try { data = await response.json(); } catch {}
        throw new Error(data.error || `请求失败（${response.status}）`);
      }
      await navigator.clipboard.writeText(await response.text());
      toast('已复制 cURL，可直接粘贴到 HTTP/极速模式');
    } catch (err) { toast(err.message || '复制失败，请检查浏览器剪贴板权限', true); }
    return;
  }
  const clearBtn = event.target.closest('[data-clear-requests]');
  if (clearBtn) {
    if (!confirm('确认清除这个任务的全部抓包凭据？清除后无法恢复。')) return;
    clearBtn.disabled = true;
    try { await api(`/api/tasks/${clearBtn.dataset.clearRequests}/requests/clear`, { method: 'POST' }); toast('抓包凭据已清除'); await refresh(); }
    catch (err) { toast(err.message, true); clearBtn.disabled = false; }
    return;
  }
  const button = event.target.closest('[data-cancel]');
  if (!button || !confirm('确认取消这个任务？已发出的请求无法撤回。')) return;
  button.disabled = true;
  try { await api(`/api/tasks/${button.dataset.cancel}/cancel`, { method: 'POST' }); toast('任务已取消'); await refresh(); }
  catch (err) { toast(err.message, true); button.disabled = false; }
});
$('passwordForm').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await api('/api/password', { method: 'POST', body: { currentPassword: $('currentPassword').value, newPassword: $('newPassword').value } });
    showLogin();
    toast('密码已更新，请使用新密码登录');
  } catch (err) { toast(err.message, true); }
});

(async () => {
  defaultFireTime();
  setTaskMode('http');
  try { await api('/api/overview'); showDashboard(); } catch { if (!csrf) showLogin(); }
})();
