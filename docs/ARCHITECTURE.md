# DshbOT（Dot）模块与通信关系：local DSH 插件 / cloud Dot agent + 服务

> 版本 3.5.0。目标边界：**cloud 只放 Dot agent 和 Dot 服务 API；local 放 DSH 接入插件与访问脚本。云端不运行 DSH。**

## 1. 目标边界

| 区域 | 负责 | 不负责 |
| --- | --- | --- |
| `cloud/agent/` | Dot agent：对话策略、长期记忆、上下文、后续的模型/工具循环 | DSH 插件生命周期、浏览器页面 |
| `cloud/service/` | Dot 服务：对外 API、状态、会话、邮箱、定时、主动消息 | DSH UI、DSH Session |
| `local/dsh-plugin/` | DSH 接入插件：面板、会话桥、调用云端服务；当前壳里仍有过渡 host | 云端状态、邮箱轮询、定时任务 |
| `local/access/` | Windows 隧道、登录/启动脚本 | Dot 运行逻辑 |
| `cloud/dshbot-server/` | 独立远端浏览器（Chrome + CDP + 密钥鉴权） | 和当前 Dot 插件未接通 |
| `legacy/v2/` | 旧 Dots 插件，仅回滚 | 当前主线 |

## 2. 当前代码状态（过渡期）

这次只完成了目录和模块边界的拆分，**云端还没有变成独立 HTTP 服务**：

- `cloud/agent/` 已拆出纯逻辑：`dialogue.js`、`memory.js`、`browser.js`（云浏览器池与工具）；
- `cloud/service/` 已拆出 `mail.js`，服务入口是 `cloud/service/index.js`；本轮在入口注册了 `dshbot_browser` 工具和 `/browser` 路由；
- `local/dsh-plugin/src/host/index.js` 只是把 DSH 插件生命周期转接到 `cloud/service/index.js`；
- `cloud/service/index.js` 目前仍依赖 DSH 的 `ctx.agents`、`ctx.webServer`、`ctx.tools`、`agent/pre-step` 等接口；
- `local/dsh-plugin/src/client/index.js` 仍使用 DSH 原生 `conversation.content` / slot 界面；
- 独立云端 API、云端 agent runtime、本地自定义聊天界面和云端服务部署，是下一步。

当前测试仍然全部通过：

- `local/dsh-plugin`：宿主桥 + UI 冒烟；
- `cloud/agent`：对话策略、记忆；
- `cloud/service`：邮件协议。

## 3. 目录

```text
cloud/
  agent/
    dialogue.js          对话策略、模式判断、本轮上下文
    memory.js            结构化长期记忆、迁移、检索、保存/删除
    browser.js           云浏览器池、页面操作、人工接管
    tasks.js             每轮任务记录、计划与工具步骤提取
    test/
  service/
    index.js             Dot 服务入口（当前为 DSH 托管形态）
    mail.js              SMTP / IMAP / MIME
    session-hub.js       本地会话通信：频道、投递队列、回复匹配与通知
    test/
  deploy/                云端部署文件
  dshbot-server/         独立远端浏览器，未接入
local/
  dsh-plugin/
    src/host/index.js    DSH 插件入口（当前转接 cloud/service）
    src/client/index.js  DSH Web 面板
    assets/icon.svg
    test/
    package.json
    cordis.patch.yml
  access/
    Open-DshbOT.cmd
    Connect-DshbOT.ps1
docs/
legacy/v2/
```

## 4. 模块

### 4.1 `cloud/agent/`

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `dialogue.js` | 人格、意图、本轮模式、提示词 | `dialogueContext`、`intentOf`、`planTurn`、`turnContext` |
| `memory.js` | 结构化记忆：偏好/背景/待办/记录，标签、置顶、来源、事件日志、旧 notes 迁移 | `normalizeMemory`、`publicMemory`、`selectMemory`、`memoryContext`、`recallContext`、`saveMemory`、`deleteMemory`、`memoryCommand` |
| `browser.js` | 每个 Dot 独立的持久化 Chromium；页面读取与操作；`requestTakeover` 等待用户接管 | `browserPool`、`launchBrowser`、`browserPool.tool` |
| `tasks.js` | 从 Session 事件提取每轮任务：目标、`todo/write` 计划、工具步骤、状态与结果 | `collectTasks`、`normalizeTasks` |

职责约束：

- 只处理明确的 owner 指令；普通聊天、邮件、定时、主动消息不自动写记忆；
- 每轮只带相关记忆：偏好、待办、置顶常驻，背景/记录按关键词匹配；
- 不依赖 DSH，可被云端 agent runtime 直接复用。

### 4.2 `cloud/service/`

