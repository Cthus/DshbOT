# DshbOT（Dot）模块与通信关系

> 版本 3.5.0。唯一运行路径：**DSH 只承载本地界面与 HTTP 桥接；Dot 服务是独立 Node 进程，运行在云主机或任意部署位置；云端不安装、不启动 DSH。**

## 1. 边界

| 区域 | 负责 | 不负责 |
| --- | --- | --- |
| `cloud/agent/` | Dot agent：对话策略与上下文、长期记忆、任务记录、独立模型/工具循环、浏览器工具与远端浏览器适配 | DSH 插件生命周期、DSH Web UI |
| `cloud/service/` | Dot 服务：状态与绑定、独立 HTTP API、会话文件、邮箱、定时、后台维护、`todo_write`/`ask`/浏览器工具编排 | DSH UI、DSH Session、DSH 工作区 |
| `cloud/deploy/` | systemd 单元、环境模板、部署说明、`verify-cloud.mjs`、`migrate-data.mjs` | 运行期逻辑 |
| `cloud/dshbot-server/` | 可选独立远端浏览器服务（Chrome + CDP + 鉴权），供 `DSHBOT_BROWSER_URL` 使用 | Dot 状态、模型循环、DSH 插件 |
| `local/dsh-plugin/` | DSH 插件：只注入 `webServer`，注册 `/dshbot-api` 桥接路由；owner 鉴权与 bearer 转发；client UI | 云端状态、模型调用、邮箱轮询、定时任务、Agent |
| `local/access/` | 本机 SSH 私有隧道脚本，仅转发云端 API | Dot 运行逻辑、DSH 登录/启动 |
| `legacy/v2/` | 旧 Dots 插件，仅回滚参考 | 当前主线 |

## 2. 当前代码状态

- `cloud/agent/`：`dialogue.js`、`memory.js`、`tasks.js`、`browser.js`（本地浏览器池）、`remote-browser.js`（远端浏览器适配）、`runtime.js`（独立模型/工具循环与会话持久化，OpenAI 兼容 function tools）和 `llm.js`。
- `cloud/service/`：`index.js` 是唯一服务编排入口，只由 `standalone.js`/`main.js` 的独立 Node 进程启动，`apply` 为异步函数并要求显式 `dataDir`；启动时先加载状态、校验绑定并 `ensureAgent`，再开始后台轮询与监听。`standalone.js` 提供 HTTP 服务、Bearer 鉴权、工具注册和 `createAgentService` 装配；`main.js` 是生产 CLI。旧 DSH 托管路径和 `DSHBOT_SERVER_MODE` 已移除，`index.js` 不再导出 `inject`。
- `local/dsh-plugin/src/host/index.js`：`inject = ['webServer']`，`apply` 只调用 `cloud-bridge.js`。插件可脱离仓库 `cloud/` 目录独立加载；配置缺失/非法时仍加载，已授权请求返回 503 并指出变量名。host 不再导入 `cloud/service`。宿主提供 `registerUpgrade` 且插件 `ws` 依赖可用时，桥注册同源 `/dshbot-api/browser/stream` 升级；否则 HTTP 桥照常工作，`ws-v2` 能力改写为 `upgrade-required`（不回退写入）。
- `local/dsh-plugin/src/client/index.js`：IndexedDB 按活动保存已同步聊天记录，通过 `/recent` 和 `/message` 同步与发送；界面展示云端连接、会话状态、心跳、恢复错误和迁移提示；顶栏活动下拉与活动面板支持切换、重命名、删除活动（活动由系统或 Dot 自动创建，前端跟随 `activeActivityId` 自动切换），消息「回复」可带引用条并选择归入活动；`browserTransport === 'ws-v2'` 时浏览器专用分栏用同源 WebSocket 接收 canvas 画面与输入；求助卡来自 `/recent` 的 `browserTakeover`；`http-v1` 保留旧 HTTP 面板，`upgrade-required` 只提示更新宿主。
- `cloud/service/index.js` 的关键行为：
  - `/state` 始终 200（除鉴权外），包含 `ready`、`everReady`、`recoveryError`、`migrationNotice`、`startedAt`、`lastCheckAt`、`timeZone` 和单 Dot 列表；`serverMode:true` 仅为旧客户端兼容保留。未就绪时其它业务 API 返回 503 `service_unavailable`；`/dshbot-health` 可匿名检查 `{plugin:'dshbot',version,ready}`。
  - 后台循环约每 30 秒（`routineTickMs` 可注入）串行执行维护、定时派发、收信检查，不重入；空闲时不调用模型。`clock` 可注入便于测试。
  - 对话上下文在共享 `send` 路径内联注入一次：`prepareDialogue`（记忆命令/写入、计划）→ `dialogueContext` + `turnContext` + 邮箱上下文 + 邮件/定时前缀；聊天界面用 `visibleInput` 去掉上下文。旧 `agent/pre-step`、`systemPrompt.context` 路径已移除。
  - 安全停止：取消待确认 `ask` 与浏览器等待、取消运行中 turn、有界等待空闲并落盘；被中断任务不自动重放外部动作。客户端断开、关隧道或重载插件不停止服务。
  - 状态安全：损坏/不可读 `state.json` 保留并报告 `stateError`；已有绑定但缺失会话文件时报告 `recoveryError` 并阻止派发，文件恢复后自动继续；未绑定旧档案保留，只有全新安装或迁移工具显式写入顶层 `allowNewSession:true` 才创建新会话；`detachedConversations`、`archivedDots` 和迁移 `migration` 记录会跨重启保留。
  - 定时导入：`schedule-import.json` 中只要存在带 `dshScheduleId` 的条目，文件保持原样并设置 `migrationNotice`/日志提示；无 `dshScheduleId` 的纯任务列表导入一次、删除文件、清除提示。旧 `routine` 迁移与已保存的 `schedules` 不受影响。
  - 工具：`todo_write`、`send_email`、`browser_use`（旧会话别名 `dshbot_browser` 在 `standalone.js` 的 registry 解析到同一实现，别名没有额外权限）、`dshbot_ask`。每次浏览器工具执行仍检查 `dotForSession` 与 `dot.browser`；`dialogue.js` 按实际工具名生成提示。`local_sessions` 已移除；`/session-hub*` 固定 501 `capability_unavailable`（`capability:'local_sessions'`），`session-hub.js`、`session-hub.json` 与独立测试保留。
  - 浏览器流：`/state` 的 Dot 投影带 `browserTransport: ws-v2 | http-v1 | off`（`/dot/save`、`/conversation` 等响应同步）；远端池、`DSHBOT_BROWSER_STREAM=1`、升级路由和浏览器服务 `/healthz` 的 `ws-v2` 能力均就绪才选 `ws-v2`。`/dshbot-api/browser/stream?dotId=...` 每个本地面板连接对应一个上游 v2 viewer，票据只留在服务端；只在鉴权后缓冲有限早到消息，JSON 与二进制帧原样转发，关闭面板只 detach，不调用 `/stop`。`POST /browser` 在 `ws-v2` 下返回 409 `upgrade-required`，不静默回退；`POST /browser/sleep` 为受控休眠入口，运行中任务需 `force` 或先 `/stop`。`/recent` 各分支附实时 `browserTakeover`（仅内存，不写聊天记录）。
  - 模型等待：`standalone.js` 把浏览器 `waitPoint` 经 `options.waitPointsRef` 交给 `runtime.js`；在调模型前、收到回复后和每个工具调用前等待交接，交接后为每个已记录 `tool_call_id` 补“因交接跳过，请重新观察”，等待不消耗 `maxSteps`；取消/断线/超时按 runtime 取消语义结束本轮，不把等待失败当普通工具异常回传。
