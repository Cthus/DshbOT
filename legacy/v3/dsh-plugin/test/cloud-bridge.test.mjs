import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TOKEN = 'bridge-test-token'
const OWNER = { principal: { kind: 'owner' } }

function json(res, status, body, headers = {}) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })
  res.end(payload)
}

async function startCloud({ token = TOKEN, port = 0, redirectTo = '', slowMs = 250, state: stateBody = { from: 'cloud', dots: [] } } = {}) {
  const calls = []
  const upgrades = []
  const viewers = new Set()
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false })
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    calls.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: raw, contentType: req.headers['content-type'] })
    if (req.url.startsWith('/dshbot-api/redirect')) {
      res.writeHead(302, { location: redirectTo || 'http://127.0.0.1:9/elsewhere' })
      res.end()
      return
    }
    if (req.url.startsWith('/dshbot-api/slow')) {
      await sleep(slowMs).catch(() => {})
      if (!res.destroyed) json(res, 200, { slow: true })
      return
    }
    if (req.headers.authorization !== `Bearer ${token}`) return json(res, 401, { error: 'unauthorized' })
    if (req.url.startsWith('/dshbot-api/state') && req.method === 'GET') {
      return json(res, 200, stateBody, { 'x-cloud': 'yes' })
    }
    if (req.url.startsWith('/dshbot-api/echo') && req.method === 'POST') {
      return json(res, 200, { echo: JSON.parse(raw), method: req.method, url: req.url })
    }
    if (req.url.startsWith('/dshbot-api/conflict')) return json(res, 409, { error: 'dot busy' })
    if (req.url.startsWith('/dshbot-api/boom')) return json(res, 500, { error: 'cloud exploded' })
    return json(res, 404, { error: 'unknown' })
  })
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://cloud.invalid')
    const entry = {
      url: req.url,
      pathname: url.pathname,
      dotIds: url.searchParams.getAll('dotId'),
      query: [...url.searchParams.entries()],
      authorization: req.headers.authorization,
      origin: req.headers.origin,
    }
    upgrades.push(entry)
    if (url.pathname !== '/dshbot-api/browser/stream') {
      socket.destroy()
      return
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n{"error":"unauthorized"}')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      viewers.add(ws)
      ws.on('close', () => viewers.delete(ws))
      const hello = {
        type: 'hello', v: 2, viewerId: `viewer-${upgrades.length}`, sessionId: 'cloud-session',
        viewport: { width: 1280, height: 800 }, document: 1, epoch: 0, mode: 'agent',
        controllerId: null, url: 'https://example.test/', title: 'Cloud', takeover: null,
      }
      ws.send(JSON.stringify(hello))
      const frame = Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]),
        Buffer.from([0xff, 0xd8, 0xff, 0xe0])])
      ws.send(frame, { binary: true })
      // Real JPEG frames can exceed the 64 KiB JSON uplink limit.
      ws.send(Buffer.alloc(100 * 1024, 7), { binary: true })
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          ws.send(Buffer.from(data), { binary: true })
          return
        }
        const message = JSON.parse(Buffer.from(data).toString('utf8'))
        ws.send(JSON.stringify({ type: 'echo', received: message }))
      })
    })
  })
  await new Promise(resolveListen => server.listen(port, '127.0.0.1', resolveListen))
  return {
    calls,
    upgrades,
    get viewers() { return [...viewers] },
    url: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      for (const viewer of [...viewers]) {
        try { viewer.terminate() } catch { /* ignore */ }
      }
      viewers.clear()
      await new Promise(resolveClose => {
        server.close(resolveClose)
        server.closeAllConnections?.()
      })
      await new Promise(resolveClose => wss.close(() => resolveClose()))
    },
  }
}

function makeContext(connection, { upgrade = true } = {}) {
  const handlers = new Map()
  const upgrades = new Map()
  const asked = []
  const logs = []
  const disposers = []
  const ctx = {
    logger: {
      warn(...args) { logs.push(args.map(String).join(' ')) },
      info(...args) { logs.push(args.map(String).join(' ')) },
    },
    get(name) {
      asked.push(name)
      return name === 'connection' ? connection : undefined
    },
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    webServer: {
      register(options) {
        handlers.set(options.path, options)
        return () => handlers.delete(options.path)
      },
    },
  }
  if (upgrade) {
    ctx.webServer.registerUpgrade = (options) => {
      upgrades.set(options.path, options)
      return () => upgrades.delete(options.path)
    }
  }
  return {
    handlers,
    upgrades,
    logs,
    ctx,
    asked,
    dispose() {
      for (const dispose of disposers.splice(0).reverse()) dispose()
    },
  }
}