| 文件 | 职责 |
| --- | --- |
| `index.js` | 当前的服务编排：状态、会话、路由、presence、定时、邮箱投递、`send_email`；仍是 DSH 插件入口 |
| `mail.js` | 邮箱配置、SMTP、IMAP、MIME、入站格式化、密码投影 |
| `session-hub.js` | 本地会话通信：用 Dot 的 `local_sessions` 工具维护频道与成员，投递到其他本地 DSH Session，捕获回复并通知 Dot；状态单独存放在 `session-hub.json` |

`index.js` 当前包含的模块边界（后续要迁到独立服务）：

| 模块 | 现状 |
| --- | --- |
| 状态仓库 | `state.json`、单 Dot、旧配置归档、串行原子写、`0600` |
| 会话生命周期 | 由 DSH `agents` 创建/恢复/解档/重连 |
| 对话策略接线 | 通过 DSH `agent/pre-step` 与 `systemPrompt.context` 注入 |
| 主动消息 | `/presence` 心跳触发问候/闲聊 |
| 定时调度 | 30 秒定时器检查任务、邮箱、会话 |
| 模型工具 | 向 DSH 注册 `send_email`、`dshbot_browser`、`dshbot_ask`、`local_sessions` |
| 通用确认 | `/ask` 查看等待中的问题，`/ask/answer` 回答后继续原工具调用 |
| 浏览器接管 | `/browser` 返回画面和页面信息，接受接管/输入/交还操作；浏览器池在 `cloud/agent/browser.js` |
| 本地会话通信 | `session-hub.js` 管理频道和投递队列；`local_sessions` 工具由 Dot 调用；`/session-hub` 路由给管理界面使用 |
| HTTP 路由 | 通过 DSH `webServer` 注册 `/dshbot-api` |

### 4.3 `local/dsh-plugin/`

| 文件 | 职责 |
| --- | --- |
| `src/host/index.js` | 过渡转接：重新导出 `cloud/service/index.js` 的 `apply` / `inject` / `checkPresence` |
| `src/client/index.js` | DSH Web 面板：Dot 会话、设置、记忆、活动、邮箱、presence；当前仍依赖 DSH 原生对话 slot |
| `package.json` | DSH 插件包；入口仍是 `src/host/index.js` |
| `cordis.patch.yml` | 把 `dshbot` 加入 DSH 装配 |
| `assets/icon.svg` | 面板图标 |
| `test/` | 宿主桥测试、UI 冒烟 |

### 4.4 `local/access/`

| 文件 | 职责 |
| --- | --- |
| `Open-DshbOT.cmd` | Windows 启动器 |
| `Connect-DshbOT.ps1` | 检查端口、建立 SSH 本地转发、查健康、读取登录链接、打开浏览器 |

当前脚本仍按旧架构转发 `127.0.0.1:13080` 并读取 `/run/dshbot/web.log`；云端独立服务和本地插件改走 API 后，这两个脚本需要跟着改。

### 4.5 `cloud/dshbot-server/`

独立远端浏览器服务：`src/auth.js`、`src/browser.js`、`src/config.js`、`src/main.js`、`src/server.js`、`src/store.js`。它通过 HTTP/WS 对外提供 Chromium 画面和输入，目前和 Dot 插件没有通信。Dot 现在使用的是插件内的 `cloud/agent/browser.js` 本地浏览器池，不是这个独立服务。

## 5. 通信关系

### 5.1 目标形态

```text
本地浏览器
  │ DSH Web / DSH 插件 panel
  ▼
local/dsh-plugin（DSH 宿主）
  │ HTTP / SSE：Dot 服务 API（服务地址、凭据由本地配置）
  ▼
cloud/service（Dot 服务 API）
  │ 进程内调用
  ▼
cloud/agent（Dot agent：策略、记忆、模型/工具循环）
  │
  ├─ 模型服务
  ├─ IMAP / SMTP
  └─ 状态存储（会话、记忆、邮箱、定时）
```

- DSH 只在本地；云端不加载 DSH 插件，不跑 DSH Web；
- local 插件负责 UI 和把云端流式结果渲染出来；
- cloud service 是唯一的 Dot 数据源；
- local 和 cloud 之间只走服务 API，不再共享 DSH Session 或 `state.json`。

### 5.2 当前过渡通信

```text
本地浏览器
  │
  ▼
local DSH Web（当前仍在云端主机上运行）
  │ 原生 conversation / slot
  ▼
local/dsh-plugin（host 转接 cloud/service）
  │ 进程内 import
  ▼
cloud/service/index.js
  │ DSH ctx.agents / webServer / tools / events
  ▼
模型、IMAP/SMTP、state.json
```

