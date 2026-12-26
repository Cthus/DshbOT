import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import { startStandalone } from '../standalone.js'
import { api, quiet, TOKEN, waitUntil } from './helpers.mjs'

const DEVICE_KEY = 'browser-stream-device-key'
const REMOTE_ID = 'remote-stream-dot'
const AUTH = { authorization: `Bearer ${DEVICE_KEY}` }

/**
 * A small fake of cloud/dshbot-server's HTTP + v2 WS surface. It lets the
 * service's transport decision and stream gateway be tested deterministically
 * without Chromium; real Chromium coverage lives in remote-browser.integration.
 */
async function startFakeBrowser({ protocols = ['http-v1', 'ws-v2'], v2 = true, healthDelayMs = 0 } = {}) {
  const state = {
    messages: [],
    tickets: [],
    stopCalls: 0,
    startCalls: 0,
    wsViewers: new Set(),
  }
  let viewerSeq = 0
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const url = new URL(req.url, 'http://fake.invalid')
    if (url.pathname === '/healthz') {
      if (healthDelayMs > 0) await sleep(healthDelayMs)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, version: '0.1.0', protocols }))
      return
    }
    if (req.headers.authorization !== `Bearer ${DEVICE_KEY}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    if (url.pathname.startsWith('/api/dots/')) {
      const rest = url.pathname.slice('/api/dots/'.length)
      if (rest === REMOTE_ID && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          dot: { id: REMOTE_ID, name: 'stream-dot' },
          viewport: { width: 1280, height: 800 },
          protocol: v2 ? 'ws-v2' : 'http-v1',
          browser: null,
        }))
        return
      }
      if (rest === `${REMOTE_ID}/start` && req.method === 'POST') {
        state.startCalls += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (rest === `${REMOTE_ID}/ticket` && req.method === 'POST') {
        const booking = { ticket: `ticket-${state.tickets.length + 1}`, body: raw ? JSON.parse(raw) : {} }
        state.tickets.push(booking)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ticket: booking.ticket }))
        return
      }
      if (rest === `${REMOTE_ID}/stop` && req.method === 'POST') {
        state.stopCalls += 1
        for (const viewer of [...state.wsViewers]) viewer.close(1000, 'stopped')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false })
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://fake.invalid')
    if (url.pathname !== '/ws') {
      socket.destroy()
      return
    }
    const ticket = url.searchParams.get('ticket')
    const known = state.tickets.some(item => item.ticket === ticket)
    if (!known || url.searchParams.get('ticket') === null) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      state.wsViewers.add(ws)
      const viewerId = `viewer-${++viewerSeq}`
      sendJson(ws, {
        type: 'hello', v: 2, viewerId, sessionId: 'fake-session',
        viewport: { width: 1280, height: 800 }, document: 1, epoch: 0,
        mode: 'agent', controllerId: null, url: 'https://example.test/', title: 'Fake page', takeover: null,
      })
      const frame = Buffer.alloc(16)
      frame.writeUInt32BE(1, 0)
      frame.writeUInt32BE(0, 4)
      frame.writeUInt32BE(1, 8)
      frame.writeUInt32BE(0, 12)
      const jpeg = Buffer.concat([frame, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])])
      if (v2) setTimeout(() => { if (ws.readyState === WebSocket.OPEN) ws.send(jpeg, { binary: true }) }, 30)
      ws.on('message', (data, isBinary) => {
        if (isBinary) return
        const message = JSON.parse(Buffer.from(data).toString('utf8'))
        state.messages.push(message)
        if (message.type === 'take') {
          sendJson(ws, { type: 'ack', opId: message.opId, epoch: 1, mode: 'human', controllerId: viewerId })
          sendJson(ws, {
            type: 'state', v: 2, sessionId: 'fake-session', document: 1, epoch: 1, revision: 1,
            mode: 'human', controllerId: viewerId, url: 'https://example.test/', title: 'Fake page', takeover: null,
          })
        } else if (message.type === 'input') {
          sendJson(ws, { type: 'ack', seq: message.seq, epoch: message.epoch })
        } else if (message.type === 'give') {
          sendJson(ws, { type: 'ack', opId: message.opId, epoch: 2, mode: 'agent', controllerId: null })
        } else if (message.type === 'ping') {
          sendJson(ws, { type: 'pong', nonce: message.nonce })
        }
      })
      ws.on('close', () => state.wsViewers.delete(ws))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      for (const viewer of [...state.wsViewers]) {
        try { viewer.terminate() } catch { /* ignore */ }
      }
      await new Promise(resolve => server.close(resolve))
      server.closeAllConnections?.()
      await new Promise(resolve => wss.close(resolve))
    },
  }
}

function sendJson(ws, value) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value))
}

async function saveEnv() {
  const keys = ['DSHBOT_BROWSER_URL', 'DSHBOT_BROWSER_KEY', 'DSHBOT_BROWSER_ADMIN_KEY',
    'DSHBOT_BROWSER_DOT_ID', 'DSHBOT_BROWSER_STREAM']
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  return () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

function openWs(url, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, perMessageDeflate: false })
    ws.once('open', () => resolve(ws))
    ws.once('unexpected-response', (_req, res) => {
      res.resume()
      reject(Object.assign(new Error('upgrade refused'), { statusCode: res.statusCode }))
      ws.terminate()
    })
    ws.once('error', (error) => reject(error))
  })
}

test('service selects browserTransport by capability, streams through the gateway, and rejects legacy writes', async (t) => {
  const restore = await saveEnv()
  t.after(restore)
  const fake = await startFakeBrowser()
  t.after(() => fake.close())
  process.env.DSHBOT_BROWSER_URL = fake.url
  process.env.DSHBOT_BROWSER_KEY = DEVICE_KEY
  process.env.DSHBOT_BROWSER_DOT_ID = REMOTE_ID
  process.env.DSHBOT_BROWSER_STREAM = '1'
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-browser-stream-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const host = await startStandalone({
    dataDir, token: TOKEN, port: 0, logger: quiet, browserStream: true, routineTickMs: 1_000,
    llmOptions: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'local-test', model: 'local-test' },
  })
  t.after(() => host.close())

  const initial = await waitUntil(async () => {
    const state = await api(host, '/state')
    return state.data.ready === true && state.data.dots?.[0] ? state : null
  }, 'service ready')
  const dotId = initial.data.dots[0].id
  assert.equal(initial.data.dots[0].browserTransport, 'off')
  assert.equal(initial.data.dots[0].browser, false)

  // The old HTTP route still answers for compatibility before v2 is selected.
  const saved = await api(host, '/dot/save', { id: dotId, name: '实时浏览器', browser: true })
  assert.equal(saved.status, 200)
  assert.equal(saved.data.dot.browser, true)
  assert.equal(saved.data.dot.browserTransport, 'ws-v2')
  assert.equal((await api(host, '/state')).data.dots[0].browserTransport, 'ws-v2')

  // Old writes are refused once ws-v2 is selected, never used as a fallback.
  const legacy = await api(host, '/browser', { dotId, action: 'frame' })
  assert.equal(legacy.status, 409)
  assert.equal(legacy.data.code, 'upgrade-required')
  assert.equal(legacy.data.browserTransport, 'ws-v2')

  // /recent carries the live takeover field in all branches without touching history.
  const activity = await api(host, '/activities/save', { dotId, title: '浏览器' })
  const recent = await api(host, `/recent?dotId=${encodeURIComponent(dotId)}&sessionId=${encodeURIComponent(initial.data.dots[0].sessionId)}&activityId=${encodeURIComponent(activity.data.activity.id)}`)
  assert.equal(recent.status, 200)
  assert.equal(recent.data.browserTakeover, null)

  const streamHeaders = { authorization: `Bearer ${TOKEN}` }
  const streamUrl = host.origin.replace(/^http/, 'ws') + '/dshbot-api/browser/stream?dotId=' + encodeURIComponent(dotId)
  // Upgrade authentication is the service API token, never a client-supplied remote id.
  await assert.rejects(() => openWs(streamUrl), error => error.statusCode === 401)
  await assert.rejects(() => openWs(streamUrl.replace(dotId, 'other-dot'), { headers: streamHeaders }), error => error.statusCode === 404)
  await assert.rejects(() => openWs(host.origin.replace(/^http/, 'ws') + '/dshbot-api/browser/stream', { headers: streamHeaders }), error => error.statusCode === 400)

  const ws = await openWs(streamUrl, { headers: streamHeaders })
  const received = []
  const binaries = []
  ws.on('message', (data, isBinary) => {
    if (isBinary) binaries.push(Buffer.from(data))
    else received.push(JSON.parse(Buffer.from(data).toString('utf8')))
  })
  await waitUntil(() => received.some(message => message.type === 'hello'), 'hello forwarded')
  assert.equal(received.find(message => message.type === 'hello').v, 2)
  await waitUntil(() => binaries.length > 0, 'binary frame forwarded')
  assert.equal(binaries[0].length, 22)
  assert.equal(binaries[0].readUInt32BE(0), 1)
  assert.equal(binaries[0].readUInt32BE(8), 1)
  assert.equal(fake.state.tickets.length, 1)
  assert.equal(fake.state.tickets[0].body.v, 2)

  // Early upstream messages are buffered only after auth and flushed once ready.
  ws.send(JSON.stringify({ type: 'take', opId: 't1', epoch: 0, document: 1 }))
  ws.send(JSON.stringify({ type: 'input', seq: 1, epoch: 1, document: 1, event: { type: 'click', x: 5, y: 6 } }))
  await waitUntil(() => fake.state.messages.some(message => message.type === 'take'), 'take flushed upstream')
  await waitUntil(() => received.some(message => message.type === 'ack' && message.opId === 't1'), 'take ack forwarded')
  await waitUntil(() => received.some(message => message.type === 'ack' && message.seq === 1), 'input ack forwarded')
  assert.ok(!JSON.stringify(received).includes('ticket-1'), 'ticket must stay server-side')
  assert.ok(!JSON.stringify(fake.state.messages).includes('ticket-1'))

  // Closing the panel only detaches; it must not stop the browser or the task.
  const stopsBeforeClose = fake.state.stopCalls
  ws.close()
  await waitUntil(() => fake.state.wsViewers.size === 0, 'upstream viewer closed')
  await sleep(100)
  assert.equal(fake.state.stopCalls, stopsBeforeClose, 'panel close must not POST /stop')

  // A controlled sleep closes the browser; while no task is running it is allowed.
  const slept = await api(host, '/browser/sleep', { dotId })
  assert.equal(slept.status, 200)
  assert.equal(slept.data.ok, true)
  assert.equal(slept.data.browserTransport, 'ws-v2')

  // Disabling the browser is a lifecycle action: it closes the session and
  // turns the transport off, and /browser then rejects as before.
  const stoppedBeforeDisable = fake.state.stopCalls
  const disabled = await api(host, '/dot/save', { id: dotId, name: '实时浏览器', browser: false })
  assert.equal(disabled.status, 200)
  assert.equal(disabled.data.dot.browser, false)
  assert.equal(disabled.data.dot.browserTransport, 'off')
  assert.equal(fake.state.stopCalls, stoppedBeforeDisable + 1)
  assert.equal((await api(host, '/state')).data.dots[0].browserTransport, 'off')
  assert.equal((await api(host, '/browser', { dotId, action: 'frame' })).status, 400)
})

test('without the stream switch the same browser service stays http-v1', async (t) => {
  const restore = await saveEnv()
  t.after(restore)
  const fake = await startFakeBrowser()
  t.after(() => fake.close())
  process.env.DSHBOT_BROWSER_URL = fake.url
  process.env.DSHBOT_BROWSER_KEY = DEVICE_KEY
  process.env.DSHBOT_BROWSER_DOT_ID = REMOTE_ID
  delete process.env.DSHBOT_BROWSER_STREAM
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-browser-stream-off-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const host = await startStandalone({
    dataDir, token: TOKEN, port: 0, logger: quiet, browserStream: false, routineTickMs: 1_000,
    llmOptions: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'local-test', model: 'local-test' },
  })
  t.after(() => host.close())
  const initial = await waitUntil(async () => {
    const state = await api(host, '/state')
    return state.data.ready === true && state.data.dots?.[0] ? state : null
  }, 'service ready')
  const dotId = initial.data.dots[0].id
  const saved = await api(host, '/dot/save', { id: dotId, name: '旧浏览器', browser: true })
  assert.equal(saved.status, 200)
  assert.equal(saved.data.dot.browserTransport, 'http-v1')
  assert.equal((await api(host, '/state')).data.dots[0].browserTransport, 'http-v1')
  // No upgrade route is registered when the stream switch is off.
  await assert.rejects(
    () => openWs(host.origin.replace(/^http/, 'ws') + '/dshbot-api/browser/stream?dotId=' + encodeURIComponent(dotId),
      { headers: { authorization: `Bearer ${TOKEN}` } }),
    error => error.statusCode === 404 || error.code === 'ECONNRESET' || error.code === 'UND_ERR_SOCKET',
  )
})

test('/state stays responsive while the browser service health check is slow', async (t) => {
  const restore = await saveEnv()
  t.after(restore)
  const fake = await startFakeBrowser({ healthDelayMs: 3_000 })
  t.after(() => fake.close())
  process.env.DSHBOT_BROWSER_URL = fake.url
  process.env.DSHBOT_BROWSER_KEY = DEVICE_KEY
  process.env.DSHBOT_BROWSER_DOT_ID = REMOTE_ID
  process.env.DSHBOT_BROWSER_STREAM = '1'
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-browser-stream-slow-health-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const host = await startStandalone({
    dataDir, token: TOKEN, port: 0, logger: quiet, browserStream: true, routineTickMs: 1_000,
    llmOptions: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'local-test', model: 'local-test' },
  })
  t.after(() => host.close())

  // The first /state waits at most briefly for the pending health check...
  const firstStarted = Date.now()
  const first = await api(host, '/state')
  const firstElapsed = Date.now() - firstStarted
  assert.equal(first.status, 200)
  assert.equal(first.data.ready, true)
  assert.ok(firstElapsed < 1_500, `/state 首次被慢健康检查阻塞 ${firstElapsed}ms`)

  // ...and later polls use the cached value without waiting for that check.
  const secondStarted = Date.now()
  const second = await api(host, '/state')
  const secondElapsed = Date.now() - secondStarted
  assert.equal(second.status, 200)
  assert.equal(second.data.ready, true)
  assert.ok(secondElapsed < 1_000, `/state 再次被慢健康检查阻塞 ${secondElapsed}ms`)
})