async function call(handler, { method = 'GET', url = '/dshbot-api/state', body, peer = OWNER, headers = {} } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = {
    method,
    url,
    headers: {
      'content-type': body === undefined ? undefined : 'application/json',
      ...headers,
    },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
  let status = 0
  let sent = false
  let raw = ''
  const responseHeaders = {}
  const res = {
    writeHead(value, entries = {}) { status = value; sent = true; Object.assign(responseHeaders, entries) },
    end(chunk) { if (chunk) raw += String(chunk); sent = true },
    get headersSent() { return sent },
  }
  await handler(req, res, peer === 'legacy' ? undefined : peer)
  let parsed = null
  if (raw !== '') {
    try { parsed = JSON.parse(raw) } catch { parsed = raw }
  }
  return { status, headers: responseHeaders, body: parsed, raw }
}

async function saveEnv() {
  const saved = {
    url: process.env.DSHBOT_CLOUD_URL,
    token: process.env.DSHBOT_CLOUD_TOKEN,
    timeout: process.env.DSHBOT_CLOUD_TIMEOUT_MS,
    config: process.env.DSHBOT_CLOUD_CONFIG,
  }
  // Isolate tests from a real user-local bridge file in DSH_HOME.
  process.env.DSHBOT_CLOUD_CONFIG = join(tmpdir(), `dshbot-bridge-test-no-config-${process.pid}.json`)
  return () => {
    for (const [key, value] of [['DSHBOT_CLOUD_URL', saved.url], ['DSHBOT_CLOUD_TOKEN', saved.token], ['DSHBOT_CLOUD_TIMEOUT_MS', saved.timeout], ['DSHBOT_CLOUD_CONFIG', saved.config]]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('plugin host injects only webServer and works without the repository cloud directory', async t => {
  const restore = await saveEnv()
  t.after(restore)
  delete process.env.DSHBOT_CLOUD_URL
  delete process.env.DSHBOT_CLOUD_TOKEN
  const source = fileURLToPath(new URL('..', import.meta.url))
  const copy = await mkdtemp(join(tmpdir(), 'dshbot-plugin-alone-'))
  t.after(() => rm(copy, { recursive: true, force: true }))
  for (const entry of ['src', 'assets', 'cordis.patch.yml', 'package.json']) {
    await cp(join(source, entry), join(copy, entry), { recursive: true })
  }
  const host = await import(pathToFileURL(join(copy, 'src', 'host', 'index.js')).href)
  assert.deepEqual(host.inject, ['webServer'])
  assert.equal(host.checkPresence, undefined)
  assert.deepEqual(Object.keys(host).sort(), ['apply', 'inject'])
  const { ctx, handlers } = makeContext()
  host.apply(ctx)
  const route = handlers.get('/dshbot-api')
  assert.ok(route, 'should register /dshbot-api without cloud/ present')
  assert.equal(route.auth, 'required')
  const unconfigured = await call(route.handler)
  assert.equal(unconfigured.status, 503)
  assert.equal(unconfigured.body.code, 'cloud_not_configured')
  assert.ok(unconfigured.body.missing.includes('DSHBOT_CLOUD_URL'))
  assert.ok(unconfigured.body.missing.includes('DSHBOT_CLOUD_TOKEN'))
  assert.match(unconfigured.body.error, /DSHBOT_CLOUD_URL/)
  assert.match(unconfigured.body.error, /DSHBOT_CLOUD_TOKEN/)
})

test('missing or invalid config returns 503 naming the variable, after owner auth, without forwarding', async t => {
  const restore = await saveEnv()
  t.after(restore)
  const cloud = await startCloud()
  t.after(() => cloud.close())
  const host = await import('../src/host/index.js')
  assert.deepEqual(host.inject, ['webServer'])

  const cases = [
    { env: {}, expected: /DSHBOT_CLOUD_URL/ },
    { env: { DSHBOT_CLOUD_URL: 'not-a-url' }, expected: /DSHBOT_CLOUD_URL/ },
    { env: { DSHBOT_CLOUD_URL: 'ftp://127.0.0.1:1' }, expected: /DSHBOT_CLOUD_URL/ },
    { env: { DSHBOT_CLOUD_URL: 'http://user:pass@127.0.0.1:1' }, expected: /DSHBOT_CLOUD_URL/ },
    { env: { DSHBOT_CLOUD_URL: cloud.url + '?x=1' }, expected: /DSHBOT_CLOUD_URL/ },
    { env: { DSHBOT_CLOUD_URL: cloud.url, DSHBOT_CLOUD_TOKEN: '' }, expected: /DSHBOT_CLOUD_TOKEN/ },
  ]
  for (const entry of cases) {
    delete process.env.DSHBOT_CLOUD_URL
    delete process.env.DSHBOT_CLOUD_TOKEN
    Object.assign(process.env, entry.env)
    const { ctx, handlers, asked } = makeContext()
    host.apply(ctx)
    const route = handlers.get('/dshbot-api')
    const response = await call(route.handler)
    assert.equal(response.status, 503, JSON.stringify(entry.env))
    assert.equal(response.body.code, 'cloud_not_configured')
    assert.match(response.body.error, entry.expected)
    assert.match(response.body.error, /DSHBOT_CLOUD_/)
    assert.equal(cloud.calls.length, 0, 'bad config must not forward')
    assert.ok(!asked.includes('agents'), 'host must not touch local agents')
    // Non-owner or unauthenticated requests are rejected before config details.
    const forbidden = await call(route.handler, { peer: { principal: { kind: 'device' } } })
    assert.equal(forbidden.status, 403)
    const anonymous = await call(route.handler, { peer: 'legacy' })
    assert.equal(anonymous.status, 401)
  }
})

test('user-local JSON config is re-read per request so retry picks up fixes without a restart', async t => {
  const restore = await saveEnv()
  t.after(restore)
  const cloud = await startCloud()
  t.after(() => cloud.close())
  delete process.env.DSHBOT_CLOUD_URL
  delete process.env.DSHBOT_CLOUD_TOKEN
  const dir = await mkdtemp(join(tmpdir(), 'dshbot-bridge-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'bridge.json')
  process.env.DSHBOT_CLOUD_CONFIG = file
  await writeFile(file, JSON.stringify({ url: cloud.url, token: TOKEN }))
  const { applyCloudBridge } = await import('../src/host/cloud-bridge.js')
  const { ctx, handlers } = makeContext()
  applyCloudBridge(ctx)
  const route = handlers.get('/dshbot-api')

  const first = await call(route.handler)
  assert.equal(first.status, 200)
  assert.deepEqual(first.body, { from: 'cloud', dots: [] })
  assert.equal(cloud.calls.at(-1).authorization, `Bearer ${TOKEN}`)

  await writeFile(file, JSON.stringify({ url: cloud.url, token: 'wrong-token' }))
  const second = await call(route.handler)
  assert.equal(second.status, 502)
  assert.equal(second.body.code, 'cloud_credentials_rejected')
  assert.equal(cloud.calls.at(-1).authorization, 'Bearer wrong-token')
})

test('owner requests forward method, path, query, body and bearer; upstream statuses and no-store are preserved', async t => {
  const restore = await saveEnv()
  t.after(restore)
  const cloud = await startCloud()
  t.after(() => cloud.close())
  process.env.DSHBOT_CLOUD_URL = cloud.url
  process.env.DSHBOT_CLOUD_TOKEN = TOKEN
  const host = await import('../src/host/index.js')
  const { ctx, handlers, logs, asked } = makeContext()
  host.apply(ctx)
  const route = handlers.get('/dshbot-api')
  assert.equal(route.auth, 'required')

  const state = await call(route.handler)
  assert.equal(state.status, 200)
  assert.deepEqual(state.body, { from: 'cloud', dots: [] })
  assert.equal(state.headers['cache-control'], 'no-store')
  assert.equal(cloud.calls.at(-1).url, '/dshbot-api/state')
  assert.equal(cloud.calls.at(-1).authorization, `Bearer ${TOKEN}`)
  assert.ok(!JSON.stringify(state).includes(TOKEN), 'token leaked to browser response')
  assert.ok(route.handler.length >= 2)
  assert.ok(!asked.includes('agents'))

  const queried = await call(route.handler, {
    method: 'POST', url: '/dshbot-api/echo?x=1&y=' + encodeURIComponent('世界'), body: { hello: '世界', nested: [1, 2] },
  })
  assert.equal(queried.status, 200)
  assert.deepEqual(queried.body.echo, { hello: '世界', nested: [1, 2] })
  assert.equal(queried.body.method, 'POST')
  assert.equal(queried.body.url, '/dshbot-api/echo?x=1&y=' + encodeURIComponent('世界'))
  assert.equal(cloud.calls.at(-1).method, 'POST')
  assert.equal(cloud.calls.at(-1).body, JSON.stringify({ hello: '世界', nested: [1, 2] }))
  assert.equal(cloud.calls.at(-1).contentType, 'application/json')
  assert.ok(!JSON.stringify(queried).includes(TOKEN))
  assert.ok(!JSON.stringify(queried.headers).includes(TOKEN))

  const conflict = await call(route.handler, { url: '/dshbot-api/conflict' })
  assert.equal(conflict.status, 409)
  assert.deepEqual(conflict.body, { error: 'dot busy' })
  const boom = await call(route.handler, { url: '/dshbot-api/boom' })
  assert.equal(boom.status, 500)
  assert.deepEqual(boom.body, { error: 'cloud exploded' })

  const before = cloud.calls.length
  assert.equal((await call(route.handler, { peer: { principal: { kind: 'device' } } })).status, 403)
  assert.equal((await call(route.handler, { peer: 'legacy' })).status, 401)
  assert.equal(cloud.calls.length, before, 'unauthorized requests must not forward')
  assert.ok(logs.every(line => !line.includes(TOKEN)), 'token must never be logged')
  assert.ok(!logs.some(line => line.includes('Bearer ')))
  // Preserve the legacy connection admission path for hosts that pass no peer.
  const admitting = makeContext({ admit: () => ({ peer: OWNER }) })
  host.apply(admitting.ctx)
  const admitted = await call(admitting.handlers.get('/dshbot-api').handler, { peer: 'legacy' })
  assert.equal(admitted.status, 200)
})

test('cloud credential rejection is distinguished from DSH login and recovers with the right token', async t => {
  const restore = await saveEnv()
  t.after(restore)
  const cloud = await startCloud()
  t.after(() => cloud.close())
  const { applyCloudBridge } = await import('../src/host/cloud-bridge.js')

  const wrong = makeContext()
  applyCloudBridge(wrong.ctx, { url: cloud.url, token: 'wrong-bridge-token' })
  const rejected = await call(wrong.handlers.get('/dshbot-api').handler)
  assert.equal(rejected.status, 502)
  assert.equal(rejected.body.code, 'cloud_credentials_rejected')
  assert.equal(rejected.body.upstreamStatus, 401)
  assert.match(rejected.body.error, /DSHBOT_CLOUD_TOKEN/)
  assert.match(rejected.body.error, /不是 DSH 登录失效/)
  assert.ok(!JSON.stringify(rejected).includes('wrong-bridge-token'))
  assert.ok(!JSON.stringify(rejected).includes(TOKEN))
  assert.ok(wrong.logs.every(line => !line.includes('wrong-bridge-token') && !line.includes(TOKEN)))

  // The DSH session was never the problem: the same owner peer works once the
  // bridge token matches the cloud's DSHBOT_API_TOKEN.
  const right = makeContext()
  applyCloudBridge(right.ctx, { url: cloud.url, token: TOKEN })
  const ok = await call(right.handlers.get('/dshbot-api').handler)
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body, { from: 'cloud', dots: [] })
})

test('unreachable cloud reports 502 and recovers when the service comes back; timeout reports 504 without retrying', async t => {
  const restore = await saveEnv()
  t.after(restore)
  // Reserve a port, close it, then point the bridge at it: connection fails.
  const probe = createServer()
  await new Promise(resolveListen => probe.listen(0, '127.0.0.1', resolveListen))
  const freePort = probe.address().port
  await new Promise(resolveClose => { probe.close(resolveClose); probe.closeAllConnections?.() })
  const { applyCloudBridge } = await import('../src/host/cloud-bridge.js')
  const first = makeContext()
  applyCloudBridge(first.ctx, { url: `http://127.0.0.1:${freePort}`, token: TOKEN, timeoutMs: 500 })
  const failed = await call(first.handlers.get('/dshbot-api').handler)
  assert.equal(failed.status, 502)
  assert.equal(failed.body.code, 'cloud_unreachable')
  assert.equal(failed.body.retry, true)
  assert.match(failed.body.error, /不要自动重复提交/)
  assert.ok(first.logs.every(line => !line.includes(TOKEN)))
  assert.equal(failed.headers['cache-control'], 'no-store')

  const cloud = await startCloud({ port: freePort, slowMs: 300 })
  t.after(() => cloud.close())
  // Same bridge registration now reaches the recovered cloud, no manual reload.
  const recovered = await call(first.handlers.get('/dshbot-api').handler)
  assert.equal(recovered.status, 200)
  assert.deepEqual(recovered.body, { from: 'cloud', dots: [] })

  const slow = makeContext()
  applyCloudBridge(slow.ctx, { url: cloud.url, token: TOKEN, timeoutMs: 60 })
  const before = cloud.calls.length
  const timedOut = await call(slow.handlers.get('/dshbot-api').handler, { url: '/dshbot-api/slow' })
  assert.equal(timedOut.status, 504)
  assert.equal(timedOut.body.code, 'cloud_timeout')
  assert.equal(timedOut.body.retry, true)
  await sleep(450)
  assert.equal(cloud.calls.length, before + 1, 'bridge must not retry a possibly accepted request')
})

test('redirects are refused and never forward the bearer to another origin', async t => {
  const restore = await saveEnv()
  t.after(restore)
  const other = createServer((req, res) => { res.writeHead(200); res.end('other') })
  await new Promise(resolveListen => other.listen(0, '127.0.0.1', resolveListen))
  const otherHits = []
  other.on('request', req => otherHits.push(req.headers.authorization))
  t.after(() => new Promise(resolveClose => { other.close(resolveClose); other.closeAllConnections?.() }))
  const cloud = await startCloud({ redirectTo: `http://127.0.0.1:${other.address().port}/steal` })
  t.after(() => cloud.close())
  const { applyCloudBridge } = await import('../src/host/cloud-bridge.js')
  const { ctx, handlers, logs } = makeContext()
  applyCloudBridge(ctx, { url: cloud.url, token: TOKEN })
  const response = await call(handlers.get('/dshbot-api').handler, { url: '/dshbot-api/redirect' })
  assert.equal(response.status, 502)
  assert.equal(response.body.code, 'cloud_redirect_refused')
  assert.match(response.body.error, /重定向/)
  assert.ok(!JSON.stringify(response).includes(TOKEN))
  assert.deepEqual(otherHits, [], 'credential must not be sent to a redirect target')
  assert.ok(logs.every(line => !line.includes(TOKEN)))
})

async function waitFor(check, message = 'condition', timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() >= deadline) throw new Error('等待超时：' + message)
    await sleep(15)
  }
}

/**
 * Minimal DSH-host stand-in for upgrade tests: it invokes the registered
 * handler with the raw socket/head and a per-connection owner peer, as the
 * real host does.
 */
async function startHost(route, { peer = 'owner' } = {}) {
  const controllers = []
  const server = createServer((req, res) => {
    res.writeHead(404)
    res.end()
  })
  server.on('upgrade', (req, socket, head) => {
    const controller = new AbortController()
    controllers.push(controller)
    socket.once('close', () => controller.abort())
    socket.on('error', () => {})
    const principal = peer === 'owner' ? { principal: { kind: 'owner' }, signal: controller.signal }
      : peer === 'device' ? { principal: { kind: 'device' }, signal: controller.signal }
        : undefined
    route.handler(req, socket, head, principal)
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    controllers,
    close: async () => {
      await new Promise(resolveClose => {
        server.close(resolveClose)
        server.closeAllConnections?.()
      })
    },
  }
}

function openBrowserWs(url, { origin, headers = {}, onMessage } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers: { ...(origin === undefined ? {} : { origin }), ...headers },
      perMessageDeflate: false,
    })
    if (typeof onMessage === 'function') ws.on('message', onMessage)
    ws.once('open', () => resolve(ws))
    ws.once('unexpected-response', (_req, res) => {
      res.resume()
      reject(Object.assign(new Error('upgrade refused'), { statusCode: res.statusCode }))
      ws.terminate()
    })
    ws.once('error', (error) => reject(error))
  })
}

