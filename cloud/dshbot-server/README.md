# dshbot-server

参照 ChatGPT 的 dots / cloud browser 做的第一版服务端：每个 dot 一个隔离的 Chromium，
画面用 CDP screencast 推到客户端，操作靠显式「接管」。这一版先把**远程部署**和**鉴权**做扎实，
还没有会话流和 Activity 时间线（见文末「下一步」）。

## 架构

```
客户端（浏览器 / 以后的 DSH 插件）
   │  ① Bearer 设备密钥  →  HTTP 控制面
   │  ② 一次性 ticket    →  WS 画面与输入
   ▼
dshbot-server（容器内，非 root）
   ├─ 鉴权：scrypt 哈希的设备密钥、admin / device 两种 scope、失败限流
   ├─ 每个 dot：独立持久化 profile（cookie、登录态、站点数据互不可见）
   └─ Chromium（headless）→ CDP Page.startScreencast → JPEG 帧 → 所有观看端
```

- **控制面**走普通 HTTP，长生命周期密钥只放在 `Authorization` 头里。
- **数据面**走 WebSocket，只接受 60 秒有效、一次性、绑定 dot 的 ticket，避免密钥出现在 URL 和日志里。
- 任何设备都能**看**；同一时刻只有一个设备能**控**（接管锁 + 心跳），输入不来自持有者一律丢弃。

## 快速开始（Docker，本机演练远程部署）

```sh
cd cloud/dshbot-server
docker compose up -d --build
docker logs dshbot-server | grep '\[dshbot\]'
```

首次启动会生成管理员密钥，日志里只出现一次：

```
[dshbot] dshbot_1a2b3c4d_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

浏览器打开 `http://127.0.0.1:8787`，粘贴这把密钥，点「＋」新建一个 dot，然后：

1. dot 启动后画面开始实时刷新；
2. 点「接管」才能点击、输入、滚动；
3. 点「交还」把控制权让出去，别的设备可以接着接管。

想换机器部署，把 `DSHBOT_ADMIN_KEY` 写进 `.env` 或环境变量即可，例如：

```sh
DSHBOT_ADMIN_KEY='dshbot_1a2b3c4d_...' docker compose up -d --build
```

## 设备密钥

给手机、另一台电脑各发一把 `device` 密钥：

```sh
curl -sS http://127.0.0.1:8787/api/keys \
  -H 'authorization: Bearer <管理员密钥>' \
  -H 'content-type: application/json' \
  -d '{"name":"我的手机","scope":"device"}'
```

响应里的 `key` 只返回这一次。撤销：

```sh
curl -sS -X DELETE http://127.0.0.1:8787/api/keys/<密钥 id> \
  -H 'authorization: Bearer <管理员密钥>'
```

最后一个管理员密钥删不掉，避免把自己锁在门外。

## HTTP 接口

| 方法 | 路径 | 作用 | scope |
|---|---|---|---|
| GET | `/healthz` | 存活检查（无鉴权、无敏感信息） | – |
| GET | `/api/me` | 当前密钥信息 + dot 列表 | 任意 |
| GET/POST | `/api/keys` | 列出 / 创建密钥 | admin |
| DELETE | `/api/keys/:id` | 撤销密钥 | admin |
| GET/POST | `/api/dots` | 列出 / 新建 dot | 读任意，写 admin |
| DELETE | `/api/dots/:id` | 删除 dot 并关闭它的浏览器 | admin |
| POST | `/api/dots/:id/start` | 按需启动浏览器 | 任意 |
| POST | `/api/dots/:id/stop` | 关闭浏览器（profile 保留） | 任意 |
| POST | `/api/dots/:id/ticket` | 领取 60 秒一次性 WS ticket | 任意 |
| POST | `/api/dots/:id/navigate` | 打开公网 http(s) 地址 | 任意 |

## WebSocket 协议

先 `POST /api/dots/:id/ticket`，再连 `ws://host/ws?ticket=...`。

服务端 → 客户端：二进制消息是 JPEG 帧；文本消息是 JSON：

