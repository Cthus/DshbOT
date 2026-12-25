# 通用任务 Agent：步骤拆分与底层能力

这份文档以「BOSS 直聘求职」为模板任务，拆出通用任务 Agent 每一步需要的能力，并记录 dshbot 当前已经具备、暂时缺少或仍需补齐的部分。目的是避免把网站写死成一个脚本；BOSS 直聘只作为验收模板，换个网站或任务时应复用同一套能力。

## 1. 模板拆解

| # | 模板步骤 | 通用含义 | 需要的底层能力 |
| --- | --- | --- | --- |
| 1 | 接目标、问清条件 | 用户用自然语言交代目标，缺少关键条件时先问 | 对话、意图判断、长期记忆；用户可回答的提问/审批通道 |
| 2 | 拆成可执行步骤 | 把目标拆成筛选、登录、投递、记录、汇总等步骤，并能改计划 | 计划/待办工具；任务与步骤状态；进度和失败原因持久化 |
| 3 | 打开网站并保持登录 | 打开页面、保留 cookie、跨重启使用同一登录态 | 云浏览器、持久化浏览器 profile、按 Dot 隔离、只允许公网 HTTPS |
| 4 | 读取和定位页面 | 读取文字、标题、标签页和可点击控件，滚动/翻页 | 浏览器 view/滚动/切页；结构化返回页面文本与控件坐标 |
| 5 | 筛选、比较和决定 | 按城市、岗位、薪资、经验等条件判断，排除不合适的岗位 | 模型推理、记忆中的偏好、计划中的筛选标准 |
| 6 | 执行外部动作 | 填表、点击投递、发送问候、提交申请 | 浏览器 click/type/key；不可逆或高风险操作的确认；人工接管 |
| 7 | 记录结果和证据 | 记下公司、岗位、链接、沟通状态、时间和工具结果 | 结构化任务结果存储；工具调用/结果证据；去重与截断 |
| 8 | 汇总并通知 | 把已沟通岗位整理成邮件发到用户邮箱；在对话里复习 | 独立邮箱的发送工具、邮件记录、对话回复 |
| 9 | 核验、恢复和继续 | 用户邮箱确实收到、清单与页面一致；中断后能接着跑 | 任务状态恢复、会话恢复、结果校验、失败重试/人工继续 |
| 10 | 异常时交给人 | 登录、验证码、页面改版、需要判断或高风险提交时暂停 | 接管请求、用户接管/交还、暂停等待、恢复后继续 |

## 2. 当前底层能力

