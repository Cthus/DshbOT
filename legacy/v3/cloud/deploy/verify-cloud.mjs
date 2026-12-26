#!/usr/bin/env node
/**
 * Verify a standalone DshbOT cloud service over its HTTP API only.
 *
 *   DSHBOT_API_TOKEN=... node verify-cloud.mjs [--origin http://127.0.0.1:13080]
 *
 * Checks, with bounded retries and per-request timeouts:
 *  - anonymous GET /dshbot-health answers (process alive);
 *  - anonymous and wrong-token business API requests are rejected;
 *  - the bearer token is accepted and exactly one Dot with one bound session exists;
 *  - the Dot session is ready and attached, without a recovery error;
 *  - the lastCheckAt heartbeat keeps advancing and the binding does not change.
 *
 * No DSH login, cookie, session or /run/dshbot/web.log is read. The token is
 * only sent in the Authorization header and never printed. Exit code is
 * non-zero when any check fails.
 */
import { pathToFileURL } from 'node:url'
import { setTimeout as defaultSleep } from 'node:timers/promises'

const DEFAULT_ORIGIN = 'http://127.0.0.1:13080'
const SESSION_ID = /^dshbot-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function verifyOriginFromEnv(env = process.env) {
  return env.DSHBOT_VERIFY_ORIGIN
    || `http://127.0.0.1:${Number(env.DSHBOT_PORT) || 13080}`
}

export function verifyTokenFromEnv(env = process.env) {
  return String(env.DSHBOT_VERIFY_TOKEN ?? env.DSHBOT_API_TOKEN ?? '').trim()
}

