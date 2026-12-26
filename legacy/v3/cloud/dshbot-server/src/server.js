import { randomBytes } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, normalize } from 'node:path'

import { WebSocketServer } from 'ws'

import { AuthLimiter, TicketStore, createKeyRecord, importKeyRecord, parseKey, verifyKey } from './auth.js'
import { BAD_URL_TEXT, BrowserManager, validatePageAction } from './browser.js'
import { MAX_EARLY_MESSAGES, JSON_LIMIT, ERROR_TEXT, statusForCode } from './protocol.js'
import { createStreamGateway } from './stream.js'
import { VIEWPORT, dotListIncludes, normalizeDotList, resolveConfig } from './config.js'
import { Store } from './store.js'

const VERSION = '0.1.0'
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(payload)
}

async function readJson(req, limit = 64 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

function publicKey(record) {
  return {
    id: record.id,
    name: record.name,
    scope: record.scope,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt ?? null,
  }
}

function publicDot(dot) {
  return { id: dot.id, name: dot.name, emoji: dot.emoji ?? '', createdAt: dot.createdAt }
}

function normalizeDot(body) {
  const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 40) : ''
  if (!name) throw new Error('dot 需要一个名字')
  const emoji = typeof body?.emoji === 'string' ? [...body.emoji.trim()].slice(0, 2).join('') : ''
  return { name, emoji }
}

function versionFromBody(body) {
  if (!body || typeof body !== 'object') return null
  const { sessionId, epoch, document } = body
  if (typeof sessionId !== 'string' || sessionId === '') return null
  if (!Number.isInteger(epoch) || !Number.isInteger(document)) return null
  return { sessionId, epoch, document }
}

function versionFromQuery(url) {
  if (!url.searchParams.has('sessionId') || !url.searchParams.has('epoch') || !url.searchParams.has('document')) return null
  const sessionId = url.searchParams.get('sessionId') ?? ''
  const epoch = Number(url.searchParams.get('epoch'))
  const document = Number(url.searchParams.get('document'))
  if (sessionId === '' || !Number.isInteger(epoch) || !Number.isInteger(document)) return null
  return { sessionId, epoch, document }
}

async function bootstrapAdminKey(store, config, log) {
  let provided = config.adminKey.trim()
  if (!provided && config.adminKeyFile) {
    provided = (await readFile(config.adminKeyFile, 'utf8')).trim()
  }
  if (provided) {
    const parsed = parseKey(provided)
    if (!parsed) throw new Error('DSHBOT_ADMIN_KEY 格式不对，应形如 dshbot_xxxxxxxx_<secret>')
    if (!store.state.keys.some((key) => key.id === parsed.id)) {
      const { record } = importKeyRecord(provided, { name: 'bootstrap', scope: 'admin' })
      store.state.keys.push(record)
      await store.save()
      log('[dshbot] 已导入 DSHBOT_ADMIN_KEY 作为管理员密钥')
    }
    return
  }
  if (store.state.keys.some((key) => key.scope === 'admin')) return
  const { record, key } = createKeyRecord({ name: 'bootstrap', scope: 'admin' })
  store.state.keys.push(record)
  await store.save()
  log('='.repeat(72))
  log('[dshbot] 首次启动，已生成管理员密钥。这一行只出现一次，请立刻保存。')
  log(`[dshbot] ${key}`)
  log('='.repeat(72))
}

