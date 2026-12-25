# DshbOT 独立云端服务部署（systemd）

DshbOT 的唯一运行路径是：**DSH 只承载本地界面与桥接，Dot 服务作为独立 Node 进程常驻云主机**。云主机不安装、不启动 DSH。本目录的 `dshbot.service` 是完整 systemd 单元，直接以 Node 启动 `cloud/service/main.js`，不再依赖旧的 DSH 托管服务或 `resident.conf` 覆盖配置。

## 1. 文件

| 文件 | 用途 |
| --- | --- |
| `dshbot.service` | 完整 unit：专用用户 `dshbot`、工作目录 `/opt/dshbot`、固定时区和监听地址、受限环境文件、开机自启、失败重启、25 秒停止超时 |
| `dshbot.env.example` | `/etc/dshbot/dshbot.env` 模板（API token、模型凭据、可选远端浏览器）；不要提交真实值 |
| `verify-cloud.mjs` | 无 DSH 依赖的健康/鉴权/单绑/会话/心跳/恢复错误验证脚本 |
| `migrate-data.mjs` | 从旧 DSH 托管存储（或另一份独立数据目录）离线迁移到独立数据目录的预检与执行脚本 |

## 2. 安装与启动

```sh
sudo useradd --system --home-dir /var/lib/dshbot --shell /usr/sbin/nologin dshbot
sudo mkdir -p /opt/dshbot /etc/dshbot /var/lib/dshbot
# 将仓库检出（或发布包）放到 /opt/dshbot，并安装运行依赖：
# - cloud/service 的 ws 是服务启动时静态导入的依赖，即使不开浏览器流也必须安装；
# - cloud/agent 的 playwright-core 只在使用服务主机的本地浏览器池时需要。
# 发布包若带对应 package-lock.json，可用 npm ci --omit=dev 代替 npm install --omit=dev。
cd /opt/dshbot/cloud/service && npm install --omit=dev
cd /opt/dshbot/cloud/agent && npm install --omit=dev

# 固定配置（0640 root:dshbot；systemd 以 root 读取，dshbot 用户组也可读取用于验证）：
sudo install -m 640 -o root -g dshbot cloud/deploy/dshbot.env.example /etc/dshbot/dshbot.env
sudo editor /etc/dshbot/dshbot.env   # 填写固定的 DSHBOT_API_TOKEN 与 DSHBOT_LLM_API_KEY

# 旧的 DSH 托管服务如果有 resident.conf drop-in，先移除，避免它继续影响新 unit：
sudo rm -f /etc/systemd/system/dshbot.service.d/resident.conf
sudo rmdir /etc/systemd/system/dshbot.service.d 2>/dev/null || true

sudo install -m 644 cloud/deploy/dshbot.service /etc/systemd/system/dshbot.service
sudo systemctl daemon-reload
sudo systemctl enable --now dshbot.service
systemctl status dshbot.service
```

`ExecStart` 使用 `/usr/bin/node`；如果 Node 26 安装在其他路径，修改 unit 中的 `ExecStart` 为实际绝对路径。服务默认只监听回环地址 `127.0.0.1:13080`，通过 SSH 私有隧道（`local/access/Connect-DshbOT.ps1`）或受保护的反向代理/HTTPS 访问；不要把它直接暴露到公网。

**生产令牌必须固定。** `DSHBOT_API_TOKEN` 与 DSH 插件的 `DSHBOT_CLOUD_TOKEN` 相同；`main.js` 缺少固定 token、模型凭据或绝对 `DSHBOT_DATA_DIR` 时会拒绝启动（退出码 2），不会生成随机 token，也不会把 token 或模型 key 写进日志。改令牌时两边同时更新并重启。

## 3. 检查

```sh
systemctl is-active dshbot
systemctl is-enabled dshbot
# 以 dshbot 读取受限环境文件后运行验证；不要把 token 放进命令行参数或日志。
sudo -u dshbot sh -c 'set -a; . /etc/dshbot/dshbot.env; set +a; node /opt/dshbot/cloud/deploy/verify-cloud.mjs --origin http://127.0.0.1:13080'
```

`verify-cloud.mjs` 检查：匿名 `GET /dshbot-health` 存活、匿名/错误凭据访问业务 API 被拒绝、Bearer 授权、唯一 Dot 绑定、会话就绪（`ready`、`attached`、`sessionId`）、心跳 `lastCheckAt` 持续更新、`recoveryError` 为空。全部通过退出码 0，失败非零并给出原因；不读取 DSH 登录、Cookie 或 `web.log`。

