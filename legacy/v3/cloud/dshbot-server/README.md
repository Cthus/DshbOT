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
3. 点「交还」把控制权让出去，别的设备可以接着接管；接管后若 5 分钟没有任何人工输入操作，也会自动交还给 Dot（心跳、观看画面不算操作）。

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
| GET | `/api/dots/:id/page` | 读取当前页：`{ url,title,text,controls }`，按需启动浏览器 | 任意 |
| POST | `/api/dots/:id/action` | Dot agent 操作页面：`view/goto/click/type/key/scroll/back/forward/reload` | 任意 |

`action` 请求体是 `{ action, x, y, text }`：`goto` 用 `text` 传 URL，`click` 用 `x,y`，
`type` 用 `text`，`key` 的 `text` 只接受 `Enter/Tab/Escape/Backspace/ArrowDown/ArrowUp/Control+a`，
`scroll` 用 `y`（会限制在 ±1200），`view` 只回读页面。成功时返回与 `/page` 相同的页面信息。
页面文字最多 6000 字，控件最多 80 个，坐标为 1280×800 viewport 内元素中心。

当 WebSocket 里有人正在接管（controller 非空）时，`action` 返回 HTTP 409
`{ error, code: 'controller-busy' }`；`view` 和 `/page` 仍可读取。非法动作返回 400
`code: 'bad-action'`，非法导航返回 400 `code: 'bad-url'`。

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
| `click` | `x`、`y`（接管后一次点击） |
| `keypress` | `text`（接管后一次按键，允许列表同 agent action 的 key） |
| `back` / `forward` / `reload` | –（接管后历史/刷新） |
| `navigate` | `url` |
| `ping` | – |

坐标按 `viewport`（1280×800）计，客户端自己换算。`mouse/wheel/key/text/click/keypress/back/forward/reload` 只有当前接管者能发；`navigate` 仍保留给已有客户端。Dot 服务端的浏览器面板通过这一 WS 协议把 owner 的输入转给远端。

## 协议 v2（实时流，`ws-v2`）

配置 `DSHBOT_STREAM_V2_DOTS` 中的远端 Dot 才启用 v2；默认空，专用实例可设 `*`。启用后 `/healthz` 返回 `protocols:['http-v1','ws-v2']`，`GET /api/dots/:id` 返回该实例的 `protocol`、控制快照 `browser` 和 `viewport`。同一 profile 绝不允许 v1 和 v2 同时写；v2 下旧票据、无版本的 `/page`、`/action`、`/navigate` 和旧 WS 写入都会被拒绝（`upgrade-required`），旧 HTTP 导航也统一经过仲裁器。