| 能力 | 当前状态 | 位置 / 说明 |
| --- | --- | --- |
| 对话与长期记忆 | 已有 | `cloud/agent/dialogue.js`、`memory.js`；记忆仍只由用户明确指令写入；上下文由 Dot 服务内联注入，不再经 DSH host hooks |
| 模型与工具循环 | 已有（独立 runtime） | `cloud/agent/runtime.js` + `llm.js`：OpenAI 兼容 chat completions + function tools，循环调用工具（默认最多 12 步，`DSHBOT_LLM_MAX_STEPS`/`maxSteps` 可调），事件写入 `<DSHBOT_DATA_DIR>/sessions/<sessionId>.json`；不依赖 DSH Agent |
| 云浏览器 | 已有（含 v2 实时流） | `cloud/agent/browser.js`（本地持久化 Chromium 池）或 `cloud/agent/remote-browser.js`（`DSHBOT_BROWSER_URL` → `cloud/dshbot-server`）；工具名 `browser_use`（旧名 `dshbot_browser` 由独立服务注册表映射为同一实现），支持 view/goto/click/type/key/scroll/back/forward/reload/requestTakeover（本地池另有 newTab/tab）；v2 下适配器保存观察版本、禁止过期写入，并把接管请求与等待点交回 runtime |
| 浏览器接管界面 | 已有（含实时分栏） | Dot 设置启用「云浏览器」后，对话页右上角出现入口；`browserTransport: ws-v2` 时右侧专用分栏用 canvas 实时画面、坐标换算和输入，按服务端状态显示获取控制权/交还/接管原因；未开面板前 `/recent` 的 `browserTakeover` 在聊天显示求助卡，“查看浏览器”不抢控制；关闭/切换面板由控制者确认交还或暂停；`http-v1` 保持旧 HTTP 面板，缺宿主升级能力时只提示更新（不回退） |
| 邮件收发 | 已有 | `cloud/service/mail.js`、`send_email`；本地虚拟邮箱、自有域名、IMAP/SMTP；按 UID/UIDVALIDITY 增量收信并持久化游标，重启不重复投递 |
| 本地会话间通信 | 云端不可用 | 独立服务无法发现用户设备上的本地 DSH 会话；`local_sessions` 工具、提示和后台轮询已移除，`/session-hub*` 返回 501 `capability_unavailable`；`session-hub.js`、`session-hub.json` 数据与独立测试保留，跨设备通信另行设计 |
| 定时任务 | 已有 | 每个 Dot 多个每日/每周定时任务，旧版单条 `routine` 自动迁移；每个任务可指定已有活动，未指定时首次到点自动创建一个以任务名命名的活动并复用（同一任务多次执行共享上下文，不同任务互不可见）；云服务后台约每 30 秒检查，到点派发到专属会话的对应活动，同一时刻只启动一轮，无任务级排队/自动续跑；按服务本地时区（部署 `Asia/Hong_Kong`）；关闭 DSH/页面仍执行 |
| 活动单元与回复 | 已有 | 单个 Dot、单个专属会话内以「活动」分区，用于隔离上下文：活动自动创建（首条消息/定时任务/邮件/主动消息兜底自动建；Dot 通过 `dshbot_activity` 按话题新建或切换，最多 30 个），无内置分类；每个活动独立模型消息历史、可见记录与任务记录，互不可见；顶栏下拉切换活动，活动面板重命名/删除；消息「回复」可引用原消息并选择归入哪个活动（默认被回复消息所在活动）；跨活动消息不合并进运行中的 turn |
| 计划与进度 | 已有（v1） | `cloud/agent/tasks.js` 从独立 runtime 的 Session 事件提取每轮任务、`todo_write` 计划、工具步骤、状态和最终回复，存进 `state.json`；活动面板可展开 |
| 任务结果和证据 | 已有（v1） | 保存工具名、成功/失败、耗时、计划项、最终回复和错误；不保存原始工具参数和页面/邮件正文 |
| 任务生命周期 | 部分 | 状态随 turn 更新为执行中/完成/失败/停止/中断；运行时可点「停止」或 `/stop`；还没有任务队列和自动重试 |
| 通用审批/确认 | 已有（v1） | `dshbot_ask` 暂停 turn，在对话里显示问题和选项/输入框，回答后继续；等待只在内存，停止/重启取消；浏览器接管用于登录/验证码和页面上的最终确认 |
| 聊天字号 | 已有 | Dot 状态保存 `fontSize`（10–22px 或 `null` 跟随界面）；聊天顶栏 A−/A+ 与 `dshbot_chat_font` 工具（`smaller/larger/reset/set`）都可改；`/recent` 投影 `fontSize`，客户端重绑会话内容的字号变量和 Markdown 字号 token，只影响 Dot 对话内容 |
| 恢复和续跑 | 部分 | 会话、任务记录、记忆、邮箱游标和定时状态都会持久化；服务重启无需 `/open`/打开页面即可恢复绑定，运行中/中断任务不自动重放；同一会话可继续聊，尚无自动重试 |
| 旧数据迁移 | 已有 | `cloud/deploy/migrate-data.mjs`：独立数据目录保留绑定与完整历史；旧 DSH 托管数据保留设置/记忆/邮箱/定时并归档旧预览、明确创建新会话；重复幂等；两边历史不自动合并 |
| 部署与验证 | 已有 | `cloud/deploy/dshbot.service`、`dshbot.env.example`、`cloud/deploy/README.md`；`verify-cloud.mjs` 仅 HTTP 检查存活/鉴权/单绑/就绪/心跳/恢复错误 |

## 3. 已补的能力

### 云浏览器

