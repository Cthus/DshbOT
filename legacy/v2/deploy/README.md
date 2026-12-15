# 阿里云 Dots

## 电脑连接

在配置了这台阿里云主机 SSH 别名的 Windows 电脑上，双击 `Open-Dots.cmd`。它调用 `Connect-Dots.ps1`，建立从本机 `127.0.0.1:13080` 到服务器同一回环端口的 SSH 转发，检查插件版本，并在默认浏览器里打开 DSH 登录页。连接期间保留命令窗口。按 Ctrl+C 断开转发，云端服务仍继续运行。本机的 3080 服务和云端的数据各自独立。

只验证连接时运行以下命令。检查结束会关闭它创建的转发。

```powershell
.\deploy\Connect-Dots.ps1 -Check
```

第一次使用时，在云端 DSH 的「设置 → 模型」中添加提供商和凭据。再打开 Dots，选「云端助手 → 云浏览器」。本地的登录状态、历史任务和 API 密钥不会自动同步。启动链接带有所有者凭据，请勿转发、截图或放进 Telegram。

## 手机连接

手机需要自己的受信任 SSH 连接，或另行配置私有网络和 HTTPS。手机上的 SSH 客户端需要支持本地端口转发。将手机的 `127.0.0.1:13080` 转发至同一台服务器上的 `127.0.0.1:13080`，保持连接，使用具有该 DSH 实例访问权限的账户登录。首次登录需要当前实例的 DSH 启动链接，可在服务器的私密管理终端运行下方命令。只在自己的设备上使用，不要将服务器管理员私钥复制到手机。

```sh
grep -m1 '^dsh web: ' /run/dsh-dots/web.log
```

当手机切到浏览器后，SSH 应用需要能保持后台连接。不要将 13080 对公网开放。无需配置 Telegram 即可查看、接管和交还。Telegram 的直达按钮需要另外部署可访问的 HTTPS 根地址。

## 服务器维护

- systemd 单元为 `dsh-dots.service`。配置源文件在本目录，服务以 `dshdots` 用户运行。
- `/opt/dsh-dots/runtime` 安装独立的 Node、DSH 和依赖。启动目录为 `/var/lib/dsh-dots/workspace`。
- `/opt/dsh-dots/plugin` 存放插件代码。Web profile 使用 `web-profile.json`，通过 `node_modules/dsh-dots` 符号链接加载插件。
- `/var/lib/dsh-dots/.dsh` 存储模型配置、会话、任务和浏览器登录状态。备份应保护这些敏感数据。浏览器可执行文件由 `/opt/dsh-dots/browser.env` 指定。
- `/run/dsh-dots/web.log` 包含登录链接，仅在受信任的管理终端查看。服务重新启动后使用新的登录链接。

检查服务、内存和磁盘，并在服务器上验证匿名请求被拒绝以及两个客户端可以分别登录。

```sh
systemctl is-active dsh-dots
systemctl show dsh-dots -p MemoryCurrent -p MemoryMax -p NRestarts
df -h /
curl -fsS http://127.0.0.1:13080/dots-health
runuser -u dshdots -- /opt/dsh-dots/runtime/node_modules/node-linux-x64/bin/node /opt/dsh-dots/verify-cloud.mjs
```

`verify-cloud.mjs --initialize` 仅用于没有 Dot 和任务的新实例。它会创建「云端助手」，测试接管、标签同步和交还，最后休眠浏览器。日常检查省略这个参数。
