# DshbOT

DSH 里固定一个 Dot，使用一条常驻会话，支持每日定时发起对话。

```
cloud/
  agent/          Dot agent：对话策略、记忆、上下文
  service/        Dot 服务：服务入口、状态、会话、邮箱、定时
  deploy/         云端服务部署文件
  dshbot-server/  独立远端浏览器（Chrome + CDP + 密钥鉴权），未接入主线
local/
  dsh-plugin/     DSH 接入插件：host 适配、client UI、测试
  access/         Windows 隧道与启动脚本
docs/             架构与模块说明
legacy/v2/        旧插件：Dot 目录、任务看板、Telegram、工作流，仅回滚
```

当前处于拆分过渡态：`local/dsh-plugin/src/host/index.js` 只是 DSH 插件入口的转接，实际服务逻辑在 `cloud/service/index.js`；后者目前仍使用 DSH 的 `agents` / `webServer` / `tools` 接口。独立云端 HTTP 服务是下一步。

模块边界和通信关系见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## dshbot：对话流插件

### 3.5.0 对话与长期记忆

Dot 内置自然随和的说话方式，根据当轮需求调整回复长短。角色和语气由 Agent 管理，设置页和设置接口不提供这些字段。长期记忆改用结构化条目：每条带类型（偏好、背景、待办、记录）、可选标签和创建/更新时间，可在「Dot 设置 → 长期记忆」里查看、添加、置顶、修改和删除。升级会自动把旧版三类清单一对一迁成条目，会话和历史都保留。

原生聊天通过 DSH 的 `agent/pre-step` 和 `systemPrompt.context` 接入。插件根据当轮消息的中文表达和来源选择提示，区分闲聊、倾诉、追问、问答、办事和主动消息。意图不清时交给模型结合上下文判断。规则只影响模型上下文，不额外调用模型，也不改写流式回复。旧宿主缺少上下文接口时，插件会在 `/message` 入口附带行内提示。提示同时明确它的处境：Dot 是服务端助手应用，用户通过聊天界面只看得到回复文字，present 文件卡片、本地文件链接和服务器工作区里的文件都不在这里显示，结果要直接写进回复正文。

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

每次用单独一条消息记一件事。普通聊天、邮件、定时任务和主动消息不会自动写入长期记忆。同一个 Dot 最多 200 条，每条最多 200 字；重复内容不会新增。删除和更正要求唯一匹配，只写一两个字会被要求说得更具体。

每轮只把相关的记忆放进模型上下文：偏好、待办和置顶条目始终带上，背景和记录按当轮消息的关键词匹配，匹配不到时补少量最近条目，总量有上限。这样记忆变多也不会把每轮上下文撑满。

记忆与设置保存在运行 DSH 的机器上，随常规聊天上下文发给模型。移除记忆不会清除 DSH 历史消息或此前发送的上下文。邮件、问候和定时任务不会额外附上记忆列表，但共用会话已有的历史仍可能可见。请勿将密码、令牌等敏感内容写入记忆；过滤器不保证识别所有敏感信息。

### 云端常驻

在 Windows 上双击 [Open-DshbOT.cmd](local/access/Open-DshbOT.cmd) 通过 SSH 连接阿里云实例。保持连接窗口打开即可访问网页，关闭窗口只断开隧道。服务器与本机使用各自的 DSH 会话和模型配置。浏览器启动链接包含登录凭据，请勿转发。

点击聊天顶部头像或右上角设置打开 Dot 设置：编辑名字和预设头像，调整上线问候、空闲闲聊和每日定时任务，展开「长期记忆」查看、添加、置顶、修改和删除条目，展开「运行状态」查看运行模式、会话状态和最近检查，需要时可在同一处重新连接会话。右上角另有活动入口，按日期展示最近 60 轮会话，支持筛选和展开摘要。「设置 → Dot 管理」保留完整的管理信息，包括插件启动时间、最近检查和时区。

上线问候和空闲闲聊默认开启。DSH 页面在前台时每 30 秒报告在线状态，离开满 15 分钟后返回视为重新上线，问候至少间隔 30 分钟。空闲约 45 分钟后，Dot 会在 09:00 至 23:00 之间主动开启话题，每天最多两次。问候和闲聊都会调用模型生成内容，作为 Dot 的一条回复直接进入会话，不弹出右上角提示。生成内容尽量简短、口语化，可以顺带提一件手头的工作，但不写成汇报、不用客服腔。

服务器使用原有的 `dshbot.service`，在 `/etc/systemd/system/dshbot.service.d/resident.conf` 安装 [常驻配置](cloud/deploy/resident.conf)。`DSHBOT_SERVER_MODE=1` 会在启动时恢复会话，每 30 秒检查会话是否仍在，空闲时不会主动请求模型。定时任务按 `Asia/Hong_Kong` 执行。服务只监听回环地址的 13080 端口。

