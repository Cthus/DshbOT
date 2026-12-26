/**
 * Thin DSH-hosted bridge to the standalone Dot cloud service.
 *
 * The DSH process keeps only the UI; this module registers `/dshbot-api` and
 * forwards authenticated owner requests to the cloud service with its bearer
 * token. The token lives only in the DSH host: it is never put in a browser
 * response, URL, error detail or log. Forwarding is pinned to the configured
 * service address and never follows redirects.
 *
 * Configuration failures do not prevent the plugin from loading: authorized
 * requests get a 503 naming the missing/invalid variable so the panel can show
 * a clear diagnostic instead of failing on startup.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
    return String(pkg.version ?? '')
  } catch {
    return ''
  }
})()

function majorMinor(version) {
  const m = /^(\d+)\.(\d+)/.exec(String(version ?? '').trim())
  return m ? `${m[1]}.${m[2]}` : null
}

function versionsIncompatible(pluginVersion, cloudVersion) {
  const a = majorMinor(pluginVersion)
  const b = majorMinor(cloudVersion)
  return Boolean(a && b && a !== b)
}

const ROUTE = '/dshbot-api'
const DEFAULT_TIMEOUT_MS = 180_000
const DEFAULT_BODY_LIMIT = 4 * 1024 * 1024
// Local -> cloud file upload is base64 JSON: allow up to 16 MiB of body.
const FILE_UPLOAD_LIMIT = 16 * 1024 * 1024
// Chat images are sent as base64 JSON: allow up to four ~1 MiB images plus text.
const MESSAGE_BODY_LIMIT = 8 * 1024 * 1024
const BROWSER_UPGRADE_PATH = `${ROUTE}/browser/stream`
const UPSTREAM_OPEN_TIMEOUT_MS = 10_000
// Uplink JSON is limited to 64 KiB; downstream JPEG frames may be much larger
// than the JSON limit, so the upstream client accepts up to 4 MiB per message.
const UPGRADE_UPLINK_LIMIT = 64 * 1024
const UPGRADE_FRAME_LIMIT = 4 * 1024 * 1024
const UPGRADE_STATUS_TEXT = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
}

/**
 * Load the declared `ws` dependency lazily. A host without upgrade support
 * never needs it; a package copied without node_modules must still load its
 * HTTP bridge and report the upgrade requirement instead of crashing.
 */
function loadWs() {
  try {
    const mod = require('ws')
    if (mod?.WebSocket && mod?.WebSocketServer) return mod
  } catch { /* dependency unavailable: HTTP-only fallback host */ }
  return null
}

/** Write a minimal HTTP rejection on a raw upgrade socket, then close it. */
function rejectUpgrade(socket, status, body) {
  const payload = Buffer.from(JSON.stringify(body))
  const head = [
    `HTTP/1.1 ${status} ${UPGRADE_STATUS_TEXT[status] ?? 'Error'}`,
    'content-type: application/json; charset=utf-8',
    'cache-control: no-store',
    `content-length: ${payload.length}`,
    'connection: close',
    '',
    '',
  ].join('\r\n')
  try {
    socket.write(head)
    socket.write(payload)
  } catch { /* socket already gone */ }
  try { socket.end() } catch { /* ignore */ }
  try { socket.destroy() } catch { /* ignore */ }
}

function parsedUrl(value) {
  try {
    return new URL(value, 'http://dshbot.invalid')
  } catch {
    return null
  }
}

/**
 * Same-origin check for an upgrade. The Host the page was served from is the
 * default trusted origin; external origins must be named explicitly (for a
 * reverse proxy or embedded deployment), never inferred from a query.
 */
function trustedOrigin(req, trustedOrigins) {
  const origin = req.headers?.origin
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return false
  const host = req.headers?.host
  if (typeof host === 'string' && host !== '') {
    const parsed = parsedUrl(origin)
    if (parsed && parsed.origin === origin && (parsed.host === host) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      return true
    }
  }
  return trustedOrigins.includes(origin)
}