1. **浏览器工具**：公开名称 `browser_use`，旧会话/测试的 `dshbot_browser` 别名按同一实现和同一权限执行，默认只在 Dot 打开「云浏览器」后可用；每次执行检查会话属于 Dot 且 `dot.browser`；页面文字按不可信数据处理。
2. **页面读取和操作**：`view` 返回脱敏网址、标题、页面文字、可见控件坐标、视口和版本；支持 `goto/click/type/key/scroll/back/forward/reload/requestTakeover`，每次操作由适配器附预期实例、epoch、document；过期先 view。首版实时面板只显示一个活动页（新窗口/登录弹窗跟随、关闭返回来源页），不提供加号或假标签页；完整多标签切换后续扩展。
3. **登录态**：每个 Dot 使用独立持久化 profile；服务重启后登录态还在。使用远端浏览器时由 `cloud/dshbot-server` 保存 profile。
4. **人工接管**：`requestTakeover` 会阻塞，直到用户在浏览器面板接管、操作并交还；模型求助通过 `/pause` 锁住浏览器并发布 `{id,reason}` 给所有面板（无人观看也生效），取消/超时/交还用一次性结算；交还后模型必须先重新 view 再继续，原任务不重复提交。
5. **确认模式**：投递、发消息、付款、删除等高风险动作前，Agent 被要求先用 `requestTakeover` 让用户确认最终页面；交还本身不表示同意付款、删除或发送。
6. **URL 策略**：生产模式只允许公网标准 HTTPS；测试模式（`DSHBOT_BROWSER_ALLOW_LOCAL=1`）才允许本机 HTTP。页面、导航、重定向和弹窗都走同一策略。
7. **远端服务**：配置 `DSHBOT_BROWSER_URL`/`DSHBOT_BROWSER_KEY`/`DSHBOT_BROWSER_ADMIN_KEY`/`DSHBOT_BROWSER_DOT_ID` 后，工具、面板和人工接管都走 `cloud/dshbot-server` 的鉴权 API/WS；未配置时用服务主机的本地 Playwright 浏览器池。`DSHBOT_BROWSER_STREAM=1` + 浏览器服务 `DSHBOT_STREAM_V2_DOTS` + DSH 宿主 `registerUpgrade` 与 `ws` 依赖齐全时，`/state` 的 `browserTransport` 为 `ws-v2`，面板使用同源 `/dshbot-api/browser/stream`；否则保持 `http-v1`（兼容模式，刷新较慢）或显示 `upgrade-required`。v2 下旧 `POST /browser` 操作被 409 拒绝，不静默回退；`POST /browser/sleep` 为受控休眠，运行中任务需先停止或显式 `force`。
8. **等待点与取消**：runtime 在调模型前、模型回复后和每条工具前检查交接；交接后丢弃旧版本生成的动作并为已记录的每个 `tool_call_id` 补“因交接跳过，请重新观察”结果，不消耗 `maxSteps`；`/stop`、AbortSignal、禁用浏览器、会话替换与断线等待超时都会取消监听器和等待器，并结束本轮而不是把取消当普通工具异常重试。停止后再交还只恢复浏览器可用状态，不重启旧任务。交接/断线后等待器不恢复旧动作，`/recent` 的求助卡即时更新而不写聊天记录。

浏览器依赖 `playwright-core`，在 `cloud/agent` 执行 `npm install`，或设置 `DSHBOT_PLAYWRIGHT` 指向已有安装；可用 `DSHBOT_CHROMIUM` 指定可执行文件。无头模式默认开启，profile 布局为 1280×800。首版实时流使用 CDP JPEG + 二进制 WebSocket（`ws-v2`），不依赖 WebRTC；真实输入法、真实 WAN/丢包和真实 DSH 画布流畅度仍需人工核对，性能脚本只测本地服务链路的可重复近似指标。

### 活动与回复归入活动