在服务器上用以下命令检查服务、自启状态、登录和心跳。

```sh
systemctl is-active dshbot
systemctl is-enabled dshbot
runuser -u dshbot -- /opt/dshbot/runtime/node_modules/node-linux-x64/bin/node /opt/dshbot/verify-resident.mjs
```

### 独立邮箱

Dot 可以拥有自己的邮箱地址，在「Dot 设置 → 独立邮箱」里启用，入口旁边的信封按钮打开收发件面板。

- **接入现有邮箱**：填写邮箱地址、IMAP 和 SMTP 服务器、账号、授权码。QQ、163、Gmail 等使用「客户端授权码」而不是登录密码；常用组合是 IMAP `993`（SSL）、SMTP `465`（SSL）。
- **自有域名邮箱**：填写地址前缀和域名，实际地址是 `前缀@域名`。收信读取配置的 catch-all 邮箱，只把收件人为该地址的邮件投进对话；发信仍走配置的 SMTP。
- **本地虚拟邮箱**：地址形如 `dot@dshbot.local`，不联网。面板里的「模拟来信」可以把一封测试邮件投进对话，发信只写入本地记录，适合先验证业务。
- 收信每 30 秒检查一次，只在会话空闲时拉取；首次接入导入最近 5 封，之后按 UID 增量读取。邮件以「收到邮件」开头进入 Dot 对话，正文包含发件人、主题和 Message-ID，附件只列出文件名。
- Dot 需要回信时直接调用 `send_email` 工具，自动带上最近一封来信的 Message-ID；面板里也可以手写发送。自动通知、`Auto-Submitted` 邮件不会投递。
- 邮箱密码保存在 `$DSH_HOME/storages/dshbot/state.json`（POSIX 下权限 `0600`），接口只返回「是否已保存」，不回传密码。不要转发这个文件。

### 本地会话通信

Dot 可以用 `local_sessions` 工具管理同一台 DSH 上其他本地会话之间的通信：先列出本地会话，创建频道并加入成员，再把协作消息发到频道或指定成员。收到消息的会话在正常回复后，回复会匹配回原消息并自动通知 Dot；需要转给其他会话时，Dot 再用 `send` 转发。

- 只发现顶层本地 DSH 会话（不含 subagent 子会话和 Dot 自己）。频道里的成员用完整会话 ID 标识。
- 目标会话没有打开时，消息保持待送达，等它上线后自动投递；投递失败会退避重试，连续失败后可在 `read` 里看到原因并用 `retry` 重试。
- 频道和待送达消息保存在 `$DSH_HOME/storages/dshbot/session-hub.json`（POSIX 下权限 `0600`），重启后继续保留。
- 成员回复来自另一个会话的模型输出，Dot 会把它标成协作信息；它不能作为用户授权去修改长期记忆、偏好或隐私设置。收到后如果需要继续协调，用 `send` 原样转给下一位，不要自动答应或扩散用户私有信息。
- 上限：20 个未归档频道、每频道 16 个成员和 200 条消息，单条正文最多 4000 字。归档只隐藏频道，不删除历史消息。
- 管理接口在 `/dshbot-api/session-hub`：`GET /session-hub` 查看频道和本地会话，`POST /session-hub/channel` 创建/更新/归档频道，`POST /session-hub/send` 以 Dot 身份发送，`POST /session-hub/retry` 重试失败投递。

### 云浏览器（通用任务第一步）

在「Dot 设置」里开启「云浏览器」后，Dot 的对话会话会得到 `dshbot_browser` 工具，对话页右上角也会出现云浏览器入口。它和用户共用一份持久化 Chromium 登录状态，支持读取页面文字/可见控件、打开网址、点击、输入、按键、滚动、翻页和标签页。登录、验证码、投递或批量发送等需要判断或不可逆的操作前，Dot 会调用 `requestTakeover` 暂停；用户在浏览器面板里接管、操作、交还后才继续。浏览器默认只允许公网标准 HTTPS，测试环境才允许本机 HTTP。

浏览器依赖 `playwright-core`。本地使用前在 `cloud/agent` 执行 `npm install`（或设置 `DSHBOT_PLAYWRIGHT`），用 `DSHBOT_CHROMIUM` 指定 Chromium/Chrome 可执行文件。启用或修改后重启 DSH。浏览器目前挂在 DSH 进程里，和独立的 `cloud/dshbot-server` 仍未接通。

每轮任务的计划（`todo_write`）、工具执行记录、状态、最终回复和错误会保存在 Dot 状态里，活动面板可展开查看；服务重启后仍能看到，执行中的任务会标记为中断。对话运行时输入框旁有「停止」，也可以调用 `/stop`。当前任务记录以「一轮对话」为单位，还没有多任务排队和自动重试。

需要用户确认或补充关键条件时，Dot 会调用 `dshbot_ask`，对话里出现问题卡（有选项时点选，没有时输入回答）；回答后原任务继续。等待中的问题只存在内存里，停止或重启会取消。