/** Exactly one validated local dotId is forwarded upstream. */
function upgradeDotId(url) {
  const values = url.searchParams.getAll('dotId')
  if (values.length !== 1) return ''
  const value = values[0]
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(value)) return ''
  return value
}

/** Rewrite a ws-v2 capability when the DSH host cannot accept upgrades. */
function rewriteTransportResponse(payload, contentType) {
  if (!/json/i.test(contentType ?? '')) return { payload, changed: false }
  let data
  try {
    data = JSON.parse(payload.toString('utf8'))
  } catch {
    return { payload, changed: false }
  }
  let changed = false
  const rewrite = (node, depth) => {
    if (node === null || typeof node !== 'object' || depth > 6) return
    if (Array.isArray(node)) {
      for (const item of node) rewrite(item, depth + 1)
      return
    }
    if (node.browserTransport === 'ws-v2') {
      node.browserTransport = 'upgrade-required'
      node.browserTransportError = '当前 DSH 宿主不支持 WebSocket 升级，无法使用实时浏览器面板；请更新 DSH 宿主。不会回退到旧版 HTTP 写入。'
      node.browserHostUpgrade = false
      changed = true
    }
    for (const value of Object.values(node)) rewrite(value, depth + 1)
  }
  rewrite(data, 0)
  if (!changed) return { payload, changed: false }
  return { payload: Buffer.from(JSON.stringify(data)), changed: true }
}

function toWebSocketUrl(baseUrl, pathname, searchParams) {
  const url = new URL(baseUrl + pathname)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.search = ''
  for (const [key, value] of searchParams) url.searchParams.append(key, value)
  return url
}

/**
 * Connect as a WebSocket client to the configured cloud service. The bearer
 * token is only ever placed in this upstream handshake, never downstream.
 */
function openUpstream(url, token, timeoutMs, WebSocketCtor, onEarlyMessage) {
  return new Promise((resolve, reject) => {
    let settled = false
    let ws
    let timer
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    timer = setTimeout(() => {
      try { ws?.terminate() } catch { /* ignore */ }
      settle(reject, { status: 504, code: 'cloud_timeout', error: '连接云端浏览器流超时。请检查网络或隧道后重试。' })
    }, timeoutMs)
    timer.unref?.()
    try {
      ws = new WebSocketCtor(url, {
        headers: { authorization: `Bearer ${token}` },
        perMessageDeflate: false,
        handshakeTimeout: timeoutMs,
        maxPayload: UPGRADE_FRAME_LIMIT,
        followRedirects: false,
      })
    } catch {
      settle(reject, { status: 502, code: 'cloud_unreachable', error: '无法连接独立云端服务。请检查 DSHBOT_CLOUD_URL 与网络。' })
      return
    }
    // Attach this before awaiting open: an upstream hello/frame can arrive in
    // the same network chunk as the upgrade response and must not be lost
    // while the downstream socket is still being upgraded.
    if (typeof onEarlyMessage === 'function') {
      ws.on('message', (data, isBinary) => {
        try { onEarlyMessage(data, isBinary) } catch { /* ignore */ }
      })
    }
    ws.once('open', () => settle(resolve, ws))
    ws.once('unexpected-response', (_req, res) => {
      const status = res?.statusCode ?? 0
      res?.resume?.()
      const auth = status === 401 || status === 403
      settle(reject, {
        status: auth ? 502 : status === 503 ? 503 : 502,
        code: auth ? 'cloud_credentials_rejected' : 'browser_stream_unavailable',
        upstreamStatus: status,
        error: auth
          ? `云端服务拒绝了浏览器流凭据（HTTP ${status}），请检查 DSHBOT_CLOUD_TOKEN 是否正确；这不是 DSH 登录失效。`
          : `云端浏览器流不可用（HTTP ${status}）。请检查云端浏览器服务、v2 配置与 DSHBOT_BROWSER_STREAM。`,
      })
      try { ws.terminate() } catch { /* ignore */ }
    })
    ws.once('error', (error) => {
      const message = String(error?.message ?? error)
      const code = error?.code === 'ETIMEDOUT' || /timeout/i.test(message) ? 'cloud_timeout' : 'cloud_unreachable'
      settle(reject, {
        status: code === 'cloud_timeout' ? 504 : 502,
        code,
        error: code === 'cloud_timeout'
          ? '连接云端浏览器流超时。请检查网络或隧道后重试。'
          : '无法连接独立云端服务。请检查 DSHBOT_CLOUD_URL 与网络。',
      })
    })
  })
}