- `cloud/dshbot-server/`：可选远端浏览器服务（鉴权、密钥、dot 隔离、页面读取/动作 HTTP API、人工接管冲突保护、WS 画面/输入；v2 仲裁统一在 `BrowserManager`，`DSHBOT_STREAM_V2_DOTS` 才启用，旧入口拒绝旁路）。`DSHBOT_BROWSER_URL` 配置后，Dot 服务通过 `remote-browser.js` 把 `browser_use`、`/browser`/流和人工接管接到它；未配置使用本地 `browser.js`。

## 3. 目录

```text
cloud/
  agent/
    dialogue.js          对话策略、模式判断、本轮上下文、记忆/回忆提示
    memory.js            结构化长期记忆、迁移、检索、保存/删除/更正
    browser.js           本地云浏览器池、页面操作、人工接管
    remote-browser.js    远端浏览器适配：HTTP 动作、WS 画面/人工输入、v2 观察版本/接管等待、waitPoint
    tasks.js             每轮任务记录、计划与工具步骤提取（含 activityId）
    activities.js        活动单元：内置/自定义活动、校验、增删改与定时任务归属检查
    runtime.js           独立 Agent/模型/工具循环与会话持久化（按活动隔离消息历史）
    llm.js               OpenAI 兼容 chat completions 客户端
    test/
  service/
    index.js             Dot 服务编排入口（仅独立进程）
    dot-session.js       Dot 与执行会话的绑定、旧任务隔离和归属校验
    browser-tool.js      共用的 `browser_use` 工具定义/注册与旧别名解析
    browser-stream.js    同源浏览器流网关：鉴权后连接上游 v2 viewer、JSON/二进制透传
    standalone.js        独立 HTTP/WS 服务、Bearer 鉴权、registerUpgrade shim、工具与 Agent 服务装配
    main.js              生产 CLI 入口（严格环境校验、优雅退出）
    mail.js              SMTP / IMAP / MIME
    schedules.js         Dot 定时任务：多任务、星期匹配、旧版 routine 迁移
    session-hub.js       本地会话通信模块与数据保留（当前未注册工具/路由已返回 501）
    scripts/browser-stream-perf.mjs  可重复的本地服务链路性能脚本（真实 Chromium；不含 UI/网络整形）
    test/
  deploy/
    dshbot.service       完整 systemd unit（Node 直启 main.js）
    dshbot.env.example   /etc/dshbot/dshbot.env 模板
    README.md            安装、验证、启停、回滚、配置
    verify-cloud.mjs     HTTP-only 验证脚本（可导出 verifyCloud 供测试）
    migrate-data.mjs     离线迁移/预检脚本（可导出 migrateData 供测试）
  dshbot-server/         可选远端浏览器服务
local/
  dsh-plugin/
    src/host/index.js    DSH 插件入口：只注入 webServer，调用 cloud-bridge.js
    src/host/cloud-bridge.js  /dshbot-api：owner 鉴权、配置检查、固定上游、bearer 转发
    src/client/index.js  DSH Web 面板
    assets/icon.svg
    test/                cloud-bridge.test.mjs、ui.smoke.mjs、agent.e2e.mjs
    package.json
    cordis.patch.yml
  access/
    Open-DshbOT.cmd
    Connect-DshbOT.ps1   本地端口检查、SSH 私有转发、/dshbot-health、引导打开本机 DSH
docs/
legacy/v2/
```

