#!/usr/bin/env node
/**
 * CLI entry for the standalone Dot cloud service (the only production runtime).
 *
 *   DSHBOT_API_TOKEN=... DSHBOT_LLM_API_KEY=... DSHBOT_DATA_DIR=/var/lib/dshbot \
 *     node main.js
 *
 * Production start requires a fixed API token (shared with the DSH host
 * bridge as DSHBOT_CLOUD_TOKEN), a model credential and an absolute persistent
 * data directory. The token and model key are never printed; if a restart
 * loses the token, clients get 401 rather than a newly generated token.
 */
import { isAbsolute } from 'node:path'
import { startStandalone } from './standalone.js'

const missing = []
if (String(process.env.DSHBOT_API_TOKEN ?? '').trim() === '') missing.push('DSHBOT_API_TOKEN')
if (String(process.env.DSHBOT_LLM_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? '').trim() === '') {
  missing.push('DSHBOT_LLM_API_KEY')
}
if (String(process.env.DSHBOT_DATA_DIR ?? '').trim() === '') missing.push('DSHBOT_DATA_DIR')
if (missing.length > 0) {
  console.error(`[dshbot] 启动失败：缺少必需配置 ${missing.join('、')}。`)
  console.error('[dshbot] 需要固定的 DSHBOT_API_TOKEN（与 DSH 插件 DSHBOT_CLOUD_TOKEN 一致）、模型凭据和持久化数据目录。')
  process.exit(2)
}
if (!isAbsolute(String(process.env.DSHBOT_DATA_DIR))) {
  console.error('[dshbot] 启动失败：DSHBOT_DATA_DIR 必须是持久化的绝对路径。')
  process.exit(2)
}

const host = await startStandalone({
  dataDir: String(process.env.DSHBOT_DATA_DIR),
  token: String(process.env.DSHBOT_API_TOKEN).trim(),
})

let stopping = false
async function stop() {
  if (stopping) {
    console.error('[dshbot] 再次收到停止信号，立即退出。')
    process.exit(1)
  }
  stopping = true
  // startStandalone().close() has its own bounded timeout; this guard covers a
  // wedged shutdown and guarantees the process exits in bounded time.
  const guard = setTimeout(() => {
    console.error('[dshbot] 停止超时，强制退出。')
    process.exit(1)
  }, 15_000)
  try {
    await host.close()
    clearTimeout(guard)
    process.exit(0)
  } catch (error) {
    clearTimeout(guard)
    console.error('[dshbot] 停止服务失败：', error?.message ?? error)
    process.exit(1)
  }
}
process.on('SIGINT', () => { void stop() })
process.on('SIGTERM', () => { void stop() })