test('old DSH host without registerUpgrade still starts; ws-v2 is reported as upgrade-required and never falls back', async t => {
  const restore = await saveEnv()
  t.after(restore)
  const state = {
    dots: [{ id: 'local-dot', browser: true, browserTransport: 'ws-v2' }],
    dot: { id: 'local-dot', browser: true, browserTransport: 'ws-v2' },
  }
  const cloud = await startCloud({ state })
  t.after(() => cloud.close())
  process.env.DSHBOT_CLOUD_URL = cloud.url
  process.env.DSHBOT_CLOUD_TOKEN = TOKEN
  const host = await import('../src/host/index.js')
  const old = makeContext(undefined, { upgrade: false })
  host.apply(old.ctx)
  assert.equal(old.upgrades.size, 0, '旧宿主不能注册升级路由')
  const route = old.handlers.get('/dshbot-api')
  const rewritten = await call(route.handler)
  assert.equal(rewritten.status, 200)
  assert.equal(rewritten.body.dots[0].browserTransport, 'upgrade-required')
  assert.equal(rewritten.body.dot.browserTransport, 'upgrade-required')
  assert.equal(rewritten.body.dots[0].browserHostUpgrade, false)
  assert.match(rewritten.body.dots[0].browserTransportError, /更新 DSH 宿主/)
  assert.ok(!JSON.stringify(rewritten).includes(TOKEN))
  assert.ok(!JSON.stringify(rewritten).includes('ws-v2'), '旧宿主不应收到 ws-v2')

  // A host that can accept upgrades gets the capability untouched.
  const modern = makeContext()
  host.apply(modern.ctx)
  assert.ok(modern.upgrades.get('/dshbot-api/browser/stream'), '新宿主应注册升级路由')
  const preserved = await call(modern.handlers.get('/dshbot-api').handler)
  assert.equal(preserved.body.dots[0].browserTransport, 'ws-v2')
  assert.equal(preserved.body.dot.browserTransport, 'ws-v2')
})