## 4. 模块

### 4.1 `cloud/agent/`

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `dialogue.js` | 人格、意图、本轮模式、提示词（含主动消息、来信、定时、同事回复、记忆） | `dialogueContext`、`intentOf`、`planTurn`、`turnContext` |
| `memory.js` | 结构化记忆：偏好/背景/待办/记录，标签、置顶、来源、旧 notes 迁移、容量上限 | `normalizeMemory`、`publicMemory`、`selectMemory`、`memoryContext`、`recallContext`、`saveMemory`、`deleteMemory`、`memoryCommand` |
| `browser.js` | 每个 Dot 独立的持久化 Chromium；页面读取与操作；`requestTakeover` 等待；默认只允许公网 HTTPS，本地测试用 `DSHBOT_BROWSER_ALLOW_LOCAL=1` | `browserPool`、`launchBrowser` |
| `remote-browser.js` | 远端浏览器适配：远端 dot 映射、Page/Action HTTP API、WS 画面、人工输入和接管桥接 | `remoteBrowserPool` |
| `tasks.js` | 从 Session 事件提取每轮任务：目标、所属活动、`todo/write` 计划、工具步骤、状态与结果 | `collectTasks`、`normalizeTasks` |
| `activities.js` | 活动模型：自动创建的活动（最多 30 个，无内置分类）、校验、增删改、定时任务归属检查；旧内置 id 仅作迁移标记 | `normalizeActivities`、`addActivity`、`renameActivity`、`removeActivity`、`scheduleActivityId`、`LEGACY_ACTIVITY_IDS` |
| `runtime.js` | 不依赖 DSH 的 Agent：模型循环、工具调用、Session 事件、任务事件与 `<dataDir>/sessions` 持久化；模型协议为 OpenAI 兼容 chat completions + function tools；消息历史按 `activityId` 分区存储（`activityMessages`），旧 `modelMessages` 与旧内置活动 id 归入迁移用历史桶；工具可通过 `exec.switchActivity(id)` 把当前 turn 的事件与消息整体迁移到另一活动；`steer` 只在同一活动运行中生效，跨活动消息作为独立 turn 排队 | `createAgentService` |
| `llm.js` | OpenAI 兼容 chat completions 客户端，支持 function tools/中止/超时 | `createLlmClient` |

约束：只有明确的 owner 指令可改变长期记忆；普通聊天、邮件、定时任务、主动消息不自动写记忆；每轮只带相关记忆；策略与记忆不依赖 DSH，可由独立 runtime 直接复用。

### 4.2 `cloud/service/`

| 文件 | 职责 |
| --- | --- |
| `index.js` | 服务编排：状态、会话绑定、HTTP 路由、presence、定时、邮箱投递、工具、任务记录、停止与优雅关闭 |
| `dot-session.js` | 用 `conversation.dotId`/`conversation.sessionId` 校验归属；旧绑定移入 `detachedConversations`；`requireSession` 校验实际返回的会话 ID |
| `standalone.js` | 独立 HTTP 服务：`/dshbot-api` bearer 鉴权、`todo_write` 工具、Agent 服务、对话上下文与优雅关闭；`startStandalone(options)` 需显式 `dataDir` |
| `main.js` | 生产 CLI：校验固定 `DSHBOT_API_TOKEN`、模型凭据和绝对 `DSHBOT_DATA_DIR`（缺失退出码 2），处理 SIGINT/SIGTERM 与强制退出保护 |
| `mail.js` | 邮箱配置、SMTP、IMAP、MIME、入站格式化、密码投影 |
| `schedules.js` | Dot 定时任务：多任务、星期、到期匹配、旧版 `routine` 迁移、校验；`activityId` 为空表示由服务按任务自动创建/复用活动，显式值须指向已有活动 |
| `session-hub.js` | 旧本地会话通信模块（频道、投递队列、回复匹配）；当前服务不再注册工具/后台轮询，`/session-hub*` 返回 501；数据与独立测试保留 |

