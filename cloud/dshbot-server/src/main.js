import { createDshbotServer } from './server.js'

const { listen, close, config } = await createDshbotServer()

const { url } = await listen()
console.log(`[dshbot] 服务已启动：${url}`)
console.log(`[dshbot] 数据目录：${config.dataDir}`)
if (config.host !== '127.0.0.1' && config.host !== '::1') {
  console.log('[dshbot] 注意：当前监听地址不是本地回环，请只通过 SSH 隧道、Tailscale 或 HTTPS 反代暴露。')
}

let stopping = false
async function shutdown(signal) {
  if (stopping) return
  stopping = true
  console.log(`[dshbot] 收到 ${signal}，正在关闭`)
  await close().catch(() => {})
  process.exit(0)
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
