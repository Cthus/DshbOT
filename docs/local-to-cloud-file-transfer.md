# 本地 → 云端文件传输（已实现）

## 接口（经本地 DSH 桥接 `/dshbot-api` 转发到云端 Dot 服务）

- `POST /dshbot-api/files/upload`，请求体 JSON：`{ path, data }`（`data` 为 base64）。
  - `path` 必须是相对且安全的 POSIX 路径（无绝对路径、`\`、NUL、`..`/`.`/空段）。
  - 文件内容最多 10 MiB；请求体最多 16 MiB。
  - 响应：`{ id, path, sourcePath, size }`，文件落盘到数据目录的 `files/<id>`，并作为临时文件：14 天后由后台清理删除。
- `GET /dshbot-api/files`：列出已上传文件 `{ id, path }`。
- `GET /dshbot-api/files/<id>`：返回 `{ id, path, size, data(base64) }`；非法 id 返回 400，不存在返回 404。

## 桥接与鉴权
- 本地桥接（`local/dsh-plugin/src/host/cloud-bridge.js`）对 `/files/upload` 放宽请求体上限到 16 MiB。
- 云端接口沿用 bearer token 鉴权；本地客户端需以 owner 身份调用 `/dshbot-api/*`。

## 后续
- Dot 可通过读取接口获取已上传文件内容；写入/删除仍不在本次范围内。