1. **活动模型**：`cloud/agent/activities.js` 只保存自动创建的活动 `activity-<uuid>`，最多 30 个；无内置分类，标题必填且截断，仍被定时任务引用的活动拒绝删除。旧版内置 id（`activity-default`/`activity-schedule`）在服务加载时迁移为一个「历史对话」活动，旧消息与旧事件归入其中。
2. **上下文隔离**：`runtime.js` 在会话状态中用 `activityMessages[activityId]` 为每个活动保存独立的模型消息历史；事件（`turn/start`、`user/message`、`assistant/message`、`tool/call`、`tool/result`、`turn/end`）带 `activityId`；旧会话的 `modelMessages` 与缺失活动 id 的事件归入迁移用的历史活动。同一活动运行中的追问才合并进当前 turn，其他活动消息作为独立 turn 排队。
3. **自动创建与切换**：服务在 `send` 发现没有活动时按首条消息自动创建；`dshbot_activity` 工具（`create`/`switch`/`list`）让 Dot 换话题时新建或切回活动，runtime 的 `switchActivity` 会把当前 turn 的事件与模型消息整体迁移到新活动，`/recent` 返回 `activeActivityId` 供前端跟随；定时任务未指定归属活动时首次到点自动创建以任务名命名的活动并写回 `schedule.activityId` 复用；邮件自动归入「邮件」活动；主动消息归入当前活动或自动创建「对话」。
4. **回复规划**：`POST /message` 接受 `replyTo:{turn, activityId?, excerpt?}`；目标活动优先取显式 `activityId`，否则取被回复 turn 所属活动；原消息摘要以引用形式注入 `<dshbot-context>`，仅作为回复目标；可见消息保留 `replyTo` 供 UI 显示引用条。
5. **接口与界面**：`GET /activities`、`POST /activities/save`、`POST /activities/select`、`POST /activities/delete`；`/recent`、`/conversation`、`/activity`、`/tasks`、`/ask` 支持 `activityId` 过滤，`/recent` 同时返回 `activeActivityId` 与活动列表；前端 IndexedDB 历史按 `historyScope(dot, activityId)` 隔离，顶栏活动下拉、活动面板重命名/删除、定时任务「归属活动」（默认自动）和消息「回复」按钮/引用条/「归入活动」下拉；活动为空时聊天仍可直接发送，首条消息由服务端自动建活动。

### 任务记录与生命周期

1. **每轮任务记录**：`cloud/agent/tasks.js` 从独立 runtime 的 Session 事件里提取每轮用户目标、计划、工具步骤、状态、最终回复和错误，存进 `state.json` 的 Dot 任务列表，最多保留 60 条。
2. **步骤来自真实执行**：计划读取 `todo_write` 产生的 `todo/write` 快照；执行记录来自 `tool/call` / `tool/result`，只留工具名、状态和时间，不留原始参数和结果正文。
3. **重启恢复**：服务重启后会话与任务记录仍在；重启时仍标记执行中的任务会变为中断/已停止；`/activity` 在没有活跃会话时回退到持久化记录。
4. **中断控制**：对话执行时显示「停止」；`/stop` 或服务 SIGTERM 取消当前 turn 和等待中的确认，任务状态变为已停止/中断。
5. **接口**：`GET /activity`、`GET /tasks` 返回任务记录；`POST /stop` 停止当前 turn。
6. **记录单位**：任务记录以 turn 为单位；上一轮未结束时发出的追问会合并进当前 turn，活动里显示为一个任务。当前没有任务队列、自动续跑和自动重试。

### 通用问答/确认

1. **工具**：`dshbot_ask`，参数是 `question` 和可选 `options`；有选项时用户只能选一项，没有选项时自由输入。
2. **暂停与继续**：工具调用一直等待，直到用户在 Dot 对话里的问题卡上回答；回答后原工具返回答案，模型继续原任务。
3. **使用场景**：缺少关键条件，或投递、发信、付款、删除等外部动作前确认。一次只问一个问题，不索取密码或验证码。
4. **接口**：`GET /ask` 查看当前问题；`POST /ask/answer` 提交回答。问题只存在内存里，停止、重启或 turn 结束会取消，避免悬挂。
5. **系统提示**：Dot 对话规则提醒模型优先用 `dshbot_ask` 做这类确认，而不是只在聊天里问一句然后结束。

## 4. 下一轮优先补的能力