function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function fail(res, status, body) {
  if (res.headersSent) {
    res.end()
    return
  }
  json(res, status, body)
}

async function readBody(req, limit = 4 * 1024 * 1024) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      const error = new Error('请求体过大')
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return undefined
  return Buffer.concat(chunks)
}

function requestPath(req) {
  const raw = String(req.url ?? '/')
  if (raw.startsWith(ROUTE)) return raw
  return `${ROUTE}${raw.startsWith('/') ? raw : `/${raw}`}`
}

/**
 * Validate DSHBOT_CLOUD_URL / DSHBOT_CLOUD_TOKEN. Returns either a usable
 * config or a diagnostic naming the variable(s) to fix; never echoes values.
 */
const DEFAULT_CONFIG_FILE = 'bridge.json'

/**
 * Runtime config can come from the DSH host environment or from a user-local
 * JSON file. Resolving it on every request lets the panel's retry button pick
 * up a newly written file without restarting DSH. Environment values still take
 * precedence so existing deployments keep working unchanged.
 */
function configFilePath(options = {}) {
  const explicit = String(options.configPath ?? process.env.DSHBOT_CLOUD_CONFIG ?? '').trim()
  if (explicit !== '') return explicit
  const dshHome = String(process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
  return join(dshHome, 'dshbot', DEFAULT_CONFIG_FILE)
}

function readConfigFile(path) {
  if (path === '') return {}
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    return { error: `无法读取本地桥接配置 ${path}（${error?.code ?? '读取失败'}）。` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { error: `本地桥接配置 ${path} 不是合法的 JSON。` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: `本地桥接配置 ${path} 必须是包含 url 与 token 的 JSON 对象。` }
  }
  return {
    url: parsed.url ?? parsed.DSHBOT_CLOUD_URL,
    token: parsed.token ?? parsed.DSHBOT_CLOUD_TOKEN,
  }
}

function currentConfig(options = {}) {
  const file = readConfigFile(configFilePath(options))
  const envUrl = options.url ?? process.env.DSHBOT_CLOUD_URL
  const envToken = options.token ?? process.env.DSHBOT_CLOUD_TOKEN
  const url = envUrl !== undefined ? envUrl : file.url
  const token = envToken !== undefined ? envToken : file.token
  if (file.error !== undefined && envUrl === undefined && envToken === undefined) {
    return { error: file.error, missing: ['DSHBOT_CLOUD_URL', 'DSHBOT_CLOUD_TOKEN'] }
  }
  return resolveConfig(url, token)
}

function resolveConfig(url, token) {
  const rawUrl = String(url ?? '').trim()
  const rawToken = String(token ?? '')
  const problems = []
  let base = null
  if (rawUrl === '') {
    problems.push({ name: 'DSHBOT_CLOUD_URL', message: '缺少 DSHBOT_CLOUD_URL（独立 Dot 服务地址，例如 http://127.0.0.1:13080）' })
  } else {
    let parsed
    try {
      parsed = new URL(rawUrl)
    } catch {
      parsed = null
    }
    if (parsed === null) {
      problems.push({ name: 'DSHBOT_CLOUD_URL', message: 'DSHBOT_CLOUD_URL 格式非法：需要 http:// 或 https:// 开头的服务地址' })
    } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      problems.push({ name: 'DSHBOT_CLOUD_URL', message: 'DSHBOT_CLOUD_URL 必须使用 http:// 或 https://' })
    } else if (parsed.username !== '' || parsed.password !== '') {
      problems.push({ name: 'DSHBOT_CLOUD_URL', message: 'DSHBOT_CLOUD_URL 不能包含用户名或密码' })
    } else if (parsed.search !== '' || parsed.hash !== '') {
      problems.push({ name: 'DSHBOT_CLOUD_URL', message: 'DSHBOT_CLOUD_URL 不能带查询参数或片段' })
    } else {
      const path = parsed.pathname.replace(/\/+$/, '')
      base = { baseUrl: parsed.origin + path, origin: parsed.origin, prefix: `${path}${ROUTE}` }
    }
  }
  if (rawToken.trim() === '') {
    problems.push({ name: 'DSHBOT_CLOUD_TOKEN', message: 'DSHBOT_CLOUD_TOKEN 为空（需要与云端服务的 DSHBOT_API_TOKEN 一致）' })
  }
  if (problems.length > 0) {
    return {
      error: `云端桥接配置不完整：${problems.map((problem) => problem.message).join('；')}。`,
      missing: problems.map((problem) => problem.name),
    }
  }
  return { ...base, token: rawToken }
}