新增/变更接口：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/dots/:id/ticket` | 请求体 `{v:2}` 才签发 v2 内部票据；用途与 v1 隔离 |
| GET | `/api/dots/:id` | 包含 `protocol` 与当前 `browser` 控制快照（`sessionId/epoch/document/mode/controllerId/takeover/lastSettlement`） |
| GET | `/api/dots/:id/page?...` | v2 需要 `sessionId&epoch&document` 查询参数；缺失或过期返回对应错误码 |
| POST | `/api/dots/:id/action` | v2 需要请求体带 `sessionId, epoch, document`；`view` 与页面动作都校验版本 |
| POST | `/api/dots/:id/pause` | 模型求助/主动暂停：`{requestId, reason, sessionId, epoch, document}`；返回 waiting 快照 |
| POST | `/api/dots/:id/cancel-pause` | 按 `requestId` 一次性结算取消/超时；失败不改变已有人工控制 |

v2 WebSocket 仍是 `POST ticket` 后连 `/ws?ticket=...`，但文本消息按版本收发：`hello` 先于画面；`state` 带递增 `revision`；二进制帧是 16 字节大端头 `document, epoch, frameSeq, appliedInputSeq` + 原始 JPEG；上行支持 `take`（`opId, epoch, document, requestId?`）、`input`（`seq, epoch, document, event`，白名单见第 6 节设计）、`give`（`opId, epoch, document, lastSeq, requestId?`）、`subscribe`（`frames:false/true`）、`ping/pong`。`ack/error` 返回 `opId` 或 `seq`、`code`，错误带最新状态。每 5 秒 ping，连续 3 次无响应断开并撤销控制；帧发送有 256 KiB 高水位和慢端保护（积压 2 秒断开 1013），关闭 per-message deflate 避免 JPEG 二次压缩。完整语义以代码与 `test/core.test.mjs`、`test/browser.smoke.mjs` 为准。

控制权仲裁统一在 `BrowserManager`：`agent → pausing → waiting/human → paused/agent`，每次切换递增 `epoch`，主文档提交/活动页切换递增 `document`。`waiting` 期间无人观看也禁止模型访问；人工控制者掉线/心跳超时/面板断开转 `paused`，保留求助与任务；重新 `take` 后才恢复人工控制，`give` 核对 `lastSeq/requestId/epoch/document` 后原子切回 `agent`。人工 `human` 状态若 5 分钟无真实输入/导航事件（`DSHBOT_HUMAN_IDLE_MS` 可调，默认 `300000`；`ping/pong`、投屏帧与订阅不计入），会自动释放按住的键/鼠标、把未结算的 `takeover` 记为 `given` 并切回 `agent`，效果等同于主动交还；掉线进入 `paused` 与等待用户接管的 `waiting` 不触发该自动交还。模型等待上限默认 10 分钟（`DSHBOT_BROWSER_TAKEOVER_TIMEOUT_MS` 可调），超时取消等待并提示。v1 连接保持旧格式，但 v2 启用后不得作为写入旁路。

## 安全模型

- 默认只监听 `127.0.0.1`；容器只发布到宿主机的回环地址。对外访问请走 SSH 隧道、Tailscale 或带 TLS 的反向代理。
- 密钥用 scrypt（每把独立 salt）+ 定时安全比较校验，磁盘上只有哈希；明文只在创建时返回一次。
- WS 用一次性 ticket，60 秒过期；失效或重放直接 401 断连。
- 同一地址连续失败 12 次/分钟即返回 429。
- 未接管的设备发来的输入事件被丢弃，并提示 `not-controller`；接管是显式动作，断开连接自动释放。
- 只允许打开公网 `http(s)`：`localhost`、`.local/.internal`、回环、私有网段、链路本地、组播地址都会被拒绝。
  注意这只挡字面地址，DNS rebinding 靠容器网络策略兜底。`DSHBOT_ALLOW_LOCAL=1` 会关闭这层限制，只应用于本机测试，生产不要设置。
- 人工接管期间，agent 的 HTTP `action` 会被 409 拒绝，避免和人的输入抢同一个页面。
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
| `DSHBOT_ALLOW_LOCAL` | 空 | 仅测试用：允许访问 localhost/私有地址；生产不要设置 |
| `DSHBOT_IDLE_MS` | `900000` | 无人观看后关闭浏览器的空闲时间 |
| `DSHBOT_HUMAN_IDLE_MS` | `300000` | 人工接管后无用户输入操作自动交还控制权的空闲时间（默认 5 分钟） |
| `DSHBOT_TICKET_TTL_MS` | `60000` | ticket 有效期 |
| `DSHBOT_WEB_ORIGIN` | 空 | 允许跨源调用 API 的来源（给以后的 DSH 插件用） |
| `DSHBOT_ADMIN_KEY` / `DSHBOT_ADMIN_KEY_FILE` | 空 | 预置管理员密钥，留空则首次启动生成 |
| `DSHBOT_STREAM_V2_DOTS` | 空 | 启用 v2 协议的远端 Dot ID 列表（逗号分隔，`*` 表示全部）；默认空，保证旧客户端/旧部署仍走 `http-v1` |
| `DSHBOT_HEARTBEAT_MS` / `DSHBOT_HEARTBEAT_MISSES` | `5000` / `3` | v2 探活间隔与连续未响应断开次数 |
| `DSHBOT_SLOW_VIEWER_MS` | `2000` | 观看端画面持续积压多久断开（close 1013），记录丢帧计数 |
| `DSHBOT_FRAME_HIGH_WATER` | `262144` | 每个 WS 观看端的发送缓冲高水位（256 KiB） |
| `DSHBOT_MAX_VIEWERS` / `DSHBOT_MAX_CONNECTIONS` | `8` / `64` | 每个浏览器最多观看连接数 / 进程级连接上限 |
| `DSHBOT_INPUT_RATE` | `300` | 每连接输入事件速率上限 |
| `DSHBOT_NAV_COMMIT_TIMEOUT_MS` / `DSHBOT_NAV_LOAD_TIMEOUT_MS` | `10000` / `5000` | 导航提交与后续加载观察的超时；超时且结果未知时保持暂停，不自动重试 |

## 本地开发与测试

```sh
npm install
npm test                       # 纯逻辑与 HTTP/WS 鉴权，不需要浏览器（含 v2 协议/仲裁/暂停/慢观看端）
DSHBOT_SMOKE=1 npm test        # 真浏览器：推帧、导航、agent 读取/点击/输入、人工接管互斥、v2 帧/接管/输入/交还/暂停
```

Windows 上 `DSHBOT_CHROMIUM` 指向 `C:\Program Files\Google\Chrome\Application\chrome.exe` 即可。

## 下一步

1. **流式模型事件**：当前 Dot 独立 runtime 使用非流式 chat completions 并合成 `assistant-stream` 帧；后续接入真实 SSE。
2. **Activity 时间线**：每个任务的步骤、耗时、阻塞原因，等价于现在从会话里点开的那一层。
3. **登录与站点许可**：远端登录表单（凭据只进浏览器、不进模型）、站点黑白名单、危险动作确认。
4. **多标签页**：远端浏览器已跟随新窗口、登录弹窗和关闭返回来源页，但首版面板只显示一个活动页，不提供加号或假标签页；完整多标签切换后续再扩展。
5. **多端一致性**：接管请求推给手机、Telegram 通知、以及「接管中」状态在各端同步。

旧版插件（DshbOT 目录 + 派发看板 + Telegram/工作流）原样保存在仓库根目录的 `legacy/v2/`，没有删除。
