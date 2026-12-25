# DshbOT v4 部署与切换指南

v4 默认监听 `127.0.0.1:13081` 并使用独立数据目录 `/var/lib/dshbot-v4/dshbot.sqlite`，可与 v3.5 并行验证、零停机切换。

## 1. 预检并迁移 v3.5 数据（只读源目录）

```sh
node scripts/migrate-v3-to-v4.mjs --source /var/lib/dshbot --check
node scripts/migrate-v3-to-v4.mjs --source /var/lib/dshbot --target /var/lib/dshbot-v4/dshbot.sqlite
```

## 2. 启动 v4 服务

```sh
sudo install -m 644 packages/deploy/dshbot-v4.service /etc/systemd/system/dshbot-v4.service
sudo install -m 640 -o root -g dshbot packages/deploy/dshbot-v4.env.example /etc/dshbot/dshbot-v4.env
# 编辑 /etc/dshbot/dshbot-v4.env 填入固定 Token 与模型 Key
sudo systemctl daemon-reload && sudo systemctl enable --now dshbot-v4
curl -fsS http://127.0.0.1:13081/dshbot-health
```

## 3. 打包本地 DSH 插件客户端

```sh
npm --prefix packages run build:plugin
# 产出：packages/plugin/dist/client.js
```
