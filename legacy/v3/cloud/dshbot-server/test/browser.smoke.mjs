import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { WebSocket } from 'ws'

import { createKeyRecord } from '../src/auth.js'
import { decodeFrame } from '../src/protocol.js'
import { createDshbotServer } from '../src/server.js'

const enabled = process.env.DSHBOT_SMOKE === '1'

/**
 * 真浏览器烟雾测试：需要本机装 Chrome/Edge，或设置 DSHBOT_CHROMIUM。
 * 默认跳过，因为它会启动 Chromium 并且访问网络。
 */
test('remote browser streams frames and accepts navigation', { skip: !enabled && 'DSHBOT_SMOKE!=1' }, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-smoke-'))
  const { key } = createKeyRecord({ name: 'smoke', scope: 'admin' })
  const instance = await createDshbotServer(
    { dataDir, port: 0, host: '127.0.0.1', adminKey: key, idleMs: 5_000 },
    { log: () => {} },
  )
  const { url } = await instance.listen()
  t.after(async () => {
    await instance.close()
    await rm(dataDir, { recursive: true, force: true })
  })

  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
  const { dot } = await (await fetch(`${url}/api/dots`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: '烟雾测试' }),
  })).json()

  const started = await fetch(`${url}/api/dots/${dot.id}/start`, { method: 'POST', headers })
  assert.equal(started.status, 200)

  const navigation = await fetch(`${url}/api/dots/${dot.id}/navigate`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ url: 'https://example.com/' }),
  })
  assert.equal(navigation.status, 200)

  const { ticket } = await (await fetch(`${url}/api/dots/${dot.id}/ticket`, { method: 'POST', headers })).json()
  const socket = new WebSocket(url.replace('http', 'ws') + `/ws?ticket=${encodeURIComponent(ticket)}`)
  let frames = 0
  let hello = null
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('超时：没有收到浏览器画面')), 20_000)
    socket.on('message', (data, isBinary) => {
      if (!isBinary) {
        const event = JSON.parse(String(data))
        if (event.type === 'hello') hello = event
        return
      }
      frames += 1
      if (frames >= 2) {
        clearTimeout(timer)
        resolve()
      }
    })
    socket.on('error', reject)
  })
  assert.ok(hello, '应该先收到 hello')
  assert.ok(frames >= 2, '应该持续收到画面帧')

  socket.send(JSON.stringify({ type: 'takeover', name: 'smoke' }))
  const navigated = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 15_000)
    socket.on('message', (data, isBinary) => {
      if (isBinary) return
      const event = JSON.parse(String(data))
      if (event.type === 'nav' && String(event.url).includes('example.com')) {
        clearTimeout(timer)
        resolve(true)
      }
    })
    socket.send(JSON.stringify({ type: 'navigate', url: 'https://example.com/?from=ws' }))
  })
  socket.close()
  assert.equal(navigated, true, '导航后应该回报新的 URL')
})