| type | 含义 |
|---|---|
| `hello` | 握手：`viewer`（自己的 id）、`dot`、`viewport`、当前 `url`、`controller` |
| `nav` | 页面地址或标题变化 |
| `controller` | 谁在控制；`id: null` 表示无人控制 |
| `error` | `busy` / `not-controller` / `bad-url` / `start-failed` |

客户端 → 服务端：

| type | 字段 |
|---|---|
| `takeover` / `release` | `name`（可选） |
| `mouse` | `action: move/down/up`、`x`、`y`、`button` |
| `wheel` | `x`、`y`、`deltaX`、`deltaY` |
| `key` | `action: down/up`、`key` |
| `text` | `text`（等价于输入法提交） |
| `navigate` | `url` |
| `ping` | – |

坐标按 `viewport`（1280×800）计，客户端自己换算。

## 安全模型

- 默认只监听 `127.0.0.1`；容器只发布到宿主机的回环地址。对外访问请走 SSH 隧道、Tailscale 或带 TLS 的反向代理。
- 密钥用 scrypt（每把独立 salt）+ 定时安全比较校验，磁盘上只有哈希；明文只在创建时返回一次。
- WS 用一次性 ticket，60 秒过期；失效或重放直接 401 断连。
- 同一地址连续失败 12 次/分钟即返回 429。
- 未接管的设备发来的输入事件被丢弃，并提示 `not-controller`；接管是显式动作，断开连接自动释放。
- 只允许打开公网 `http(s)`：`localhost`、`.local/.internal`、回环、私有网段、链路本地、组播地址都会被拒绝。
  注意这只挡字面地址，DNS rebinding 靠容器网络策略兜底。
- 每个 dot 的 Chromium profile 独立，`/data/profiles/<dotId>`，删 dot 不会自动删 profile。
- 容器里以非 root 用户运行、`cap_drop: ALL`、`no-new-privileges`；因为拿不到 user namespace，Chromium 沙箱关闭（`DSHBOT_NO_SANDBOX=1`），隔离边界是容器本身。
- 浏览器空闲 15 分钟且无人观看会自行关闭，profile 保留。

## 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `DSHBOT_BIND` | `127.0.0.1` | 监听地址 |
| `DSHBOT_PORT` | `8787` | 端口 |
| `DSHBOT_DATA_DIR` | `./data` | 状态、密钥、profile 的根目录 |
| `DSHBOT_CHROMIUM` | 自动探测 | Chromium/Chrome 可执行文件 |
| `DSHBOT_NO_SANDBOX` | 容器内为 `1` | 关闭 Chromium 沙箱 |
| `DSHBOT_IDLE_MS` | `900000` | 无人观看后关闭浏览器的空闲时间 |
| `DSHBOT_TICKET_TTL_MS` | `60000` | ticket 有效期 |
| `DSHBOT_WEB_ORIGIN` | 空 | 允许跨源调用 API 的来源（给以后的 DSH 插件用） |
| `DSHBOT_ADMIN_KEY` / `DSHBOT_ADMIN_KEY_FILE` | 空 | 预置管理员密钥，留空则首次启动生成 |

## 本地开发与测试

```sh
npm install
npm test                       # 纯逻辑与 HTTP/WS 鉴权，不需要浏览器
DSHBOT_SMOKE=1 node --test test/browser.smoke.mjs   # 真浏览器：起 Chromium、推帧、导航
```

Windows 上 `DSHBOT_CHROMIUM` 指向 `C:\Program Files\Google\Chrome\Application\chrome.exe` 即可。

## 下一步

1. **会话流**：把 HTTP 控制面接上 DSH agent，dot 的对话、步骤、审批都进同一条流。
2. **Activity 时间线**：每个任务的步骤、耗时、阻塞原因，等价于现在从会话里点开的那一层。
3. **登录与站点许可**：远端登录表单（凭据只进浏览器、不进模型）、站点黑白名单、危险动作确认。
4. **DSH 插件挂载**：新插件客户端复用这套 API，`DSHBOT_WEB_ORIGIN` 放行 DSH Web 的来源。
5. **多端一致性**：接管请求推给手机、Telegram 通知、以及「接管中」状态在各端同步。

旧版插件（DshbOT 目录 + 派发看板 + Telegram/工作流）原样保存在仓库根目录的 `legacy/v2/`，没有删除。