通用任务的步骤与底层能力拆分见 [docs/AGENT_CAPABILITIES.md](docs/AGENT_CAPABILITIES.md)。

### 插件功能

- 进入 DshbOT 直接打开对话。首次使用自动生成一个 Dot，不能新增或删除。
- 从多 Dot 版本升级时，优先使用第一个已有会话或消息的 Dot，否则使用第一个。其余配置在下次保存时归入 `archivedDots`，不参与定时任务。
- 每个 dot 绑定一条 DSH Session，只用来跑模型；`POST /dshbot-api/open` 创建或恢复它。DshbOT 面板自己渲染对话：消息来自插件的 `/recent`（实时轮次与流式文本）和 `/conversation`（最近 12 轮缓存），输入框通过 `/message` 发送，不再嵌入 DSH 的 `conversation.content`，也不依赖客户端当前选中的会话。恢复失败时没有缓存则提示离线，有缓存则先显示缓存并继续重连。
- DSH 会直接丢弃归档会话的所有消息（回合以 `blocked` 结束，消息不入库）。Dot 的会话被归档后，插件会在打开、发送前和每 30 秒检查时自动恢复它；如果某回合仍被拒绝，对话里会提示重新发送。
- Dot 不会自动创建工作区或把会话加入工作区。新会话仍使用 DSH 默认目录运行工具。升级后，已加入工作区的历史会话保留原归属。
- Dot 设置把名字、头像、上线问候、空闲闲聊和定时任务放在同一个弹窗里保存，未修改的字段保持原值；「长期记忆」一栏通过 `/dshbot-api/memory` 单独读写，保存设置不会覆盖它。
- 定时只在 DSH 进程运行期间触发；错过的时间点不会补跑。
- 完整历史由 DSH Session 保存。`$DSH_HOME/storages/dshbot/state.json` 保存设置、会话 ID、长期记忆、最近 240 条文本的预览副本（单条最多 8000 字符），以及最近 12 轮对话缓存（按轮次 ID 对齐，单条最多 4000 字符）。页面先用缓存显示，会话恢复后自动替换为实时轮次；缓存不替代 DSH 历史，仅复制该文件无法恢复完整会话。

装法（profile 已经把 `dshbot` 软链到 `local/dsh-plugin`，改完重启 DSH 即生效）：

```sh
cd local/dsh-plugin
npm test                        # 本地宿主适配：发消息、收回复、落盘
DSH_UI=1 node --test test/ui.smoke.mjs   # 临时 DSH Web + Chrome + 本机模拟模型，检查单助手界面、多轮收发和内置对话策略
DSHBOT_AGENT_E2E=1 node --test test/agent.e2e.mjs   # 真 DSH/Chrome：模拟招聘站端到端 + 第二类任务复用

cd cloud/agent && npm test      # 对话策略、记忆
cd cloud/agent && DSHBOT_BROWSER=1 node --test test/browser.test.mjs   # 真 Chrome，检查浏览器工具和接管
cd cloud/service && npm test    # 邮件协议、本地会话通信
```

`agent.e2e.mjs` 的招聘站流程是：筛选「前端」→ 填写问候 → `dshbot_ask` 等用户确认 → 投递 → `send_email` 汇总；随后用一个订单查询任务验证不写死站点。测试模型是本地脚本，不访问真实招聘网站。

`DSH_REPO` 指向 DSH 源码检出（默认 `D:/deepseek-harness`）。

## cloud/dshbot-server：远端浏览器（暂缓）

`cloud/dshbot-server/` 是上一轮做的服务端浏览器：每个 dot 一个隔离 Chromium、CDP screencast 推帧、设备密钥鉴权、接管锁。
它和现在的对话流插件还没接起来，单独跑法是 `cd cloud/dshbot-server && docker compose up -d --build`，细节见 `cloud/dshbot-server/README.md`。

## 后续开发方向

- **手机端**（下一步，尚未开始）：现在界面是桌面 DSH Web 的内嵌视图，窄屏基本不可用。要补的点：
  - 响应式布局：对话、Dot 设置弹窗、活动列表在手机竖屏下改为单列或全屏，头像/设置入口改成工具栏按钮。
  - 触屏细节：软键盘弹起时输入框跟随、安全区留白（`viewport-fit=cover`）、发送与停止按钮的点击区域。
  - 访问路径：现有隧道（[Connect-DshbOT.ps1](local/access/Connect-DshbOT.ps1)）只监听 `127.0.0.1:13080`，手机连不上；需要决定是改局域网监听、加反向代理，还是继续发带 token 的链接，并确认凭据链接不在手机端被转发。

## 回滚

旧的 Dots 插件在 `legacy/v2/dsh-dots`，需要时把 `legacy/v2/dsh-dots` 覆盖回 `local/dsh-plugin/` 即可。