当前 `/dshbot-api` 仍然注册在 DSH 的 `webServer` 上，主要端点：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/state` | Dot 公共状态、运行模式、心跳 |
| `POST` | `/open` | 创建/恢复会话 |
| `GET` | `/recent`、`/activity` | 会话消息、任务记录（计划/步骤/结果）、流式文本 |
| `GET` | `/tasks` | 持久化的每轮任务记录 |
| `POST` | `/stop` | 停止当前运行的 turn |
| `GET` | `/ask` | 当前等待用户回答的问题 |
| `POST` | `/ask/answer` | 回答等待中的问题并继续原 turn |
| `POST` | `/browser` | 云浏览器画面、接管、输入、交还 |
| `POST` | `/presence` | 在线心跳，触发主动问候/闲聊 |
| `POST` | `/dot/save` | 保存名字、头像、开关、定时、邮箱 |
| `GET` | `/memory`、`POST /memory/save`、`POST /memory/delete` | 长期记忆面板 |
| `GET` | `/mailbox`、`POST /mailbox/*` | 邮箱面板、测试、收信、发信、模拟来信 |
| `GET` | `/dshbot-health` | 匿名健康检查 |
| `GET` | `/session-hub` | 本地会话通信频道、成员、投递状态和本地会话列表 |
| `POST` | `/session-hub/channel`、`/session-hub/send`、`/session-hub/retry` | 创建/更新/归档频道，以 Dot 身份发送，重试失败投递 |

这套端点目前是 DSH 插件 API，不是最终云端服务 API。

### 5.3 数据位置

| 数据 | 当前 | 目标 |
| --- | --- | --- |
| 会话 | DSH Session | 云端服务 |
| 完整历史 | DSH Session 存储 | 云端服务 |
| 设置、记忆、邮箱、定时 | `$DSH_HOME/storages/dshbot/state.json` | 云端服务存储 |
| 本地会话通信频道与待送达消息 | `$DSH_HOME/storages/dshbot/session-hub.json`（本地 DSH 宿主） | 本地插件存储 |
| 模型配置 | DSH 设置 | 云端 agent 配置 |
| 浏览器页面 | 当前由 DSH Web 提供 | 本地 DSH 插件提供 |
| 邮箱凭据 | 当前 `state.json` | 云服务存储，接口只回 `hasPassword` |

## 6. 迁移步骤

1. **定义云端服务 API**：会话/消息/流式输出、记忆、设置、邮箱、presence、activity；明确认证方式（本机隧道或 HTTPS）。
2. **把 `cloud/service/index.js` 从 DSH ctx 拆出**：用 `node:http` 替代 `webServer`；用服务自己的会话/agent 接口替代 `ctx.agents`、`agent/pre-step`、`systemPrompt.context`。
3. **实现云端 agent runtime**：模型调用、工具循环（至少 `send_email`）、会话持久化、流式事件；`cloud/agent` 的策略和记忆直接复用。
4. **改写本地插件 UI**：去掉对 DSH 原生 `conversation.content` 的依赖，改为调用云端 API 的自定义聊天界面；设置/记忆/邮箱/活动面板继续复用现有组件。
5. **改本地 host 为桥**：`local/dsh-plugin/src/host/index.js` 注册本地代理/配置，不再重新导出 `cloud/service`。
6. **改部署和访问脚本**：从 `dshbot.service` / DSH Web 切到 Dot 服务进程；`local/access` 不再读 `/run/dshbot/web.log`，改为云端服务地址/凭据配置。
7. **删除或归档过渡路径**：完成后移除 `cloud/service/index.js` 中的 DSH 依赖和旧 `/dshbot-api` 的 DSH 注册方式。

## 7. 当前限制

- 云端仍未独立：服务和 agent 逻辑仍通过 DSH 进程运行；
- 本地会话通信目前由 DSH 托管的 `cloud/service/session-hub.js` 实现；独立云端服务拆分时，这部分随 DSH 适配迁到 `local/dsh-plugin`，频道数据始终留在本地；
- 本地插件 UI 仍绑定 DSH 原生会话，不能直接显示云端 agent 的消息流；
- `local/access` 仍指向旧 DSH Web 入口；
- 邮箱、定时、主动消息目前都依赖 DSH 进程存活；
- 云浏览器挂在 DSH 进程内，依赖 `playwright-core` 和本机 Chromium；独立远端浏览器服务仍未接入；
- 任务记录以一轮 turn 为单位，只保存计划、工具名/状态和最终回复，不保存原始工具参数/结果；turn 未结束时发送的追问会被合并到同一任务；还没有多任务排队和自动重试；
- `dshbot_ask` 的等待状态只在内存里，停止、重启或 turn 结束会取消，不会在重启后恢复同一个问题；
- 单 Dot、单长期会话的产品约束不变；
- 记忆、邮箱、会话的容量限制沿用现有实现（记忆 200 条 × 200 字，邮件最近 30 封，transcript 240 条等）。

## 8. 验证

```sh
cd cloud/agent && npm test
cd cloud/service && npm test
cd local/dsh-plugin && npm test
cd local/dsh-plugin && DSH_UI=1 node --test test/ui.smoke.mjs
cd cloud/dshbot-server && npm test
```