async function requestJson(fetchImpl, origin, path, { token, method = 'GET', body, timeoutMs = 10_000 } = {}) {
  const headers = { accept: 'application/json' }
  if (token !== undefined) headers.authorization = `Bearer ${token}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('request timeout')), timeoutMs)
  try {
    const response = await fetchImpl(origin.replace(/\/+$/, '') + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: controller.signal,
    })
    const text = await response.text()
    let data = null
    if (text !== '') {
      try { data = JSON.parse(text) } catch { data = text }
    }
    return { status: response.status, data }
  } finally {
    clearTimeout(timer)
  }
}

function messageOf(error) {
  return String(error?.message ?? error)
}

export async function verifyCloud(options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('当前 Node 没有 fetch')
  const origin = String(options.origin ?? verifyOriginFromEnv(options.env ?? process.env)).trim()
  const token = String(options.token ?? verifyTokenFromEnv(options.env ?? process.env)).trim()
  if (origin === '') throw new Error('缺少 --origin 或 DSHBOT_VERIFY_ORIGIN')
  if (token === '') throw new Error('缺少验证令牌：请设置 DSHBOT_VERIFY_TOKEN 或 DSHBOT_API_TOKEN（不会打印令牌）')
  const requestTimeoutMs = Number(options.requestTimeoutMs) || 10_000
  const healthTimeoutMs = Number(options.healthTimeoutMs) || 30_000
  const readyTimeoutMs = Number(options.readyTimeoutMs) || 60_000
  const heartbeatTimeoutMs = Number(options.heartbeatTimeoutMs) || 45_000
  const intervalMs = Number(options.intervalMs) || 1_000
  const sleep = options.sleep ?? ((ms) => defaultSleep(ms))
  const log = typeof options.log === 'function' ? options.log : () => {}
  const requests = async (path, request = {}) => requestJson(fetchImpl, origin, path, {
    ...request, token: request.token, timeoutMs: request.timeoutMs ?? requestTimeoutMs,
  })

  async function waitFor(label, timeoutMs, check) {
    const deadline = Date.now() + timeoutMs
    let last = ''
    for (;;) {
      try {
        return await check()
      } catch (error) {
        if (error?.fatal === true) throw new Error(messageOf(error))
        last = messageOf(error)
        if (Date.now() >= deadline) throw new Error(`${label} 失败（${timeoutMs}ms 内未通过）：${last}`)
        await sleep(intervalMs)
      }
    }
  }
  const fatal = (message) => Object.assign(new Error(message), { fatal: true })

  // 1. Anonymous liveness: the process is alive and the health route answers.
  const health = await waitFor('匿名健康检查', healthTimeoutMs, async () => {
    const response = await requests('/dshbot-health')
    if (response.status !== 200) throw new Error(`/dshbot-health 返回 ${response.status}`)
    if (!response.data || response.data.plugin !== 'dshbot') throw new Error('/dshbot-health 响应不是 dshbot')
    return response.data
  })
  log(`[verify-cloud] 存活：health=200 ready=${health.ready === true} version=${health.version ?? '?'}`)

  // 2. Anonymous and wrong-token business requests must be rejected before any work.
  for (const path of ['/dshbot-api/state', '/dshbot-api/tasks']) {
    const anonymous = await requests(path)
    if (![401, 403].includes(anonymous.status)) {
      throw new Error(`匿名访问 ${path} 未被拒绝，返回 ${anonymous.status}`)
    }
  }
  const wrongToken = `invalid-verify-token-${Math.random().toString(36).slice(2)}`
  const wrong = await requests('/dshbot-api/state', { token: wrongToken })
  if (![401, 403].includes(wrong.status)) {
    throw new Error(`错误凭据访问 /dshbot-api/state 未被拒绝，返回 ${wrong.status}`)
  }
  const anonymousPost = await requests('/dshbot-api/message', {
    method: 'POST', body: { text: 'verify-cloud must be rejected' },
  })
  if (![401, 403].includes(anonymousPost.status)) {
    throw new Error(`匿名 POST /dshbot-api/message 未被拒绝，返回 ${anonymousPost.status}`)
  }

  // 3. Bearer auth and the single-Dot binding.
  const authorized = await waitFor('Bearer 授权', readyTimeoutMs, async () => {
    const response = await requests('/dshbot-api/state', { token })
    if (response.status === 401 || response.status === 403) {
      throw fatal(`Bearer 授权被拒绝（${response.status}）；请检查 DSHBOT_API_TOKEN 与桥接令牌`)
    }
    if (response.status !== 200) throw new Error(`/dshbot-api/state 返回 ${response.status}`)
    if (response.data?.recoveryError) throw fatal(`恢复错误：${response.data.recoveryError}`)
    return response.data
  })
  if (!Array.isArray(authorized.dots) || authorized.dots.length !== 1) {
    throw new Error(`期望唯一 Dot，实际 dots.length=${authorized.dots?.length}`)
  }
  const firstDot = authorized.dots[0]
  if (typeof firstDot.id !== 'string' || firstDot.id === '') throw new Error('Dot 缺少 id')
  if (!SESSION_ID.test(String(firstDot.sessionId ?? ''))) {
    throw new Error('Dot 没有绑定独立执行会话（sessionId 缺失或格式不符）')
  }
  if (typeof authorized.startedAt !== 'number') throw new Error('/state 缺少 startedAt')
  // Give the shared conversation a moment to attach; do not accept a session
  // that is bound but not restored.
  const ready = await waitFor('Dot 会话就绪', readyTimeoutMs, async () => {
    const response = await requests('/dshbot-api/state', { token })
    if (response.status !== 200) throw new Error(`/dshbot-api/state 返回 ${response.status}`)
    const state = response.data
    if (state.recoveryError) throw fatal(`恢复错误：${state.recoveryError}`)
    if (state.ready !== true) throw new Error('state.ready 不是 true')
    if (!Array.isArray(state.dots) || state.dots.length !== 1) throw new Error('Dot 数量不是 1')
    if (state.dots[0].id !== firstDot.id) throw fatal('Dot 标识发生了变化')
    if (state.dots[0].sessionId !== firstDot.sessionId) throw fatal('会话绑定发生了变化')
    if (state.dots[0].attached !== true) throw new Error('会话尚未连接（attached=false）')
    return state
  })
  if (!Number.isFinite(ready.lastCheckAt)) throw new Error('/state 缺少 lastCheckAt 心跳')

  // 4. Heartbeat must advance on its own (no UI/page/open call drives it).
  const baseline = ready.lastCheckAt
  const next = await waitFor('心跳推进', heartbeatTimeoutMs, async () => {
    const response = await requests('/dshbot-api/state', { token })
    if (response.status !== 200) throw new Error(`/dshbot-api/state 返回 ${response.status}`)
    const state = response.data
    if (state.recoveryError) throw fatal(`恢复错误：${state.recoveryError}`)
    if (!Number.isFinite(state.lastCheckAt) || state.lastCheckAt <= baseline) {
      throw new Error('lastCheckAt 尚未推进')
    }
    if (!Array.isArray(state.dots) || state.dots.length !== 1) throw new Error('Dot 数量不是 1')
    if (state.dots[0].sessionId !== firstDot.sessionId) throw fatal('心跳期间会话绑定发生了变化')
    if (state.dots[0].attached !== true) throw new Error('心跳期间会话掉线（attached=false）')
    if (state.ready !== true) throw new Error('心跳期间 state.ready 不是 true')
    return state
  })

  // 5. Final state: no recovery error, one Dot, same session.
  if (next.recoveryError) throw new Error(`恢复错误：${next.recoveryError}`)
  const result = {
    version: next.version,
    timeZone: next.timeZone,
    startedAt: next.startedAt,
    lastCheckAt: next.lastCheckAt,
    previousCheckAt: baseline,
    dotId: firstDot.id,
    sessionId: firstDot.sessionId,
    ready: true,
  }
  log(`[verify-cloud] OK：单 Dot 绑定、会话就绪、心跳推进；version=${result.version} timeZone=${result.timeZone ?? '?'} lastCheckAt=${result.lastCheckAt}`)
  return result
}

function parseCli(argv) {
  const options = { origin: undefined, token: undefined, envFile: undefined }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') { options.help = true; continue }
    const [key, inline] = arg.split('=', 2)
    const take = (name) => {
      if (inline !== undefined) return inline
      i += 1
      return argv[i]
    }
    if (key === '--origin') options.origin = take('origin')
    else if (key === '--token') options.token = take('token')
    else if (key === '--env-file') options.envFile = take('env-file')
    else throw new Error(`未知参数：${arg}`)
  }
  return options
}

async function readEnvFile(file) {
  const { readFile } = await import('node:fs/promises')
  const env = {}
  const text = await readFile(file, 'utf8')
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const at = trimmed.indexOf('=')
    if (at <= 0) continue
    let value = trimmed.slice(at + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    env[trimmed.slice(0, at).trim()] = value
  }
  return env
}

async function main() {
  let options
  try {
    options = parseCli(process.argv.slice(2))
  } catch (error) {
    console.error('[verify-cloud] ' + messageOf(error))
    process.exitCode = 1
    return
  }
  if (options.help) {
    console.log('用法：node verify-cloud.mjs [--origin http://127.0.0.1:13080] [--env-file /etc/dshbot/dshbot.env]\n'
      + '令牌从 DSHBOT_VERIFY_TOKEN 或 DSHBOT_API_TOKEN 读取，也可以用 --env-file 读取受限环境文件；令牌不会打印。')
    return
  }
  try {
    let env = process.env
    if (options.envFile) env = { ...process.env, ...(await readEnvFile(options.envFile)) }
    const result = await verifyCloud({
      origin: options.origin ?? verifyOriginFromEnv(env),
      token: options.token ?? verifyTokenFromEnv(env),
      log: (line) => console.log(line),
    })
    console.log(`[verify-cloud] 已完成：dot=${result.dotId} session=${result.sessionId} startedAt=${result.startedAt}`)
  } catch (error) {
    console.error('[verify-cloud] 失败：' + messageOf(error))
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