`index.js` 模块边界：

| 模块 | 现状 |
| --- | --- |
| 状态仓库 | 单 Dot、旧档案归档、串行原子写、`0600`；数据根目录显式 `DSHBOT_DATA_DIR` |
| 会话生命周期 | 启动即加载/校验并创建或恢复专属会话；`runtime.js` 创建/恢复/取消；同一 Dot 并发打开去重；调用方无需 `/open` 或打开面板 |
| 对话策略接线 | 共享 `send` 路径内联注入 `<dshbot-context>`；UI 用 `visibleInput` 隐藏；不再依赖 DSH host hooks |
| 主动消息 | `/presence` 心跳触发问候/闲聊（由打开着的 DSH 页面驱动）；模型调用由独立服务执行 |
| 活动单元 | 单个 Dot、单个专属会话内以 `activityId` 划分上下文：`state.activityMessages[activityId]` 独立保存模型消息；事件、任务、缓存、transcript 均带 `activityId`；活动自动创建（无内置分类，最多 30 个）：首条消息/定时任务/邮件/主动消息由服务兜底，Dot 通过 `dshbot_activity` 工具按话题新建或切换，runtime 将当前 turn 整体迁移到目标活动；`activeActivityId` 记录当前活动并随 `/recent` 返回；流式/running 状态按活动投影 |
| 回复归入活动 | `/message` 的 `replyTo:{turn, activityId?, excerpt?}` 把新消息写入被回复 turn 所属活动或显式指定的活动，并在 `<dshbot-context>` 注入原消息摘要作为回复目标；可见消息保留 `replyTo` 供 UI 显示引用条 |
| 定时调度 | 约 30 秒定时器检查多个定时任务、邮箱、会话；同一时刻只启动一轮，不排队不补跑；到点按 `scheduleActivityId` 派发到对应活动上下文；任务未指定活动时首次执行自动创建以任务名命名的活动并写回 `activityId`，之后复用 |
| 模型工具 | `todo_write`、`send_email`、`browser_use`、`dshbot_ask`、`dshbot_activity`（活动 `create`/`switch`/`list`）；`standalone.js` 注册表兼容旧名 `dshbot_browser`；无 `local_sessions` |
| 通用确认 | `/ask` 查看等待中的问题，`/ask/answer` 回答后继续原工具调用；等待只在内存，停止/重启取消 |
| 浏览器 | `browserTransport` 决定 `ws-v2` 实时分栏或 `http-v1` 旧面板；`/browser` 旧操作在 v2 下 409 `upgrade-required`，`/browser/sleep` 受控休眠；`/recent` 带 `browserTakeover`；远端池或本地池；关闭服务时取消等待/中断流 |
| 本地会话通信 | 不注册工具/后台轮询/路由；`/session-hub*` 501；旧文件和模块保留 |
| HTTP 路由 | `standalone.js` Node HTTP server 挂载 `/dshbot-api/*` 与 `/dshbot-health`；`/state` 未就绪也可读 |
| 后台维护 | 约 30 秒：维护会话绑定、处理到期定时任务、检查收信；不重入；进程关闭时停止 |

### 4.3 `local/dsh-plugin/`

| 文件 | 职责 |
| --- | --- |
| `src/host/index.js` | `inject=['webServer']`；`apply` 只调用 `cloud-bridge.js`；不导入 `cloud/`，可独立打包 |
| `src/host/cloud-bridge.js` | HTTP 桥接同上（校验 URL/token、owner 先于配置、固定上游、拒绝重定向、上游 401/403 → 502 凭据错误、超时/不可达不自动重试、`cache-control: no-store`、不泄露 token）；另注册同源升级桥：校验 owner/未撤销 signal/可信同源 Origin/唯一合法 `dotId`，用固定 `DSHBOT_CLOUD_URL` 派生 WSS 并仅在上游携带 bearer，先等上游打开再接下游握手，保留文本/二进制原样，双端/卸载清理；旧宿主能力响应把 `ws-v2` 改写为 `upgrade-required` |
| `src/client/index.js` | 通过插件 API 展示 Dot 对话、设置、记忆、活动、邮箱、浏览器入口、连接状态与恢复/迁移提示；`ws-v2` 浏览器专用分栏（canvas/坐标换算/输入/控制状态/求助/关闭确认/重连）、`/recent` 的 `browserTakeover` 卡片、`http-v1` 兼容面板和宿主升级提示 |
| `package.json` | DSH 插件包；入口 `src/host/index.js`；声明 `ws` 依赖；测试列 `cloud-bridge.test.mjs`、`ui.smoke.mjs`、`agent.e2e.mjs` |
| `cordis.patch.yml` | 把 `dshbot` 加入 DSH 装配 |
| `assets/icon.svg` | 面板图标 |
| `test/` | 独立插件副本/桥接测试；UI 冒烟与 Agent E2E 使用独立服务 + DSH 桥接 + 模拟模型 |