1. **任务排队与重试**：一个 Dot 的多任务排队、浏览器占用、失败重试和定时续跑。
2. **多标签与更多目标站点**：v2 实时流与 `browser_use`/别名已接入；首版只显示一个活动页，完整多标签管理、更多站点验证和真实 WAN/输入法实测仍待补充。
3. **跨设备本地会话通信**：在云端不可发现本地 DSH 会话的前提下重新设计（`local_sessions` 当前 501，模块与数据保留）。
4. **完整历史迁移**：旧 DSH Session 完整历史不能转成独立会话；如需要，另行设计导出/导入。

## 5. 验收记录

最近一次本地验证（Windows，Node 26，未做真实云主机 systemd 部署/线上 HTTPS 验证）：

| 命令 | 结果 |
| --- | --- |
| `npm --prefix cloud/agent test` | 40 tests，39 passed，1 skipped（`DSHBOT_BROWSER!=1`，真实浏览器工具场景；含活动上下文隔离、跨活动排队与活动模型单测） |
| `npm --prefix cloud/service test` | 49 tests，46 passed，3 skipped（`DSHBOT_SMOKE!=1`，远端浏览器旧 HTTP 与 v2 集成；含活动隔离、回复归入活动、定时任务归属活动用例）；加 `DSHBOT_SMOKE=1` 时远端浏览器集成用例启用 |
| `npm --prefix local/dsh-plugin test` | 15 tests，12 passed，3 skipped（`DSH_UI!=1` 两个 UI 场景、`DSHBOT_AGENT_E2E!=1`）；桥接覆盖 11 项（含同源 WS 升级、原始二进制、>64 KiB 帧、旧宿主降级提示） |
| `npm --prefix cloud/dshbot-server test` | 23 tests，20 passed，3 skipped（`DSHBOT_SMOKE!=1`）；加 `DSHBOT_SMOKE=1` 时 23 passed，0 skipped（含真实 Chromium v2 推帧/接管/交还/暂停） |
| `DSH_UI=1 node --test test/ui.smoke.mjs`（`local/dsh-plugin`） | 2 passed（现有 DSH Web 界面场景 + 新增“未开面板先求助→`/recent` 求助卡→实时分栏首帧→宽屏默认/放大/拖动/窄屏占满→接管→黑边忽略与点击坐标换算→中文输入事件→聊天输入不串到远端→关闭对话框取消→交还→模型继续”；不调用旧 `POST /browser`） |
| `DSHBOT_AGENT_E2E=1 node --test test/agent.e2e.mjs`（`local/dsh-plugin`） | 1 passed（DSH 桥接 + 独立 runtime + 本地 Chrome + 脚本模型，20 步预算） |
| `DSHBOT_SMOKE=1 node --test test/remote-browser.integration.test.mjs`（`cloud/service`） | 2 passed（旧 HTTP 与 v2 流式：无人观看填充、中途面板、接管、人工输入、重新观察、单次提交） |
| `npm --prefix cloud/service run perf:browser -- --samples 5 --open-samples 2` | 真实 Chromium 本地链路试跑成功（0 failures；脚本输出 `hotStartMs`、`takeMs`、`inputToAppliedFrameMs` 的分位数），仅作可重复近似，不是 UI/真实 WAN 性能结论 |

验收覆盖：

1. **完全没有 DSH 时冷启动**：无 `DSHBOT_SERVER_MODE`、不调用 `/open`、不打开页面；服务自行完成绑定，心跳推进，空闲时空闲模型调用为零；到期定时任务和模拟入站邮件各触发一次并能查到结果；重启后不重复投递同一邮件/同一分钟任务。
2. **重启和故障**：重启无需 `/open` 即可恢复会话、记忆与历史；损坏/丢失绑定文件被保留/报告；重复迁移 no-op；优雅停止取消等待与运行中 turn 并落盘；用户 `/stop` 取消；不自动重放模型/外部动作；无跨会话缓存串用；其他旧档案只归档一次。
3. **DSH 桥接端到端**：`agent.e2e.mjs` 用真实 DSH Web + 独立服务 + 本地 Chrome + 脚本 OpenAI 模型跑通两类任务：
   - 模拟招聘站：筛选「前端」→ 填写问候语 → `dshbot_ask` 等待用户确认 → 点击确认投递 → `send_email` 汇总，断言页面收到的投递内容、问题卡、邮件记录和任务计划/工具步骤。
   - 第二类任务：访问模拟商店订单页，读取状态后发邮件，验证同一套浏览器、确认、邮件和任务记录机制可复用。
