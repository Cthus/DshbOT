import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { WebSocket } from 'ws'

import { AuthLimiter, TicketStore, createKeyRecord, verifyKey } from '../src/auth.js'
import { isPublicUrl, validatePageAction } from '../src/browser.js'
import { decodeFrame } from '../src/protocol.js'
import { createDshbotServer } from '../src/server.js'
import { createFakeLaunch } from './helpers/fake-browser.mjs'

async function startInstance() {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-test-'))
  const { key } = createKeyRecord({ name: 'bootstrap', scope: 'admin' })
  const instance = await createDshbotServer(
    { dataDir, port: 0, host: '127.0.0.1', adminKey: key, ticketTtlMs: 500 },
    { log: () => {} },
  )
  const { url } = await instance.listen()
  return {
    url,
    dataDir,
    adminKey: key,
    close: async () => {
      await instance.close()
      await rm(dataDir, { recursive: true, force: true })
    },
  }
}

function auth(key) {
  return { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
}

test('key records verify only the exact secret', () => {
  const { record, key } = createKeyRecord({ name: 'device', scope: 'device' })
  const keys = new Map([[record.id, record]])
  assert.equal(verifyKey(key, keys)?.id, record.id)
  assert.equal(verifyKey(`${key}x`, keys), null)
  assert.equal(verifyKey('nonsense', keys), null)
  assert.equal(verifyKey(key, new Map()), null)
})

test('tickets are single-use, purpose-bound and expiring', async () => {
  const tickets = new TicketStore({ ttlMs: 30 })
  const { token } = tickets.issue('dot1', 'control')
  assert.equal(tickets.consume(token, 'view'), null)
  const second = tickets.issue('dot1', 'control')
  assert.equal(tickets.consume(second.token, 'control')?.dotId, 'dot1')
  assert.equal(tickets.consume(second.token, 'control'), null)
  const expiring = tickets.issue('dot1', 'control')
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(tickets.consume(expiring.token, 'control'), null)
})

test('auth limiter blocks after too many failures', () => {
  const limiter = new AuthLimiter({ max: 3 })
  assert.equal(limiter.allow('a'), true)
  limiter.fail('a')
  limiter.fail('a')
  limiter.fail('a')
  assert.equal(limiter.allow('a'), false)
  assert.equal(limiter.allow('b'), true)
})

test('only public http(s) URLs are navigable', () => {
  assert.equal(isPublicUrl('https://example.com/a'), true)
  assert.equal(isPublicUrl('http://news.site:8080/'), true)
  for (const blocked of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'http://localhost:8787/',
    'http://127.0.0.1/',
    'http://10.0.0.5/',
    'http://192.168.1.4/',
    'http://169.254.169.254/latest/meta-data/',
    'http://foo.local/',
    'http://[::1]/',
    'http://172.20.0.1/',
  ]) {
    assert.equal(isPublicUrl(blocked), false, blocked)
  }
})

test('agent page actions validate before touching a browser', () => {
  assert.deepEqual(validatePageAction({ action: 'view' }), { action: 'view' })
  assert.equal(validatePageAction({ action: 'goto', text: 'https://example.com/' }).text, 'https://example.com/')
  assert.equal(validatePageAction({ action: 'goto', text: 'http://127.0.0.1:1234/' }, { allowLocal: true }).text, 'http://127.0.0.1:1234/')
  assert.throws(() => validatePageAction({ action: 'goto', text: 'http://127.0.0.1/' }), /公网/)
  assert.deepEqual(validatePageAction({ action: 'click', x: 10, y: 20 }), { action: 'click', x: 10, y: 20 })
  assert.throws(() => validatePageAction({ action: 'click', x: 9999, y: 0 }), /坐标/)
  assert.throws(() => validatePageAction({ action: 'type', text: 'x'.repeat(4097) }), /文字/)
  assert.throws(() => validatePageAction({ action: 'key', text: 'F5' }), /按键/)
  assert.equal(validatePageAction({ action: 'key', text: 'Enter' }).text, 'Enter')
  assert.equal(validatePageAction({ action: 'scroll', y: 9999 }).y, 1200)
  assert.equal(validatePageAction({ action: 'scroll', y: -9999 }).y, -1200)
  assert.throws(() => validatePageAction({ action: 'scroll', y: 'nope' }), /滚动/)
  assert.throws(() => validatePageAction({ action: 'delete' }), /不支持/)
  assert.throws(() => validatePageAction(null), /请求体/)
})

test('http surface: auth, keys, dots, tickets', async (t) => {
  const instance = await startInstance()
  t.after(() => instance.close())

  const health = await fetch(`${instance.url}/healthz`)
  assert.equal(health.status, 200)

  assert.equal((await fetch(`${instance.url}/api/dots`)).status, 401)
  assert.equal((await fetch(`${instance.url}/api/dots`, { headers: auth('dshbot_deadbeef_bogusbogusbogusbogus') })).status, 401)

  const me = await fetch(`${instance.url}/api/me`, { headers: auth(instance.adminKey) })
  assert.equal(me.status, 200)
  assert.equal((await me.json()).key.scope, 'admin')

  const created = await fetch(`${instance.url}/api/keys`, {
    method: 'POST',
    headers: auth(instance.adminKey),
    body: JSON.stringify({ name: '手机', scope: 'device' }),
  })
  assert.equal(created.status, 201)
  const device = await created.json()

  const denied = await fetch(`${instance.url}/api/dots`, {
    method: 'POST',
    headers: auth(device.key),
    body: JSON.stringify({ name: '设备不该能建' }),
  })
  assert.equal(denied.status, 403)

  const dotResponse = await fetch(`${instance.url}/api/dots`, {
    method: 'POST',
    headers: auth(instance.adminKey),
    body: JSON.stringify({ name: '调研助手', emoji: '🔎' }),
  })
  assert.equal(dotResponse.status, 201)
  const { dot } = await dotResponse.json()

  assert.equal((await fetch(`${instance.url}/api/dots/${dot.id}/page`)).status, 401)
  const invalidAction = await fetch(`${instance.url}/api/dots/${dot.id}/action`, {
    method: 'POST',
    headers: auth(device.key),
    body: JSON.stringify({ action: 'not-a-real-action' }),
  })
  assert.equal(invalidAction.status, 400)
  assert.equal((await invalidAction.json()).code, 'bad-action')
  const privateGoto = await fetch(`${instance.url}/api/dots/${dot.id}/action`, {
    method: 'POST',
    headers: auth(device.key),
    body: JSON.stringify({ action: 'goto', text: 'http://127.0.0.1/' }),
  })
  assert.equal(privateGoto.status, 400)
  assert.equal((await privateGoto.json()).code, 'bad-url')

  const listed = await (await fetch(`${instance.url}/api/dots`, { headers: auth(device.key) })).json()
  assert.deepEqual(listed.dots.map((entry) => entry.id), [dot.id])

  const ticket = await fetch(`${instance.url}/api/dots/${dot.id}/ticket`, {
    method: 'POST',
    headers: auth(device.key),
  })
  assert.equal(ticket.status, 200)
  const { ticket: token } = await ticket.json()
  assert.equal(typeof token, 'string')

  const lastAdmin = await fetch(`${instance.url}/api/keys/${(await (await fetch(`${instance.url}/api/keys`, { headers: auth(instance.adminKey) })).json()).keys.find((key) => key.scope === 'admin').id}`, {
    method: 'DELETE',
    headers: auth(instance.adminKey),
  })
  assert.equal(lastAdmin.status, 409)
})