export async function createDshbotServer(overrides = {}, { log = console.log } = {}) {
  const config = { ...resolveConfig(), ...overrides }
  config.streamV2Dots = normalizeDotList(config.streamV2Dots)
  const store = await new Store(config.dataDir).load()
  const tickets = new TicketStore({ ttlMs: config.ticketTtlMs })
  const limiter = new AuthLimiter()
  const browsers = new BrowserManager({
    profilesDir: join(config.dataDir, 'profiles'),
    idleMs: config.idleMs,
    humanIdleMs: config.humanIdleMs,
    chromiumPath: config.chromiumPath,
    candidates: config.candidates,
    sandbox: config.sandbox,
    allowLocal: config.allowLocal,
    launch: config.launch,
    streamV2Dots: config.streamV2Dots,
    highWaterBytes: config.frameHighWaterBytes,
    slowViewerMs: config.slowViewerMs,
    maxViewers: config.maxViewers,
    inputRatePerSecond: config.inputRatePerSecond,
    navCommitTimeoutMs: config.navCommitTimeoutMs,
    navLoadTimeoutMs: config.navLoadTimeoutMs,
    inputWaitTimeoutMs: config.inputWaitTimeoutMs,
    log,
  })
  const isV2 = (dotId) => dotListIncludes(config.streamV2Dots, dotId)

  await bootstrapAdminKey(store, config, log)
  const keysById = () => new Map(store.state.keys.map((key) => [key.id, key]))
  const findDot = (id) => store.state.dots.find((dot) => dot.id === id) ?? null

  function authenticate(req) {
    const header = String(req.headers.authorization ?? '')
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!token) return null
    const record = verifyKey(token, keysById())
    if (!record) return null
    const stamp = record.lastUsedAt ? Date.parse(record.lastUsedAt) : 0
    if (Date.now() - stamp > 60_000) {
      record.lastUsedAt = new Date().toISOString()
      store.save().catch(() => {})
    }
    return record
  }

  function browserError(res, error) {
    const code = typeof error?.code === 'string' ? error.code : undefined
    const status = Number.isInteger(error?.status)
      ? error.status
      : code
        ? statusForCode(code)
        : error?.name === 'TimeoutError' ? 504 : 400
    const body = { error: error?.message ?? '请求失败' }
    if (code) body.code = code
    else if (error?.name === 'TimeoutError') body.code = 'timeout'
    if (error?.state !== undefined) body.state = error.state
    return json(res, status, body)
  }

  function cors(req, res) {
    if (!config.webOrigin) return
    const origin = String(req.headers.origin ?? '')
    if (origin !== config.webOrigin) return
    res.setHeader('access-control-allow-origin', origin)
    res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS')
    res.setHeader('access-control-allow-headers', 'authorization, content-type')
    res.setHeader('vary', 'origin')
  }

  async function serveStatic(res, pathname) {
    const relative = pathname === '/' ? 'index.html' : pathname.slice(1)
    const target = normalize(join(config.publicDir, relative))
    if (!target.startsWith(config.publicDir)) return json(res, 404, { error: 'not found' })
    try {
      const info = await stat(target)
      if (!info.isFile()) throw new Error('not a file')
      const body = await readFile(target)
      res.writeHead(200, {
        'content-type': CONTENT_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream',
        'content-length': body.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
      })
      res.end(body)
    } catch {
      json(res, 404, { error: 'not found' })
    }
  }

  async function handleApi(req, res, url, principal) {
    const parts = url.pathname.split('/').filter(Boolean)
    const [, resource, id, action] = parts
    const admin = principal.scope === 'admin'

    if (resource === 'me') {
      return json(res, 200, { key: publicKey(principal), dots: store.state.dots.map(publicDot) })
    }

    if (resource === 'keys') {
      if (!admin) return json(res, 403, { error: '需要管理员密钥' })
      if (req.method === 'GET' && !id) {
        return json(res, 200, { keys: store.state.keys.map(publicKey) })
      }
      if (req.method === 'POST' && !id) {
        const body = await readJson(req)
        const { record, key } = createKeyRecord({
          name: body.name ?? 'device',
          scope: body.scope === 'admin' ? 'admin' : 'device',
        })
        store.state.keys.push(record)
        await store.save()
        log(`[dshbot] 已创建${record.scope === 'admin' ? '管理员' : '设备'}密钥 ${record.id}`)
        return json(res, 201, { key, record: publicKey(record) })
      }
      if (req.method === 'DELETE' && id) {
        const index = store.state.keys.findIndex((entry) => entry.id === id)
        if (index < 0) return json(res, 404, { error: '没有这个密钥' })
        const record = store.state.keys[index]
        const admins = store.state.keys.filter((entry) => entry.scope === 'admin')
        if (record.scope === 'admin' && admins.length <= 1) {
          return json(res, 409, { error: '不能删掉最后一个管理员密钥' })
        }
        store.state.keys.splice(index, 1)
        await store.save()
        return json(res, 200, { ok: true })
      }
      return json(res, 405, { error: 'unsupported' })
    }

    if (resource === 'dots') {
      if (req.method === 'GET' && !id) {
        return json(res, 200, { dots: store.state.dots.map(publicDot) })
      }
      if (req.method === 'POST' && !id) {
        if (!admin) return json(res, 403, { error: '需要管理员密钥' })
        const { name, emoji } = normalizeDot(await readJson(req))
        const dot = {
          id: randomBytes(4).toString('hex'),
          name,
          emoji,
          createdAt: new Date().toISOString(),
        }
        store.state.dots.push(dot)
        await store.save()
        return json(res, 201, { dot: publicDot(dot) })
      }
      const dot = id ? findDot(id) : null
      if (!dot) return json(res, 404, { error: '没有这个 dot' })
      const v2 = isV2(dot.id)
      const protocol = v2 ? 'ws-v2' : 'http-v1'

      if (req.method === 'GET' && !action) {
        return json(res, 200, {
          dot: publicDot(dot),
          viewport: VIEWPORT,
          protocol,
          browser: browsers.describe(dot.id),
        })
      }

      if (req.method === 'DELETE' && !action) {
        if (!admin) return json(res, 403, { error: '需要管理员密钥' })
        await browsers.close(dot.id)
        store.state.dots = store.state.dots.filter((entry) => entry.id !== dot.id)
        await store.save()
        return json(res, 200, { ok: true })
      }

      if (req.method === 'POST' && action === 'start') {
        await browsers.ensure(dot)
        return json(res, 200, { ok: true, protocol })
      }

      if (req.method === 'POST' && action === 'stop') {
        await browsers.close(dot.id)
        return json(res, 200, { ok: true })
      }

      if (req.method === 'POST' && action === 'ticket') {
        let body = {}
        try {
          body = await readJson(req)
        } catch (error) {
          return json(res, 400, { error: String(error?.message ?? error), code: 'bad-action' })
        }
        const wantsV2 = Number(body?.v) === 2
        if (v2 && !wantsV2) return json(res, 400, { error: ERROR_TEXT['upgrade-required'], code: 'upgrade-required' })
        if (!v2 && wantsV2) return json(res, 400, { error: ERROR_TEXT['v2-not-enabled'], code: 'v2-not-enabled' })
        const purpose = v2 ? 'control-v2' : 'control'
        const { token, expiresAt } = tickets.issue(dot.id, purpose)
        return json(res, 200, { ticket: token, expiresAt, protocol })
      }

      if (req.method === 'GET' && action === 'page') {
        if (v2) {
          const expected = versionFromQuery(url)
          if (!expected) return json(res, 400, { error: ERROR_TEXT['version-required'], code: 'version-required' })
          try {
            await browsers.ensure(dot)
            return json(res, 200, await browsers.agentRead(dot, expected))
          } catch (error) {
            return browserError(res, error)
          }
        }
        try {
          await browsers.ensure(dot)
          return json(res, 200, await browsers.pageInfo(dot.id))
        } catch (error) {
          return browserError(res, error)
        }
      }

      if (req.method === 'POST' && action === 'action') {
        const body = await readJson(req)
        if (v2) {
          const expected = versionFromBody(body)
          if (!expected) return json(res, 400, { error: ERROR_TEXT['version-required'], code: 'version-required' })
          let input
          try {
            input = validatePageAction(body, { allowLocal: config.allowLocal })
          } catch (error) {
            return json(res, 400, { error: error.message, code: error.code ?? 'bad-action' })
          }
          try {
            await browsers.ensure(dot)
            return json(res, 200, await browsers.agentAction(dot, input, expected))
          } catch (error) {
            return browserError(res, error)
          }
        }
        let input
        try {
          input = validatePageAction(body, { allowLocal: config.allowLocal })
        } catch (error) {
          return json(res, 400, { error: error.message, code: error.code ?? 'bad-action' })
        }
        try {
          await browsers.ensure(dot)
          return json(res, 200, await browsers.action(dot.id, input))
        } catch (error) {
          return browserError(res, error)
        }
      }

      if (req.method === 'POST' && action === 'navigate') {
        // Legacy navigation shares the arbiter and is rejected for v2 dots.
        if (v2) return json(res, 400, { error: ERROR_TEXT['version-required'], code: 'version-required' })
        const body = await readJson(req)
        try {
          const target = await browsers.navigate(dot.id, String(body.url ?? ''))
          return json(res, 200, { ok: true, url: target })
        } catch (error) {
          return browserError(res, error)
        }
      }

      if (req.method === 'POST' && action === 'pause') {
        if (!v2) return json(res, 400, { error: ERROR_TEXT['v2-not-enabled'], code: 'v2-not-enabled' })
        const body = await readJson(req)
        const expected = versionFromBody(body)
        if (!expected) return json(res, 400, { error: ERROR_TEXT['version-required'], code: 'version-required' })
        if (typeof body.requestId !== 'string' || body.requestId === '') {
          return json(res, 400, { error: '缺少 requestId', code: 'bad-input' })
        }
        try {
          await browsers.ensure(dot)
          const state = await browsers.requestPause(dot, {
            requestId: body.requestId,
            reason: body.reason,
            expected,
          })
          return json(res, 200, state)
        } catch (error) {
          return browserError(res, error)
        }
      }

      if (req.method === 'POST' && action === 'cancel-pause') {
        if (!v2) return json(res, 400, { error: ERROR_TEXT['v2-not-enabled'], code: 'v2-not-enabled' })
        const body = await readJson(req)
        if (typeof body.requestId !== 'string' || body.requestId === '') {
          return json(res, 400, { error: '缺少 requestId', code: 'bad-input' })
        }
        try {
          const view = await browsers.cancelPause(dot.id, body.requestId)
          return json(res, 200, { ok: true, ...(view ?? {}) })
        } catch (error) {
          return browserError(res, error)
        }
      }

      return json(res, 404, { error: 'unknown route' })
    }

    return json(res, 404, { error: 'unknown route' })
  }

  const server = createServer(async (req, res) => {
    cors(req, res)
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      return res.end()
    }
    const address = req.socket.remoteAddress ?? 'unknown'
    const url = new URL(req.url ?? '/', 'http://dshbot.invalid')
    try {
      if (url.pathname === '/healthz') {
        return json(res, 200, {
          ok: true,
          version: VERSION,
          protocols: ['http-v1', 'ws-v2'],
          streamVersions: [1, 2],
        })
      }
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        return await serveStatic(res, url.pathname)
      }
      if (!limiter.allow(address)) return json(res, 429, { error: '失败次数过多，请稍后再试' })
      const principal = authenticate(req)
      if (!principal) {
        limiter.fail(address)
        return json(res, 401, { error: '密钥无效' })
      }
      await handleApi(req, res, url, principal)
    } catch (error) {
      json(res, 400, { error: error?.message ?? '请求失败' })
    }
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false })
  const gateway = createStreamGateway({ browsers, config, log })
  let activeConnections = 0

  function rejectUpgrade(socket, status = '400 Bad Request', body = '') {
    try {
      socket.write(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    } catch {}
    socket.destroy()
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://dshbot.invalid')
    if (url.pathname !== '/ws') return socket.destroy()
    const entry = tickets.consume(url.searchParams.get('ticket') ?? '')
    if (!entry) return rejectUpgrade(socket, '401 Unauthorized')
    const dot = findDot(entry.dotId)
    if (!dot) return rejectUpgrade(socket, '404 Not Found')
    const v2 = isV2(dot.id)
    const expectedPurpose = v2 ? 'control-v2' : 'control'
    if (entry.purpose !== expectedPurpose) return rejectUpgrade(socket, '403 Forbidden')
    if (activeConnections >= config.maxConnections) return rejectUpgrade(socket, '503 Service Unavailable')
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.streamProtocol = v2 ? 'v2' : 'v1'
      ws.clientId = randomBytes(6).toString('hex')
      wss.emit('connection', ws, dot)
    })
  })

  function handleLegacy(ws, dot) {
    const viewer = {
      id: ws.clientId,
      kind: 'v1',
      name: '',
      subscribed: true,
      closed: false,
      session: null,
      inputEpoch: null,
      inputSeq: 0,
      ops: new Map(),
      pendingFrame: null,
      frameTimer: null,
      blockedSince: 0,
      json(payload) {
        if (ws.readyState !== 1) return
        try { ws.send(JSON.stringify(payload)) } catch {}
      },
      binary(buffer, done) {
        if (ws.readyState !== 1) { done?.(); return }
        try { ws.send(buffer, { binary: true }, () => done?.()) } catch { done?.() }
      },
      bufferedAmount() {
        return ws.bufferedAmount ?? 0
      },
      close(code = 1000, reason = '') {
        try { ws.close(code, reason) } catch {}
      },
    }
    const warn = (code, message) => viewer.json({ type: 'error', code, message: message ?? ERROR_TEXT[code] ?? code })
    let attached = false
    let detached = false
    const early = []
    let earlyBytes = 0
    let chain = Promise.resolve()
    const enqueue = (task) => {
      chain = chain.then(task).catch(() => {})
    }
    const processMessage = async (raw, isBinary) => {
      if (isBinary) return
      const session = browsers.session(dot.id)
      if (!session || session.closed) return
      let message
      try {
        message = JSON.parse(String(raw))
      } catch {
        return
      }
      if (!message || typeof message !== 'object') return
      switch (message.type) {
        case 'ping':
          browsers.touch(session)
          return viewer.json({ type: 'pong' })
        case 'takeover':
          try {
            browsers.v1TakeOver(session, viewer, String(message.name ?? '').slice(0, 40))
          } catch (error) {
            if (error?.code === 'busy') warn('busy')
          }
          return
        case 'release':
          try { await browsers.v1Release(session, viewer) } catch {}
          return
        case 'navigate': {
          try {
            const target = await browsers.v1Navigate(session, viewer, String(message.url ?? ''))
            viewer.json({ type: 'nav', url: target })
          } catch (error) {
            const code = error?.code === 'bad-url'
              ? 'bad-url'
              : error?.code === 'not-controller' ? 'not-controller' : 'navigate-failed'
            warn(code, error?.code === 'bad-url' ? BAD_URL_TEXT : undefined)
          }
          return
        }
        case 'mouse':
        case 'wheel':
        case 'key':
        case 'text':
        case 'click':
        case 'keypress':
        case 'back':
        case 'forward':
        case 'reload':
          try {
            await browsers.v1Input(session, viewer, message)
          } catch (error) {
            if (error?.code === 'not-controller') {
              if (Date.now() - (ws.warnedAt ?? 0) > 4000) {
                ws.warnedAt = Date.now()
                warn('not-controller')
              }
            }
          }
          return
        default:
      }
    }
    const detach = () => {
      if (detached) return
      detached = true
      viewer.closed = true
      browsers.detachViewer(viewer.session, viewer)
    }
    ws.on('message', (raw, isBinary) => {
      if (detached) return
      if (!attached) {
        if (early.length >= MAX_EARLY_MESSAGES || earlyBytes + raw.length > JSON_LIMIT) {
          warn('rate-limited', '启动前缓存消息过多')
          try { ws.close(1008, 'too-fast') } catch {}
          return
        }
        early.push([raw, isBinary])
        earlyBytes += raw.length
        return
      }
      enqueue(() => processMessage(raw, isBinary))
    })
    ws.on('close', detach)
    ws.on('error', detach)
    void (async () => {
      try {
        await browsers.attachViewer(dot, viewer)
      } catch (error) {
        warn(error?.code === 'busy' ? 'busy' : 'start-failed', error?.message)
        viewer.close(1011, 'attach-failed')
        detach()
        return
      }
      attached = true
      for (const [raw, isBinary] of early.splice(0)) enqueue(() => processMessage(raw, isBinary))
    })()
  }

  wss.on('connection', (ws, dot) => {
    activeConnections += 1
    ws.once('close', () => { activeConnections = Math.max(0, activeConnections - 1) })
    if (ws.streamProtocol === 'v2') {
      void gateway.handleConnection(ws, dot)
    } else {
      handleLegacy(ws, dot)
    }
  })

  let closing = null
  async function close() {
    if (closing) return closing
    closing = (async () => {
      clearInterval(limiterSweep)
      for (const client of wss.clients) {
        try { client.terminate() } catch {}
      }
      await new Promise((resolve) => server.close(resolve))
      await browsers.dispose()
      await store.save().catch(() => {})
    })()
    return closing
  }

  const limiterSweep = setInterval(() => limiter.sweep(), 60_000)
  limiterSweep.unref?.()
  tickets.sweep()

  async function listen() {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(config.port, config.host, resolve)
    })
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : config.port
    const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host
    return { port, url: `http://${host}:${port}` }
  }

  return { config, store, browsers, tickets, server, listen, close }
}
