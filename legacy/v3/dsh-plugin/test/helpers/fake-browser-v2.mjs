// Minimal ws-v2 browser-service stand-in for the DSH UI browser-panel smoke
// test. It implements the public control snapshot, pause/ticket/WS contract and
// a generated single frame; it is not a real browser or an HTTP CDP emulator.
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { WebSocketServer } from 'ws'

const VIEWPORT = { width: 1280, height: 800 }

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch (error) { reject(error) }
    })
    req.on('error', reject)
  })
}

export async function startFakeBrowserV2({ jpeg, dotId = 'remote-dot-ui', adminKey = 'fake-admin-key' }) {
  const tickets = new Map()
  const clients = new Map()
  const requests = []
  const inputs = []
  const transitions = []
  let nextViewer = 0
  let revision = 0
  let frameSeq = 0
  let appliedInputSeq = 0
  let documentSeq = 1
  let activeDocument = 'fixture-doc'
  let epoch = 0
  let mode = 'agent'
  let controllerId = null
  let takeover = null
  let lastSettlement = null
  let closed = false

  const control = () => ({
    sessionId: 'fake-session', mode, controllerId, epoch, document: documentSeq,
    revision, url: 'https://fixture.example/page', title: 'Fixture page',
    viewport: { ...VIEWPORT }, takeover: takeover ? { ...takeover } : null,
    lastSettlement: lastSettlement ? { ...lastSettlement } : null,
  })
  const snapshot = () => ({ ...control() })

  const sendJson = (ws, message) => { try { ws.send(JSON.stringify(message)) } catch { /* gone */ } }
  const broadcast = () => {
    revision += 1
    for (const client of clients.values()) sendJson(client.ws, { type: 'state', ...control() })
  }
  const frameFor = () => {
    frameSeq += 1
    const header = Buffer.alloc(16)
    header.writeUInt32BE(1, 0)
    header.writeUInt32BE(epoch, 4)
    header.writeUInt32BE(frameSeq, 8)
    header.writeUInt32BE(appliedInputSeq, 12)
    return Buffer.concat([header, Buffer.from(jpeg)])
  }
  const sendFrame = (client, force = false) => {
    if (client.closed || client.frames === false && !force) return
    try { client.ws.send(frameFor(), { binary: true }) } catch { /* gone */ }
  }
  const broadcastFrame = () => {
    for (const client of clients.values()) sendFrame(client)
  }
  const resetInputs = () => { appliedInputSeq = 0 }
  const enterHuman = (viewerId) => {
    mode = 'human'
    controllerId = viewerId
    epoch += 1
    resetInputs()
    transitions.push({ mode, epoch, controllerId, takeover: takeover?.id ?? null })
    broadcast()
  }
  const enterAgent = (viewerId, outcome = 'given') => {
    const settledId = takeover?.id ?? null
    mode = 'agent'
    controllerId = null
    epoch += 1
    resetInputs()
    takeover = null
    lastSettlement = { id: settledId, outcome, at: Date.now() }
    transitions.push({ mode, epoch, controllerId: null, settlement: lastSettlement })
    broadcast()
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fake')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    let body = {}
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {} } catch { /* keep {} */ }
    requests.push({ method: req.method, path: url.pathname, body })
    const json = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    }
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return json(200, { ok: true, protocols: ['http-v1', 'ws-v2'] })
    }
    if (req.method === 'GET' && url.pathname === '/api/dots') {
      return json(200, { dots: [{ id: dotId, name: 'Fake browser dot' }] })
    }
    if (req.method === 'GET' && url.pathname === `/api/dots/${dotId}`) {
      return json(200, { dot: { id: dotId, name: 'Fake browser dot' }, viewport: VIEWPORT, protocol: 'ws-v2', browser: snapshot() })
    }
    if (req.method === 'POST' && url.pathname === `/api/dots/${dotId}/start`) {
      return json(200, { ok: true, protocol: 'ws-v2' })
    }
    if (req.method === 'POST' && url.pathname === `/api/dots/${dotId}/stop`) {
      // Service shutdown closes the browser; keep the fake server itself open
      // so the test's after hook can still close it (and its sockets).
      for (const client of clients.values()) sendJson(client.ws, { type: 'error', code: 'browser-closed', message: 'closed', state: control() })
      return json(200, { ok: true })
    }
    if (req.method === 'POST' && url.pathname === `/api/dots/${dotId}/ticket`) {
      if (Number(body.v) !== 2) return json(400, { error: '需要 v2', code: 'upgrade-required' })
      const ticket = randomBytes(12).toString('hex')
      tickets.set(ticket, dotId)
      return json(200, { ticket, expiresAt: Date.now() + 60_000, protocol: 'ws-v2' })
    }
    if (req.method === 'POST' && url.pathname === `/api/dots/${dotId}/pause`) {
      if (typeof body.requestId !== 'string' || !body.requestId) return json(400, { error: '缺少 requestId', code: 'bad-input' })
      if (takeover) return json(409, { error: '已有接管请求', code: 'request-changed', ...snapshot() })
      if (mode === 'human' || mode === 'paused') return json(409, { error: '人工控制中', code: 'busy', ...snapshot() })
      if (mode !== 'agent') return json(409, { error: '已有接管请求', code: 'busy', ...snapshot() })
      mode = 'waiting'
      controllerId = null
      takeover = { id: body.requestId, reason: String(body.reason ?? '').slice(0, 240) }
      epoch += 1
      resetInputs()
      transitions.push({ mode, epoch, controllerId: null, takeover: takeover.id })
      broadcast()
      return json(200, snapshot())
    }
    if (req.method === 'POST' && url.pathname === `/api/dots/${dotId}/cancel-pause`) {
      if (!takeover || takeover.id !== body.requestId) return json(409, { error: '请求已失效', code: 'request-changed', ...snapshot() })
      takeover = null
      lastSettlement = { id: body.requestId, outcome: 'cancelled', at: Date.now() }
      if (mode === 'waiting' || mode === 'paused') {
        mode = 'agent'
        epoch += 1
        resetInputs()
      }
      broadcast()
      return json(200, snapshot())
    }
    if (req.method === 'POST' && url.pathname === `/api/dots/${dotId}/action`) {
      return json(409, { error: 'fake 不支持页面动作', code: 'unsupported' })
    }
    if (req.method === 'GET' || req.method === 'POST' || req.method === 'DELETE') {
      return json(404, { error: 'not found' })
    }
    return json(405, { error: 'method' })
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const url = `http://127.0.0.1:${server.address().port}`
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false })
  server.on('upgrade', (req, socket, head) => {
    const incoming = new URL(req.url, url)
    const ticket = incoming.searchParams.get('ticket') ?? ''
    if (incoming.pathname !== '/ws' || !tickets.delete(ticket)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const viewerId = 'fake-viewer-' + (++nextViewer)
      const client = { ws, id: viewerId, frames: true, closed: false }
      clients.set(viewerId, client)
      ws.on('close', () => { client.closed = true; clients.delete(viewerId) })
      ws.on('error', () => { client.closed = true })
      sendJson(ws, { type: 'hello', v: 2, viewerId, dot: { id: dotId, name: 'Fake browser dot' }, ...control() })
      sendFrame(client)
      ws.on('message', (data, isBinary) => {
        if (isBinary) { sendJson(ws, { type: 'error', code: 'bad-input', message: 'binary uplink not supported' }); return }
        let message
        try { message = JSON.parse(data.toString('utf8')) } catch { return }
        if (message.type === 'subscribe') {
          client.frames = message.frames !== false
          if (client.frames) sendFrame(client)
          if (message.opId) sendJson(ws, { type: 'ack', opId: message.opId })
          return
        }
        if (message.type === 'ping') { sendJson(ws, { type: 'pong', nonce: message.nonce }); return }
        if (message.type === 'take') {
          const fail = (code, text) => sendJson(ws, { type: 'error', code, message: text, opId: message.opId, state: { ...control(), type: 'state' } })
          if (message.epoch !== epoch || message.document !== documentSeq) return fail('stale-epoch', '版本已变化')
          if (mode === 'human') {
            if (controllerId === viewerId) return sendJson(ws, { type: 'ack', opId: message.opId, ...control() })
            return fail('busy', '已有控制者')
          }
          if (takeover && message.requestId !== takeover.id) return fail('request-changed', '请求已变化')
          if (mode === 'waiting' || mode === 'paused') {
            enterHuman(viewerId)
            sendJson(ws, { type: 'ack', opId: message.opId, ...control() })
            for (const one of clients.values()) sendFrame(one, true)
            return
          }
          if (mode === 'agent' && !takeover) {
            enterHuman(viewerId)
            sendJson(ws, { type: 'ack', opId: message.opId, ...control() })
            for (const one of clients.values()) sendFrame(one, true)
            return
          }
          return fail('busy', '暂时无法接管')
        }
        if (message.type === 'input') {
          if (mode !== 'human' || controllerId !== viewerId) {
            sendJson(ws, { type: 'error', code: 'not-controller', message: '不是控制者', seq: message.seq, state: { ...control(), type: 'state' } })
            return
          }
          if (message.epoch !== epoch || message.document !== documentSeq) {
            sendJson(ws, { type: 'error', code: 'stale-epoch', message: '版本已变化', seq: message.seq, state: { ...control(), type: 'state' } })
            return
          }
          if (!Number.isInteger(message.seq) || message.seq < 1) {
            sendJson(ws, { type: 'error', code: 'bad-input', message: '序号无效', seq: message.seq })
            return
          }
          inputs.push({ seq: message.seq, ...message.event })
          appliedInputSeq = Math.max(appliedInputSeq, message.seq)
          sendJson(ws, { type: 'ack', seq: message.seq, ...control() })
          for (const one of clients.values()) sendFrame(one)
          return
        }
        if (message.type === 'give') {
          if (mode !== 'human' || controllerId !== viewerId) {
            sendJson(ws, { type: 'error', code: 'not-controller', message: '不是控制者', opId: message.opId, state: { ...control(), type: 'state' } })
            return
          }
          if (message.epoch !== epoch || message.document !== documentSeq) {
            sendJson(ws, { type: 'error', code: 'stale-epoch', message: '版本已变化', opId: message.opId, state: { ...control(), type: 'state' } })
            return
          }
          if (takeover && message.requestId !== undefined && message.requestId !== takeover.id) {
            sendJson(ws, { type: 'error', code: 'request-changed', message: '请求已变化', opId: message.opId, state: { ...control(), type: 'state' } })
            return
          }
          if (Number.isInteger(message.lastSeq) && message.lastSeq > appliedInputSeq) {
            sendJson(ws, { type: 'error', code: 'bad-input', message: '输入尚未处理完', opId: message.opId, state: { ...control(), type: 'state' } })
            return
          }
          enterAgent(viewerId)
          sendJson(ws, { type: 'ack', opId: message.opId, ...control() })
          for (const one of clients.values()) sendFrame(one, true)
          return
        }
        if (message.type === 'back' || message.type === 'forward' || message.type === 'reload' || message.type === 'navigate') {
          if (mode !== 'human' || controllerId !== viewerId) {
            sendJson(ws, { type: 'error', code: 'not-controller', message: '不是控制者', state: { ...control(), type: 'state' } })
            return
          }
          if (message.type === 'navigate' && typeof message.url === 'string') activeDocument = message.url
          sendJson(ws, { type: 'ack', ...control() })
          return
        }
      })
    })
  })

  const close = async () => {
    if (closed) return
    closed = true
    for (const client of clients.values()) { try { client.ws.terminate() } catch { /* ignore */ } }
    try { wss.close() } catch { /* ignore */ }
    await Promise.race([
      new Promise(resolveClose => {
        server.close(resolveClose)
        server.closeAllConnections?.()
      }),
      new Promise(resolveClose => setTimeout(resolveClose, 1000)),
    ])
  }
  return {
    url, adminKey, dotId, requests, inputs, transitions,
    get snapshot() { return snapshot() },
    get activeDocument() { return activeDocument },
    close,
  }
}