test('same-origin WS bridge upgrades a real socket, forwards JSON and binary verbatim, and pins the upstream target', async t => {
  const restore = await saveEnv()
  t.after(restore)
  const cloud = await startCloud()
  t.after(() => cloud.close())
  process.env.DSHBOT_CLOUD_URL = cloud.url
  process.env.DSHBOT_CLOUD_TOKEN = TOKEN
  const host = await import('../src/host/index.js')
  const { ctx, upgrades } = makeContext()
  host.apply(ctx)
  const route = upgrades.get('/dshbot-api/browser/stream')
  assert.equal(route.auth, 'required')
  const local = await startHost(route)
  t.after(() => local.close())

  const json = []
  const binary = []
  const ws = await openBrowserWs(local.wsUrl + '/dshbot-api/browser/stream?dotId=local-dot&extra=ignored', {
    origin: local.url,
    onMessage: (data, isBinary) => {
      if (isBinary) binary.push(Buffer.from(data))
      else json.push(JSON.parse(Buffer.from(data).toString('utf8')))
    },
  })
  t.after(() => { try { ws.terminate() } catch { /* ignore */ } })
  await waitFor(() => json.some(message => message.type === 'hello'), 'hello through bridge')
  await waitFor(() => binary.length > 0, 'binary frame through bridge')
  assert.deepEqual(binary[0], Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]),
    Buffer.from([0xff, 0xd8, 0xff, 0xe0])]))
  await waitFor(() => binary.some(buffer => buffer.length === 100 * 1024), 'large binary frame through bridge')
  assert.equal(json.find(message => message.type === 'hello').v, 2)

  // Only the validated local dotId reaches the configured cloud service.
  await waitFor(() => cloud.upgrades.length === 1, 'upstream upgrade recorded')
  const upstream = cloud.upgrades[0]
  assert.equal(upstream.pathname, '/dshbot-api/browser/stream')
  assert.deepEqual(upstream.dotIds, ['local-dot'])
  assert.deepEqual(upstream.query, [['dotId', 'local-dot']])
  assert.equal(upstream.authorization, `Bearer ${TOKEN}`)
  assert.ok(!JSON.stringify({ json, binary: binary.toString('hex') }).includes(TOKEN), 'token leaked downstream')

  ws.send(JSON.stringify({ type: 'input', seq: 1, epoch: 0, document: 1, event: { type: 'click', x: 1, y: 2 } }))
  await waitFor(() => json.some(message => message.type === 'echo' && message.received.type === 'input'), 'JSON forwarded upstream')
  const upstreamSocket = cloud.viewers[0]
  assert.ok(upstreamSocket, 'one upstream viewer')
  // Binary is preserved as binary in both directions (never Base64).
  ws.send(Buffer.from([9, 8, 7, 6]))
  await waitFor(() => binary.some(buffer => buffer.equals(Buffer.from([9, 8, 7, 6]))), 'client binary echoed')

  // Half-open cleanup: upstream close closes the panel side.
  let clientCloseCode = null
  ws.once('close', (code) => { clientCloseCode = code })
  upstreamSocket.close(1011, 'upstream gone')
  await waitFor(() => ws.readyState === WebSocket.CLOSED, 'downstream closed after upstream')
  assert.notEqual(clientCloseCode, null)
  await waitFor(() => cloud.viewers.length === 0, 'upstream connection cleaned')
})

