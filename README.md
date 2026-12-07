# Cloud Seckill Console

私有单账号云服务器秒杀调度台，支持腾讯云专用 API、浏览器自动点击、HTTP/2 极速请求和普通 HTTP 请求。

## 功能

- 北京时间每日 10:00 / 15:00 场次调度
- 腾讯专用 API：服务器对时、活动/商品发现、价格校验、资格预检、`preview=1` 预检
- 浏览器模式：自动判断/自动解锁/必须刷新三种策略、两步购买按钮点击、执行截图
- 浏览器抓包记录：AES-GCM 加密保存、按需读取、一键清除
- HTTP/2 极速模式：DNS/连接预热、连接保活、请求预构建、仅对明确可重试响应短窗重试
- 普通 HTTP 模式：粘贴 cURL，有限网络重试
- 腾讯云/阿里云二维码登录，登录态加密保存
- 管理密码、CSRF 防护、请求限流、会话持久化
- 单账号、单任务、人工支付，不包含多账号或并发抢购

## 运行环境

- Debian 12 或同类 Linux
- Node.js 24+
- Chromium / Playwright
- Caddy，用于 HTTPS 反向代理

## 安装

```bash
cd /opt
git clone <repository-url> seckill-console
cd seckill-console
npm install --omit=dev
npx playwright-core install chromium
mkdir -p data
```

生成管理密码并写入仅 root 可读的环境文件：

```bash
install -m 600 /dev/null /etc/seckill-console.env
printf '%s\n' 'ADMIN_PASSWORD=请替换为至少12位随机密码' > /etc/seckill-console.env
```

构建抓包插件压缩包：

```bash
sh scripts/build-extension.sh
```

安装 systemd 服务：

```bash
install -m 644 deploy/seckill-console.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now seckill-console
```

修改 `deploy/Caddyfile` 中的域名后安装：

```bash
install -m 644 deploy/Caddyfile /etc/caddy/Caddyfile
systemctl reload caddy
```

## 使用

1. 打开后台，输入管理密码。
2. “浏览器登录”中选择腾讯云或阿里云，扫码并完成二次验证。
3. 确认页面进入账号状态后保存登录态。
4. 选择模式并创建任务。
5. 请求被受理后，到对应云厂商控制台核对订单并自行支付。

## 运行数据

运行数据默认写入 `data/`：

- `state.json`：任务与运行事件
- `auth.json`：管理密码哈希
- `sessions.json`：管理会话哈希
- `browser-session-*.enc`：加密登录态
- `state.json` 中的浏览器抓包 cURL：使用同一密钥加密，不进入概览接口
- `screenshots/`：任务执行截图

`data/`、日志、登录态和截图均不会提交到 Git。

## 测试

```bash
npm install
node test.js
node restart-test.cjs
node extension-test.cjs
node curl-api-test.cjs
CHROMIUM_EXECUTABLE_PATH=/path/to/chrome node browser-mode-test.cjs
CHROMIUM_EXECUTABLE_PATH=/path/to/chrome node tencent-api-mode-test.cjs
node turbo-mode-test.cjs
```

## 限制

- 仅支持单账号，不包含多账号、验证码绕过或风控规避。
- 腾讯秒杀资格由服务端实名主体判定，预检通过不代表最终库存或资格。
- 自动化操作可能受云厂商活动规则限制，使用风险由使用者自行承担。
- 腾讯专用 API 的接口和活动 ID 可能随官方活动变化。

## 参考

腾讯专用接口流程参考了 MIT 协议的公开项目 `djs-91/tencent-server-seckill`，本仓库为独立 Node.js 实现。
