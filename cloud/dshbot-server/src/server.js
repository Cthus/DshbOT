import { randomBytes } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, normalize } from 'node:path'

import { WebSocketServer } from 'ws'

import { AuthLimiter, TicketStore, createKeyRecord, importKeyRecord, parseKey, verifyKey } from './auth.js'
import { BrowserManager } from './browser.js'
import { VIEWPORT, resolveConfig } from './config.js'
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

const ERROR_TEXT = {
  busy: '另一个设备正在控制这个浏览器',
  'not-controller': '先点「接管」才能操作这个浏览器',
  'bad-url': '只允许打开公网 http(s) 地址',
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
  const store = await new Store(config.dataDir).load()
  const tickets = new TicketStore({ ttlMs: config.ticketTtlMs })
  const limiter = new AuthLimiter()
  const browsers = new BrowserManager({
    profilesDir: join(config.dataDir, 'profiles'),
    idleMs: config.idleMs,
    chromiumPath: config.chromiumPath,
    candidates: config.candidates,
    sandbox: config.sandbox,
    log,
  })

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

      if (req.method === 'GET' && !action) {
        const session = browsers.session(dot.id)
        return json(res, 200, {
          dot: publicDot(dot),
          viewport: VIEWPORT,
          browser: session ? {
            url: session.url,
            title: session.title,
            viewers: session.viewers.size,
            controller: session.controller ? { id: session.controller.id, name: session.controller.name } : null,
          } : null,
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
        return json(res, 200, { ok: true })
      }

      if (req.method === 'POST' && action === 'stop') {
        await browsers.close(dot.id)
        return json(res, 200, { ok: true })
      }

      if (req.method === 'POST' && action === 'ticket') {
        const { token, expiresAt } = tickets.issue(dot.id, 'control')
        return json(res, 200, { ticket: token, expiresAt })
      }

      if (req.method === 'POST' && action === 'navigate') {
        const body = await readJson(req)
        try {
          const url = await browsers.navigate(dot.id, String(body.url ?? ''))
          return json(res, 200, { ok: true, url })
        } catch (error) {
          if (error?.name === 'TimeoutError') return json(res, 504, { error: '页面加载超时' })
          const known = ERROR_TEXT['bad-url']
          return json(res, 400, { error: error.message === known ? known : error.message })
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
      if (url.pathname === '/healthz') return json(res, 200, { ok: true, version: VERSION })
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

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://dshbot.invalid')
    if (url.pathname !== '/ws') return socket.destroy()
    const entry = tickets.consume(url.searchParams.get('ticket') ?? '', 'control')
    if (!entry) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n')
      return socket.destroy()
    }
    const dot = findDot(entry.dotId)
    if (!dot) {
      socket.write('HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n')
      return socket.destroy()
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.clientId = randomBytes(6).toString('hex')
      ws.dotId = dot.id
      wss.emit('connection', ws, dot)
    })
  })

  wss.on('connection', async (ws, dot) => {
    const warn = (code) => ws.send(JSON.stringify({ type: 'error', code, message: ERROR_TEXT[code] ?? code }))
    try {
      await browsers.attach(ws, dot)
    } catch (error) {
      ws.send(JSON.stringify({ type: 'error', code: 'start-failed', message: error.message }))
      ws.close(1011)
      return
    }
    ws.on('message', async (raw, isBinary) => {
      if (isBinary) return
      const session = browsers.session(ws.dotId)
      if (!session) return
      let message
      try {
        message = JSON.parse(String(raw))
      } catch {
        return
      }
      const mine = session.controller?.id === ws.clientId
      switch (message.type) {
        case 'ping':
          browsers.touch(session)
          return ws.send(JSON.stringify({ type: 'pong' }))
        case 'takeover':
          if (session.controller && !mine) return warn('busy')
          browsers.takeOver(session, ws.clientId, String(message.name ?? '').slice(0, 40))
          return
        case 'release':
          browsers.release(session, ws.clientId)
          return
        case 'navigate': {
          try {
            const url = await browsers.navigate(ws.dotId, String(message.url ?? ''))
            ws.send(JSON.stringify({ type: 'nav', url }))
          } catch (error) {
            warn(error?.message === ERROR_TEXT['bad-url'] ? 'bad-url' : 'navigate-failed')
          }
          return
        }
        case 'mouse':
        case 'wheel':
        case 'key':
        case 'text': {
          if (!mine) {
            if (Date.now() - (ws.warnedAt ?? 0) > 4000) {
              ws.warnedAt = Date.now()
              warn('not-controller')
            }
            return
          }
          await browsers.input(session, ws.clientId, message).catch(() => {})
          return
        }
        default:
      }
    })
    ws.on('close', () => browsers.detach(ws.dotId, ws))
    ws.on('error', () => browsers.detach(ws.dotId, ws))
  })

  let closing = null
  async function close() {
    if (closing) return closing
    closing = (async () => {
      clearInterval(limiterSweep)
      for (const client of wss.clients) client.terminate()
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