test('websocket refuses invalid tickets', async (t) => {
  const instance = await startInstance()
  t.after(() => instance.close())

  const dot = await (await fetch(`${instance.url}/api/dots`, {
    method: 'POST',
    headers: auth(instance.adminKey),
    body: JSON.stringify({ name: 'ws' }),
  })).json()

  const outcome = await new Promise((resolve) => {
    const socket = new WebSocket(instance.url.replace('http', 'ws') + `/ws?ticket=bogus&dot=${dot.dot.id}`)
    socket.on('open', () => {
      socket.close()
      resolve('open')
    })
    socket.on('error', () => resolve('rejected'))
    socket.on('unexpected-response', () => resolve('rejected'))
  })
  assert.equal(outcome, 'rejected')
})

test('repeated auth failures are throttled', async (t) => {
  const instance = await startInstance()
  t.after(() => instance.close())

  let last = 0
  for (let index = 0; index < 20; index += 1) {
    const response = await fetch(`${instance.url}/api/dots`, {
      headers: auth(`dshbot_deadbeef_wrongsecretwrongsecret${index}`),
    })
    last = response.status
    if (last === 429) break
  }
  assert.equal(last, 429)
})

// ---------------------------------------------------------------------------
// v2 protocol and arbitration (fake browser launcher; no Chromium required)

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForCondition(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(10)
  }
  throw new Error('条件在超时前没有满足')
}