test('bridge rejects unauthenticated/untrusted upgrades and malformed dotIds before contacting the cloud', async t => {
  const restore = await saveEnv()
  t.after(restore)
  const cloud = await startCloud()
  t.after(() => cloud.close())
  process.env.DSHBOT_CLOUD_URL = cloud.url
  process.env.DSHBOT_CLOUD_TOKEN = TOKEN
  const host = await import('../src/host/index.js')
  const { ctx, upgrades } = makeContext()
  host.apply(ctx)
  const route = upgrades.get('/dshbot-api/browser/stream')
  const local = await startHost(route)
  t.after(() => local.close())
  const path = '/dshbot-api/browser/stream'

  const expectRefused = async (query, options = {}) => {
    const status = options.status
    const origin = Object.hasOwn(options, 'origin') ? options.origin : local.url
    try {
      const ws = await openBrowserWs(local.wsUrl + path + query, { origin })
      ws.terminate()
      assert.fail('should refuse ' + query)
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error
      assert.equal(error.statusCode, status, JSON.stringify({ query, origin, error: error.message }))
    }
  }
  // Missing Origin, foreign Origin, missing/duplicate/illegal dotId.
  await expectRefused('?dotId=local-dot', { origin: undefined, status: 403 })
  await expectRefused('?dotId=local-dot', { origin: 'http://evil.example', status: 403 })
  await expectRefused('?dotId=', { status: 400 })
  await expectRefused('?dotId=local-dot&dotId=other', { status: 400 })
  await expectRefused('?dotId=bad%2Fdot', { status: 400 })
  await expectRefused('?other=1', { status: 400 })
  assert.equal(cloud.upgrades.length, 0, 'bad upgrades must not reach the cloud')

  // A non-owner peer is rejected even with a valid Origin and dotId.
  const device = await startHost(route, { peer: 'device' })
  t.after(() => device.close())
  try {
    const ws = await openBrowserWs(device.wsUrl + path + '?dotId=local-dot', { origin: device.url })
    ws.terminate()
    assert.fail('non-owner should be refused')
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error
    assert.equal(error.statusCode, 403)
  }
  assert.equal(cloud.upgrades.length, 0)

  // Owner revocation and plugin unload close live connections on both sides.
  const ws = await openBrowserWs(local.wsUrl + path + '?dotId=local-dot', { origin: local.url })
  t.after(() => { try { ws.terminate() } catch { /* ignore */ } })
  await waitFor(() => cloud.viewers.length === 1, 'viewer connected')
  local.controllers.at(-1)?.abort()
  await waitFor(() => ws.readyState === WebSocket.CLOSED, 'owner abort closed panel')
  await waitFor(() => cloud.viewers.length === 0, 'owner abort closed upstream')

  // Registration disposer (plugin unload) removes the route and closes sockets.
  const unloading = makeContext()
  const { applyCloudBridge } = await import('../src/host/cloud-bridge.js')
  applyCloudBridge(unloading.ctx)
  const unloadingRoute = unloading.upgrades.get(path)
  const unloadingLocal = await startHost(unloadingRoute)
  t.after(() => unloadingLocal.close())
  const unloadWs = await openBrowserWs(unloadingLocal.wsUrl + path + '?dotId=local-dot', { origin: unloadingLocal.url })
  t.after(() => { try { unloadWs.terminate() } catch { /* ignore */ } })
  await waitFor(() => cloud.viewers.length === 1, 'unload test viewer connected')
  unloading.dispose()
  await waitFor(() => unloadWs.readyState === WebSocket.CLOSED, 'unload closed panel')
  await waitFor(() => cloud.viewers.length === 0, 'unload closed upstream')
  assert.equal(unloading.upgrades.has(path), false)
})