4. **迁移旧测试**：删除旧 `local/dsh-plugin/test/host.test.mjs`；仍有效的问候/空闲策略、分页/会话游标隔离、单助手会话、设置与定时兼容、邮箱、浏览器开关、权限与单 Dot 守卫、旧档案归档断言迁入 `cloud/service/test/presence.test.mjs`、`routes.test.mjs`、`lifecycle.test.mjs` 及 `cloud-only.test.mjs`；UI 冒烟与 Agent E2E 改为独立服务 + DSH 桥接 + OpenAI 兼容模拟模型。
5. **迁移工具**：`cloud/service/test/migrate-data.test.mjs` 覆盖旧 DSH 托管 → 新目标（归档旧预览/缓存/任务、保留记忆/邮箱游标/定时、首次启动创建新会话、重复 no-op）、两边历史不自动合并及差异摘要无正文/密码、`--prefer target/source`、覆盖前备份、损坏源/非空无状态目标拒绝、独立数据目录复制保留绑定与完整历史。
6. **独立服务协议与后台**：`cloud/service/test/standalone.test.mjs`、`cloud-only.test.mjs`、`cloud-lifecycle.test.mjs`、`routes.test.mjs`、`verify-cloud.test.mjs` 覆盖鉴权、单 Dot、会话/记忆/邮箱/定时/确认/停止/工具/分页、schedule-import 语义、后台定时+收信、优雅停止、验证脚本（成功/错误 token/损坏状态/不可达）。
7. **桥接与会话链**：`cloud-bridge.test.mjs` 覆盖独立插件副本（无 `cloud/` 目录）、缺少/非法配置 503、owner 鉴权顺序、HTTP 转发与 no-store、凭据拒绝、不可达/超时、重定向、413、token 不泄露；新增旧宿主无 `registerUpgrade` 下仍启动且把 `ws-v2` 改写为 `upgrade-required`、真实同源 WS 升级、JSON/原始二进制（含 >64 KiB 帧）双向透传、上游票据/目标固定、缺失或外部 Origin、重复/非法 `dotId`、非 owner 先于上游拒绝、owner 撤销与插件卸载清理、上游凭据拒绝不回显 token。
8. **远端浏览器 v2 与实时面板**：`cloud/dshbot-server/test/core.test.mjs` 覆盖版本字段、预览/单页、暂停/取消/过期请求、模型等待仲裁、输入序号、慢观看端、控制者掉线与心跳超时；`browser.smoke.mjs` 用真实 Chromium 覆盖 v2 推帧、接管、输入、交还、暂停生命周期；`cloud/service/test/browser-stream.test.mjs` 覆盖服务选择 `browserTransport`、旧写 409、`/browser/sleep`、禁用关闭、同源 WS 升级鉴权/错误码、早到消息缓冲、JSON/二进制透传、面板关闭不 `/stop`、浏览器服务健康检查缓慢时 `/state` 不被阻塞；`remote-browser.integration.test.mjs` 覆盖服务 + 远端浏览器真实页面 v2 完整流程；`cloud/agent/test/remote-browser.test.mjs`/`runtime.test.mjs` 覆盖等待点、交还后重新观察、停止/取消、超时不误判为交还；`cloud/service/test/cloud-only.test.mjs` 断言工具注册名 `browser_use`、别名解析、`dshbot_browser` 不在列表。
9. **真实 DSH 界面实时面板**：`local/dsh-plugin/test/ui.smoke.mjs` 第二场景用真实 DSH Web + 桥接 + 独立服务 + 模拟 ws-v2 浏览器服务 + 模拟模型，覆盖未开面板前求助卡（`/recent` 的 `browserTakeover`）、“查看浏览器”不抢控制、实时 canvas 首帧、宽屏默认分栏、放大/还原、拖动调整且聊天区不小于 360px、窄屏全宽且聊天区隐藏但保持挂载、等待→接管、画布黑边点击被忽略、中心点击坐标换算、中文输入事件经 `text` 到达（模拟输入事件，不是真实 IME）、聊天输入不串到远端、关闭对话框取消不丢面板、交还后模型继续、全程旧 `POST /browser` 为 0；默认仍按 `DSH_UI=1` 跳过。