test('agent page API reads, clicks and types while human takeover blocks actions', { skip: !enabled && 'DSHBOT_SMOKE!=1' }, async (t) => {
  const html = `<!doctype html><html><head><title>远程浏览器测试页</title></head><body>
    <h1>欢迎</h1>
    <input id="name" placeholder="名字">
    <button id="go" onclick="document.getElementById('out').textContent='clicked:'+document.getElementById('name').value">按钮</button>
    <div id="out">尚未点击</div>
    <a href="/next">下一页</a>
    <div style="height:1600px">滚动区</div>
  </body></html>`
  const pageServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
  })
  await new Promise((resolveListen) => pageServer.listen(0, '127.0.0.1', resolveListen))
  const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`

  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-agent-smoke-'))
  const { key } = createKeyRecord({ name: 'agent-smoke', scope: 'admin' })
  const instance = await createDshbotServer(
    { dataDir, port: 0, host: '127.0.0.1', adminKey: key, idleMs: 5_000, allowLocal: true },
    { log: () => {} },
  )
  const { url } = await instance.listen()
  t.after(async () => {
    await instance.close()
    await new Promise((resolveClose) => {
      pageServer.close(resolveClose)
      pageServer.closeAllConnections?.()
    })
    await rm(dataDir, { recursive: true, force: true })
  })

  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
  const { dot } = await (await fetch(`${url}/api/dots`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'agent 操作' }),
  })).json()
  const action = async (body) => {
    const response = await fetch(`${url}/api/dots/${dot.id}/action`, {
      method: 'POST', headers, body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }

  const navigated = await action({ action: 'goto', text: pageUrl })
  assert.equal(navigated.status, 200, JSON.stringify(navigated.body))
  assert.equal(navigated.body.title, '远程浏览器测试页')
  assert.match(navigated.body.text, /欢迎/)
  const input = navigated.body.controls.find(control => control.tag === 'input' && control.label === '名字')
  const button = navigated.body.controls.find(control => control.tag === 'button' && control.label === '按钮')
  assert.ok(input, '页面应该暴露输入框坐标')
  assert.ok(button, '页面应该暴露按钮坐标')

  assert.equal((await action({ action: 'click', x: input.x, y: input.y })).status, 200)
  assert.equal((await action({ action: 'type', text: '小助手' })).status, 200)
  const clicked = await action({ action: 'click', x: button.x, y: button.y })
  assert.equal(clicked.status, 200)
  assert.match(clicked.body.text, /clicked:小助手/)
  const read = await fetch(`${url}/api/dots/${dot.id}/page`, { headers })
  assert.equal(read.status, 200)
  assert.match((await read.json()).text, /clicked:小助手/)

  const { ticket } = await (await fetch(`${url}/api/dots/${dot.id}/ticket`, { method: 'POST', headers })).json()
  const socket = new WebSocket(url.replace('http', 'ws') + `/ws?ticket=${encodeURIComponent(ticket)}`)
  let viewer = ''
  const waitEvent = (label, predicate, timeoutMs = 15_000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`超时：未收到预期 WebSocket 事件（${label}）`)), timeoutMs)
    const onMessage = (data, isBinary) => {
      if (isBinary) return
      const event = JSON.parse(String(data))
      if (event.type === 'hello') viewer = event.viewer
      if (predicate(event)) {
        clearTimeout(timer)
        socket.off('message', onMessage)
        resolve(event)
      }
    }
    socket.on('message', onMessage)
    socket.once('error', (error) => {
      clearTimeout(timer)
      socket.off('message', onMessage)
      reject(error)
    })
  })
  await waitEvent('hello', event => event.type === 'hello')
  const controlled = waitEvent('takeover', event => event.type === 'controller' && event.id === viewer)
  socket.send(JSON.stringify({ type: 'takeover', name: 'smoke' }))
  await controlled

  const busy = await action({ action: 'scroll', y: 100 })
  assert.equal(busy.status, 409)
  assert.equal(busy.body.code, 'controller-busy')

  const released = waitEvent('release', event => event.type === 'controller' && event.id === null)
  socket.send(JSON.stringify({ type: 'release' }))
  await released
  assert.equal((await action({ action: 'view' })).status, 200)
  socket.close()
})

test('v2 streaming smoke: frames, human takeover, final state and pause lifecycle', { skip: !enabled && 'DSHBOT_SMOKE!=1' }, async (t) => {
  const html = `<!doctype html><html><head><title>v2 测试页</title></head><body>
    <h1>欢迎 v2</h1>
    <input id="name" placeholder="名字">
    <button id="go" onclick="document.getElementById('out').textContent='clicked:'+document.getElementById('name').value">按钮</button>
    <div id="out">尚未点击</div>
  </body></html>`
  const pageServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
  })
  await new Promise((resolveListen) => pageServer.listen(0, '127.0.0.1', resolveListen))
  const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`

  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-v2-smoke-'))
  const { key } = createKeyRecord({ name: 'v2-smoke', scope: 'admin' })
  const instance = await createDshbotServer(
    {
      dataDir, port: 0, host: '127.0.0.1', adminKey: key, idleMs: 5_000, allowLocal: true,
      streamV2Dots: '*', heartbeatMs: 1_000, heartbeatMisses: 5,
    },
    { log: () => {} },
  )
  const { url } = await instance.listen()
  t.after(async () => {
    await instance.close()
    await new Promise((resolveClose) => {
      pageServer.close(resolveClose)
      pageServer.closeAllConnections?.()
    })
    await rm(dataDir, { recursive: true, force: true })
  })

  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
  const api = async (path, { method = 'GET', body } = {}) => {
    const response = await fetch(`${url}/api${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let data
    try { data = text === '' ? {} : JSON.parse(text) } catch { data = text }
    return { status: response.status, data }
  }
  const { dot } = (await api('/dots', { method: 'POST', body: { name: 'v2 smoke' } })).data
  assert.equal((await api(`/dots/${dot.id}/start`, { method: 'POST' })).status, 200)

  const ticket = (await api(`/dots/${dot.id}/ticket`, { method: 'POST', body: { v: 2 } })).data.ticket
  const socket = new WebSocket(url.replace(/^http/, 'ws') + `/ws?ticket=${encodeURIComponent(ticket)}`)
  const messages = []
  const frames = []
  socket.on('message', (data, isBinary) => {
    if (isBinary) {
      const buffer = Buffer.from(data)
      frames.push(buffer)
      return
    }
    const message = JSON.parse(String(data))
    if (message.type === 'ping') socket.send(JSON.stringify({ type: 'pong', nonce: message.nonce }))
    messages.push(message)
  })
  const waitFor = async (predicate, { since = 0, timeoutMs = 20_000, label = 'event' } = {}) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      for (let index = since; index < messages.length; index += 1) {
        if (predicate(messages[index])) return messages[index]
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error(`v2 烟雾超时：${label} ${JSON.stringify(messages.slice(since).filter((m) => m.type !== 'ping').slice(-5))}`)
  }
  const waitFrame = async (predicate, { since = 0, timeoutMs = 20_000 } = {}) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      for (let index = since; index < frames.length; index += 1) {
        const frame = decodeFrame(frames[index])
        if (frame && predicate(frame)) return frame
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('v2 烟雾超时：没有收到符合要求的画面帧')
  }
  t.after(() => { try { socket.close() } catch {} })

  const hello = await waitFor((message) => message.type === 'hello', { label: 'hello' })
  assert.equal(hello.v, 2)
  assert.equal(hello.mode, 'agent')
  const firstFrame = await waitFrame(() => true)
  assert.equal(firstFrame.document, 1)
  assert.ok(firstFrame.jpeg.length > 100)

  let version = { sessionId: hello.sessionId, epoch: hello.epoch, document: hello.document }
  let response = await api(`/dots/${dot.id}/page?sessionId=${encodeURIComponent(version.sessionId)}&epoch=${version.epoch}&document=${version.document}`)
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.document, 1)

  response = await api(`/dots/${dot.id}/action`, { method: 'POST', body: { action: 'goto', text: pageUrl, ...version } })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.title, 'v2 测试页')
  const input = response.data.controls.find((control) => control.tag === 'input' && control.label === '名字')
  const button = response.data.controls.find((control) => control.tag === 'button' && control.label === '按钮')
  assert.ok(input, '应产生输入框控件')
  assert.ok(button, '应产生按钮控件')
  version = { sessionId: response.data.sessionId, epoch: response.data.epoch, document: response.data.document }
  assert.equal(version.document, 2)
  const secondState = await waitFor((message) => message.type === 'state' && message.document === 2, { since: messages.length - 3, label: 'state after navigation' })
  assert.equal(secondState.mode, 'agent')

  // A second viewer on a static page still gets a first frame (from cache or capture).
  const ticket2 = (await api(`/dots/${dot.id}/ticket`, { method: 'POST', body: { v: 2 } })).data.ticket
  const second = new WebSocket(url.replace(/^http/, 'ws') + `/ws?ticket=${encodeURIComponent(ticket2)}`)
  const secondMessages = []
  const secondFrames = []
  second.on('message', (data, isBinary) => {
    if (isBinary) { secondFrames.push(Buffer.from(data)); return }
    const message = JSON.parse(String(data))
    if (message.type === 'ping') second.send(JSON.stringify({ type: 'pong', nonce: message.nonce }))
    secondMessages.push(message)
  })
  await new Promise((resolveOpen, rejectOpen) => {
    second.once('open', resolveOpen)
    second.once('error', rejectOpen)
  })
  const deadline = Date.now() + 20_000
  while (secondFrames.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(secondFrames.length > 0, '第二位观看者应收到首帧')
  const secondHello = secondMessages.find((message) => message.type === 'hello')
  assert.ok(secondHello)
  assert.equal(secondHello.document, 2)
  assert.ok(secondMessages.some((message) => message.type === 'state'))
  second.close()

  // Human takeover through the v2 viewer.
  const mark = messages.length
  socket.send(JSON.stringify({ type: 'take', opId: 'take', epoch: version.epoch, document: version.document }))
  const taken = await waitFor((message) => message.type === 'ack' && message.opId === 'take', { since: mark, label: 'take ack' })
  assert.equal(taken.mode, 'human')
  assert.equal(taken.controllerId, hello.viewerId)
  assert.equal(taken.epoch, version.epoch + 1)
  const human = { sessionId: version.sessionId, epoch: taken.epoch, document: taken.document }

  const inputSeq = async (seq, event) => {
    const at = messages.length
    socket.send(JSON.stringify({ type: 'input', seq, epoch: human.epoch, document: human.document, event }))
    return waitFor((message) => message.type === 'ack' && message.seq === seq, { since: at, label: `input ${seq}` })
  }
  await inputSeq(1, { type: 'click', x: input.x, y: input.y })
  await inputSeq(2, { type: 'text', text: '人工' })
  await inputSeq(3, { type: 'click', x: button.x, y: button.y })

  // While human control lasts, versioned HTTP reads/writes are refused with state.
  response = await api(`/dots/${dot.id}/action`, { method: 'POST', body: { action: 'scroll', y: 10, ...human } })
  assert.equal(response.status, 409)
  assert.equal(response.data.code, 'paused')
  assert.equal(response.data.state.mode, 'human')
  response = await api(`/dots/${dot.id}/page?sessionId=${encodeURIComponent(human.sessionId)}&epoch=${human.epoch}&document=${human.document}`)
  assert.equal(response.status, 409)
  assert.equal(response.data.code, 'paused')

  const giveMark = messages.length
  socket.send(JSON.stringify({ type: 'give', opId: 'give', epoch: human.epoch, document: human.document, lastSeq: 3 }))
  const given = await waitFor((message) => message.type === 'ack' && message.opId === 'give', { since: giveMark, label: 'give ack' })
  assert.equal(given.mode, 'agent')
  assert.equal(given.epoch, human.epoch + 1)
  const afterGive = { sessionId: human.sessionId, epoch: given.epoch, document: given.document }

  // Model reads the page changed by the human; old input after give is stale.
  response = await api(`/dots/${dot.id}/page?sessionId=${encodeURIComponent(afterGive.sessionId)}&epoch=${afterGive.epoch}&document=${afterGive.document}`)
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.match(response.data.text, /clicked:人工/)
  const staleMark = messages.length
  socket.send(JSON.stringify({ type: 'input', seq: 3, epoch: human.epoch, document: human.document, event: { type: 'text', text: '迟到' } }))
  const stale = await waitFor((message) => message.type === 'error' && message.code === 'stale-epoch', { since: staleMark, label: 'stale input' })
  assert.equal(stale.state.mode, 'agent')
  assert.equal(stale.state.epoch, given.epoch)

  // Model pause → cancel returns to the agent with a cancelled settlement.
  response = await api(`/dots/${dot.id}/pause`, { method: 'POST', body: { requestId: 'smoke-req', reason: '确认页面', ...afterGive } })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.mode, 'waiting')
  assert.equal(response.data.takeover.id, 'smoke-req')
  await waitFor((message) => message.type === 'state' && message.mode === 'waiting' && message.takeover?.id === 'smoke-req', { since: messages.length - 3, label: 'waiting state' })
  response = await api(`/dots/${dot.id}/cancel-pause`, { method: 'POST', body: { requestId: 'smoke-req' } })
  assert.equal(response.status, 200)
  assert.equal(response.data.mode, 'agent')
  assert.equal(response.data.lastSettlement.id, 'smoke-req')
  assert.equal(response.data.lastSettlement.outcome, 'cancelled')

  // Pause → human takes → gives: settlement is `given`, and the model must re-view.
  const base = { sessionId: response.data.sessionId, epoch: response.data.epoch, document: response.data.document }
  response = await api(`/dots/${dot.id}/pause`, { method: 'POST', body: { requestId: 'smoke-req-2', ...base } })
  assert.equal(response.status, 200)
  const waiting = response.data
  const takeMark = messages.length
  socket.send(JSON.stringify({ type: 'take', opId: 'take-req', epoch: waiting.epoch, document: waiting.document, requestId: 'smoke-req-2' }))
  const takenReq = await waitFor((message) => message.type === 'ack' && message.opId === 'take-req', { since: takeMark, label: 'take request' })
  assert.equal(takenReq.mode, 'human')
  const giveReqMark = messages.length
  socket.send(JSON.stringify({ type: 'give', opId: 'give-req', epoch: takenReq.epoch, document: takenReq.document, lastSeq: 0, requestId: 'smoke-req-2' }))
  const givenReq = await waitFor((message) => message.type === 'ack' && message.opId === 'give-req', { since: giveReqMark, label: 'give request' })
  assert.equal(givenReq.mode, 'agent')
  assert.equal(givenReq.lastSettlement?.id, 'smoke-req-2')
  assert.equal(givenReq.lastSettlement?.outcome, 'given')

  // Legacy/versionless paths stay rejected on a v2 dot.
  assert.equal((await api(`/dots/${dot.id}/ticket`, { method: 'POST' })).data.code, 'upgrade-required')
  assert.equal((await api(`/dots/${dot.id}/page`)).data.code, 'version-required')
  assert.equal((await api(`/dots/${dot.id}/navigate`, { method: 'POST', body: { url: pageUrl } })).data.code, 'version-required')
})