## 4. 停止、重启与回滚

```sh
sudo systemctl stop dshbot        # SIGTERM：停止接收新请求，取消等待/运行中的 turn，落盘后退出
sudo systemctl restart dshbot
journalctl -u dshbot -n 100 --no-pager
```

- 正常停止最多等待 `TimeoutStopSec=25`；`main.js` 另有 15 秒强制退出保护。重启后会话从 `<DSHBOT_DATA_DIR>/sessions/<sessionId>.json` 自动恢复，不需要先打开面板或调用 `/open`。中断的任务标记为中断，不会自动重放发信、提交等外部动作。
- 一个数据目录同一时间只能有一个 Dot 服务进程写入（例如先 `systemctl stop dshbot` 再手工运行）。客户端断开、关闭隧道或重载 DSH 插件不影响云服务。
- **回滚到旧 DSH 托管**：先 `systemctl stop dshbot`，备份 `/var/lib/dshbot`（至少 `state.json`、`sessions/`、`browsers/`），再恢复旧版本代码与旧的 systemd/DSh 配置和各自备份。任何时刻只允许一个执行方；不要把旧 DSH 的 Session ID 当作独立数据目录里的会话文件，也不要让两边的调度器/收信同时运行。
- 迁移与数据切换见 `migrate-data.mjs --help` 及 `docs/ARCHITECTURE.md` 的迁移章节。

## 5. 配置项

| 位置 | 变量 | 说明 |
| --- | --- | --- |
| DSH 插件进程 | `DSHBOT_CLOUD_URL` | 云服务地址（HTTPS 或 SSH 隧道 origin）；缺失/非法时插件仍加载，已授权请求返回 503 并提示配置名 |
| DSH 插件进程 | `DSHBOT_CLOUD_TOKEN` | 与云端 `DSHBOT_API_TOKEN` 一致；只由 DSH host 读取（环境变量或仅当前用户可读的本地配置文件），不进浏览器/URL/日志 |
| DSH 插件进程 | `DSHBOT_TRUSTED_ORIGINS` | 可选，逗号分隔的额外可信外部源（反向代理或嵌入页）；默认只接受与 `Host` 一致的同源 `Origin` |
| Dot 服务进程 | `DSHBOT_API_TOKEN` | 固定 bearer token；生产必填，不随机生成、不打印 |
| Dot 服务进程 | `DSHBOT_DATA_DIR` | 持久化绝对路径，必须是服务用户可写的目录（默认部署 `/var/lib/dshbot`） |
| Dot 服务进程 | `DSHBOT_BIND` / `DSHBOT_PORT` | 默认 `127.0.0.1` / `13080` |
| Dot 服务进程 | `DSHBOT_LLM_API_KEY`、`DSHBOT_LLM_BASE_URL`、`DSHBOT_LLM_MODEL` | 模型服务（OpenAI 兼容 chat completions）；`DSHBOT_LLM_API_KEY`（或 `DEEPSEEK_API_KEY`）生产必填 |
| 可选远端浏览器 | `DSHBOT_BROWSER_URL`、`DSHBOT_BROWSER_KEY`、`DSHBOT_BROWSER_ADMIN_KEY`、`DSHBOT_BROWSER_DOT_ID`、`DSHBOT_BROWSER_STREAM` | 配置后浏览器工具与面板走 `cloud/dshbot-server`；不配置则用服务主机的 Playwright 浏览器池。`DSHBOT_BROWSER_STREAM=1` 且浏览器服务 `DSHBOT_STREAM_V2_DOTS` 包含该远端 Dot、DSH 宿主支持 `registerUpgrade` 时启用实时 `ws-v2`；否则保持 `http-v1`/显示需更新宿主，不回退写入。回滚先停任务和面板连接，再关两边开关 |
| Dot 服务进程 | `DSHBOT_BROWSER_TAKEOVER_TIMEOUT_MS` | 可选，模型接管等待上限，默认 10 分钟（`600000`）；超时取消等待并提示，不视为用户交还 |
| 时区 | `TZ` | 部署默认 `Asia/Hong_Kong`，影响定时任务、邮件和主动消息的本地时间 |

首次启动会在空 `DSHBOT_DATA_DIR` 中建立一个唯一 Dot 和其专属会话；`/dshbot-health` 可匿名做存活检查，其余 `/dshbot-api/*` 必须带 `Authorization: Bearer <token>`。
