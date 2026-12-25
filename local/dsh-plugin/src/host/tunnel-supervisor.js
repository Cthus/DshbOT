/**
 * Optional local SSH tunnel supervisor for the DshbOT bridge.
 *
 * The standalone Dot service is normally reached through a private SSH local
 * forward. This module keeps that forward alive while DSH is running: it starts
 * ssh when the configured loopback port is free, does not fight a tunnel the
 * user started manually, and restarts the forward after ssh exits. It never
 * reads or logs the bridge bearer token; SSH authentication stays in the
 * user's normal SSH config/agent.
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import net from 'node:net'
import { join } from 'node:path'

const DEFAULT_BIND_ADDRESS = '127.0.0.1'
const DEFAULT_REMOTE_PORT = 13080
const PORT_POLL_MS = 15_000
const STABLE_RESET_MS = 60_000
const MIN_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 30_000

function configFilePath() {
  const explicit = String(process.env.DSHBOT_CLOUD_CONFIG ?? '').trim()
  if (explicit !== '') return explicit
  const dshHome = String(process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
  return join(dshHome, 'dshbot', 'bridge.json')
}

function readJsonConfig(path) {
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    return { error: `无法读取本地桥接配置 ${path}（${error?.code ?? '读取失败'}）。` }
  }
  try {
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: `本地桥接配置 ${path} 必须是 JSON 对象。` }
    }
    return parsed
  } catch {
    return { error: `本地桥接配置 ${path} 不是合法 JSON。` }
  }
}

function parseBoolean(value) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'boolean') return value
  const text = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(text)) return true
  if (['0', 'false', 'no', 'off'].includes(text)) return false
  return undefined
}

function normalizePort(value, fallback) {
  const port = Number(value ?? fallback)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
}

function isLoopbackHost(hostname) {
  const host = String(hostname ?? '').replace(/^\[|\]$/g, '').toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

function resolveTunnelConfig() {
  const file = readJsonConfig(configFilePath())
  if (file.error !== undefined) return { error: file.error }

  const fileTunnel = file.tunnel && typeof file.tunnel === 'object' && !Array.isArray(file.tunnel) ? file.tunnel : {}
  const envEnabled = parseBoolean(process.env.DSHBOT_TUNNEL_AUTOSTART)
  const enabled = envEnabled ?? parseBoolean(fileTunnel.enabled) ?? false
  if (enabled !== true) return { enabled: false }

  const cloudUrl = process.env.DSHBOT_CLOUD_URL ?? file.url ?? file.DSHBOT_CLOUD_URL
  let parsedUrl = null
  try {
    parsedUrl = cloudUrl ? new URL(String(cloudUrl)) : null
  } catch {
    parsedUrl = null
  }

  const sshAlias = String(
    process.env.DSHBOT_TUNNEL_SSH_ALIAS ?? fileTunnel.sshAlias ?? fileTunnel.server ?? '',
  ).trim()
  if (!/^[A-Za-z0-9][a-zA-Z0-9_.-]*$/.test(sshAlias)) {
    return { error: 'DSHBOT 隧道已启用，但 tunnel.sshAlias 缺失或不是合法的 SSH 主机别名。' }
  }

  const explicitLocalPort = normalizePort(
    process.env.DSHBOT_TUNNEL_LOCAL_PORT ?? fileTunnel.localPort,
    null,
  )
  let localPort = explicitLocalPort
  if (localPort === null && parsedUrl && isLoopbackHost(parsedUrl.hostname)) {
    localPort = normalizePort(parsedUrl.port, parsedUrl.protocol === 'https:' ? 443 : 80)
  }
  if (localPort === null && parsedUrl && !isLoopbackHost(parsedUrl.hostname)) {
    // A direct remote HTTPS origin does not use a local SSH forward.
    return { enabled: false }
  }
  if (localPort === null) localPort = DEFAULT_REMOTE_PORT

  const remotePort = normalizePort(
    process.env.DSHBOT_TUNNEL_REMOTE_PORT ?? fileTunnel.remotePort,
    DEFAULT_REMOTE_PORT,
  ) ?? DEFAULT_REMOTE_PORT

  return { enabled: true, sshAlias, localPort, remotePort }
}

export function startTunnelSupervisor(ctx = {}) {
  const logger = ctx.logger ?? {}
  const log = (level, message) => {
    try {
      logger[level]?.(`dshbot: ${message}`)
    } catch { /* logging must never stop supervision */ }
  }

  let config
  try {
    config = resolveTunnelConfig()
  } catch (error) {
    log('warn', `隧道配置读取失败：${error?.message ?? error}`)
    return () => {}
  }
  if (config.error !== undefined) {
    log('warn', config.error)
    return () => {}
  }
  if (config.enabled !== true) return () => {}

  const { sshAlias, localPort, remotePort } = config
  let stopped = false
  let child = null
  let restartTimer = null
  let pollTimer = null
  let stableTimer = null
  let backoff = MIN_BACKOFF_MS
  let externalLogged = false

  const clearTimer = (timer) => {
    if (timer !== null) clearTimeout(timer)
  }

  function stop() {
    if (stopped) return
    stopped = true
    clearTimer(restartTimer)
    clearTimer(pollTimer)
    clearTimer(stableTimer)
    restartTimer = null
    pollTimer = null
    stableTimer = null
    const proc = child
    child = null
    if (proc) {
      try { proc.kill() } catch { /* already gone */ }
    }
  }

  function scheduleRestart() {
    if (stopped || restartTimer !== null) return
    const delay = backoff
    restartTimer = setTimeout(() => {
      restartTimer = null
      void ensure()
    }, delay)
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
  }

  function schedulePoll() {
    if (stopped || pollTimer !== null) return
    pollTimer = setTimeout(() => {
      pollTimer = null
      void ensure()
    }, PORT_POLL_MS)
  }

  function isPortListening() {
    return new Promise((resolve) => {
      const socket = net.connect({ port: localPort, host: DEFAULT_BIND_ADDRESS })
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        try { socket.destroy() } catch { /* ignore */ }
        resolve(value)
      }
      socket.setTimeout(1_000)
      socket.once('connect', () => finish(true))
      socket.once('timeout', () => finish(false))
      socket.once('error', () => finish(false))
    })
  }

  function startChild() {
    if (stopped || child !== null) return
    const sshExe = process.platform === 'win32' ? 'ssh.exe' : 'ssh'
    const args = [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=12',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=30',
      '-o', 'ServerAliveCountMax=3',
      '-N',
      '-L', `${DEFAULT_BIND_ADDRESS}:${localPort}:${DEFAULT_BIND_ADDRESS}:${remotePort}`,
      sshAlias,
    ]

    let proc
    try {
      proc = spawn(sshExe, args, { windowsHide: true, stdio: 'ignore' })
    } catch (error) {
      log('warn', `无法启动 SSH 隧道：${error?.message ?? error}`)
      scheduleRestart()
      return
    }

    child = proc
    externalLogged = false
    const startedAt = Date.now()
    log('info', `SSH 隧道已启动（PID ${proc.pid}，本地端口 ${localPort} -> ${sshAlias}:${remotePort}）`)

    stableTimer = setTimeout(() => {
      if (child === proc) backoff = MIN_BACKOFF_MS
    }, STABLE_RESET_MS)

    proc.on('error', (error) => {
      if (child === proc) child = null
      clearTimer(stableTimer)
      stableTimer = null
      if (stopped) return
      log('warn', `SSH 隧道进程错误：${error?.message ?? error}`)
      scheduleRestart()
    })

    proc.on('exit', (code, signal) => {
      if (child === proc) child = null
      clearTimer(stableTimer)
      stableTimer = null
      if (stopped) return
      const livedMs = Date.now() - startedAt
      if (livedMs >= STABLE_RESET_MS) backoff = MIN_BACKOFF_MS
      const detail = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`
      log('warn', `SSH 隧道已退出（${detail}），${Math.round(backoff / 1000)}s 后尝试重连`)
      scheduleRestart()
    })
  }

  async function ensure() {
    if (stopped || child !== null || restartTimer !== null) return
    let listening = false
    try {
      listening = await isPortListening()
    } catch {
      listening = false
    }
    if (stopped || child !== null) return

    if (listening) {
      if (!externalLogged) {
        externalLogged = true
        log('info', `本地端口 ${localPort} 已有隧道监听；DSH 将在该进程退出后自动接管重连`)
      }
      schedulePoll()
      return
    }

    externalLogged = false
    startChild()
  }

  void ensure()
  return stop
}

export default startTunnelSupervisor