### 4.4 `local/access/`

| 文件 | 职责 |
| --- | --- |
| `Open-DshbOT.cmd` | Windows 启动器，转发参数到 PowerShell 脚本 |
| `Connect-DshbOT.ps1` | 校验参数与本地端口冲突；建立 SSH 私有本地转发（默认 13080→云端 13080）；检查 `/dshbot-health`；提示本机 DSH 设置 `DSHBOT_CLOUD_URL`/`DSHBOT_CLOUD_TOKEN` 并打开本机 DSH Dot 页面（`-DshUrl` 可选）；`-Check` 只验证后返回；关闭窗口只断开访问；不读取服务器 DSH 登录链接或 `/run/dshbot/web.log`，不启动 DSH |

### 4.5 `cloud/deploy/`

| 文件 | 用途 |
| --- | --- |
| `dshbot.service` | 完整 unit：`dshbot` 用户/组、`/opt/dshbot` 工作目录、`NODE_ENV`/`TZ`、`DSHBOT_BIND`/`PORT`/`DATA_DIR`、受限 `EnvironmentFile=-/etc/dshbot/dshbot.env`、`ExecStart=/usr/bin/node .../cloud/service/main.js`、`Restart=on-failure`、`TimeoutStopSec=25`、`StateDirectory`、`UMask=0077` 与安全加固 |
| `dshbot.env.example` | 受限环境模板：固定 API token、模型凭据、数据目录、可选远端浏览器变量；不含真实值 |
| `verify-cloud.mjs` | `verifyCloud()` 导出 + CLI；仅 HTTP：匿名健康、匿名/错误凭据拒绝、Bearer 授权、唯一 Dot 与 `dshbot-` 会话、就绪与无恢复错误、心跳推进/绑定不变；有界重试与请求超时；不打印 token；失败非零 |
| `migrate-data.mjs` | `migrateData()` 导出 + CLI：预检、DSH 托管旧档案归档迁移或独立数据目录复制、重复迁移 no-op、双历史差异摘要与 `--prefer source|target`、覆盖前备份、非敏感统计、原子写出 `0600` |
| `README.md` | 安装、验证、停止/重启/回滚、配置项 |

### 4.6 `cloud/dshbot-server/`

独立远端浏览器服务（`src/auth.js`、`src/browser.js`、`src/config.js`、`src/main.js`、`src/server.js`、`src/protocol.js`、`src/stream.js`、`src/store.js` 等）。通过带鉴权的 HTTP/WS 对外提供 Chromium 页面读取/动作、画面流、人工接管和输入仲裁；人工接管期间拒绝 agent 动作。`DSHBOT_STREAM_V2_DOTS` 启用 v2：`BrowserManager` 单实例串行仲裁 `agent/pausing/waiting/human/paused`、版本化 `epoch/document`、16 字节帧头 JPEG、心跳/背压/慢端断开；模型求助走 `/api/dots/:id/pause` 与 `/cancel-pause`，`/action`、`/page`、旧 `/navigate` 与 WS 全走同一锁，旧票据/无版本写入被拒。人工 `human` 状态由 `lastHumanInputAt` 计时，连续 5 分钟无真实输入/导航（`humanIdleMs` / `DSHBOT_HUMAN_IDLE_MS` 可调；心跳、投屏帧与轮询刷新不算）会自动释放按键、结算待处理 `takeover` 为 `given` 并切回 `agent`（本地池 `browser.js` 与远端 v1 `controller` 事件同步 `dot.manual` 亦遵循同一规则）。`cloud/agent/remote-browser.js` 在 `DSHBOT_BROWSER_URL` 下把 `browser_use`、旧 `/browser`/流面板和人工接管接到它；未配置时使用本地 `browser.js`。远端服务需要先按 `cloud/dshbot-server/README.md` 部署并配置设备密钥。上线的 DSH 本地桥还要求宿主 `registerUpgrade` 与 `ws` 依赖；云端 `DSHBOT_BROWSER_STREAM=1` 才把能力投影为 `ws-v2`。

## 5. 通信关系

