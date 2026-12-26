# DshbOT

DshbOT 是一个面向 **DeepSeek Harness (DSH)** 的常驻 AI 助手插件产品：**本地 DSH 插件**提供界面与安全 HTTP/WS 桥接；**独立 Dot 云端服务**运行在你的服务器或任意 Docker 主机上，持久保存会话、长期记忆、邮箱、定时任务与可选云浏览器。

## 3 步快速开始

### 1. 部署云端 Dot 服务（Docker Compose 一键）

```sh
git clone https://github.com/Cthus/DshbOT.git && cd DshbOT
./scripts/setup-cloud.sh                  # 自动生成随机 Token，写入 .env（0600），启动并等待健康检查
# 如需同时启动远端云浏览器：
./scripts/setup-cloud.sh --with-browser
```

### 2. 安装本地 DSH 插件

- 从 [GitHub Releases](https://github.com/Cthus/DshbOT/releases) 下载 `dshbot-*.tgz`（或直接使用仓库中的 `local/dsh-plugin`）并加载到 DSH。
- 仓库打 `v*` tag 时会自动跑测试并打包发布。

### 3. 连接云端服务（任选一种）

- **最简单（面板内引导）**：打开 DSH 中的 DshbOT 面板，直接填写云端服务地址（或本地 SSH 隧道地址）和 `.env` 中的 `DSHBOT_API_TOKEN`，点击「测试并保存」。
- **脚本配置（无须手改 JSON）**：
  - Windows：`.\local\access\Setup-Bridge.ps1 -Url http://127.0.0.1:13080`
  - macOS / Linux：`./local/access/setup-bridge.sh --url http://127.0.0.1:13080`
- 如云端只监听回环地址，先用 `local/access/Connect-DshbOT.ps1 -Server <你的SSH别名>` 建立私有隧道。

---

DshbOT 由两部分组成：**本地 DSH 里的 DshbOT 插件**只提供界面和 HTTP 桥接；**独立的 Dot 服务**运行在云主机（或任意独立 Node 进程）上，保存唯一 Dot 的状态、会话、记忆、邮箱与定时任务，并自己驱动模型和工具循环。云主机不安装、不启动 DSH。

```
packages/
  protocol/       v4 协议、数据结构、校验与错误模型
  agent/          Dot agent：对话策略、记忆、任务记录、OpenAI 兼容模型/工具循环
  server/         Dot 服务：HTTP/SSE 服务、SQLite 存储、邮箱、定时调度、浏览器接管
  plugin/         DSH 插件：host 桥接与 client UI（dist/client.js 为构建产物）
  deploy/         v4 部署配置与 systemd 单元
scripts/
  access/         本机 SSH 私有隧道与桥接配置脚本
  build-plugin.mjs
  migrate-v3-to-v4.mjs
docs/             架构与能力边界
legacy/
  v2/             v2 历史归档
  v3/             v3.5 历史归档（原 cloud/ 与 local/dsh-plugin/）
```

模块边界与通信关系见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。部署步骤见 [cloud/deploy/README.md](cloud/deploy/README.md)。

## 架构与配置

数据流：DSH 本地 Web 页面（owner 已登录）→ 本地 DSH 插件 `/dshbot-api` 桥接（owner 鉴权、固定上游、绝不转发重定向）→ 独立 Dot 服务（Bearer 鉴权）→ 模型/工具/邮箱/状态目录。浏览器连接只访问本地 DSH 页面，令牌只由 DSH 宿主读取（环境变量或仅当前用户可读的本地配置文件），不进入浏览器、URL、响应或日志。

### DSH 插件（本地）

| 变量 | 说明 |
| --- | --- |
| `DSHBOT_CLOUD_URL` | 独立服务地址，例如 `http://127.0.0.1:13080` 或 SSH 隧道 origin；必须是无用户名/查询/片段的 `http://`/`https://` 地址。缺失或非法时插件仍加载，已授权请求返回 503 `cloud_not_configured` 并指出变量名。 |
| `DSHBOT_CLOUD_TOKEN` | 必须与云端 `DSHBOT_API_TOKEN` 一致；为空时同样返回 503 配置错误。 |
| `DSHBOT_CLOUD_TIMEOUT_MS` | 可选，桥接请求超时，默认 180000ms；超时返回 504 `cloud_timeout`，不自动重试写请求。 |
| `DSHBOT_TRUSTED_ORIGINS` | 可选，逗号分隔的额外可信外部源（部署在反向代理或嵌入页时使用）；同源请求默认只接受与 `Host` 一致的 `Origin`。 |
| `DSHBOT_CLOUD_CONFIG` | 可选，本地桥接 JSON 配置文件路径；默认 `<DSH_HOME>/dshbot/bridge.json`（`DSH_HOME` 默认 `~/.dsh`）。文件含 `url`/`token`，桥接请求时读取，环境变量优先。 |

不想改动 DSH 进程环境时，可把 `url` 与 `token` 写入上述本地 JSON 文件；桥接在每个请求前读取它，修改后在面板点「重试」即可生效。该文件保存桥接令牌，应限制为当前用户可读。

桥接行为：未登录/非 owner 请求先被 DSH 拒绝（401/403），再检查配置；上游 401/403 映射为 502 `cloud_credentials_rejected` 并提示检查 `DSHBOT_CLOUD_TOKEN`（这不是 DSH 登录失效）；无法连接返回 502 `cloud_unreachable`，重定向拒绝并返回 502 `cloud_redirect_refused`，响应带 `cache-control: no-store`。配置后不需要 DSH 宿主运行 Dot 状态、定时器或 Agent。

浏览器实时面板额外使用同源 WebSocket 升级 `/dshbot-api/browser/stream?dotId=<本地 Dot ID>`：桥只接受 owner、未撤销会话、可信 `Origin` 和唯一合法 `dotId`，上游地址固定由 `DSHBOT_CLOUD_URL` 派生并携带 `Authorization: Bearer <DSHBOT_CLOUD_TOKEN>`，JSON 与二进制帧原样转发，不做 Base64。宿主需要提供 `webServer.registerUpgrade` 并安装插件声明的 `ws` 依赖；缺少升级能力的旧宿主仍能启动，云端若通告 `ws-v2`，桥会把面板能力标为 `upgrade-required` 并提示更新宿主，**不会回退到旧版 HTTP 浏览器写入**。任一方向断开、owner 撤销或插件卸载都会双向清理。

```sh
DSHBOT_CLOUD_URL=http://127.0.0.1:13080 DSHBOT_CLOUD_TOKEN=...   # 重启 DSH
```

### 独立 Dot 服务（云端进程）

| 变量 | 说明 |
| --- | --- |
| `DSHBOT_API_TOKEN` | 访问 `/dshbot-api` 的固定 bearer token。生产启动必填；`main.js` 缺少时以退出码 2 拒绝启动，不随机生成、不打印。测试用 `standalone.js` 可显式传 token 或随机生成仅供测试的非生产 token。 |
| `DSHBOT_DATA_DIR` | 状态和会话目录，必须显式提供且为绝对路径（部署示例 `/var/lib/dshbot`）；`main.js` 启动时校验绝对路径，所有 `state.json`、`sessions/`、`browsers/`、`schedule-import.json` 等都位于此目录，服务用户需要可写。 |
| `DSHBOT_LLM_API_KEY` | 模型服务密钥；也回退读取 `DEEPSEEK_API_KEY`。生产必填。 |
| `DSHBOT_LLM_BASE_URL` / `DSHBOT_LLM_MODEL` | OpenAI 兼容 chat completions 地址与模型名（默认 DeepSeek）。 |
| `DSHBOT_BIND` / `DSHBOT_PORT` | 默认 `127.0.0.1` / `13080`。 |
| `TZ` | 服务本地时区，部署默认 `Asia/Hong_Kong`；影响定时任务、邮件时间和主动消息时间。 |
| `DSHBOT_BROWSER_URL`、`DSHBOT_BROWSER_KEY`、`DSHBOT_BROWSER_ADMIN_KEY`、`DSHBOT_BROWSER_DOT_ID` | 可选远端浏览器配置，使用 `cloud/dshbot-server`；不配置时用服务主机的本地 Playwright 浏览器池（测试或本机开发用 `DSHBOT_BROWSER_ALLOW_LOCAL=1` 允许回环目标）。 |
| `DSHBOT_BROWSER_STREAM` | 可选灰度开关，`1` 时才启用实时浏览器流。只有远端池、流路由、宿主升级能力和浏览器服务 `/healthz` 通告 `ws-v2` 都满足时，Dot 投影的 `browserTransport` 才为 `ws-v2`；否则保持 `http-v1`（本地池）或 `off`（未启用浏览器）。浏览器服务需同时把该远端 Dot 加入它的 `DSHBOT_STREAM_V2_DOTS`；两边不一致时旧 `/browser` 写入会被拒绝并提示升级，不会静默回退。 |
| `DSHBOT_BROWSER_TAKEOVER_TIMEOUT_MS` | 可选，模型接管等待上限，默认 10 分钟；超时取消等待并提示，不视为用户交还。 |
| `DSHBOT_LLM_MAX_STEPS` | 可选，单轮模型/工具循环的最大步数（默认 12）。 |

`main.js` 生产入口不打印秘密，收到 SIGINT/SIGTERM 时停止接收新请求、取消等待中的确认和运行中的 turn、落盘后退出；第二次信号或 15 秒保护会强制退出。服务只监听回环地址 `127.0.0.1:13080`，通过 SSH 私有隧道或受保护的反向代理访问；不要直接暴露到公网。

### Docker Compose 一键自托管

适合快速在任意装有 Docker 的主机上启动独立 Dot 服务（默认只绑定 `127.0.0.1:13080`）：

```sh
cp .env.example .env
# 编辑 .env：填写固定的 DSHBOT_API_TOKEN 与 DSHBOT_LLM_API_KEY
docker compose up -d --build

# 可选：同时启动远端浏览器服务（cloud/dshbot-server）
docker compose --profile browser up -d --build
```

验证存活与鉴权：

```sh
curl -fsS http://127.0.0.1:13080/dshbot-health
```

### 部署、验证与运维

完整步骤见 [cloud/deploy/README.md](cloud/deploy/README.md)。要点：

```sh
# 安装 systemd 单元（完整 unit，不再使用旧的 resident.conf 覆盖）
sudo install -m 644 cloud/deploy/dshbot.service /etc/systemd/system/dshbot.service
sudo install -m 640 -o root -g dshbot cloud/deploy/dshbot.env.example /etc/dshbot/dshbot.env
# 编辑 /etc/dshbot/dshbot.env：固定 DSHBOT_API_TOKEN、DSHBOT_LLM_API_KEY、DSHBOT_DATA_DIR 等
sudo systemctl daemon-reload && sudo systemctl enable --now dshbot

# 以服务用户读取受限环境文件后验证（不把 token 放进命令行/日志）
sudo -u dshbot sh -c 'set -a; . /etc/dshbot/dshbot.env; set +a; node /opt/dshbot/cloud/deploy/verify-cloud.mjs --origin http://127.0.0.1:13080'
```

`verify-cloud.mjs` 不读取 DSH 登录、Cookie 或 `web.log`，只通过 HTTP 检查：匿名 `GET /dshbot-health` 存活；匿名/错误 token 访问业务 API 被拒绝；Bearer 授权成功；唯一 Dot 绑定有效 `dshbot-<UUID>` 会话；会话 `ready`、`attached` 且 `recoveryError` 为空；`lastCheckAt` 心跳在限定时间内持续推进且绑定不变。全部通过退出码 0；失败非零并给出原因。测试可用 `DSHBOT_VERIFY_TOKEN`/`DSHBOT_VERIFY_ORIGIN` 或 `--env-file`，令牌不会打印。

`/dshbot-health` 可匿名做存活检查（返回 `{plugin:'dshbot',version,ready}`）；其余 `/dshbot-api/*` 需要 `Authorization: Bearer <token>`。`/state` 在未就绪时也返回 200 和诊断字段（`ready:false`、`recoveryError`、`migrationNotice`），方便面板和 `verify-cloud.mjs` 说明原因；其他业务接口在未就绪时返回 503 `service_unavailable`。

## 数据、恢复与迁移

- 状态保存在 `<DSHBOT_DATA_DIR>/state.json`（POSIX `0600`），会话按 `<dataDir>/sessions/<sessionId>.json` 保存，浏览器资料在 `<dataDir>/browsers/`。服务启动时立即加载状态、校验绑定并创建/恢复专属会话，**不需要先打开面板或调用 `/open`**；重启后自动恢复多轮上下文。后台每约 30 秒维护会话、巡检任务与收信；前端断开、关闭隧道或重载 DSH 插件都不停止云服务。
- 损坏或无法读取的 `state.json` 会被保留并报告 `recoveryError`，不会用默认 Dot 覆盖；已绑定会话文件丢失时会阻止派发并提示恢复路径，恢复文件后自动继续；未绑定的旧档案不会被悄悄改绑，只有全新安装或迁移工具明确写入 `allowNewSession: true` 后才创建新会话。
- 服务停止时等待运行中的 turn 有界结束并落盘；被停止或进程中断的任务显示为已停止/中断，重启后不会自动重放发信、提交等外部动作。运行中任务在旧状态里恢复为 `interrupted`。
- 旧 DSH 托管数据用离线脚本迁移：

```sh
# 停止旧 DSH 调度/收信/旧服务后执行；只读源目录，目标覆盖前备份
node cloud/deploy/migrate-data.mjs --source "$DSH_HOME/storages/dshbot" --target "$DSHBOT_DATA_DIR" --check
node cloud/deploy/migrate-data.mjs --source "$DSH_HOME/storages/dshbot" --target "$DSHBOT_DATA_DIR"
# 两边都有历史且不是重复迁移时不自动合并；先看摘要再明确选择
node cloud/deploy/migrate-data.mjs --source ... --target ... --prefer source   # 以源为准，先备份目标
node cloud/deploy/migrate-data.mjs --source ... --target ... --prefer target   # 保留目标，不改动
```

迁移规则：

- 旧 DSH 托管（`$DSH_HOME/storages/dshbot`）中的设置、长期记忆、邮箱（含 UID 去重游标）、定时任务与上次触发标记都会保留；**DSH Session 的完整历史不会转换成独立 runtime 会话**。旧绑定、预览、缓存、任务记录和提示会归档到 `state.json` 的 `detachedConversations`（标 `legacyPreview`、`reason:'dsh-hosted-migration'`），明确标记上下文断点，并由服务首次启动创建新会话。完整 DSH 历史仍留在旧 DSH 存储中。
- 若源目录本身是独立数据目录（有对应 `sessions/<sessionId>.json`），迁移复制原绑定、会话与完整历史，重启后同一会话继续，不改绑。
- 同一源重复运行是幂等 no-op（目标记录源内容摘要 `migration.sourceDigest`）；两边都有数据且无明确选择时退出码 1，只输出计数和标志差异，不含记忆正文、邮件正文、密码或令牌。
- 旧 `schedule-import.json`：带 `dshScheduleId` 的条目依赖旧 DSH 宿主暂停任务，独立服务**不会自动等待或暂停**；文件保持原样，`/state` 的 `migrationNotice` 和日志会提示。请先在旧环境暂停/删除对应 DSH 自动化任务，再从条目中移除 `dshScheduleId` 后重启服务导入，或直接把任务填写到 Dot 设置。纯任务列表（无 `dshScheduleId`）仍会一次性导入、删除文件并清除提示；旧单条 `routine` 迁移继续有效。
- 本地会话通信 `local_sessions` 在云端不可发现用户设备上的 DSH 会话：工具、提示和后台轮询已移除，`/session-hub*` 返回 501 `capability_unavailable`；`session-hub.js`、`session-hub.json` 数据和独立测试保留，跨设备通信另行设计。迁移工具会保留旧文件。
- 同一数据目录同一时间只允许一个服务写入；启动新服务前先停止旧 DSH 调度/收信。回滚或切换前备份目标目录（至少 `state.json`、`sessions/`、`browsers/`）。

## 对话、长期记忆与界面

聊天由独立服务内联注入对话上下文：`cloud/agent/dialogue.js` 根据本轮中文表达和来源选择提示（闲聊、倾诉、追问、问答、办事、主动问候/闲聊、来信、定时任务等），`cloud/agent/memory.js` 执行明确的记忆指令；不再使用 DSH 的 `agent/pre-step` 或 `systemPrompt.context`。提示只影响模型上下文，不额外调用模型，也不改写流式回复。

Dot 是服务端助手：用户只看到回复正文，present 文件卡片、本地文件路径提示和服务器工作区都不在聊天面板显示，结果要直接写进回复。

| 在聊天里说 | 长期记忆的变化 |
| --- | --- |
| 记住我不吃辣 | 新增一条偏好 |
| 记住背景：我在广州工作 | 新增一条背景 |
| 记个待办 取快递 | 记录待办，不执行或安排提醒 |
| 记住 #饮食 不吃辣 | 新增偏好并打上标签 |
| 查看我的记忆 / 记得我什么 | 列出全部记忆 |
| 查记忆 广州 | 只列出匹配的条目 |
| 忘掉我不吃辣 | 按完整内容移除唯一匹配项 |
| 完成待办 取快递 | 从待办中移除该条 |
| 把在深圳上班改成在广州上班 | 更正唯一匹配的条目 |

聊天输入框支持图片：点击输入框左侧的图片图标、直接粘贴截图或把图片拖进输入框，最多 4 张（每张压缩到约 700KB）。图片会随消息进入对话历史，并以 OpenAI 多模态 `image_url` 内容发给模型；模型本身需要支持图片输入（通过 `DSHBOT_LLM_BASE_URL` / `DSHBOT_LLM_MODEL` 配置支持视觉的模型）。

每次用单独一条消息记一件事。普通聊天、邮件、定时任务和主动消息不会自动写入长期记忆。同一个 Dot 最多 200 条，每条最多 200 字；重复内容不会新增。删除和更正要求唯一匹配，只写一两个字会被要求说得更具体。每轮只把相关记忆放进模型上下文：偏好、待办和置顶条目始终带上，背景和记录按当轮关键词匹配，匹配不到时补少量最近条目，总量有上限。

记忆与设置保存在**云服务的**状态目录，随聊天上下文发给模型。移除记忆不会清除会话历史或此前发送的上下文；请勿将密码、令牌等敏感内容写入记忆，过滤器不保证识别所有敏感信息。

点击聊天顶部头像或右上角设置打开 Dot 设置：编辑名字和预设头像，调整上线问候、空闲闲聊、定时任务和独立邮箱，展开「长期记忆」查看、添加、置顶、修改和删除条目，展开「运行状态」查看云端连接、会话状态、最近检查与恢复信息，需要时重新连接会话。「设置 → Dot 管理」保留云端连接、会话状态、服务启动、最近检查、定时时区和版本；旧的运行模式/服务器常驻开关已移除。`recoveryError` 和 `migrationNotice` 会显示在界面上。聊天顶栏的 A−/A+ 可直接调整 Dot 聊天字号（10–22px，默认跟随 DSH 界面字号，只影响 Dot 对话内容）；在聊天里让 Dot「字小一点」时，它也会调用 `dshbot_chat_font` 调整这个字号。

## 活动与回复

活动是上下文的管理单元：同一 Dot 的同一个专属会话按活动分区，每个活动有独立的模型消息历史、聊天记录和任务记录，互不可见；切换活动不会新开会话，也不会丢失其他活动的上下文。活动自动创建，没有内置分类：第一条消息、定时任务、邮件、主动消息会各自自动建立活动；对话中 Dot 判断换到明显不同的话题或新任务时，会调用 `dshbot_activity` 新建或切换活动（当前活动的上下文里会注入活动列表和当前活动名）。聊天顶栏的下拉框用于切换活动；右上角活动入口按日期展示当前活动最近 60 轮会话，支持筛选、展开摘要、重命名和删除（最多 30 个）。旧版内置的「日常」「每日计划」会迁移为一个「历史对话」活动。

在聊天里把鼠标移到某条消息上点「回复」，输入框上方会出现引用条，并可选择「归入活动」：默认进入被回复消息所在活动，也可以显式指定另一个活动，把这条消息连同引用摘要写入该活动的上下文（被回复消息所在活动不会出现这条回复）。回复引用只作为回复目标，不当作新指令。

上线问候和空闲闲聊默认开启。打开着的 DSH 页面在前台时每 30 秒通过桥接报告在线状态（`/presence`），离开满 15 分钟后返回视为重新上线，问候至少间隔 30 分钟；空闲约 45 分钟后 Dot 会在 09:00 至 23:00 之间主动开启话题，每天最多两次。问候和闲聊由独立服务调用模型生成，作为 Dot 的一条回复直接进入会话。它们由页面在线状态触发；关掉页面不会触发问候/闲聊，但服务端的定时任务和收信检查继续运行。生成内容尽量简短、口语化。

## 定时任务

「Dot 设置 → 定时任务」里可以给同一个 Dot 添加多个定时任务。每个任务有名称（可选）、任务内容、执行时间（`HH:MM`）、星期（一至日；全部星期即每天）和归属活动（默认「自动（按任务创建活动）」，也可指定已有活动）。任务按运行服务的机器本地时区（部署默认 `Asia/Hong_Kong`）执行；旧版单条 `routine` 会自动迁移成第一条定时任务，接口仍保留 `routine` 字段兼容旧客户端。

服务每约 30 秒检查一次（测试或嵌入调用可用 `routineTickMs` 调整）。任务到点后，Dot 在自己的聊天里显示「定时任务」、任务名称和内容，执行结果紧跟在下方。聊天面板关闭、DSH 退出或无人看页面时也会执行；再次打开后可追问。所有定时任务共用这个 Dot 的专属会话，不创建任务会话；未指定归属活动的任务首次到点时会自动创建一个以任务名命名的活动，之后多次执行复用这个活动并共享上下文（例如第二天的早报能看到前一天的早报），不同任务各自独立；指定到已有活动时则在该活动上下文中执行、与其他活动互不可见。删除仍被定时任务引用的活动会被拒绝，需先把任务改到其他活动或设为自动。活动面板可按「定时任务」筛选。

每次检查最多启动一个任务；Dot 忙碌时跳过本次检查，错过触发分钟后不补跑。执行中可在聊天里追问或停止。旧 `schedule-import.json` 迁移见上一节。

## 独立邮箱

Dot 可以拥有自己的邮箱地址，在「Dot 设置 → 独立邮箱」里启用，信封按钮打开收发件面板。

- **接入现有邮箱**：填写邮箱地址、IMAP 和 SMTP 服务器、账号、授权码。QQ、163、Gmail 等使用「客户端授权码」而不是登录密码；常用组合是 IMAP `993`（SSL）、SMTP `465`（SSL）。
- **自有域名邮箱**：填写地址前缀和域名，实际地址是 `前缀@域名`。收信读取配置的 catch-all 邮箱，只把收件人为该地址的邮件投进对话；发信仍走配置的 SMTP。
- **本地虚拟邮箱**：地址形如 `dot@dshbot.local`，不联网。面板里的「模拟来信」可以把一封测试邮件投进对话，发信只写入本地记录，适合先验证业务。
- 收信每约 30 秒检查一次，只在会话空闲时拉取；首次接入导入最近 5 封，之后按 UID 增量读取，重启后从持久化的 `lastUid`/`uidValidity` 继续，不重复投递。邮件以「收到邮件」开头进入 Dot 对话，正文包含发件人、主题和 Message-ID，附件只列出文件名。
- Dot 需要回信时调用 `send_email` 工具，自动带上最近一封来信的 Message-ID；面板里也可以手写发送。自动通知、`Auto-Submitted` 邮件不会投递。
- 邮箱密码保存在 `<DSHBOT_DATA_DIR>/state.json`（POSIX `0600`），接口只返回「是否已保存」，不回传密码。不要转发这个文件。

## 云浏览器（浏览器工具）

在「Dot 设置」里开启「云浏览器」后，Dot 的对话会话会得到 `browser_use` 工具（旧会话和测试仍可用别名 `dshbot_browser`，映射到同一个实现和权限检查），对话页右上角也会出现云浏览器入口。它和用户共用一份持久化 Chromium 登录状态，支持 `view/goto/click/type/key/scroll/back/forward/reload/requestTakeover`（本地池额外保留 `newTab/tab`）。模型按“观察 → 一步操作 → 核验”工作；登录、验证码、投递或批量发送等需要判断或不可逆的操作前，Dot 会调用 `requestTakeover` 暂停，用户在浏览器面板里接管、操作、交还后才继续。用户接管期间若连续 5 分钟没有鼠标/键盘/导航等实际操作（仅观看画面或心跳不算），浏览器会自动交还给 Dot 并继续原任务（远端浏览器服务可用 `DSHBOT_HUMAN_IDLE_MS` 调整，默认 `300000` 毫秒）。浏览器默认只允许公网标准 HTTPS，测试环境才允许本机 HTTP（`DSHBOT_BROWSER_ALLOW_LOCAL=1`）。

浏览器依赖 `playwright-core`。本地使用前在 `cloud/agent` 执行 `npm install`（或设置 `DSHBOT_PLAYWRIGHT`），用 `DSHBOT_CHROMIUM` 指定 Chromium/Chrome 可执行文件。默认用服务主机的本地浏览器池；云服务设置 `DSHBOT_BROWSER_URL` 后，工具、浏览器面板和人工接管都通过 `cloud/dshbot-server` 的鉴权 API/WS 工作，远端服务按 [cloud/dshbot-server/README.md](cloud/dshbot-server/README.md) 部署并配置设备密钥。

**实时面板（ws-v2）**：云服务设 `DSHBOT_BROWSER_STREAM=1`，浏览器服务设 `DSHBOT_STREAM_V2_DOTS` 包含该远端 Dot（专用实例可 `*`），并确保远端池、服务流路由、DSH 宿主 `registerUpgrade` 和插件 `ws` 依赖都可用；`/state` 的 Dot 投影会带 `browserTransport: ws-v2 | http-v1 | off`。此时右侧浏览器分栏由本地 canvas 接收同一页面的实时画面并可输入；模型在无人观看时也能操作，用户随时接管；收起面板只断开观看，不停止任务。旧版 `POST /browser` 操作在 `ws-v2` 下返回 409 `upgrade-required`，不会回退到 HTTP 写。宿主缺少升级能力时桥显示“需要更新宿主”（`upgrade-required`），同样不回退；老部署未开启流开关时保持 `http-v1` 兼容模式（画面刷新较慢，界面会提示）。未开面板前的求助带 `browserTakeover:{id,reason}` 出现在聊天中，点“查看浏览器”只打开面板，不抢控制权。

每轮任务的计划（`todo_write`）、工具执行记录、状态、最终回复和错误保存在 Dot 状态和会话记录里，活动面板可展开查看；服务重启后仍能看到，执行中的任务会标记为中断。对话运行时输入框旁有「停止」，也可以调用 `/stop`。需要用户确认或补充关键条件时，Dot 会调用 `dshbot_ask`，对话里出现问题卡；等待中的问题只存在内存里，停止或重启会取消。当前任务记录以「一轮对话」为单位，还没有多任务排队和自动重试。

通用任务的步骤与底层能力拆分见 [docs/AGENT_CAPABILITIES.md](docs/AGENT_CAPABILITIES.md)。

## 本机访问隧道

在 Windows 上双击 [Open-DshbOT.cmd](local/access/Open-DshbOT.cmd) 或运行 [Connect-DshbOT.ps1](local/access/Connect-DshbOT.ps1) 建立到云主机的私有 SSH 隧道。脚本只把本地端口转发到云端 Dot API（默认 `127.0.0.1:13080`）；**DSH 在本机运行**，脚本不再从服务器抓取 DSH 登录链接，也不会启动/登录 DSH。关闭窗口或 Ctrl+C 只断开隧道，云端任务、定时和收信继续运行。

- 隧道本地端口不能与本机 DSH Web 端口（或其它程序）冲突。端口被占用时脚本会报错；用 `-LocalPort <端口>` 另选端口，并把 DSH 的 `DSHBOT_CLOUD_URL` 改为 `http://127.0.0.1:<端口>`。`-RemotePort` 默认 13080，`-DshUrl` 可选用于打开本机 DSH Web 的地址（未传时手动打开本机 DSH 的 Dot 页面）。
- `-Check` 只建立隧道并检查 `/dshbot-health` 后返回，不打开页面。
- 本机 DSH 环境设置 `DSHBOT_CLOUD_URL=http://127.0.0.1:<端口>` 和 `DSHBOT_CLOUD_TOKEN`（等于云端 `DSHBOT_API_TOKEN`）后重启 DSH；在本机登录 DSH 并打开 Dot 页面。

## 测试

所有测试在仓库根目录或对应包目录运行；组合脚本以各包 `package.json` 为准。首次运行前先安装依赖：`cloud/service` 与 `local/dsh-plugin` 需要 `ws`（`npm --prefix cloud/service install`、`npm --prefix local/dsh-plugin install`；两处已有对应 `package-lock.json`，也可用 `npm ci`），`cloud/agent` 需要 `playwright-core`，`cloud/dshbot-server` 需要 `playwright-core` 与 `ws`。`cloud/agent` 没有 lockfile，使用 `npm install`。

```sh
# 云端 Dot 服务：协议/状态/后台/迁移/桥接验收；远端浏览器集成默认跳过
cd cloud/service && npm test
DSHBOT_SMOKE=1 node --test test/remote-browser.integration.test.mjs   # 需可用远端浏览器（含 v2 实时流场景）
npm --prefix cloud/service run perf:browser                           # 可重复的本地服务链路性能脚本（不含真实网络/IME）

# 本地插件：打包独立性、桥接安全、owner 鉴权、上游错误映射、同源 WS 升级
cd local/dsh-plugin && npm test
DSH_UI=1 node --test test/ui.smoke.mjs            # DSH Web 真界面 + Chrome；独立服务 + 桥接 + 模拟 OpenAI 模型（含未开面板先求助/实时分栏）
DSHBOT_AGENT_E2E=1 node --test test/agent.e2e.mjs  # DSH Web + 桥接 + 真本地 Chrome 多步任务

# Agent 纯逻辑与浏览器工具
cd cloud/agent && npm test
cd cloud/agent && DSHBOT_BROWSER=1 node --test test/browser.test.mjs   # 需本机 Chrome

# 可选远端浏览器服务（v1 兼容 + v2 流）
cd cloud/dshbot-server && npm test
DSHBOT_SMOKE=1 npm test
```

UI 冒烟和 Agent E2E 默认跳过；它们需要 `DSH_REPO` 指向 DSH 源码检出（默认 `D:/deepseek-harness`）、可用的 `apps/cli/lib/bin.js` 和本机 Chrome/Playwright。E2E 使用测试模型脚本，不访问真实招聘网站或模型服务；`DSHBOT_AGENT_E2E=1` 场景的模型步数预算已调到 20 步（`DSHBOT_LLM_MAX_STEPS` 默认 12，可在部署中调整）。跳过（`DSH_UI!=1`、`DSHBOT_AGENT_E2E!=1`、`DSHBOT_SMOKE!=1`）不计为通过，发布记录应列出实际跳过项。

## 已知限制

- 云端只支持一个 Dot 和一条专属会话；不支持新增/删除/切换多个 Dot。`dot/delete` 和新 id 保存返回 403。
- 旧 DSH Session 的完整历史无法转换成独立 runtime 会话；迁移只保留可查阅的旧预览档案，并明确创建新会话。`local_sessions` 跨设备通信暂不可用（501）。
- 任务记录以「一轮对话」为单位，最多 60 条；还没有多任务排队、自动续跑或失败重试。等待中的确认和浏览器接管等待不持久化，停止/重启会取消。
- `ask` 等待只存在内存；`send_email` 或浏览器提交等外部动作在中断后不会自动重放；写请求超时/断线后应先检查结果，不要自动重复提交。
- 服务端没有 DSH 文件/工作区/会话发现能力；`/dshbot-api/session-hub*` 固定返回能力不可用，旧 `session-hub.json` 保留但不参与当前服务。
- 仅本机/受保护网络使用；监听在回环地址，通过隧道或反向代理访问。不要暴露公网或转发含密码的 `state.json`。

## 回滚

旧插件在 `legacy/v2/dsh-dots`。切换任何一方前先停止当前服务/调度/收信并备份数据目录；不要把旧 DSH Session ID 当作独立数据目录里的会话文件，也不要让旧 DSH 托管和新云服务同时处理同一个 Dot 的定时任务或收信。

浏览器实时流的回滚顺序：先停止正在运行的浏览器任务并清理控制/观看连接（`/stop`、关闭面板；控制者掉线会进入 `paused`），再同时/依次关闭云服务 `DSHBOT_BROWSER_STREAM` 与浏览器服务针对该远端 Dot 的 `DSHBOT_STREAM_V2_DOTS` 项；两边都关闭后才回退旧 `POST /browser` 面板。只关一边会造成旧写入收到 `upgrade-required`/`v2-not-enabled`——这是有意为之，不会静默回退。profile、`browser-remote.json` 映射和会话历史保留；重启后不会恢复旧动作。

真实输入法、真实 WAN RTT/丢包、真实 DSH 画布解码和“未开面板先求助”等界面场景目前以人工核对与服务/桥接自动化为主；未实测的项目在验收记录中单独列出，不计为通过。