test('upstream credential rejection on the WS bridge is reported without forwarding the bearer', async t => {
  const restore = await saveEnv()
  t.after(restore)
  const cloud = await startCloud()
  t.after(() => cloud.close())
  process.env.DSHBOT_CLOUD_URL = cloud.url
  process.env.DSHBOT_CLOUD_TOKEN = 'wrong-bridge-token'
  const { applyCloudBridge } = await import('../src/host/cloud-bridge.js')
  const { ctx, upgrades } = makeContext()
  applyCloudBridge(ctx, { url: cloud.url, token: 'wrong-bridge-token' })
  const local = await startHost(upgrades.get('/dshbot-api/browser/stream'))
  t.after(() => local.close())
  let status
  let body = ''
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(local.wsUrl + '/dshbot-api/browser/stream?dotId=local-dot', {
      headers: { origin: local.url }, perMessageDeflate: false,
    })
    ws.on('unexpected-response', async (_req, res) => {
      status = res.statusCode
      for await (const chunk of res) body += chunk
      ws.terminate()
      resolve()
    })
    ws.on('open', () => { ws.terminate(); reject(new Error('should not open')) })
    ws.on('error', error => { if (!status) reject(error) })
    setTimeout(() => reject(new Error('upgrade timeout')), 4_000).unref?.()
  })
  assert.equal(status, 502)
  const parsed = JSON.parse(body)
  assert.equal(parsed.code, 'cloud_credentials_rejected')
  assert.match(parsed.error, /DSHBOT_CLOUD_TOKEN/)
  assert.ok(!body.includes('wrong-bridge-token'))
  assert.ok(!body.includes(TOKEN))
  assert.equal(cloud.upgrades[0].authorization, 'Bearer wrong-bridge-token')
})

test('bad body size is rejected without contacting the cloud', async t => {
  const restore = await saveEnv()
  t.after(restore)
  delete process.env.DSHBOT_CLOUD_URL
  delete process.env.DSHBOT_CLOUD_TOKEN
  const { applyCloudBridge } = await import('../src/host/cloud-bridge.js')
  const { ctx, handlers } = makeContext()
  applyCloudBridge(ctx, { url: 'http://127.0.0.1:9', token: TOKEN })
  const route = handlers.get('/dshbot-api')
  // A requested body over the limit is reported as 413 before any fetch.
  const big = { blob: 'x'.repeat(5 * 1024 * 1024) }
  const response = await call(route.handler, { method: 'POST', url: '/dshbot-api/boom', body: big })
  assert.equal(response.status, 413)
  assert.match(response.body.error, /过大/)

  // Chat messages have a larger allowance so base64 images fit.
  const message = { text: '看图', images: [{ mime: 'image/png', data: 'x'.repeat(2 * 1024 * 1024) }] }
  const forwarded = await call(route.handler, { method: 'POST', url: '/dshbot-api/message', body: message })
  assert.equal(forwarded.status, 502)
  assert.equal(forwarded.body.code, 'cloud_unreachable')
})