async function startFake(overrides = {}) {
  const fake = createFakeLaunch()
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-v2-test-'))
  const { key } = createKeyRecord({ name: 'v2-test', scope: 'admin' })
  const instance = await createDshbotServer({
    dataDir, port: 0, host: '127.0.0.1', adminKey: key, idleMs: 60_000, allowLocal: true,
    launch: fake.launch, heartbeatMs: 5_000, heartbeatMisses: 3, slowViewerMs: 2_000,
    inputWaitTimeoutMs: 60, maxConnections: 64, ...overrides,
  }, { log: () => {} })
  const { url } = await instance.listen()
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
  async function api(path, { method = 'GET', body } = {}) {
    const response = await fetch(`${url}/api${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let data
    try { data = text === '' ? {} : JSON.parse(text) } catch { data = text }
    return { status: response.status, data }
  }
  async function createDot(name = 'v2') {
    const response = await api('/dots', { method: 'POST', body: { name } })
    assert.equal(response.status, 201, JSON.stringify(response.data))
    return response.data.dot
  }
  async function ticket(dotId, body = {}) {
    return api(`/dots/${dotId}/ticket`, { method: 'POST', body })
  }
  async function close() {
    await instance.close().catch(() => {})
    await sleep(20)
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  }
  return { instance, fake, key, dataDir, url, headers, api, createDot, ticket, close }
}

function wsOutcome(url, ticket) {
  return new Promise((resolve) => {
    const socket = new WebSocket(url.replace(/^http/, 'ws') + `/ws?ticket=${encodeURIComponent(ticket)}`)
    socket.on('open', () => {
      socket.close()
      resolve('open')
    })
    socket.on('error', () => resolve('rejected'))
    socket.on('unexpected-response', () => resolve('rejected'))
  })
}

function connectV2(url, ticket, { autoPong = true } = {}) {
  const socket = new WebSocket(url.replace(/^http/, 'ws') + `/ws?ticket=${encodeURIComponent(ticket)}`)
  const messages = []
  const client = {
    socket,
    messages,
    mark() { return messages.length },
    send(message) { socket.send(JSON.stringify(message)) },
    close() { try { socket.close() } catch {} },
    async waitFor(predicate, { since = 0, timeoutMs = 5_000, label = 'event' } = {}) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        for (let index = since; index < messages.length; index += 1) {
          if (predicate(messages[index], index)) return messages[index]
        }
        await sleep(10)
      }
      throw new Error(`等待 ${label} 超时：${JSON.stringify(messages.slice(since).filter((m) => !m.binary).slice(-8))}`)
    },
  }
  socket.on('message', (data, isBinary) => {
    if (isBinary) {
      const buffer = Buffer.from(data)
      messages.push({ binary: true, buffer, frame: decodeFrame(buffer) })
      return
    }
    const message = JSON.parse(String(data))
    if (message.type === 'ping' && autoPong) socket.send(JSON.stringify({ type: 'pong', nonce: message.nonce }))
    messages.push(message)
  })
  socket.on('error', () => {})
  client.opened = new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
    socket.once('unexpected-response', () => reject(new Error('websocket upgrade rejected')))
  })
  return client
}

function connectV1(url, ticket) {
  const socket = new WebSocket(url.replace(/^http/, 'ws') + `/ws?ticket=${encodeURIComponent(ticket)}`)
  const messages = []
  const client = {
    socket,
    messages,
    mark() { return messages.length },
    send(message) { socket.send(JSON.stringify(message)) },
    close() { try { socket.close() } catch {} },
    async waitFor(predicate, { since = 0, timeoutMs = 5_000, label = 'event' } = {}) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        for (let index = since; index < messages.length; index += 1) {
          if (predicate(messages[index], index)) return messages[index]
        }
        await sleep(10)
      }
      throw new Error(`等待 ${label} 超时：${JSON.stringify(messages.slice(since).filter((m) => !m.binary).slice(-8))}`)
    },
  }
  socket.on('message', (data, isBinary) => {
    if (isBinary) {
      messages.push({ binary: true, buffer: Buffer.from(data) })
      return
    }
    messages.push(JSON.parse(String(data)))
  })
  socket.on('error', () => {})
  client.opened = new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
    socket.once('unexpected-response', () => reject(new Error('websocket upgrade rejected')))
  })
  return client
}

async function openV2Panel(env, dotId) {
  const ticket = await env.ticket(dotId, { v: 2 })
  assert.equal(ticket.status, 200, JSON.stringify(ticket.data))
  const client = connectV2(env.url, ticket.data.ticket)
  await client.opened
  const hello = await client.waitFor((message) => message.type === 'hello', { label: 'hello' })
  const state = await client.waitFor((message) => message.type === 'state', { label: 'state' })
  return { client, hello, state }
}

async function waitForState(client, predicate, options = {}) {
  return client.waitFor((message) => message.type === 'state' && predicate(message), { label: 'state', ...options })
}

test('v2 protocol advertises itself and isolates legacy tickets/actions', async (t) => {
  const envV2 = await startFake({ streamV2Dots: ['*'] })
  const envV1 = await startFake()
  t.after(() => envV1.close())
  t.after(() => envV2.close())

  const health = await (await fetch(`${envV2.url}/healthz`)).json()
  assert.deepEqual(health.protocols, ['http-v1', 'ws-v2'])
  assert.deepEqual(health.streamVersions, [1, 2])

  const v2dot = await envV2.createDot('v2')
  const v1dot = await envV1.createDot('v1')

  let ticket = await envV2.ticket(v2dot.id)
  assert.equal(ticket.status, 400)
  assert.equal(ticket.data.code, 'upgrade-required')
  ticket = await envV2.ticket(v2dot.id, { v: 2 })
  assert.equal(ticket.status, 200)
  assert.equal(ticket.data.protocol, 'ws-v2')

  ticket = await envV1.ticket(v1dot.id, { v: 2 })
  assert.equal(ticket.status, 400)
  assert.equal(ticket.data.code, 'v2-not-enabled')
  ticket = await envV1.ticket(v1dot.id)
  assert.equal(ticket.status, 200)
  assert.equal(ticket.data.protocol, 'http-v1')

  // Ticket purpose is bound to the protocol version; old tickets are refused.
  const legacyPurpose = envV2.instance.tickets.issue(v2dot.id, 'control')
  assert.equal(await wsOutcome(envV2.url, legacyPurpose.token), 'rejected')
  const newPurpose = envV1.instance.tickets.issue(v1dot.id, 'control-v2')
  assert.equal(await wsOutcome(envV1.url, newPurpose.token), 'rejected')

  let info = await envV2.api(`/dots/${v2dot.id}`)
  assert.equal(info.data.protocol, 'ws-v2')
  assert.equal(info.data.browser, null)
  info = await envV1.api(`/dots/${v1dot.id}`)
  assert.equal(info.data.protocol, 'http-v1')

  for (const [method, path, body] of [
    ['GET', `/dots/${v2dot.id}/page`, undefined],
    ['POST', `/dots/${v2dot.id}/action`, { action: 'view' }],
    ['POST', `/dots/${v2dot.id}/action`, { action: 'goto', text: 'https://example.com/' }],
    ['POST', `/dots/${v2dot.id}/navigate`, { url: 'https://example.com/' }],
    ['POST', `/dots/${v2dot.id}/pause`, { requestId: 'r1' }],
  ]) {
    const response = await envV2.api(path, { method, body })
    assert.equal(response.status, 400, `${method} ${path}`)
    assert.equal(response.data.code, 'version-required', `${method} ${path}`)
  }
  const pauseOnV1 = await envV1.api(`/dots/${v1dot.id}/pause`, { method: 'POST', body: { requestId: 'r1', sessionId: 's', epoch: 1, document: 1 } })
  assert.equal(pauseOnV1.status, 400)
  assert.equal(pauseOnV1.data.code, 'v2-not-enabled')
})

test('same Dot concurrent start launches exactly one browser', async (t) => {
  const env = await startFake({ streamV2Dots: ['*'] })
  t.after(() => env.close())
  const dot = await env.createDot('concurrent')

  const [first, second] = await Promise.all([
    env.api(`/dots/${dot.id}/start`, { method: 'POST' }),
    env.api(`/dots/${dot.id}/start`, { method: 'POST' }),
  ])
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.equal(env.fake.launches.length, 1, '并发启动只能拉起一个 Chromium profile')
  assert.equal(env.instance.browsers.session(dot.id).mode, 'agent')
})

test('v2 panel gets hello, state, initial frame; second viewer replays the current frame', async (t) => {
  const env = await startFake({ streamV2Dots: ['*'] })
  t.after(() => env.close())
  const dot = await env.createDot('stream')

  const ticket = await env.ticket(dot.id, { v: 2 })
  const first = connectV2(env.url, ticket.data.ticket)
  await first.opened
  const hello = await first.waitFor((message) => message.type === 'hello', { label: 'hello' })
  const state = await first.waitFor((message) => message.type === 'state', { label: 'state' })
  const firstFrame = await first.waitFor((message) => message.binary, { label: 'first frame' })
  const helloIndex = first.messages.indexOf(hello)
  const stateIndex = first.messages.indexOf(state)
  const frameIndex = first.messages.indexOf(firstFrame)
  assert.ok(helloIndex < stateIndex && stateIndex < frameIndex, '先 hello、再 state、再首帧')
  assert.equal(hello.v, 2)
  assert.equal(typeof hello.viewerId, 'string')
  assert.equal(typeof hello.sessionId, 'string')
  assert.deepEqual(hello.viewport, { width: 1280, height: 800 })
  assert.equal(hello.document, 1)
  assert.equal(hello.epoch, 1)
  assert.equal(hello.mode, 'agent')
  assert.equal(hello.controllerId, null)
  assert.equal(hello.takeover, null)
  assert.equal(state.sessionId, hello.sessionId)
  assert.equal(state.revision, 0)
  assert.equal(firstFrame.frame.document, 1)
  assert.equal(firstFrame.frame.epoch, 1)
  assert.equal(firstFrame.frame.frameSeq, 1)
  assert.equal(firstFrame.frame.appliedInputSeq, 0)
  assert.equal(firstFrame.frame.jpeg.toString('utf8'), 'fake-jpeg-1')

  const context = env.fake.contexts[0]
  const page = context.pages()[0]
  const cdp = context.cdpFor(page)
  assert.equal(cdp.listenerCount('Page.screencastFrame'), 1)
  assert.equal(cdp.listenerCount('Page.frameNavigated'), 1)

  // Second viewer on a still page still receives the current frame.
  const ticket2 = await env.ticket(dot.id, { v: 2 })
  const second = connectV2(env.url, ticket2.data.ticket)
  await second.opened
  await second.waitFor((message) => message.type === 'hello', { label: 'second hello' })
  await second.waitFor((message) => message.type === 'state', { label: 'second state' })
  const secondFrame = await second.waitFor((message) => message.binary, { label: 'second frame' })
  assert.equal(secondFrame.frame.frameSeq, 1, '静止页面重放当前缓存帧')
  assert.equal(cdp.listenerCount('Page.screencastFrame'), 1, '只维持一条 CDP 投屏')

  // A CDP frame reaches both viewers; ack is sent immediately.
  const markA = first.mark()
  const markB = second.mark()
  cdp.emitFrame(Buffer.from('cast-frame-2'), 'cast-9')
  const frameA = await first.waitFor((message) => message.binary && message.frame.frameSeq === 2, { since: markA, label: 'cast A' })
  await second.waitFor((message) => message.binary && message.frame.frameSeq === 2, { since: markB, label: 'cast B' })
  assert.equal(frameA.frame.jpeg.toString('utf8'), 'cast-frame-2')
  assert.deepEqual(cdp.acked, ['cast-9'])

  // Closing a viewer does not disturb the other; closing all stops the cast and unbinds the listener.
  second.close()
  await waitForCondition(() => env.instance.browsers.session(dot.id)?.viewers.size === 1)
  assert.equal(cdp.listenerCount('Page.screencastFrame'), 1)
  first.close()
  await waitForCondition(() => cdp.listenerCount('Page.screencastFrame') === 0)
  assert.equal(cdp.listenerCount('Page.frameNavigated'), 1, '页面事件监听保持一条')

  // Reopening starts exactly one screencast again (no listener leak).
  const ticket3 = await env.ticket(dot.id, { v: 2 })
  const third = connectV2(env.url, ticket3.data.ticket)
  await third.opened
  await third.waitFor((message) => message.binary, { label: 'third frame' })
  assert.equal(cdp.listenerCount('Page.screencastFrame'), 1)
  third.close()
  await waitForCondition(() => cdp.listenerCount('Page.screencastFrame') === 0)
  assert.equal(cdp.listenerCount('Page.screencastFrame'), 0)
})

test('v2 stream: only one of two racing windows gets control, errors carry state', async (t) => {
  const env = await startFake({ streamV2Dots: ['*'] })
  t.after(() => env.close())
  const dot = await env.createDot('race')
  const ticketA = await env.ticket(dot.id, { v: 2 })
  const ticketB = await env.ticket(dot.id, { v: 2 })
  const a = connectV2(env.url, ticketA.data.ticket)
  const b = connectV2(env.url, ticketB.data.ticket)
  await Promise.all([a.opened, b.opened])
  const helloA = await a.waitFor((message) => message.type === 'hello', { label: 'A hello' })
  const helloB = await b.waitFor((message) => message.type === 'hello', { label: 'B hello' })
  await a.waitFor((message) => message.type === 'state', { label: 'A state' })
  await b.waitFor((message) => message.type === 'state', { label: 'B state' })
  const markA = a.mark()
  const markB = b.mark()
  a.send({ type: 'take', opId: 'race-a', epoch: 1, document: 1 })
  b.send({ type: 'take', opId: 'race-b', epoch: 1, document: 1 })
  const [replyA, replyB] = await Promise.all([
    a.waitFor((message) => (message.type === 'ack' || message.type === 'error') && message.opId === 'race-a', { since: markA, label: 'A reply' }),
    b.waitFor((message) => (message.type === 'ack' || message.type === 'error') && message.opId === 'race-b', { since: markB, label: 'B reply' }),
  ])
  const replies = [replyA, replyB]
  const winner = replies.find((reply) => reply.type === 'ack')
  const loser = replies.find((reply) => reply.type === 'error')
  assert.ok(winner, '应当恰好一位申请者获得控制权')
  assert.equal(winner.mode, 'human')
  assert.ok(loser, '另一位申请者应当被拒绝')
  assert.equal(loser.code, 'busy')
  assert.equal(loser.state.mode, 'human')
  assert.equal(loser.state.sessionId, helloA.sessionId)
  assert.ok([helloA.viewerId, helloB.viewerId].includes(winner.controllerId))
  assert.equal(loser.state.controllerId, winner.controllerId)
  a.close()
  b.close()
})

test('v2 arbitration: input ordering, epoch/document checks, opId/seq dedupe and give', async (t) => {
  const env = await startFake({ streamV2Dots: ['*'] })
  t.after(() => env.close())
  const dot = await env.createDot('arbiter')
  const ticketA = await env.ticket(dot.id, { v: 2 })
  const ticketB = await env.ticket(dot.id, { v: 2 })
  const a = connectV2(env.url, ticketA.data.ticket)
  const b = connectV2(env.url, ticketB.data.ticket)
  await Promise.all([a.opened, b.opened])
  const helloA = await a.waitFor((message) => message.type === 'hello', { label: 'A hello' })
  await b.waitFor((message) => message.type === 'hello', { label: 'B hello' })
  await a.waitFor((message) => message.type === 'state', { label: 'A state' })

  a.send({ type: 'take', opId: 'take-1', epoch: 1, document: 1 })
  const taken = await a.waitFor((message) => message.type === 'ack' && message.opId === 'take-1', { label: 'take ack' })
  assert.equal(taken.mode, 'human')
  assert.equal(taken.epoch, 2)
  assert.equal(taken.controllerId, helloA.viewerId)

  // Duplicate opId returns the original result and does not re-run the take.
  const markDup = a.mark()
  a.send({ type: 'take', opId: 'take-1', epoch: 1, document: 1 })
  const duplicate = await a.waitFor((message) => message.type === 'ack' && message.opId === 'take-1', { since: markDup, label: 'duplicate take ack' })
  assert.equal(duplicate.epoch, 2)
  assert.equal(duplicate.mode, 'human')

  const context = env.fake.contexts[0]
  const page = context.pages()[0]
  // seq 1 click is executed exactly once even when the client repeats it.
  let mark = a.mark()
  a.send({ type: 'input', seq: 1, epoch: 2, document: 1, event: { type: 'click', x: 10, y: 20 } })
  const ackOne = await a.waitFor((message) => message.type === 'ack' && message.seq === 1, { since: mark, label: 'input ack' })
  assert.equal(ackOne.epoch, 2)
  assert.equal(page.mouse.events.filter((event) => event.type === 'click' && event.x === 10 && event.y === 20).length, 1)
  mark = a.mark()
  a.send({ type: 'input', seq: 1, epoch: 2, document: 1, event: { type: 'click', x: 10, y: 20 } })
  await a.waitFor((message) => message.type === 'ack' && message.seq === 1, { since: mark, label: 'duplicate input ack' })
  assert.equal(page.mouse.events.filter((event) => event.type === 'click').length, 1, '重复序号不再执行')

  mark = a.mark()
  a.send({ type: 'input', seq: 2, epoch: 1, document: 1, event: { type: 'text', text: 'old epoch' } })
  const staleEpoch = await a.waitFor((message) => message.type === 'error' && message.code === 'stale-epoch', { since: mark, label: 'stale epoch' })
  assert.equal(staleEpoch.state.mode, 'human')
  mark = a.mark()
  a.send({ type: 'input', seq: 2, epoch: 2, document: 99, event: { type: 'text', text: 'old page' } })
  const staleDocument = await a.waitFor((message) => message.type === 'error' && message.code === 'stale-document', { since: mark, label: 'stale document' })
  assert.equal(staleDocument.state.document, 1)
  mark = a.mark()
  a.send({ type: 'input', seq: 5, epoch: 2, document: 1, event: { type: 'text', text: 'gap' } })
  const gap = await a.waitFor((message) => message.type === 'error' && message.code === 'bad-input', { since: mark, label: 'seq gap' })
  assert.equal(gap.state.mode, 'human')

  // Another viewer cannot write, take or give while someone else controls.
  mark = b.mark()
  b.send({ type: 'input', seq: 1, epoch: 2, document: 1, event: { type: 'text', text: 'intruder' } })
  const intruder = await b.waitFor((message) => message.type === 'error' && message.code === 'not-controller', { since: mark, label: 'not controller input' })
  assert.equal(intruder.state.controllerId, helloA.viewerId)
  mark = b.mark()
  b.send({ type: 'take', opId: 'b-take', epoch: 2, document: 1 })
  const busy = await b.waitFor((message) => message.type === 'error' && message.code === 'busy', { since: mark, label: 'busy take' })
  assert.equal(busy.state.mode, 'human')
  mark = b.mark()
  b.send({ type: 'give', opId: 'b-give', epoch: 2, document: 1, lastSeq: 0 })
  const notController = await b.waitFor((message) => message.type === 'error' && message.code === 'not-controller', { since: mark, label: 'not controller give' })
  assert.equal(notController.state.mode, 'human')

  // Press a key down; giving must release it and move the epoch.
  mark = a.mark()
  a.send({ type: 'input', seq: 2, epoch: 2, document: 1, event: { type: 'key', action: 'down', key: 'Enter' } })
  await a.waitFor((message) => message.type === 'ack' && message.seq === 2, { since: mark, label: 'key down ack' })
  assert.ok(page.keyboard.events.some((event) => event.type === 'down' && event.key === 'Enter'))

  // Give with a stale document fails and changes nothing.
  mark = a.mark()
  a.send({ type: 'give', opId: 'give-stale', epoch: 2, document: 99, lastSeq: 2 })
  const giveStale = await a.waitFor((message) => message.type === 'error' && message.code === 'stale-document', { since: mark, label: 'give stale' })
  assert.equal(giveStale.state.mode, 'human')

  mark = a.mark()
  a.send({ type: 'give', opId: 'give-1', epoch: 2, document: 1, lastSeq: 2 })
  const given = await a.waitFor((message) => message.type === 'ack' && message.opId === 'give-1', { since: mark, label: 'give ack' })
  assert.equal(given.mode, 'agent')
  assert.equal(given.epoch, 3)
  assert.equal(given.controllerId, null)
  assert.ok(page.keyboard.events.some((event) => event.type === 'up' && event.key === 'Enter'), '交还应释放按下的键')

  // Old-epoch input after the give is rejected with state.
  mark = a.mark()
  a.send({ type: 'input', seq: 2, epoch: 2, document: 1, event: { type: 'text', text: 'late' } })
  const late = await a.waitFor((message) => message.type === 'error' && message.code === 'stale-epoch', { since: mark, label: 'late input' })
  assert.equal(late.state.mode, 'agent')
  assert.equal(late.state.epoch, 3)

  a.close()
  b.close()
})

test('controller disconnect pauses control, releases input and needs an explicit re-take', async (t) => {
  const env = await startFake({ streamV2Dots: ['*'] })
  t.after(() => env.close())
  const dot = await env.createDot('pause')
  const ticketA = await env.ticket(dot.id, { v: 2 })
  const ticketB = await env.ticket(dot.id, { v: 2 })
  const a = connectV2(env.url, ticketA.data.ticket)
  const b = connectV2(env.url, ticketB.data.ticket)
  await Promise.all([a.opened, b.opened])
  await a.waitFor((message) => message.type === 'hello', { label: 'A hello' })
  await a.waitFor((message) => message.type === 'state', { label: 'A state' })
  await b.waitFor((message) => message.type === 'state', { label: 'B state' })
  a.send({ type: 'take', opId: 'take', epoch: 1, document: 1 })
  await a.waitFor((message) => message.type === 'ack' && message.opId === 'take', { label: 'take ack' })
  let mark = a.mark()
  a.send({ type: 'input', seq: 1, epoch: 2, document: 1, event: { type: 'key', action: 'down', key: 'a' } })
  await a.waitFor((message) => message.type === 'ack' && message.seq === 1, { since: mark, label: 'key down' })

  const page = env.fake.contexts[0].pages()[0]
  const markB = b.mark()
  a.close()
  const paused = await waitForState(b, (state) => state.mode === 'paused', { since: markB, label: 'paused state' })
  assert.equal(paused.controllerId, null)
  assert.equal(paused.epoch, 3, '断开也是控制阶段切换')
  await waitForCondition(() => page.keyboard.events.some((event) => event.type === 'up' && event.key === 'a'))

  // Old late commands from the closed connection are gone; a new viewer sees paused.
  const ticketC = await env.ticket(dot.id, { v: 2 })
  const c = connectV2(env.url, ticketC.data.ticket)
  await c.opened
  const helloC = await c.waitFor((message) => message.type === 'hello', { label: 'C hello' })
  assert.equal(helloC.mode, 'paused')
  assert.equal(helloC.controllerId, null)
  assert.equal(helloC.epoch, 3)
  const markC = c.mark()
  c.send({ type: 'take', opId: 'retake', epoch: 3, document: 1 })
  const retaken = await c.waitFor((message) => message.type === 'ack' && message.opId === 'retake', { since: markC, label: 'retake ack' })
  assert.equal(retaken.mode, 'human')
  assert.equal(retaken.epoch, 4)
  assert.equal(retaken.controllerId, helloC.viewerId)

  // Another connected window is still read-only while C controls.
  mark = b.mark()
  b.send({ type: 'take', opId: 'b-take', epoch: 4, document: 1 })
  const busy = await b.waitFor((message) => message.type === 'error' && message.code === 'busy', { since: markB, label: 'busy after retake' })
  assert.equal(busy.state.controllerId, helloC.viewerId)

  mark = c.mark()
  c.send({ type: 'give', opId: 'give', epoch: 4, document: 1, lastSeq: 0 })
  const given = await c.waitFor((message) => message.type === 'ack' && message.opId === 'give', { since: mark, label: 'give' })
  assert.equal(given.mode, 'agent')
  assert.equal(given.epoch, 5)
  a.close()
  b.close()
  c.close()
})

test('heartbeat timeout disconnects a silent controller and pauses the browser', async (t) => {
  const env = await startFake({ streamV2Dots: ['*'], heartbeatMs: 40, heartbeatMisses: 2 })
  t.after(() => env.close())
  const dot = await env.createDot('heartbeat')
  const ticketA = await env.ticket(dot.id, { v: 2 })
  const ticketB = await env.ticket(dot.id, { v: 2 })
  const silent = connectV2(env.url, ticketA.data.ticket, { autoPong: false })
  const alive = connectV2(env.url, ticketB.data.ticket)
  await Promise.all([silent.opened, alive.opened])
  await silent.waitFor((message) => message.type === 'hello', { label: 'silent hello' })
  await silent.waitFor((message) => message.type === 'state', { label: 'silent state' })
  await alive.waitFor((message) => message.type === 'state', { label: 'alive state' })

  const markSilent = silent.mark()
  silent.send({ type: 'take', opId: 'take', epoch: 1, document: 1 })
  await silent.waitFor((message) => message.type === 'ack' && message.opId === 'take', { since: markSilent, label: 'take ack' })

  const markAlive = alive.mark()
  await silent.waitFor((message) => message.type === 'error' && message.code === 'heartbeat-timeout', { since: markSilent, label: 'heartbeat error', timeoutMs: 2_000 })
  const paused = await waitForState(alive, (state) => state.mode === 'paused', { since: markAlive, label: 'paused after heartbeat', timeoutMs: 2_000 })
  assert.equal(paused.controllerId, null)
  assert.equal(paused.epoch, 3)
  alive.close()
  silent.close()
})

test('legacy v1 navigation is authorized and the HTTP arbiter blocks agent access during human control', async (t) => {
  const env = await startFake()
  t.after(() => env.close())
  const dot = await env.createDot('legacy')
  const started = await env.api(`/dots/${dot.id}/start`, { method: 'POST' })
  assert.equal(started.status, 200)

  const ticketA = (await env.ticket(dot.id)).data.ticket
  const ticketB = (await env.ticket(dot.id)).data.ticket
  const a = connectV1(env.url, ticketA)
  const b = connectV1(env.url, ticketB)
  await Promise.all([a.opened, b.opened])
  const helloA = await a.waitFor((message) => message.type === 'hello', { label: 'A hello' })
  await b.waitFor((message) => message.type === 'hello', { label: 'B hello' })

  const target = 'http://127.0.0.1:4444/first'
  // A non-controller viewer cannot navigate, neither before nor after a takeover.
  let mark = b.mark()
  b.send({ type: 'navigate', url: target })
  await b.waitFor((message) => message.type === 'error' && message.code === 'not-controller', { since: mark, label: 'non-controller navigate' })
  assert.equal(env.fake.contexts[0].pages()[0].navigations.length, 0)

  mark = a.mark()
  a.send({ type: 'takeover', name: 'owner' })
  await a.waitFor((message) => message.type === 'controller' && message.id === helloA.viewer, { since: mark, label: 'takeover' })
  mark = b.mark()
  b.send({ type: 'navigate', url: target })
  await b.waitFor((message) => message.type === 'error' && message.code === 'not-controller', { since: mark, label: 'non-controller navigate 2' })

  // The controller can navigate; the nav event is emitted.
  mark = a.mark()
  a.send({ type: 'navigate', url: target })
  const navigated = await a.waitFor((message) => message.type === 'nav' && String(message.url).includes('127.0.0.1:4444'), { since: mark, label: 'nav event' })
  assert.equal(navigated.url, target)

  // Legacy HTTP reads, writes and navigation share the arbiter.
  for (const [method, path, body] of [
    ['GET', `/dots/${dot.id}/page`, undefined],
    ['POST', `/dots/${dot.id}/action`, { action: 'view' }],
    ['POST', `/dots/${dot.id}/navigate`, { url: 'http://127.0.0.1:4445/' }],
  ]) {
    const response = await env.api(path, { method, body })
    assert.equal(response.status, 409, `${method} ${path}`)
    assert.equal(response.data.code, 'controller-busy', `${method} ${path}`)
  }
  const countBefore = env.fake.contexts[0].pages()[0].navigations.length
  // A non-controller viewer input is rejected as well.
  mark = b.mark()
  b.send({ type: 'click', x: 10, y: 10 })
  await b.waitFor((message) => message.type === 'error' && message.code === 'not-controller', { since: mark, label: 'non-controller click' })
  assert.equal(env.fake.contexts[0].pages()[0].navigations.length, countBefore)

  mark = a.mark()
  a.send({ type: 'release' })
  await a.waitFor((message) => message.type === 'controller' && message.id === null, { since: mark, label: 'release' })
  const page = await env.api(`/dots/${dot.id}/page`)
  assert.equal(page.status, 200)
  const afterControl = await env.api(`/dots/${dot.id}/navigate`, { method: 'POST', body: { url: 'http://127.0.0.1:4445/' } })
  assert.equal(afterControl.status, 200)
  a.close()
  b.close()
})

test('v2 versioned HTTP reads/writes enforce instance, epoch and document and pause during human control', async (t) => {
  const env = await startFake({ streamV2Dots: ['*'] })
  t.after(() => env.close())
  const dot = await env.createDot('versioned')
  await env.api(`/dots/${dot.id}/start`, { method: 'POST' })
  let info = await env.api(`/dots/${dot.id}`)
  const initial = info.data.browser
  assert.equal(info.data.protocol, 'ws-v2')
  assert.equal(typeof initial.sessionId, 'string')
  assert.equal(initial.epoch, 1)
  assert.equal(initial.document, 1)
  const version = { sessionId: initial.sessionId, epoch: initial.epoch, document: initial.document }
  const query = (value, extra = '') => `?sessionId=${encodeURIComponent(value.sessionId)}&epoch=${value.epoch}&document=${value.document}${extra}`
  const page = env.fake.contexts[0].pages()[0]
  page._title = '测试页'
  page._text = '欢迎使用'
  page._controls = [{ x: 5, y: 6, tag: 'button', label: '按钮' }]

  let response = await env.api(`/dots/${dot.id}/page${query(version)}`)
  assert.equal(response.status, 200)
  assert.equal(response.data.sessionId, version.sessionId)
  assert.equal(response.data.epoch, 1)
  assert.equal(response.data.document, 1)
  assert.equal(response.data.title, '测试页')
  assert.equal(response.data.text, '欢迎使用')
  assert.deepEqual(response.data.controls, [{ x: 5, y: 6, tag: 'button', label: '按钮' }])
  assert.deepEqual(response.data.viewport, { width: 1280, height: 800 })

  response = await env.api(`/dots/${dot.id}/page`)
  assert.equal(response.status, 400)
  assert.equal(response.data.code, 'version-required')
  response = await env.api(`/dots/${dot.id}/action`, { method: 'POST', body: { action: 'view' } })
  assert.equal(response.status, 400)
  assert.equal(response.data.code, 'version-required')

  // Wrong instance/epoch/document are refused before touching the page.
  response = await env.api(`/dots/${dot.id}/action`, { method: 'POST', body: { action: 'view', ...version, sessionId: 'another-instance' } })
  assert.equal(response.status, 409)
  assert.equal(response.data.code, 'stale-session')
  response = await env.api(`/dots/${dot.id}/action`, { method: 'POST', body: { action: 'view', ...version, epoch: version.epoch - 1 } })
  assert.equal(response.status, 409)
  assert.equal(response.data.code, 'stale-epoch')
  response = await env.api(`/dots/${dot.id}/action`, { method: 'POST', body: { action: 'view', ...version, document: version.document + 1 } })
  assert.equal(response.status, 409)
  assert.equal(response.data.code, 'stale-document')

  // A navigation commits a new document; URL secrets are stripped for the model.
  const secretUrl = 'http://127.0.0.1:5555/form?token=abc123&x=1'
  response = await env.api(`/dots/${dot.id}/action`, { method: 'POST', body: { action: 'goto', text: secretUrl, ...version } })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.document, version.document + 1)
  assert.equal(response.data.epoch, version.epoch)
  assert.equal(response.data.sessionId, version.sessionId)
  assert.equal(response.data.url, 'http://127.0.0.1:5555/form?x=1')
  assert.equal(page.url(), secretUrl)
  const nextVersion = { sessionId: response.data.sessionId, epoch: response.data.epoch, document: response.data.document }
  response = await env.api(`/dots/${dot.id}/action`, { method: 'POST', body: { action: 'view', ...version } })
  assert.equal(response.status, 409)
  assert.equal(response.data.code, 'stale-document')
  assert.equal(response.data.state.document, nextVersion.document)

  // A second navigation is allowed with the fresh version.
  response = await env.api(`/dots/${dot.id}/action`, { method: 'POST', body: { action: 'reload', ...nextVersion } })
  assert.equal(response.status, 200)
  const reloaded = { sessionId: response.data.sessionId, epoch: response.data.epoch, document: response.data.document }

  // Human takeover blocks even view; the error includes the latest state.
  const panel = await openV2Panel(env, dot.id)
  panel.client.send({ type: 'take', opId: 't', epoch: reloaded.epoch, document: reloaded.document })
  const taken = await panel.client.waitFor((message) => message.type === 'ack' && message.opId === 't', { label: 'take' })
  const humanVersion = { sessionId: reloaded.sessionId, epoch: taken.epoch, document: taken.document }
  response = await env.api(`/dots/${dot.id}/page${query(humanVersion)}`)
  assert.equal(response.status, 409)
  assert.equal(response.data.code, 'paused')
  assert.equal(response.data.state.mode, 'human')
  assert.equal(response.data.state.controllerId, panel.hello.viewerId)
  response = await env.api(`/dots/${dot.id}/action`, { method: 'POST', body: { action: 'click', x: 5, y: 6, ...humanVersion } })
  assert.equal(response.status, 409)
  assert.equal(response.data.code, 'paused')
  panel.client.close()
})

test('model pause waits for the in-flight action, grants the claimer and rejects late work', async (t) => {
  const env = await startFake({ streamV2Dots: ['*'] })
  t.after(() => env.close())
  const dot = await env.createDot('pause-inflight')
  await env.api(`/dots/${dot.id}/start`, { method: 'POST' })
  const info = await env.api(`/dots/${dot.id}`)
  const version = { sessionId: info.data.browser.sessionId, epoch: info.data.browser.epoch, document: info.data.browser.document }
  const page = env.fake.contexts[0].pages()[0]
  const clickEvent = []
  const originalClick = page.mouse.click
  let releaseClick
  let notifyStarted
  const clickStarted = new Promise((resolve) => { notifyStarted = resolve })
  const clickGate = new Promise((resolve) => { releaseClick = resolve })
  page.mouse.click = async (x, y, options) => {
    clickEvent.push({ x, y })
    notifyStarted()
    await clickGate
    return originalClick.call(page.mouse, x, y, options)
  }

  // An action is already in flight when the model asks to pause.
  const actionPromise = env.api(`/dots/${dot.id}/action`, { method: 'POST', body: { action: 'click', x: 30, y: 40, ...version } })
  await clickStarted
  const pausePromise = env.api(`/dots/${dot.id}/pause`, { method: 'POST', body: { requestId: 'req-1', reason: '请登录后交还', ...version } })
  await waitForCondition(() => env.instance.browsers.session(dot.id)?.mode === 'pausing')
  const statePausing = env.instance.browsers.stateSnapshot(dot.id)
  assert.equal(statePausing.mode, 'pausing')
  assert.equal(statePausing.takeover.id, 'req-1')

  // New model work is refused while the in-flight click drains.
  const lateView = await env.api(`/dots/${dot.id}/action`, { method: 'POST', body: { action: 'view', ...version } })
  assert.equal(lateView.status, 409)
  assert.equal(lateView.data.code, 'paused')

  // A viewer can claim the same request while it is pausing; no human control
  // is granted until the click above reaches its execution boundary.
  const ticket = await env.ticket(dot.id, { v: 2 })
  const viewer = connectV2(env.url, ticket.data.ticket)
  await viewer.opened
  const hello = await viewer.waitFor((message) => message.type === 'hello', { label: 'viewer hello' })
  await viewer.waitFor((message) => message.type === 'state' && message.mode === 'pausing', { label: 'pausing state' })
  const mark = viewer.mark()
  viewer.send({ type: 'take', opId: 'claim', epoch: version.epoch, document: version.document, requestId: 'req-1' })
  await sleep(60)
  assert.equal(env.instance.browsers.session(dot.id).mode, 'pausing', '在途点击结束前不授予人工控制')

  releaseClick()
  const actionResult = await actionPromise
  assert.equal(actionResult.status, 200, JSON.stringify(actionResult.data))
  assert.equal(clickEvent.length, 1, '已发出的点击会执行完，不重放也不撤回')
  const pauseResult = await pausePromise
  assert.equal(pauseResult.status, 200, JSON.stringify(pauseResult.data))
  assert.equal(pauseResult.data.mode, 'human')
  assert.equal(pauseResult.data.controllerId, hello.viewerId)
  assert.equal(pauseResult.data.takeover.id, 'req-1')
  const claimAck = await viewer.waitFor((message) => message.type === 'ack' && message.opId === 'claim', { since: mark, label: 'claim ack' })
  assert.equal(claimAck.mode, 'human')
  assert.equal(claimAck.controllerId, hello.viewerId)

  // Cancel while a human already controls only settles the waiting request,
  // never takes control away (the human can still give back).
  const cancelled = await env.api(`/dots/${dot.id}/cancel-pause`, { method: 'POST', body: { requestId: 'req-1' } })
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.data.mode, 'human')
  assert.equal(cancelled.data.takeover, null)
  const markGive = viewer.mark()
  viewer.send({ type: 'give', opId: 'give', epoch: claimAck.epoch, document: claimAck.document, lastSeq: 0, requestId: 'req-1' })
  const given = await viewer.waitFor((message) => message.type === 'ack' && message.opId === 'give', { since: markGive, label: 'give after cancel' })
  assert.equal(given.mode, 'agent')
  viewer.close()
})

test('pause / cancel-pause / expired requestId state rules', async (t) => {
  const env = await startFake({ streamV2Dots: ['*'] })
  t.after(() => env.close())
  const dot = await env.createDot('pause-rules')
  await env.api(`/dots/${dot.id}/start`, { method: 'POST' })
  const panel = await openV2Panel(env, dot.id)
  let info = await env.api(`/dots/${dot.id}`)
  let version = { sessionId: info.data.browser.sessionId, epoch: info.data.browser.epoch, document: info.data.browser.document }

  // New pause enters waiting and publishes the request.
  let mark = panel.client.mark()
  let paused = await env.api(`/dots/${dot.id}/pause`, { method: 'POST', body: { requestId: 'r1', reason: '核对页面', ...version } })
  assert.equal(paused.status, 200, JSON.stringify(paused.data))
  assert.equal(paused.data.mode, 'waiting')
  assert.equal(paused.data.takeover.id, 'r1')
  assert.equal(paused.data.takeover.reason, '核对页面')
  assert.equal(paused.data.epoch, version.epoch + 1)
  await waitForState(panel.client, (state) => state.mode === 'waiting' && state.takeover?.id === 'r1', { since: mark })

  // Take without or with a wrong requestId is refused; the right id grants control.
  mark = panel.client.mark()
  panel.client.send({ type: 'take', opId: 'wrong-id', epoch: paused.data.epoch, document: paused.data.document, requestId: 'other' })
  const wrong = await panel.client.waitFor((message) => message.type === 'error' && message.opId === 'wrong-id', { since: mark, label: 'wrong id take' })
  assert.equal(wrong.code, 'request-changed')
  assert.equal(wrong.state.mode, 'waiting')
  mark = panel.client.mark()
  panel.client.send({ type: 'take', opId: 'right-id', epoch: paused.data.epoch, document: paused.data.document, requestId: 'r1' })
  const taken = await panel.client.waitFor((message) => message.type === 'ack' && message.opId === 'right-id', { since: mark, label: 'take right id' })
  assert.equal(taken.mode, 'human')
  assert.equal(taken.epoch, paused.data.epoch + 1)
  assert.equal(taken.controllerId, panel.hello.viewerId)

  // Repeated pause with the same requestId is idempotent and returns the snapshot.
  let repeated = await env.api(`/dots/${dot.id}/pause`, { method: 'POST', body: { requestId: 'r1', ...version } })
  assert.equal(repeated.status, 200)
  assert.equal(repeated.data.mode, 'human')
  assert.equal(repeated.data.takeover.id, 'r1')

  // Give with a wrong requestId is refused and keeps the state.
  mark = panel.client.mark()
  panel.client.send({ type: 'give', opId: 'give-wrong', epoch: taken.epoch, document: taken.document, lastSeq: 0, requestId: 'stale-id' })
  const giveWrong = await panel.client.waitFor((message) => message.type === 'error' && message.opId === 'give-wrong', { since: mark, label: 'give wrong id' })
  assert.equal(giveWrong.code, 'request-changed')
  assert.equal(giveWrong.state.mode, 'human')

  // Cancel while human: keeps human, clears the waiter, human gives back without requestId.
  let cancel = await env.api(`/dots/${dot.id}/cancel-pause`, { method: 'POST', body: { requestId: 'r1' } })
  assert.equal(cancel.status, 200)
  assert.equal(cancel.data.mode, 'human')
  assert.equal(cancel.data.takeover, null)
  mark = panel.client.mark()
  panel.client.send({ type: 'give', opId: 'give-1', epoch: taken.epoch, document: taken.document, lastSeq: 0 })
  const given = await panel.client.waitFor((message) => message.type === 'ack' && message.opId === 'give-1', { since: mark, label: 'give-1' })
  assert.equal(given.mode, 'agent')

  // Pause then cancel while waiting returns to agent with a cancelled settlement.
  info = await env.api(`/dots/${dot.id}`)
  version = { sessionId: info.data.browser.sessionId, epoch: info.data.browser.epoch, document: info.data.browser.document }
  paused = await env.api(`/dots/${dot.id}/pause`, { method: 'POST', body: { requestId: 'r2', ...version } })
  assert.equal(paused.status, 200)
  assert.equal(paused.data.mode, 'waiting')
  cancel = await env.api(`/dots/${dot.id}/cancel-pause`, { method: 'POST', body: { requestId: 'r2' } })
  assert.equal(cancel.status, 200)
  assert.equal(cancel.data.mode, 'agent')
  assert.equal(cancel.data.takeover, null)
  assert.equal(cancel.data.lastSettlement.id, 'r2')
  assert.equal(cancel.data.lastSettlement.outcome, 'cancelled')

  // An expired/already-settled requestId cannot pause again.
  repeated = await env.api(`/dots/${dot.id}/pause`, { method: 'POST', body: { requestId: 'r2', ...version } })
  assert.equal(repeated.status, 409)
  assert.equal(repeated.data.code, 'request-changed')
  // Unknown requestId cancel is refused too.
  cancel = await env.api(`/dots/${dot.id}/cancel-pause`, { method: 'POST', body: { requestId: 'never-issued' } })
  assert.equal(cancel.status, 409)
  assert.equal(cancel.data.code, 'request-changed')
  // Cancel is idempotent for an already settled request.
  cancel = await env.api(`/dots/${dot.id}/cancel-pause`, { method: 'POST', body: { requestId: 'r2' } })
  assert.equal(cancel.status, 200)

  // A pause with a stale epoch and no pending request is rejected as stale-epoch.
  // (cancel r2 moved the browser to a new epoch, so `version` above is stale.)
  const staleVersion = version
  const freshInfo = await env.api(`/dots/${dot.id}`)
  const fresh = { sessionId: freshInfo.data.browser.sessionId, epoch: freshInfo.data.browser.epoch, document: freshInfo.data.browser.document }
  assert.ok(fresh.epoch > staleVersion.epoch)
  const stalePause = await env.api(`/dots/${dot.id}/pause`, { method: 'POST', body: { requestId: 'r4', ...staleVersion } })
  assert.equal(stalePause.status, 409)
  assert.equal(stalePause.data.code, 'stale-epoch')
  // A request pause while a human controls (or another request waits) is refused.
  paused = await env.api(`/dots/${dot.id}/pause`, { method: 'POST', body: { requestId: 'r3', ...fresh } })
  assert.equal(paused.status, 200)
  assert.equal(paused.data.mode, 'waiting')
  mark = panel.client.mark()
  panel.client.send({ type: 'take', opId: 'take-r3', epoch: paused.data.epoch, document: paused.data.document, requestId: 'r3' })
  const human = await panel.client.waitFor((message) => message.type === 'ack' && message.opId === 'take-r3', { since: mark, label: 'take r3' })
  assert.equal(human.mode, 'human')
  const otherPause = await env.api(`/dots/${dot.id}/pause`, { method: 'POST', body: { requestId: 'r5', ...fresh } })
  assert.equal(otherPause.status, 409)
  assert.equal(otherPause.data.code, 'request-changed')
  cancel = await env.api(`/dots/${dot.id}/cancel-pause`, { method: 'POST', body: { requestId: 'r3' } })
  assert.equal(cancel.status, 200)
  assert.equal(cancel.data.mode, 'human')
  panel.client.close()
})

test('slow viewer is disconnected after sustained frame backlog and counted', async (t) => {
  const env = await startFake({ streamV2Dots: ['*'], slowViewerMs: 80, frameHighWaterBytes: 100 })
  t.after(() => env.close())
  const dot = await env.createDot('slow')
  await env.api(`/dots/${dot.id}/start`, { method: 'POST' })
  const manager = env.instance.browsers
  const dotInfo = env.instance.store.state.dots.find((entry) => entry.id === dot.id)
  const sent = []
  const events = []
  let buffered = 0
  let closedCode = null
  const viewer = {
    id: 'slow-viewer',
    kind: 'v2',
    name: '',
    subscribed: true,
    closed: false,
    session: null,
    inputEpoch: null,
    inputSeq: 0,
    ops: new Map(),
    json(payload) { events.push(payload) },
    binary(buffer, done) { sent.push(decodeFrame(buffer)); done?.() },
    bufferedAmount() { return buffered },
    close(code) { closedCode = code },
  }
  await manager.attachViewer(dotInfo, viewer)
  assert.equal(sent.length, 1, '首帧应直接发送')
  buffered = 500
  const context = env.fake.contexts[0]
  const cdp = context.cdpFor(context.pages()[0])
  cdp.emitFrame(Buffer.from('blocked-frame'))
  await sleep(30)
  assert.equal(sent.length, 1, '超过高水位时只保留最新待发帧')
  await waitForCondition(() => closedCode === 1013, 1_500)
  assert.ok(events.some((event) => event.type === 'error' && event.code === 'slow-viewer'))
  assert.equal(manager.session(dot.id).viewers.size, 0)
  assert.ok(manager.session(dot.id).metrics.slowDisconnects >= 1)
})

test('v2 human idle auto-return releases keys and is driven only by real user input', async (t) => {
  const env = await startFake({ streamV2Dots: ['*'], humanIdleMs: 1_000 })
  t.after(() => env.close())
  const dot = await env.createDot('human-idle')
  const panel = await openV2Panel(env, dot.id)
  t.after(() => panel.client.close())
  const page = env.fake.contexts[0].pages()[0]

  // Phase 1: periodic heartbeat pings touch lastEventAt but must NOT extend human idle.
  let mark = panel.client.mark()
  panel.client.send({ type: 'take', opId: 'take-1', epoch: panel.state.epoch, document: panel.state.document })
  const taken = await panel.client.waitFor((message) => message.type === 'ack' && message.opId === 'take-1', { since: mark, label: 'take ack' })
  assert.equal(taken.mode, 'human')

  const t0 = Date.now()
  for (let i = 0; i < 4; i += 1) {
    await sleep(200)
    panel.client.send({ type: 'ping', nonce: `idle-ping-${i}` })
  }
  assert.equal(env.instance.browsers.session(dot.id).mode, 'human', '空闲 800ms 时应仍在接管中')
  const returned1 = await waitForState(panel.client, (state) => state.mode === 'agent' && state.controllerId === null, { since: mark, timeoutMs: 3_000 })
  const idleElapsed = Date.now() - t0
  assert.ok(idleElapsed < 1_600, `ping 不应延长自动交还时间（实际 ${idleElapsed}ms，ping 续期会推迟到 ~1800ms）`)
  assert.equal(env.instance.browsers.session(dot.id).humanIdleTimer, null, '交还后无残留定时器')

  // Phase 2: real input resets the clock, and held keys are released on auto-return.
  mark = panel.client.mark()
  panel.client.send({ type: 'take', opId: 'take-2', epoch: returned1.epoch, document: returned1.document })
  const taken2 = await panel.client.waitFor((message) => message.type === 'ack' && message.opId === 'take-2', { since: mark, label: 'take 2 ack' })
  const epoch = taken2.epoch

  mark = panel.client.mark()
  panel.client.send({ type: 'input', seq: 1, epoch, document: 1, event: { type: 'key', action: 'down', key: 'Enter' } })
  await panel.client.waitFor((message) => message.type === 'ack' && message.seq === 1, { since: mark, label: 'key down ack' })

  await sleep(600)
  mark = panel.client.mark()
  panel.client.send({ type: 'input', seq: 2, epoch, document: 1, event: { type: 'click', x: 40, y: 50 } })
  await panel.client.waitFor((message) => message.type === 'ack' && message.seq === 2, { since: mark, label: 'click ack' })

  // ~650ms later: past the initial take's 1000ms deadline, but <1000ms since the click.
  await sleep(550)
  assert.equal(env.instance.browsers.session(dot.id).mode, 'human', '刚有真实点击操作时不能自动交还')

  const returned2 = await waitForState(panel.client, (state) => state.mode === 'agent' && state.controllerId === null && state.epoch === epoch + 1, { since: mark, timeoutMs: 2_500 })
  assert.equal(returned2.epoch, epoch + 1)
  assert.ok(page.keyboard.events.some((event) => event.type === 'up' && event.key === 'Enter'), '自动交还应释放按住的键')
  assert.equal(env.instance.browsers.session(dot.id).lastHumanInputAt, null)
})

test('v2 auto-return settles a pending model takeover as given', async (t) => {
  const env = await startFake({ streamV2Dots: ['*'], humanIdleMs: 400 })
  t.after(() => env.close())
  const dot = await env.createDot('takeover-idle')
  const panel = await openV2Panel(env, dot.id)
  t.after(() => panel.client.close())

  const paused = await env.api(`/dots/${dot.id}/pause`, {
    method: 'POST',
    body: { requestId: 'auto-give-req', reason: '请确认页面', sessionId: panel.state.sessionId, epoch: panel.state.epoch, document: panel.state.document },
  })
  assert.equal(paused.status, 200, JSON.stringify(paused.data))
  assert.equal(paused.data.mode, 'waiting')

  const mark = panel.client.mark()
  panel.client.send({
    type: 'take', opId: 'take-req', epoch: paused.data.epoch, document: paused.data.document, requestId: 'auto-give-req',
  })
  const taken = await panel.client.waitFor((message) => message.type === 'ack' && message.opId === 'take-req', { since: mark, label: 'take ack' })
  assert.equal(taken.mode, 'human')

  const returned = await waitForState(panel.client, (state) => state.mode === 'agent' && !state.takeover, { since: mark, timeoutMs: 2_500 })
  assert.equal(returned.epoch, taken.epoch + 1)
  assert.equal(returned.lastSettlement?.id, 'auto-give-req')
  assert.equal(returned.lastSettlement?.outcome, 'given')
})

test('v1 human input resets idle auto-return while ping does not', async (t) => {
  const env = await startFake({ humanIdleMs: 1_000 })
  t.after(() => env.close())
  const dot = await env.createDot('v1-idle')
  await env.api(`/dots/${dot.id}/start`, { method: 'POST' })
  const ticket = await env.ticket(dot.id)
  const viewer = connectV1(env.url, ticket.data.ticket)
  t.after(() => viewer.close())
  await viewer.opened
  await viewer.waitFor((message) => message.type === 'hello', { label: 'v1 hello' })

  viewer.send({ type: 'takeover', name: 'owner' })
  await viewer.waitFor((message) => message.type === 'controller' && message.id !== null, { label: 'v1 controller' })

  for (let i = 0; i < 4; i += 1) {
    await sleep(200)
    viewer.send({ type: 'ping' })
  }
  assert.equal(env.instance.browsers.session(dot.id).mode, 'human', 'v1 ping 后未到时仍接管')

  // v1 text input resets the timer; without it control would have expired at ~1000ms.
  await sleep(100)
  viewer.send({ type: 'text', text: '继续操作' })
  await sleep(600)
  assert.equal(env.instance.browsers.session(dot.id).mode, 'human', 'v1 输入后空闲计时重新计算')

  const mark = viewer.mark()
  await viewer.waitFor((message) => message.type === 'controller' && message.id === null, { since: mark, timeoutMs: 2_000, label: 'v1 auto release' })
  assert.equal(env.instance.browsers.session(dot.id).mode, 'agent')
})