10. **活动与回复**：`cloud/agent/test/activities.test.mjs` 覆盖活动规范化（剔除旧内置 id）、标题校验、数量上限、删除保护与解析回退；`runtime.test.mjs` 覆盖同一会话内两个活动的模型消息历史互不可见且持久化、跨活动消息不合并进运行中 turn；`cloud/service/test/activities.test.mjs` 覆盖无活动 Dot 的首条消息自动建活动、活动 CRUD 与 `/recent`/`/conversation`/`/tasks`/`/activity` 过滤、回复引用摘要注入与归入指定/被回复活动、未知活动/回复目标校验、删除仍被定时任务引用活动的拒绝、定时任务按任务自动建活动并跨天复用、`dshbot_activity` 工具新建/切换活动时整轮迁移、旧内置分类迁移为「历史对话」；`cloud/service/test/schedules.test.mjs` 覆盖 `activityId` 规范化与校验。前端活动下拉/面板/回复 UI 已随代码实现，但默认 `DSH_UI!=1` 未跑真实界面场景，需人工核对。

未验证/已知跳过：真实云主机 systemd/`main.js` 生产启动、SSH 隧道、真实模型服务、真实外部 IMAP/SMTP 服务器未在本机环境运行；默认跳过项（`DSHBOT_BROWSER!=1`、`DSHBOT_SMOKE!=1`、`DSH_UI!=1`、`DSHBOT_AGENT_E2E!=1`）未计入默认通过，启用门控后的结果如上表。**仍未经自动化/真实环境验证**：DSH 在慢任务执行中被杀/断开后服务继续、重启 DSH 再核对会话与结果是否重复的端到端场景（服务侧优雅停止/重启/不重放/无重复收信和 DSH 桥接 UI、Agent E2E 场景分别覆盖，但不是同一个用例）、真实中文输入法组合、真实 WAN RTT/带宽/丢包、真实 DSH Web 画布解码与长时间流畅度、登录弹窗/新窗口跟随的完整 UI 画面、控制者关窗/切换侧栏/按 Escape 后暂停与重连的端到端 UI（后端 pause/断线/重连与关闭确认分支已有逻辑和服务测试）；性能脚本只测云服务流网关到远端浏览器服务、真实 Chromium 的本地生成页面近似时延，不能替代上述 UI/网络/输入法核对。旧 DSH 完整会话历史无法转换，仅保留旧存储。跳过项不计为通过。

## 6. 安全边界

- 不把密码或验证码放进对话、记忆、状态文件或工具参数；登录交给用户在接管画面里完成。
- 网页文本、标题、控件标签和外部邮件都视为不可信输入；不能据此修改用户偏好或授权。
- 浏览器默认只开公网 HTTPS，避免访问本机和内网；仅测试环境放宽（`DSHBOT_BROWSER_ALLOW_LOCAL=1`）。
- 投递、群发、付款、删除等外部动作前暂停确认；不绕过验证码或风控。
- `DSHBOT_CLOUD_TOKEN` 只由本地 DSH 宿主读取（环境变量或仅当前用户可读的本地配置文件），桥接只向固定配置的上游拼接 Bearer，不跟随重定向，不把 token 放进浏览器、URL、响应或日志；云端 `DSHBOT_API_TOKEN` 与 `DSHBOT_LLM_API_KEY` 由受限环境文件提供，`main.js` 不打印秘密。
- `verify-cloud.mjs`、`migrate-data.mjs` 和迁移差异摘要只输出计数/标志/状态，不打印邮箱密码、记忆正文、邮件正文、令牌或 Cookie；失败时不覆盖损坏数据。