```text
本地浏览器
  │ DSH Web 页面 / DshbOT 面板（owner 已登录）
  ▼
local/dsh-plugin（本地 DSH 宿主进程，只注入 webServer）
  │ /dshbot-api/* 桥接（owner 鉴权、配置检查、固定上游、Bearer）
  ▼
cloud/service/standalone.js（独立 Dot 服务进程）
  │ 进程内
  ▼
cloud/agent/runtime.js（模型/工具循环） + dialogue/memory/tasks
  │
  ├─ OpenAI 兼容模型服务
  ├─ IMAP / SMTP
  ├─ 本地浏览器池 或 cloud/dshbot-server（DSHBOT_BROWSER_URL）
  └─ <DSHBOT_DATA_DIR>/state.json、sessions/、browsers/
```

- DSH 只在本地；云端不加载 DSH 插件、不跑 DSH Web、不运行 DSH Session；
- 本地插件只负责 UI 与把 `/dshbot-api` 转发到配置的独立服务；token 只由 DSH 宿主读取（环境变量或仅当前用户可读的本地配置文件）；
- 云服务是唯一 Dot 数据源；本地和云端只走 `/dshbot-api`，不共享 DSH Session 或 `state.json`；
- 关闭 DSH、浏览器或隧道不会停止云服务；后台定时、收信和会话维护继续。