export function applyCloudBridge(ctx, options = {}) {
  const webServer = ctx?.webServer
  if (!webServer || typeof webServer.register !== 'function') {
    ctx?.logger?.warn?.('dshbot: DSH host has no webServer, cloud bridge not registered')
    return
  }
  const configOptions = { url: options.url, token: options.token, configPath: options.configPath }
  const initialConfig = currentConfig(configOptions)
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : (Number.isFinite(Number(process.env.DSHBOT_CLOUD_TIMEOUT_MS)) && Number(process.env.DSHBOT_CLOUD_TIMEOUT_MS) > 0
      ? Number(process.env.DSHBOT_CLOUD_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS)
  if (initialConfig.error !== undefined) {
    ctx?.logger?.warn?.('dshbot: ' + initialConfig.error)
  }
  const canRegisterUpgrade = typeof webServer.registerUpgrade === 'function'
  const wsLib = canRegisterUpgrade ? loadWs() : null
  const upgradeSupported = canRegisterUpgrade && wsLib !== null
  const WebSocket = wsLib?.WebSocket
  const WebSocketServer = wsLib?.WebSocketServer
  const trustedOrigins = [
    ...(Array.isArray(options.trustedOrigins) ? options.trustedOrigins : []),
    ...String(process.env.DSHBOT_TRUSTED_ORIGINS ?? '').split(','),
  ].map(value => String(value).trim()).filter(Boolean)
  const downWss = upgradeSupported
    ? new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: UPGRADE_UPLINK_LIMIT })
    : null
  /** @type {Set<{client: WebSocket, upstream: WebSocket, abort?: () => void}>} */
  const activePairs = new Set()
  const closePair = (pair, code = 1000, reason = 'bridge closed') => {
    if (pair.cleaned) return
    pair.cleaned = true
    activePairs.delete(pair)
    try { pair.abort?.() } catch { /* ignore */ }
    for (const socket of [pair.client, pair.upstream]) {
      try {
        if (socket.readyState === WebSocket.OPEN) socket.close(code, reason)
        else if (socket.readyState !== WebSocket.CLOSED) socket.terminate()
      } catch { /* ignore */ }
    }
  }
  const shutdownUpgrades = () => {
    for (const pair of [...activePairs]) closePair(pair, 1001, 'plugin unloaded')
    activePairs.clear()
    try { downWss?.close() } catch { /* ignore */ }
  }

  const handler = async (req, res, peer) => {
    let admitted = peer
    if (admitted === undefined) {
      const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
      const admission = connection?.admit?.(req)
      if (!admission?.peer || admission.rejection) {
        return json(res, admission?.rejection === 403 ? 403 : 401, { error: 'unauthorized' })
      }
      admitted = admission.peer
    }
    if (admitted?.principal?.kind !== 'owner' || admitted.signal?.aborted) {
      return json(res, 403, { error: 'forbidden' })
    }
    const routePath = requestPath(req).split('?')[0]
    if (routePath === `${ROUTE}/bridge/status` && (req.method ?? 'GET') === 'GET') {
      const envUrl = configOptions.url ?? process.env.DSHBOT_CLOUD_URL
      const envToken = configOptions.token ?? process.env.DSHBOT_CLOUD_TOKEN
      const hasEnv = envUrl !== undefined || envToken !== undefined
      const cfg = currentConfig(configOptions)
      let cloudVersion = null
      let reachable = false
      if (cfg.error === undefined) {
        try {
          const healthRes = await fetch(`${cfg.baseUrl}/dshbot-health`, {
            method: 'GET',
            redirect: 'manual',
            signal: AbortSignal.timeout(2_500),
          })
          if (healthRes.ok) {
            const hData = await healthRes.json().catch(() => null)
            reachable = hData?.plugin === 'dshbot'
            cloudVersion = typeof hData?.version === 'string' ? hData.version : null
          }
        } catch { /* cloud unreachable or slow */ }
      }
      return json(res, 200, {
        configured: cfg.error === undefined,
        url: cfg.error === undefined ? cfg.baseUrl : null,
        source: hasEnv ? 'env' : (cfg.error === undefined ? 'file' : 'none'),
        pluginVersion: PLUGIN_VERSION || null,
        cloudVersion,
        reachable,
        versionMismatch: versionsIncompatible(PLUGIN_VERSION, cloudVersion),
      })
    }
    if (routePath === `${ROUTE}/bridge/config` && (req.method ?? 'GET') === 'POST') {
      let rawBody
      try {
        rawBody = await readBody(req, 16 * 1024)
      } catch (error) {
        return json(res, error.status === 413 ? 413 : 400, { error: error.message })
      }
      let input
      try {
        input = JSON.parse(rawBody ? rawBody.toString('utf8') : '{}')
      } catch {
        return json(res, 400, { error: '请求体必须是合法 JSON' })
      }
      const resolved = resolveConfig(input?.url, input?.token)
      if (resolved.error !== undefined) {
        return json(res, 400, { error: resolved.error, code: 'invalid_config', missing: resolved.missing })
      }
      let cloudVersion = null
      try {
        const healthRes = await fetch(`${resolved.baseUrl}/dshbot-health`, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(8_000),
        })
        if (healthRes.status >= 300 && healthRes.status < 400) {
          return json(res, 502, { error: '目标地址返回了重定向，请直接填写最终的云端服务地址。', code: 'cloud_redirect_refused' })
        }
        if (!healthRes.ok) {
          return json(res, 502, { error: `无法验证目标服务健康状态（HTTP ${healthRes.status}）。`, code: 'cloud_unreachable' })
        }
        const hData = await healthRes.json().catch(() => null)
        if (hData?.plugin !== 'dshbot') {
          return json(res, 502, { error: '该地址不是 DshbOT 云端服务（/dshbot-health 返回不匹配）。', code: 'cloud_unreachable' })
        }
        cloudVersion = typeof hData?.version === 'string' ? hData.version : null
      } catch {
        return json(res, 502, { error: '无法连接目标地址，请检查 URL、网络或 SSH 隧道是否已开启。', code: 'cloud_unreachable' })
      }
      try {
        const stateRes = await fetch(`${resolved.baseUrl}${ROUTE}/state`, {
          method: 'GET',
          headers: { authorization: `Bearer ${resolved.token}` },
          redirect: 'manual',
          signal: AbortSignal.timeout(8_000),
        })
        if (stateRes.status === 401 || stateRes.status === 403) {
          return json(res, 502, { error: '云端服务拒绝了该 Token，请确认与云端 DSHBOT_API_TOKEN 一致。', code: 'cloud_credentials_rejected' })
        }
        if (!stateRes.ok) {
          return json(res, 502, { error: `鉴权探测失败（HTTP ${stateRes.status}）。`, code: 'cloud_unreachable' })
        }
      } catch {
        return json(res, 502, { error: '验证 Token 时连接云端失败。', code: 'cloud_unreachable' })
      }
      const targetPath = configFilePath(configOptions)
      try {
        mkdirSync(dirname(targetPath), { recursive: true })
        writeFileSync(targetPath, JSON.stringify({ url: resolved.baseUrl, token: resolved.token }, null, 2) + '\n', { mode: 0o600 })
        try { chmodSync(targetPath, 0o600) } catch { /* windows ACL handled by user profile */ }
      } catch (error) {
        return json(res, 500, { error: `写入本地配置文件失败：${error?.code ?? error?.message ?? '未知错误'}` })
      }
      const overriddenByEnv = process.env.DSHBOT_CLOUD_URL !== undefined || process.env.DSHBOT_CLOUD_TOKEN !== undefined
      return json(res, 200, {
        ok: true,
        url: resolved.baseUrl,
        cloudVersion,
        pluginVersion: PLUGIN_VERSION || null,
        versionMismatch: versionsIncompatible(PLUGIN_VERSION, cloudVersion),
        overriddenByEnv,
      })
    }
    const config = currentConfig(configOptions)
    if (config.error !== undefined) {
      return json(res, 503, {
        error: config.error,
        code: 'cloud_not_configured',
        missing: config.missing,
      })
    }
    let body
    try {
      const path = requestPath(req).split('?')[0]
      const bodyLimit = path === `${ROUTE}/message` ? MESSAGE_BODY_LIMIT
        : path === `${ROUTE}/files/upload` ? FILE_UPLOAD_LIMIT : DEFAULT_BODY_LIMIT
      body = await readBody(req, bodyLimit)
    } catch (error) {
      return json(res, error.status === 413 ? 413 : 400, { error: error.message })
    }

    // Pin the target to the configured service: validated path/query only.
    let target
    try {
      target = new URL(config.baseUrl + requestPath(req))
      if (target.origin !== config.origin
        || !(target.pathname === config.prefix || target.pathname.startsWith(`${config.prefix}/`) || target.pathname.startsWith(`${config.prefix}?`))) {
        throw new Error('path outside bridge prefix')
      }
    } catch {
      return json(res, 400, { error: '非法的桥接请求路径' })
    }

    const headers = { authorization: `Bearer ${config.token}` }
    const accept = req.headers?.accept
    if (accept) headers.accept = accept
    if (req.headers?.['content-type']) headers['content-type'] = req.headers['content-type']
    else if (body !== undefined) headers['content-type'] = 'application/json'

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
    let upstream
    let payload
    try {
      upstream = await fetch(target.href, {
        method: req.method ?? 'GET',
        headers,
        body: body === undefined ? undefined : body,
        // Never follow a redirect: doing so could forward the bearer credential
        // to another origin. A redirect is reported instead.
        redirect: 'manual',
        signal: controller.signal,
      })
      if (upstream.status >= 300 && upstream.status < 400) {
        payload = Buffer.from(await upstream.arrayBuffer().catch(() => new ArrayBuffer(0)))
        return fail(res, 502, {
          error: '云端服务返回了重定向，桥接拒绝跟随到其他地址；请检查 DSHBOT_CLOUD_URL 是否指向正确的服务地址。',
          code: 'cloud_redirect_refused',
          upstreamStatus: upstream.status,
        })
      }
      payload = Buffer.from(await upstream.arrayBuffer())
    } catch (error) {
      if (controller.signal.aborted) {
        ctx?.logger?.warn?.('dshbot: 云端桥接请求超时')
        return fail(res, 504, {
          error: '连接云端服务超时。请检查网络或隧道后重试；写请求可能已被云端受理，不要自动重复提交，可先在对话里确认结果。',
          code: 'cloud_timeout',
          retry: true,
        })
      }
      ctx?.logger?.warn?.('dshbot: 云端桥接请求失败：' + String(error?.message ?? error))
      return fail(res, 502, {
        error: '无法连接独立云端服务。请检查 DSHBOT_CLOUD_URL、网络或隧道后重试；写请求可能已被云端受理，不要自动重复提交，可先在对话里确认结果。',
        code: 'cloud_unreachable',
        retry: true,
      })
    } finally {
      clearTimeout(timer)
    }

    // A cloud-side credential rejection is a bridge configuration problem, not
    // a DSH login failure. Returning 401/403 here would make the UI treat the
    // DSH session as signed out and invite a login loop, so report it as 502
    // with an explicit diagnostic (and never include either token).
    if (upstream.status === 401 || upstream.status === 403) {
      ctx?.logger?.warn?.(`dshbot: 云端服务拒绝了桥接凭据（HTTP ${upstream.status}），请检查 DSHBOT_CLOUD_TOKEN`)
      return fail(res, 502, {
        error: `云端服务拒绝了桥接凭据（HTTP ${upstream.status}）。请检查 DSHBOT_CLOUD_TOKEN 是否与云端服务的 DSHBOT_API_TOKEN 一致；这不是 DSH 登录失效，无需重新登录 DSH。`,
        code: 'cloud_credentials_rejected',
        upstreamStatus: upstream.status,
      })
    }
    if (res.headersSent) return res.end()
    let finalPayload = payload
    const contentType = upstream.headers.get('content-type') ?? 'application/json; charset=utf-8'
    // An old host without upgrade support must not be told to use ws-v2 and
    // must not silently fall back to HTTP writes; surface the host upgrade
    // requirement on capability responses instead.
    if (!upgradeSupported) {
      const rewritten = rewriteTransportResponse(payload, contentType)
      finalPayload = rewritten.payload
    }
    const responseHeaders = {
      'content-type': contentType,
      'cache-control': 'no-store',
      'content-length': finalPayload.length,
    }
    if (PLUGIN_VERSION) responseHeaders['x-dshbot-plugin-version'] = PLUGIN_VERSION
    if (routePath === `${ROUTE}/state` && contentType.includes('application/json')) {
      try {
        const parsed = JSON.parse(finalPayload.toString('utf8'))
        const cloudVer = typeof parsed?.version === 'string' ? parsed.version : null
        if (cloudVer) {
          responseHeaders['x-dshbot-cloud-version'] = cloudVer
          if (versionsIncompatible(PLUGIN_VERSION, cloudVer)) {
            responseHeaders['x-dshbot-version-mismatch'] = '1'
          }
        }
      } catch { /* ignore non-JSON payload */ }
    }
    res.writeHead(upstream.status, responseHeaders)
    res.end(finalPayload)
  }
  const registration = { kind: 'prefix', path: ROUTE, auth: 'required', handler }
  if (typeof ctx.effect === 'function') ctx.effect(() => webServer.register(registration), 'dshbot.cloudBridge()')
  else webServer.register(registration)

  /**
   * Same-origin WebSocket bridge. The downstream socket belongs to the DSH
   * host and must be upgraded here; upstream is opened first with the bearer
   * token, so no unauthenticated or buffered messages reach the cloud.
   */
  const handleUpgrade = async (req, socket, head, peer) => {
    socket.on('error', () => {})
    try {
      if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted) {
        rejectUpgrade(socket, 403, { error: 'forbidden' })
        return
      }
      const url = parsedUrl(req.url ?? '/')
      if (!url || url.pathname !== BROWSER_UPGRADE_PATH) {
        rejectUpgrade(socket, 404, { error: 'unknown route' })
        return
      }
      const dotId = upgradeDotId(url)
      if (dotId === '') {
        rejectUpgrade(socket, 400, { error: '缺少、重复或非法的 dotId', code: 'bad-dot' })
        return
      }
      if (!trustedOrigin(req, trustedOrigins)) {
        rejectUpgrade(socket, 403, { error: 'forbidden origin', code: 'bad-origin' })
        return
      }
      const config = currentConfig(configOptions)
      if (config.error !== undefined) {
        rejectUpgrade(socket, 503, {
          error: config.error,
          code: 'cloud_not_configured',
          missing: config.missing,
        })
        return
      }
      const upstreamUrl = toWebSocketUrl(config.baseUrl, BROWSER_UPGRADE_PATH, [['dotId', dotId]])
      const earlyUpstream = []
      const upstream = await openUpstream(upstreamUrl.href, config.token, UPSTREAM_OPEN_TIMEOUT_MS, WebSocket,
        (data, isBinary) => earlyUpstream.push({ data: Buffer.from(data), isBinary: isBinary === true }))
      if (socket.destroyed || peer.signal?.aborted || upstream.readyState !== WebSocket.OPEN) {
        try { upstream.terminate() } catch { /* ignore */ }
        return
      }
      try {
        downWss.handleUpgrade(req, socket, head, (client) => {
          const pair = { client, upstream, cleaned: false, abort: undefined }
          activePairs.add(pair)
          const onAbort = () => closePair(pair, 1008, 'owner revoked')
          pair.abort = () => {
            try { peer.signal?.removeEventListener('abort', onAbort) } catch { /* ignore */ }
          }
          try { peer.signal?.addEventListener('abort', onAbort, { once: true }) } catch { /* ignore */ }

          const forward = (target, data, isBinary) => {
            if (!target || target.readyState !== WebSocket.OPEN) return
            try {
              if (isBinary) target.send(Buffer.isBuffer(data) ? data : Buffer.from(data), { binary: true })
              else target.send(Buffer.isBuffer(data) ? data.toString('utf8') : String(data))
            } catch { /* closing */ }
          }
          client.on('message', (data, isBinary) => forward(upstream, data, isBinary))
          // Replace the early buffering listener and flush anything that
          // arrived before the downstream socket became writable.
          upstream.removeAllListeners('message')
          upstream.on('message', (data, isBinary) => forward(client, data, isBinary))
          for (const item of earlyUpstream.splice(0)) forward(client, item.data, item.isBinary)
          client.on('close', () => closePair(pair, 1000, 'panel closed'))
          client.on('error', () => closePair(pair, 1011, 'client error'))
          upstream.on('close', (code) => closePair(pair, code === 1000 ? 1000 : 1011, 'upstream closed'))
          upstream.on('error', () => closePair(pair, 1011, 'upstream error'))
        })
      } catch (error) {
        try { upstream.terminate() } catch { /* ignore */ }
        ctx?.logger?.warn?.('dshbot: 升级本地连接失败：' + String(error?.message ?? error))
        rejectUpgrade(socket, 502, { error: '无法建立浏览器流连接', code: 'browser_stream_unavailable' })
      }
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 502
      const body = {
        error: String(error?.error ?? error?.message ?? '云端浏览器流不可用'),
        code: typeof error?.code === 'string' ? error.code : 'browser_stream_unavailable',
        ...(error?.upstreamStatus === undefined ? {} : { upstreamStatus: error.upstreamStatus }),
      }
      ctx?.logger?.warn?.('dshbot: 云端浏览器流建连失败：' + body.error)
      rejectUpgrade(socket, status, body)
    }
  }

  if (upgradeSupported) {
    const upgradeRegistration = { path: BROWSER_UPGRADE_PATH, auth: 'required', handler: handleUpgrade }
    const registerUpgrade = () => {
      const remove = webServer.registerUpgrade(upgradeRegistration)
      return () => {
        try { remove?.() } catch { /* ignore */ }
        shutdownUpgrades()
      }
    }
    if (typeof ctx.effect === 'function') ctx.effect(registerUpgrade, 'dshbot.cloudBrowserUpgrade()')
    else registerUpgrade()
  } else {
    ctx?.logger?.info?.('dshbot: 当前 DSH 宿主不支持 WebSocket 升级，实时浏览器面板不可用；不会回退为旧版 HTTP 写入')
  }
}

export default applyCloudBridge
