import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createDshbotServer } from '../../dshbot-server/src/server.js'
import { createKeyRecord } from '../../dshbot-server/src/auth.js'
import { decodeFrame } from '../../dshbot-server/src/protocol.js'
import { createFakeLaunch } from '../../dshbot-server/test/helpers/fake-browser.mjs'
import { remoteBrowserPool } from '../remote-browser.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, timeoutMs = 5_000, label = '条件') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(15)
  }
  throw new Error(`${label} 超时`)
}

async function startEnv({ streamV2Dots = '*', fakeOptions = {}, serverOverrides = {} } = {}) {
  const fake = createFakeLaunch(fakeOptions)
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-agent-remote-'))
  const { key } = createKeyRecord({ name: 'agent-test', scope: 'admin' })
  const instance = await createDshbotServer({
    dataDir, port: 0, host: '127.0.0.1', adminKey: key, allowLocal: true, idleMs: 60_000,
    launch: fake.launch, heartbeatMs: 5_000, heartbeatMisses: 3, slowViewerMs: 2_000,
    ...(streamV2Dots ? { streamV2Dots } : {}), ...serverOverrides,
  }, { log: () => {} })
  const { url } = await instance.listen()
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
  async function api(path, { method = 'GET', body } = {}) {
    const response = await fetch(`${url}/api${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let data
    try { data = text === '' ? {} : JSON.parse(text) } catch { data = text }
    return { status: response.status, data }
  }
  const dot = (await api('/dots', { method: 'POST', body: { name: 'agent-dot' } })).data.dot
  const pool = remoteBrowserPool(dataDir, { baseUrl: url, dotId: dot.id, key, adminKey: key, log: () => {} })
  const target = { id: dot.id, browser: true, name: 'Agent Dot' }
  return {
    instance, fake, key, url, headers, api, dot, pool, target,
    async close() {
      await pool.dispose().catch(() => {})
      await instance.close().catch(() => {})
      await sleep(20)
      await rm(dataDir, { recursive: true, force: true }).catch(() => {})
    },
  }
}

function viewerState() {
  const events = []
  const frames = []
  const state = { events, frames, viewer: null, closed: false }
  const waiters = []
  const check = () => {
    for (const waiter of [...waiters]) {
      const found = events.find((entry, index) => index >= waiter.since && waiter.predicate(entry))
      if (!found) continue
      waiters.splice(waiters.indexOf(waiter), 1)
      waiter.resolve(found)
    }
  }
  state.mark = () => events.length
  state.waitFor = (predicate, { since = 0, timeoutMs = 5_000, label = '事件' } = {}) => new Promise((resolve, reject) => {
    const existing = events.find((entry, index) => index >= since && predicate(entry))
    if (existing) { resolve(existing); return }
    const waiter = { predicate, since, resolve: (entry) => { clearTimeout(waiter.timer); resolve(entry) } }
    waiter.timer = setTimeout(() => {
      const index = waiters.indexOf(waiter)
      if (index >= 0) waiters.splice(index, 1)
      reject(new Error(`等待 ${label} 超时：${JSON.stringify(events.slice(since).filter((entry) => entry.type !== 'ping' && entry.type !== 'pong').slice(-6))}`))
    }, timeoutMs)
    waiters.push(waiter)
  })
  state.push = (entry) => { events.push(entry); check() }
  return state
}

async function openViewer(env, options = {}) {
  const state = viewerState()
  const { target, pool } = env
  const viewer = await pool.openViewer(target, {
    onJson(message) {
      if (message.type === 'ping') {
        state.viewer?.send({ type: 'pong', nonce: message.nonce })
        return
      }
      state.push(message)
    },
    onBinary(buffer) {
      state.frames.push(decodeFrame(buffer))
    },
    onClose() {
      state.closed = true
      state.push({ type: 'closed' })
    },
    onError() { /* close carries the reason */ },
  })
  state.viewer = viewer
  state.viewerId = viewer.id
  await state.waitFor((message) => message.type === 'hello', { label: 'hello' })
  await state.waitFor((message) => message.type === 'state', { label: 'state' })
  if (options.frames !== false) {
    await waitUntil(() => state.frames.length > 0, 3_000, '首帧')
  }
  return state
}

test('v2 adapter: versioned reads/writes, observation guard, health and tool permissions', async (t) => {
  const env = await startEnv()
  t.after(() => env.close())
  const { pool, target, fake, api, dot } = env

  const health = await pool.health()
  assert.deepEqual(health.protocols, ['http-v1', 'ws-v2'])
  assert.deepEqual(health.streamVersions, [1, 2])
  const description = await pool.describe(target)
  assert.equal(description.protocol, 'ws-v2')
  assert.equal(description.browser, null, '尚未有会话时 describe 不应启动浏览器')

  const exec = { signal: new AbortController().signal }
  const tool = pool.tool(target, () => true)
  assert.equal(tool.name, 'browser_use')
  await assert.rejects(tool.execute({ action: 'click', x: 1, y: 1 }, exec), /请先调用 view/)
  assert.equal(fake.launches.length, 0, '没有 view 就不应启动浏览器')

  // First view starts the browser and returns the page mapped to the old tab shape.
  const first = JSON.parse(await tool.execute({ action: 'view' }, exec))
  assert.equal(first.url, 'about:blank')
  assert.equal(first.tab, 0)
  assert.equal(first.tabs, 1)
  assert.ok(Array.isArray(first.tabList))
  assert.ok(Number.isInteger(first.document))
  assert.ok(Number.isInteger(first.epoch))

  const page = fake.contexts[0].pages()[0]
  page._title = '表单'
  page._text = '请填写'
  const url1 = 'http://127.0.0.1:7777/form'
  page._url = url1
  // Use the model tool for a navigation; the fake launcher records the navigation.
  const afterGoto = JSON.parse(await tool.execute({ action: 'goto', text: url1 }, exec))
  assert.equal(afterGoto.url, url1)
  assert.ok(afterGoto.document > first.document, '导航提交后 document 应递增')
  assert.equal(page.navigations.length, 1)

  const afterType = JSON.parse(await tool.execute({ action: 'type', text: '小助手' }, exec))
  assert.ok(page.keyboard.events.some((event) => event.type === 'text' && event.text === '小助手'))
  const beforeClick = page.mouse.events.length
  const afterClick = JSON.parse(await tool.execute({ action: 'click', x: 50, y: 60 }, exec))
  assert.ok(page.mouse.events.slice(beforeClick).some((event) => event.type === 'click' && event.x === 50 && event.y === 60))
  assert.equal(afterClick.document, afterType.document)

  // A document change caused outside the adapter invalidates the observation:
  // the next write is refused locally before touching the page.
  const navigationsBefore = page.navigations.length
  await page.goto('http://127.0.0.1:7777/other', { waitUntil: 'commit' })
  await waitUntil(async () => {
    const info = await api(`/dots/${dot.id}`)
    return info.data.browser.document > afterClick.document
  }, 3_000, '外部导航 document 递增')
  assert.ok(page.navigations.length > navigationsBefore)
  await assert.rejects(tool.execute({ action: 'click', x: 5, y: 5 }, exec), /请先调用 view/)
  assert.equal(page.mouse.events.filter((event) => event.type === 'click').length, 1, '过期的写操作不应触达页面')

  // view clears the flag and the following write is allowed again.
  const fresh = JSON.parse(await tool.execute({ action: 'view' }, exec))
  assert.equal(fresh.url, 'http://127.0.0.1:7777/other')
  await tool.execute({ action: 'click', x: 7, y: 8 }, exec)
  assert.ok(page.mouse.events.some((event) => event.type === 'click' && event.x === 7 && event.y === 8))

  // The tool refuses sessions it was not enabled for.
  const forbidden = pool.tool(target, () => false)
  await assert.rejects(forbidden.execute({ action: 'view' }, exec), /当前任务无法使用此浏览器/)
  const noBrowser = pool.tool({ id: target.id, browser: false }, () => true)
  await assert.rejects(noBrowser.execute({ action: 'view' }, exec), /未启用云浏览器/)
})

test('v2 adapter: takeover pauses, panel takes and gives, and the model must re-observe', async (t) => {
  const env = await startEnv()
  t.after(() => env.close())
  const { pool, target, fake } = env
  const exec = { signal: new AbortController().signal }
  const tool = pool.tool(target, () => true)
  await tool.execute({ action: 'view' }, exec)
  await tool.execute({ action: 'goto', text: 'http://127.0.0.1:7778/login' }, exec)

  const panel = await openViewer(env)
  const takeover = tool.execute({ action: 'requestTakeover', text: '请登录后交还' }, exec)
  const waiting = await panel.waitFor((message) => message.type === 'state' && message.mode === 'waiting', { label: 'waiting state' })
  const takeoverId = waiting.takeover.id
  assert.ok(takeoverId)

  // Agent writes and views are refused while a human owns the browser.
  await assert.rejects(tool.execute({ action: 'view' }, exec), /正在等待用户接管或交还/)

  const takeMark = panel.mark()
  panel.viewer.send({ type: 'take', opId: 'take', epoch: waiting.epoch, document: waiting.document, requestId: takeoverId })
  const taken = await panel.waitFor((message) => message.type === 'ack' && message.opId === 'take', { since: takeMark, label: 'take ack' })
  assert.equal(taken.mode, 'human')
  assert.equal(taken.controllerId, panel.viewerId)
  await assert.rejects(tool.execute({ action: 'view' }, exec), /正在等待用户接管或交还/)

  let settled = false
  takeover.then(() => { settled = true }, () => { settled = true })
  await sleep(40)
  assert.equal(settled, false, '用户操作期间接管工具保持等待')

  const giveMark = panel.mark()
  panel.viewer.send({ type: 'give', opId: 'give', epoch: taken.epoch, document: taken.document, lastSeq: 0, requestId: takeoverId })
  await panel.waitFor((message) => message.type === 'ack' && message.opId === 'give', { since: giveMark, label: 'give ack' })
  const result = await takeover
  assert.match(result, /用户已交还浏览器/)

  // The epoch advanced on give: the old observation is stale until the model views.
  await assert.rejects(tool.execute({ action: 'click', x: 1, y: 1 }, exec), /请先调用 view/)
  const viewed = JSON.parse(await tool.execute({ action: 'view' }, exec))
  assert.ok(viewed.epoch > taken.epoch)
  await tool.execute({ action: 'click', x: 12, y: 13 }, exec)
  assert.ok(fake.contexts[0].pages()[0].mouse.events.some((event) => event.type === 'click' && event.x === 12 && event.y === 13))
})

test('v2 adapter: aborting a takeover cancels the remote pause, browser restart fails the waiter', async (t) => {
  const env = await startEnv()
  t.after(() => env.close())
  const { pool, target, api, dot } = env
  const tool = pool.tool(target, () => true)
  await tool.execute({ action: 'view' }, { signal: new AbortController().signal })
  const panel = await openViewer(env)

  // Abort while waiting: tool rejects, pause is cancelled remotely.
  const abortController = new AbortController()
  const pending = tool.execute({ action: 'requestTakeover', text: '请确认' }, { signal: abortController.signal })
  const waiting = await panel.waitFor((message) => message.type === 'state' && message.mode === 'waiting', { label: 'waiting' })
  abortController.abort()
  await assert.rejects(pending, /接管请求已取消/)
  await waitUntil(async () => {
    const info = await api(`/dots/${dot.id}`)
    return info.data.browser?.mode === 'agent' && info.data.browser?.lastSettlement?.outcome === 'cancelled'
  }, 3_000, '远端 cancel-pause')
  const afterCancel = await api(`/dots/${dot.id}`)
  assert.equal(afterCancel.data.browser.takeover, null)
  assert.equal(afterCancel.data.browser.lastSettlement.id.length > 0, true)

  // Restarting the browser in the middle of a takeover must fail, not recover.
  const second = tool.execute({ action: 'requestTakeover', text: '请确认' }, { signal: new AbortController().signal })
  await panel.waitFor((message) => message.type === 'state' && message.mode === 'waiting' && message.revision > waiting.revision, { label: 'second waiting' })
  const stopped = await api(`/dots/${dot.id}/stop`, { method: 'POST' })
  assert.equal(stopped.status, 200)
  await assert.rejects(second, /浏览器已关闭|接管请求已失效|浏览器实例已重启/)
  // Starting a new browser does not magically settle the old waiter.
  await api(`/dots/${dot.id}/start`, { method: 'POST' })
  await sleep(100)
  const info = await api(`/dots/${dot.id}`)
  assert.equal(info.data.browser.mode, 'agent')
  assert.notEqual(info.data.browser.lastSettlement?.outcome, 'given')
})

test('v2 adapter: waitPoint blocks while a human controls, reports handoff and resolves on browser close', async (t) => {
  const env = await startEnv()
  t.after(() => env.close())
  const { pool, target, api, dot } = env

  // No browser session: never launches Chromium, returns no token.
  const noBrowser = await pool.waitPoint(target, {})
  assert.deepEqual(noBrowser, { token: null, handoff: false })
  assert.equal(env.fake.launches.length, 0)

  const tool = pool.tool(target, () => true)
  await tool.execute({ action: 'view' }, { signal: new AbortController().signal })
  const first = await pool.waitPoint(target, {})
  assert.equal(first.handoff, false)
  assert.equal(typeof first.token.sessionId, 'string')
  assert.equal(first.token.epoch, 1)

  const panel = await openViewer(env)
  const mark = panel.mark()
  panel.viewer.send({ type: 'take', opId: 'take', epoch: 1, document: 1 })
  const taken = await panel.waitFor((message) => message.type === 'ack' && message.opId === 'take', { since: mark, label: 'take' })
  assert.equal(taken.mode, 'human')

  // While the human owns the browser, a wait point stays pending.
  const controller = new AbortController()
  let resolved = false
  const waiting = pool.waitPoint(target, { signal: controller.signal, since: first.token }).then((value) => {
    resolved = true
    return value
  })
  await sleep(80)
  assert.equal(resolved, false, '人工控制期间等待点应保持等待')

  // Abort rejects and cleans up; a human still controls afterwards.
  controller.abort()
  await assert.rejects(waiting, (error) => error?.name === 'AbortError' || /取消|停止/.test(String(error?.message)))

  const controller2 = new AbortController()
  const secondWait = pool.waitPoint(target, { signal: controller2.signal, since: first.token })
  await sleep(50)
  const giveMark = panel.mark()
  panel.viewer.send({ type: 'give', opId: 'give', epoch: taken.epoch, document: taken.document, lastSeq: 0 })
  await panel.waitFor((message) => message.type === 'ack' && message.opId === 'give', { since: giveMark, label: 'give' })
  const returned = await secondWait
  assert.equal(returned.handoff, true, '交还后应标记 handoff')
  assert.equal(returned.token.epoch, taken.epoch + 1)

  // Without a takeover during the human phase (no since), handoff is false.
  const normal = await pool.waitPoint(target, {})
  assert.equal(normal.handoff, false)

  // Browser closed while the human owns it: waiting resolves with no token and handoff=true.
  const mark2 = panel.mark()
  panel.viewer.send({ type: 'take', opId: 'take-2', epoch: returned.token.epoch, document: taken.document })
  const taken2 = await panel.waitFor((message) => message.type === 'ack' && message.opId === 'take-2', { since: mark2, label: 'take 2' })
  assert.equal(taken2.mode, 'human')
  const thirdWait = pool.waitPoint(target, { signal: new AbortController().signal, since: returned.token })
  await sleep(60)
  const stopMark = panel.mark()
  await api(`/dots/${dot.id}/stop`, { method: 'POST' })
  const closed = await thirdWait
  assert.equal(closed.token, null)
  assert.equal(closed.handoff, true)
  await panel.waitFor((message) => message.type === 'closed' || message.type === 'error', { since: stopMark, label: 'viewer closed' })
})

test('v2 adapter: waitPoint and requestTakeover time out with a coded error', async (t) => {
  const env = await startEnv()
  t.after(() => env.close())
  const { pool, target, api, dot, key, url, headers } = env
  const tool = pool.tool(target, () => true)
  await tool.execute({ action: 'view' }, { signal: new AbortController().signal })
  const panel = await openViewer(env)
  const secondPool = remoteBrowserPool(await mkdtemp(join(tmpdir(), 'dshbot-timeout-')), {
    baseUrl: url, dotId: dot.id, key, adminKey: key, takeoverTimeoutMs: 120, log: () => {},
  })
  t.after(async () => { await secondPool.dispose().catch(() => {}) })

  // Human controls; waitPoint times out with code takeover-timeout.
  const before = await secondPool.waitPoint(target, {})
  const mark = panel.mark()
  panel.viewer.send({ type: 'take', opId: 'take', epoch: before.token.epoch, document: 1 })
  const taken = await panel.waitFor((message) => message.type === 'ack' && message.opId === 'take', { since: mark, label: 'take' })
  await assert.rejects(secondPool.waitPoint(target, { signal: new AbortController().signal }), (error) => error?.code === 'takeover-timeout')

  // Give back; then a slow takeover with nobody accepting expires and cancels remotely.
  const giveMark = panel.mark()
  panel.viewer.send({ type: 'give', opId: 'give', epoch: taken.epoch, document: taken.document, lastSeq: 0 })
  await panel.waitFor((message) => message.type === 'ack' && message.opId === 'give', { since: giveMark, label: 'give' })
  await assert.rejects(
    secondPool.tool(target, () => true).execute({ action: 'requestTakeover', text: '没人接管' }, { signal: new AbortController().signal }),
    (error) => /超时/.test(String(error?.message)),
  )
  await waitUntil(async () => {
    const info = await api(`/dots/${dot.id}`)
    return info.data.browser?.mode === 'agent'
  }, 3_000, 'timeout cancel')
  const info = await api(`/dots/${dot.id}`)
  assert.equal(info.data.browser.takeover, null)
})

test('v1 adapter stays compatible with fake browser: panel take/give and requestTakeover', async (t) => {
  const env = await startEnv({ streamV2Dots: null })
  t.after(() => env.close())
  const { pool, target, api, dot } = env
  await api(`/dots/${dot.id}/start`, { method: 'POST' })
  const exec = { signal: new AbortController().signal }
  const tool = pool.tool(target, () => true)

  const page = JSON.parse(await tool.execute({ action: 'view' }, exec))
  assert.equal(page.url, 'about:blank')

  const takeover = tool.execute({ action: 'requestTakeover', text: '请登录' }, exec)
  const opened = await pool.run(target, { action: 'open' }, false)
  assert.equal(opened.closed, false)
  assert.equal(opened.takeover.reason, '请登录')
  assert.ok(opened.image, 'v1 面板应拿到首帧 base64')

  // While waiting for the human, agent writes are refused.
  const blocked = tool.execute({ action: 'view' }, exec)
  await assert.rejects(blocked, /正在等待用户接管或交还/)

  await pool.run(target, { action: 'take' }, false)
  const frame = await pool.run(target, { action: 'frame' }, false)
  assert.equal(frame.closed, false)
  await pool.run(target, { action: 'give', requestId: frame.takeover?.id, document: frame.document }, false)
  const result = await takeover
  assert.match(result, /用户已交还浏览器/)
  const after = JSON.parse(await tool.execute({ action: 'view' }, exec))
  assert.equal(after.url, 'about:blank')
  await pool.run(target, { action: 'close' }, false)
})

test('v2 adapter: human inactivity auto-return resolves requestTakeover and resumes model view', async (t) => {
  const env = await startEnv({ serverOverrides: { humanIdleMs: 500 } })
  t.after(() => env.close())
  const { pool, target, dot } = env
  const tool = pool.tool(target, () => true)
  const exec = { signal: new AbortController().signal }

  await tool.execute({ action: 'view' }, exec)
  const takeover = tool.execute({ action: 'requestTakeover', text: '请核对' }, exec)
  const panel = await openViewer(env)
  t.after(() => panel.viewer.close())

  await panel.waitFor((message) => message.type === 'state' && message.mode === 'waiting' && message.takeover, { label: 'waiting' })
  const state = env.instance.browsers.stateSnapshot(dot.id)
  const takeMark = panel.mark()
  panel.viewer.send({
    type: 'take', opId: 'idle-take', epoch: state.epoch, document: state.document, requestId: state.takeover.id,
  })
  await panel.waitFor((message) => message.type === 'ack' && message.opId === 'idle-take', { since: takeMark, label: 'take' })

  assert.match(await takeover, /用户已交还浏览器/)
  await waitUntil(() => env.instance.browsers.session(dot.id)?.mode === 'agent', 2_000, 'auto-return to agent')
  const after = JSON.parse(await tool.execute({ action: 'view' }, exec))
  assert.equal(after.url, 'about:blank')
})

test('v1 adapter: server human-idle auto-return clears dot.manual and settles local waiter', async (t) => {
  const env = await startEnv({ streamV2Dots: null, serverOverrides: { humanIdleMs: 1_000 } })
  t.after(() => env.close())
  const { pool, target, dot } = env
  await pool.run(target, { action: 'view' }, true)
  const tool = pool.tool(target, () => true)
  const exec = { signal: new AbortController().signal }

  const takeover = tool.execute({ action: 'requestTakeover', text: '请登录' }, exec)
  const opened = await pool.run(target, { action: 'open' }, false)
  await pool.run(target, { action: 'take' }, false)
  assert.equal(target.manual, true)

  // A human action (~450ms in) extends the server-side idle deadline.
  await sleep(450)
  await pool.run(target, { action: 'scroll', y: 300, document: opened.document }, false)
  await sleep(550) // ~1s after initial take, ~550ms after human scroll
  assert.equal(target.manual, true, '人工滚动后仍在接管中')

  assert.match(await takeover, /用户已交还浏览器/)
  await waitUntil(() => target.manual === false, 2_000, 'dot.manual cleared by controller event')
  assert.equal(pool.pending(dot.id), undefined)
  assert.equal(env.instance.browsers.session(dot.id)?.mode, 'agent')
  const after = JSON.parse(await tool.execute({ action: 'view' }, exec))
  assert.equal(after.url, 'about:blank')
})