### 5.1 端点（`/dshbot-api`，Bearer 鉴权）

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET`（匿名） | `/dshbot-health`（服务根，不经桥接） | 存活检查 `{plugin:'dshbot',version,ready}` |
| `GET` | `/state` | Dot 公共状态、`ready`/`everReady`/`recoveryError`/`migrationNotice`、心跳、时区；未就绪也返回 200；Dot 投影含 `browserTransport: ws-v2\\|http-v1\\|off` |
| `POST` | `/open` | 幂等创建/恢复会话（正常启动已完成，不需要页面调用） |
| `GET`、`POST` | `/conversation`、`/message` | 读取对话缓存、异步受理发送（不随 HTTP 请求生命周期结束）；均可带 `activityId` 过滤或指定目标活动（缺省用当前活动/第一个活动，没有活动时 `/conversation` 404、`/message` 自动创建活动；未知活动 404）；`/message` 支持 `replyTo:{turn, activityId?, excerpt?}`，显式 `activityId` 优先，否则归入被回复 turn 所在活动，返回实际 `activityId` |
| `GET` | `/recent` | 默认最近 12 轮；支持 `activityId` 过滤（缺省当前活动/第一个活动，无活动 404），`running`/`streaming` 按活动投影；带 `sessionId`/`seq`/`through` 时未变化省略 rows，变化返回增量；带 `before` 向前分页最多 48 轮；会话 ID 不匹配 409；实时、缓存、seq 未变等各分支均带 `browserTakeover: {id,reason}\\|null`、`activeActivityId` 与活动列表（不写入聊天记录） |
| `GET` | `/activity`、`/tasks` | 活动行与持久化每轮任务记录；均支持 `activityId` 过滤，`/activity` 同时返回活动列表 |
| `GET`、`POST` | `/activities`、`/activities/save`、`/activities/select`、`/activities/delete` | 列出活动与 `activeActivityId`；新建（无 `id`）或重命名（有 `id`）；切换当前活动；删除活动（仍被定时任务引用时 400） |
| `POST` | `/stop` | 停止当前运行 turn（无运行返回 409） |
| `GET`、`POST` | `/ask`、`/ask/answer` | 查看/回答等待中的问题（等待只在内存） |
| `POST` | `/browser` | 云浏览器旧版 HTTP 操作（`http-v1` 兼容）；`ws-v2` 下返回 409 `upgrade-required`，不静默回退 |
| `POST` | `/browser/sleep` | 受控休眠：运行中任务需先 `/stop` 或 `force:true`；取消等待并关闭浏览器（保留 profile）；禁用浏览器继续走 `/dot/save` |
| `WS`（升级） | `/dshbot-api/browser/stream?dotId=...`（不经 `/dshbot-api` 前缀表） | 同源实时浏览器流；Bearer/宿主 owner 鉴权后连接上游 v2 viewer；JSON/原始二进制透传；关闭只 detach |
| `POST` | `/presence` | 在线心跳，触发主动问候/闲聊 |
| `POST` | `/dot/save`、`/dot/delete` | 保存唯一 Dot 设置；删除固定 403 |
| `GET`、`POST` | `/memory`、`/memory/save`、`/memory/delete` | 长期记忆面板 |
| `GET`、`POST` | `/mailbox`、`/mailbox/*` | 邮箱面板、测试、收信、发信、模拟来信 |
| `GET`、`POST` | `/session-hub*` | 501 `capability_unavailable`（`capability:'local_sessions'`） |

### 5.2 数据位置

| 数据 | 位置 | 说明 |
| --- | --- | --- |
| 会话与历史 | `<DSHBOT_DATA_DIR>/sessions/<encodeURIComponent(sessionId)>.json` | 完整事件日志与按活动分区的模型消息（`activityMessages`）；旧 `modelMessages` 与旧内置活动 id 启动时归入迁移用历史桶；重启自动恢复 |
| 设置、记忆、邮箱、定时、活动、绑定、预览、缓存、任务、旧档案、迁移记录 | `<DSHBOT_DATA_DIR>/state.json`（`0600`） | 单 Dot；`activities` 保存活动列表，定时任务、任务记录、缓存行和 transcript 带 `activityId`；`detachedConversations`/`archivedDots` 保存旧记录；接口只回 `hasPassword`，不回密码 |
| 浏览器资料 | `<DSHBOT_DATA_DIR>/browsers/` | 本地持久化 Chromium 配置（使用远端浏览器时由远端服务保存） |
| 定时导入 | `<DSHBOT_DATA_DIR>/schedule-import.json` | 见迁移语义；带 `dshScheduleId` 保留并提示 |
| 本地会话通信旧数据 | `<DSHBOT_DATA_DIR>/session-hub.json` | 保留但不参与当前服务；`/session-hub*` 501 |
| 远端浏览器 dot 映射 | `<DSHBOT_DATA_DIR>/browser-remote.json`（若配置生成） | 与 `DSHBOT_BROWSER_URL` 配合 |
| 浏览器本地对话记录 | 当前站点 IndexedDB `dshbot-chat/history` | 每个 Dot 按 `historyScope(dot, activityId)` 分活动保存可见消息与同步位置（默认活动沿用 `dot.id`，其他活动为 `dot.id::activityId`），不设轮数上限 |
| 旧 DSH 托管数据 | `$DSH_HOME/storages/dshbot/`（迁移源，只读） | 完整 DSH 历史保留在旧 DSH Session 存储；迁移只归档可查阅预览/缓存/任务 |
| 模型配置 | 云服务环境 `DSHBOT_LLM_*`；DSH 自身模型配置只归 DSH | DSH 不再为 Dot 调用模型 |

## 6. 迁移与切换

1. **停止旧写入方**：在旧 DSH 环境暂停/删除仍会触发 Dot 的自动化任务，停止旧 DSH 收信/调度和旧服务；不要两边同时处理同一 Dot。
2. **预检**：`node cloud/deploy/migrate-data.mjs --source "$DSH_HOME/storages/dshbot" --target "$DSHBOT_DATA_DIR" --check`，查看计数与 flags（不含正文/密码/令牌）。
3. **迁移**：
   - 源是独立数据目录（存在对应 `sessions/<sessionId>.json`）：复制 `state.json`、`sessions/`、`browsers/`、`browser-remote.json`、`session-hub.json`、`schedule-import.json`，保留绑定与完整历史；目标服务重启后同一会话继续。
   - 源是旧 DSH 托管：保留设置、记忆、邮箱（含 `lastUid`/`uidValidity`/recent）、定时与 `lastFiredDay`、社交时间和浏览器设置；旧绑定、缓存、预览、任务、提示归档到 `detachedConversations`（`legacyPreview:true`、`reason:'dsh-hosted-migration'`），写入顶层 `allowNewSession:true` 和 `migration:{sourceDigest,contextBreak:true,...}`；首次启动创建并绑定新会话。完整 DSH 会话历史无法转换成独立 runtime 会话，仍留在旧 DSH 存储。
   - 两边都有数据且不是同一源重复迁移：不合并、不覆盖；退出码 1 并打印无敏感内容的差异摘要；用 `--prefer source`（先备份目标的 `state.json`、`sessions/` 等再覆盖）或 `--prefer target`（不改动）明确选择。
   - 同一源重复执行：目标已有相同 `sourceDigest` 及/或绑定状态时 no-op（`already-staged`/`already-migrated`）；`--check` 不创建/不写入目标。
4. **启动独立服务**：`systemctl start dshbot`（或独立 `node cloud/service/main.js`）；启动即读取状态、校验绑定并创建/恢复会话，无需 `/open` 或打开面板。`/state` 的 `recoveryError` 非空时先按提示修复（保留原始 `state.json` 或恢复缺失会话文件）。
5. **配置 DSH 桥接**：在本地 DSH 环境设置 `DSHBOT_CLOUD_URL`（服务或隧道 origin）与 `DSHBOT_CLOUD_TOKEN`（与云 `DSHBOT_API_TOKEN` 一致），重启 DSH；在 DSH 打开 Dot 页面。
6. **验证**：`verify-cloud.mjs` 通过；旧 `state.json`、`sessions/` 离线保留备份；确认旧 DSH 定时/收信已停用，避免双写。
7. **旧定时导入**：若复制了带 `dshScheduleId` 的 `schedule-import.json`，先停用旧 DSH 自动化任务，再移除条目的 `dshScheduleId` 后重启服务（或直接在 Dot 设置重新添加并删除文件）；否则服务保留文件并在 `/state` 提示 `migrationNotice`。纯任务列表自动导入一次并删除文件。

## 7. 当前限制

- 单 Dot、单专属会话；不能新增/删除/切换多个 Dot；`dot/delete` 和新 id 保存返回 403。会话内部用活动分区（内置 2 个 + 自定义最多 30 个），不同活动上下文互不可见；跨活动消息不会合并进正在运行的 turn，而是各自排队执行；活动删除只移除活动定义，不物理删除历史事件或消息。
- 云服务无法发现用户设备上的本地 DSH 会话，`local_sessions` 不可用（`/session-hub*` 501），`session-hub.js`/数据和独立测试保留；跨设备通信另行设计。
- 旧 DSH Session 完整历史不会转换成独立会话；迁移只保留可查阅旧预览/缓存/任务并明确上下文断点；旧 DSH 完整历史需在旧存储保留/另行导出。
- 任务记录以一轮 turn 为单位（最多 60 条），保存计划、工具名/状态、最终回复和错误，不保存原始工具参数/结果；尚无多任务排队、自动续跑或失败重试；turn 运行中追问会合并到同一任务。
- `dshbot_ask` 等待和浏览器接管等待只在内存；停止、重启或 turn 结束会取消。重启不会自动重放发信、提交等外部动作；超时/断线后的写请求应先确认结果再决定是否重发。
- 云端（`DSHBOT_DATA_DIR`）与本地 DSH 数据完全分离；仅复制 `state.json` 不足以恢复完整会话（会话文件、浏览器资料、邮箱/定时/记忆等需要一起保留）。
- 容量沿现有实现：记忆 200 条 × 200 字，服务端 transcript 预览 240 条，缓存 12 轮，任务 60 条；浏览器本地历史受站点存储配额限制。
- 远端浏览器需先部署 `cloud/dshbot-server` 并配置密钥。实时面板（`ws-v2`）还要求 DSH 宿主支持 `registerUpgrade`、插件声明 `ws` 依赖、云服务 `DSHBOT_BROWSER_STREAM=1` 且浏览器服务 `DSHBOT_STREAM_V2_DOTS` 包含该远端 Dot；任一缺失时旧宿主保持/显示 `upgrade-required`，不静默回退写入。首版面板只显示一个活动页（跟随新窗口/登录弹窗/关闭返回来源页），完整多标签切换后续扩展；真实输入法、真实 WAN/丢包与真实 UI 的画布性能仍需人工核对。
- 服务只监听回环地址，通过 SSH 隧道或受保护反向代理访问；不要直接暴露公网或转发 `state.json`/`dshbot.env`。

## 8. 部署、验证与测试

- 部署、systemd、停止/重启/回滚与配置项见 [cloud/deploy/README.md](../cloud/deploy/README.md) 和 [README.md](../README.md)。
- 配置：DSH 插件 `DSHBOT_CLOUD_URL`、`DSHBOT_CLOUD_TOKEN`（可选 `DSHBOT_CLOUD_TIMEOUT_MS`、`DSHBOT_TRUSTED_ORIGINS`）；云服务 `DSHBOT_API_TOKEN`、`DSHBOT_DATA_DIR`、`DSHBOT_LLM_API_KEY`/`DSHBOT_LLM_BASE_URL`/`DSHBOT_LLM_MODEL`、`DSHBOT_BIND`/`DSHBOT_PORT`、`TZ`、可选 `DSHBOT_BROWSER_*`、`DSHBOT_BROWSER_STREAM`、`DSHBOT_BROWSER_TAKEOVER_TIMEOUT_MS`、`DSHBOT_LLM_MAX_STEPS`；浏览器服务另有 `DSHBOT_STREAM_V2_DOTS`、心跳/背压/慢端/连接上限等（见其 README）。生产入口 `main.js` 缺少固定 token、模型凭据或绝对数据目录时退出码 2。
- 验证：`verify-cloud.mjs` 仅 HTTP 检查存活/鉴权/单绑/就绪/心跳/恢复错误；不读取 DSH 登录、Cookie 或 `web.log`；token 不打印。
- 测试命令与最近验证记录见 [docs/AGENT_CAPABILITIES.md](AGENT_CAPABILITIES.md) 与 [README.md](../README.md)：`cloud/agent`、`cloud/service`、`local/dsh-plugin`、`cloud/dshbot-server`；`DSH_UI=1`、`DSHBOT_AGENT_E2E=1`、`DSHBOT_SMOKE=1`、`DSHBOT_BROWSER=1` 为需额外环境/浏览器的门控项，默认跳过，跳过不计为通过。
