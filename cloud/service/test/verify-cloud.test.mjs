import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startStandalone } from '../standalone.js'
import { verifyCloud } from '../../deploy/verify-cloud.mjs'

const quiet = { info() {}, log() {}, warn() {}, error() {} }
const TOKEN = 'verify-cloud-test-token'

async function unusedPort() {
  const probe = createServer()
  await new Promise(resolveListen => probe.listen(0, '127.0.0.1', resolveListen))
  const port = probe.address().port
  await new Promise(resolveClose => { probe.close(resolveClose); probe.closeAllConnections?.() })
  return port
}

test('verify-cloud accepts a healthy standalone service and checks auth, binding, readiness and heartbeat', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-verify-'))
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  host = await startStandalone({
    dataDir, token: TOKEN, port: 0, logger: quiet, routineTickMs: 25,
    llmOptions: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'local-test', model: 'local-test' },
  })
  const logs = []
  const result = await verifyCloud({
    origin: host.origin, token: TOKEN, intervalMs: 15,
    healthTimeoutMs: 2_000, readyTimeoutMs: 2_000, heartbeatTimeoutMs: 2_000, requestTimeoutMs: 2_000,
    log: line => logs.push(line),
  })
  assert.equal(result.ready, true)
  assert.equal(result.dotId, 'dot-default')
  assert.match(result.sessionId, /^dshbot-/)
  assert.ok(result.lastCheckAt > result.previousCheckAt)
  assert.ok(logs.length > 0)
  assert.ok(logs.every(line => !line.includes(TOKEN)), 'token must not be logged')
})

test('verify-cloud rejects a wrong bearer token, an unreachable service and a broken state with bounded retries', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-verify-bad-'))
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  host = await startStandalone({
    dataDir, token: TOKEN, port: 0, logger: quiet, routineTickMs: 25,
    llmOptions: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'local-test', model: 'local-test' },
  })
  await assert.rejects(
    verifyCloud({
      origin: host.origin, token: 'wrong-token', intervalMs: 15,
      healthTimeoutMs: 1_000, readyTimeoutMs: 120, heartbeatTimeoutMs: 200, requestTimeoutMs: 1_000,
    }),
    /Bearer 授权|401|DSHBOT_API_TOKEN/,
  )

  const corruptDir = await mkdtemp(join(tmpdir(), 'dshbot-verify-corrupt-'))
  await writeFile(join(corruptDir, 'state.json'), '{"version":3,"dots":[')
  let corruptHost
  t.after(async () => {
    if (corruptHost) await corruptHost.close().catch(() => {})
    await rm(corruptDir, { recursive: true, force: true }).catch(() => {})
  })
  corruptHost = await startStandalone({
    dataDir: corruptDir, token: TOKEN, port: 0, logger: quiet, routineTickMs: 25,
    llmOptions: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'local-test', model: 'local-test' },
  })
  await assert.rejects(
    verifyCloud({
      origin: corruptHost.origin, token: TOKEN, intervalMs: 15,
      healthTimeoutMs: 1_000, readyTimeoutMs: 150, heartbeatTimeoutMs: 200, requestTimeoutMs: 1_000,
    }),
    /恢复错误|读取状态文件失败/,
  )

  const closedPort = await unusedPort()
  await assert.rejects(
    verifyCloud({
      origin: `http://127.0.0.1:${closedPort}`, token: TOKEN, intervalMs: 15,
      healthTimeoutMs: 120, readyTimeoutMs: 120, heartbeatTimeoutMs: 200, requestTimeoutMs: 300,
    }),
    /匿名健康检查/,
  )
})
