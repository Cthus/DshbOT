import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startStandalone } from '../standalone.js'

const enabled = process.env.DSHBOT_SMOKE === '1'
const quiet = { info() {}, log() {}, warn() {}, error() {} }

function toolCall(id, name, args) {
  return {
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  }
}

function lastPage(messages) {
  const tool = messages.findLast(message => message.role === 'tool')
  if (!tool) return null
  try {
    return JSON.parse(String(tool.content))
  } catch {
    return null
  }
}

async function waitUntil(predicate, timeoutMs = 30_000, label = '条件') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(25)
  }
  throw new Error(`等待超时：${label}`)
}

test('standalone Dot uses the authenticated remote browser for real page actions and human takeover', {
  skip: !enabled && 'DSHBOT_SMOKE!=1', timeout: 120_000,
}, async (t) => {
  const pageHtml = `<!doctype html><html><head><title>远端浏览器集成测试</title></head><body>
    <h1>欢迎</h1>
    <input id="name" placeholder="名字">
    <button id="go" onclick="document.getElementById('out').textContent='clicked:'+document.getElementById('name').value">按钮</button>
    <div id="out">尚未点击</div>
  </body></html>`
  const pageServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(pageHtml)
  })
  await new Promise(resolveListen => pageServer.listen(0, '127.0.0.1', resolveListen))
  const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`

  const { createKeyRecord } = await import('../../dshbot-server/src/auth.js')
  const { createDshbotServer } = await import('../../dshbot-server/src/server.js')
  const remoteDataDir = await mkdtemp(join(tmpdir(), 'dshbot-remote-integration-'))
  const { key: remoteKey } = createKeyRecord({ name: 'integration-browser', scope: 'admin' })
  const remote = await createDshbotServer({
    dataDir: remoteDataDir, port: 0, host: '127.0.0.1', adminKey: remoteKey, idleMs: 60_000, allowLocal: true,
  }, { log: () => {} })
  const { url: remoteUrl } = await remote.listen()

  const requests = []
  const captured = {}
  const model = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push(body)
    const messages = Array.isArray(body.messages) ? body.messages : []
    const lastUserIndex = messages.findLastIndex(message => message.role === 'user')
    const userText = String(messages[lastUserIndex]?.content ?? '')
    const callsAfter = messages.slice(lastUserIndex + 1)
      .filter(message => message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0)
      .length
    let message
    if (userText.includes('【浏览器】')) {
      const page = lastPage(messages)
      if (callsAfter === 0) {
        message = toolCall('call_goto', 'dshbot_browser', { action: 'goto', text: pageUrl })
      } else if (callsAfter === 1) {
        message = toolCall('call_view', 'dshbot_browser', { action: 'view' })
      } else if (callsAfter === 2) {
        const input = page?.controls?.find(control => control.tag === 'input' && control.label === '名字')
        if (!input) message = { role: 'assistant', content: '找不到输入框' }
        else {
          captured.input = input
          message = toolCall('call_click_input', 'dshbot_browser', { action: 'click', x: input.x, y: input.y })
        }
      } else if (callsAfter === 3) {
        message = toolCall('call_type', 'dshbot_browser', { action: 'type', text: '小助手' })
      } else if (callsAfter === 4) {
        const button = page?.controls?.find(control => control.tag === 'button' && control.label === '按钮')
        if (!button) message = { role: 'assistant', content: '找不到按钮' }
        else {
          captured.button = button
          message = toolCall('call_click_button', 'dshbot_browser', { action: 'click', x: button.x, y: button.y })
        }
      } else if (callsAfter === 5) {
        message = toolCall('call_takeover', 'dshbot_browser', { action: 'requestTakeover', text: '请核对页面后交还' })
      } else if (callsAfter === 6) {
        message = toolCall('call_view_after_takeover', 'dshbot_browser', { action: 'view' })
      } else {
        message = {
          role: 'assistant',
          content: page?.text?.includes('clicked:小助手人工')
            ? '远端浏览器页面显示 clicked:小助手人工。'
            : '远端浏览器页面未出现预期内容。',
        }
      }
    } else {
      message = { role: 'assistant', content: '等待远端浏览器任务。' }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-browser-test',
      object: 'chat.completion',
      created: Date.now(),
      model: body.model,
      choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
      usage: {},
    }))
  })
  await new Promise(resolveListen => model.listen(0, '127.0.0.1', resolveListen))
  const modelUrl = `http://127.0.0.1:${model.address().port}/v1`

  const previousEnv = {
    DSHBOT_DATA_DIR: process.env.DSHBOT_DATA_DIR,
    DSHBOT_BROWSER_URL: process.env.DSHBOT_BROWSER_URL,
    DSHBOT_BROWSER_KEY: process.env.DSHBOT_BROWSER_KEY,
    DSHBOT_BROWSER_ADMIN_KEY: process.env.DSHBOT_BROWSER_ADMIN_KEY,
    DSHBOT_BROWSER_DOT_ID: process.env.DSHBOT_BROWSER_DOT_ID,
  }
  process.env.DSHBOT_BROWSER_URL = remoteUrl
  process.env.DSHBOT_BROWSER_KEY = remoteKey
  process.env.DSHBOT_BROWSER_ADMIN_KEY = remoteKey
  delete process.env.DSHBOT_BROWSER_DOT_ID

  const home = await mkdtemp(join(tmpdir(), 'dshbot-remote-service-'))
  const token = 'remote-integration-token'
  const host = await startStandalone({
    dataDir: home, token, port: 0, logger: quiet,
    llmOptions: { baseUrl: modelUrl, apiKey: 'local-test', model: 'local-test' },
  })
  t.after(async () => {
    await host.close().catch(() => {})
    await remote.close().catch(() => {})
    await new Promise(resolveClose => model.close(resolveClose))
    await new Promise(resolveClose => {
      pageServer.close(resolveClose)
      pageServer.closeAllConnections?.()
    })
    await rm(home, { recursive: true, force: true }).catch(() => {})
    await rm(remoteDataDir, { recursive: true, force: true }).catch(() => {})
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  const api = async (path, body) => {
    const response = await fetch(host.origin + '/dshbot-api' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let data = text
    try { data = text === '' ? null : JSON.parse(text) } catch { /* keep text */ }
    return { status: response.status, data }
  }

  const dotId = (await api('/state')).data.dots[0].id
  const saved = await api('/dot/save', { id: dotId, name: '远端浏览器助手', browser: true })
  assert.equal(saved.status, 200, JSON.stringify(saved.data))

  await api('/message', { dotId, text: '【浏览器】请打开页面，确认后继续' })
  const deadline = Date.now() + 90_000
  let opened = false
  let taken = false
  let gave = false
  let task = null
  let frame = null
  while (Date.now() < deadline) {
    const tasks = await api('/tasks?dotId=' + encodeURIComponent(dotId))
    task = (tasks.data.tasks ?? []).find(item => item.title.includes('【浏览器】'))
    if (task && task.status !== 'running') break
    if (!opened) {
      const open = await api('/browser', { dotId, action: 'open' })
      assert.equal(open.status, 200, JSON.stringify(open.data))
      frame = open.data
      opened = true
    } else if (!taken) {
      const current = await api('/browser', { dotId, action: 'frame' })
      if (current.status === 200 && current.data.takeover && current.data.image) {
        frame = current.data
        const take = await api('/browser', {
          dotId, action: 'take', requestId: frame.takeover.id, document: frame.document,
        })
        assert.equal(take.status, 200, JSON.stringify(take.data))
        assert.equal(take.data.manual, true)
        frame = take.data
        taken = true
        const humanClick = await api('/browser', {
          dotId, action: 'click', x: captured.input.x, y: captured.input.y, document: frame.document,
        })
        assert.equal(humanClick.status, 200, JSON.stringify(humanClick.data))
        frame = humanClick.data
        const humanType = await api('/browser', {
          dotId, action: 'type', text: '人工', document: frame.document,
        })
        assert.equal(humanType.status, 200, JSON.stringify(humanType.data))
        frame = humanType.data
        const scrolled = await api('/browser', {
          dotId, action: 'scroll', y: 120, document: frame.document,
        })
        assert.equal(scrolled.status, 200, JSON.stringify(scrolled.data))
        frame = scrolled.data
        const humanButton = await api('/browser', {
          dotId, action: 'click', x: captured.button.x, y: captured.button.y, document: frame.document,
        })
        assert.equal(humanButton.status, 200, JSON.stringify(humanButton.data))
        frame = humanButton.data
        const give = await api('/browser', {
          dotId, action: 'give', requestId: frame.takeover?.id, document: frame.document,
        })
        assert.equal(give.status, 200, JSON.stringify(give.data))
        assert.equal(give.data.manual, false)
        frame = give.data
        gave = true
      }
    }
    await sleep(100)
  }

  assert.ok(task, '没有找到浏览器任务')
  assert.equal(task.status, 'completed', JSON.stringify(task))
  assert.ok(opened, '没有打开远端浏览器面板')
  assert.ok(taken, '没有接管远端浏览器')
  assert.ok(gave, '没有交还远端浏览器')
  assert.ok(task.toolSteps.some(step => step.name === 'dshbot_browser' && step.status === 'done'),
    JSON.stringify(task.toolSteps))
  assert.match(task.reply, /clicked:小助手人工/)
  assert.ok(requests.some(body => JSON.stringify(body).includes('远端浏览器集成测试')))
})

test('v2 streaming integration: unwatched fill, mid-way panel, takeover, human input, re-observe and single submission', {
  skip: !enabled && 'DSHBOT_SMOKE!=1', timeout: 180_000,
}, async (t) => {
  const pageHtml = `<!doctype html><html><head><title>v2 集成测试页</title></head><body>
    <h1>欢迎 v2 集成</h1>
    <input id="name" placeholder="名字">
    <button id="go" onclick="window.__clicks=(window.__clicks||0)+1; document.getElementById('out').textContent='clicked:'+document.getElementById('name').value+'#'+window.__clicks">按钮</button>
    <div id="out">尚未点击</div>
  </body></html>`
  const pageServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(pageHtml)
  })
  await new Promise(resolveListen => pageServer.listen(0, '127.0.0.1', resolveListen))
  const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`

  const { createKeyRecord } = await import('../../dshbot-server/src/auth.js')
  const { createDshbotServer } = await import('../../dshbot-server/src/server.js')
  const { decodeFrame } = await import('../../dshbot-server/src/protocol.js')
  const { remoteBrowserPool } = await import('../../agent/remote-browser.js')
  const { createAgentService } = await import('../../agent/runtime.js')
  const { createLlmClient } = await import('../../agent/llm.js')
  const { registerBrowserTool, resolveBrowserToolName } = await import('../browser-tool.js')

  const remoteDataDir = await mkdtemp(join(tmpdir(), 'dshbot-v2-integration-remote-'))
  const serviceDir = await mkdtemp(join(tmpdir(), 'dshbot-v2-integration-service-'))
  const { key: remoteKey } = createKeyRecord({ name: 'v2-integration-browser', scope: 'admin' })
  const remote = await createDshbotServer({
    dataDir: remoteDataDir, port: 0, host: '127.0.0.1', adminKey: remoteKey, idleMs: 60_000, allowLocal: true,
    streamV2Dots: '*', heartbeatMs: 2_000, heartbeatMisses: 5,
  }, { log: () => {} })
  const { url: remoteUrl } = await remote.listen()
  const remoteHeaders = { authorization: `Bearer ${remoteKey}`, 'content-type': 'application/json' }
  const remoteApi = async (path, { method = 'GET', body } = {}) => {
    const response = await fetch(`${remoteUrl}/api${path}`, {
      method, headers: remoteHeaders, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let data
    try { data = text === '' ? {} : JSON.parse(text) } catch { data = text }
    return { status: response.status, data }
  }
  const { dot } = (await remoteApi('/dots', { method: 'POST', body: { name: '远端浏览器助手' } })).data

  const requests = []
  const captured = { input: null, button: null, finalPage: null }
  const model = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push(body)
    const messages = Array.isArray(body.messages) ? body.messages : []
    const lastUserIndex = messages.findLastIndex(message => message.role === 'user')
    const userText = String(messages[lastUserIndex]?.content ?? '')
    const callsAfter = messages.slice(lastUserIndex + 1)
      .filter(message => message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0)
      .length
    const page = lastPage(messages)
    let message
    if (userText.includes('【浏览器】')) {
      if (callsAfter === 0) {
        // Old alias on the first call: the service registry must map it to browser_use.
        // A view first starts the browser and satisfies the observation guard.
        message = toolCall('call_view', 'dshbot_browser', { action: 'view' })
      } else if (callsAfter === 1) {
        message = toolCall('call_goto', 'browser_use', { action: 'goto', text: pageUrl })
      } else if (callsAfter === 2) {
        const input = page?.controls?.find(control => control.tag === 'input' && control.label === '名字')
        const button = page?.controls?.find(control => control.tag === 'button' && control.label === '按钮')
        if (!input) message = { role: 'assistant', content: '找不到输入框' }
        else {
          captured.input = input
          captured.button = button ?? null
          message = toolCall('call_click_input', 'browser_use', { action: 'click', x: input.x, y: input.y })
        }
      } else if (callsAfter === 3) {
        message = toolCall('call_type', 'browser_use', { action: 'type', text: '小助手' })
      } else if (callsAfter === 4) {
        message = toolCall('call_takeover', 'browser_use', { action: 'requestTakeover', text: '请补充内容并点击按钮' })
      } else if (callsAfter === 5) {
        message = toolCall('call_view_after', 'browser_use', { action: 'view' })
      } else {
        captured.finalPage = page
        message = {
          role: 'assistant',
          content: page?.text?.includes('clicked:小助手人工#1')
            ? '远端浏览器页面显示 clicked:小助手人工#1。'
            : `远端浏览器页面未出现预期内容：${String(page?.text ?? '').slice(0, 200)}`,
        }
      }
    } else {
      message = { role: 'assistant', content: '等待浏览器任务。' }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-v2-browser-test',
      object: 'chat.completion',
      created: Date.now(),
      model: body.model,
      choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
      usage: {},
    }))
  })
  await new Promise(resolveListen => model.listen(0, '127.0.0.1', resolveListen))
  const modelUrl = `http://127.0.0.1:${model.address().port}/v1`

  // Minimal standalone-style tool registry: maps the old alias to the canonical
  // browser tool and enforces the Dot/session checks through registerBrowserTool.
  const entries = new Map()
  const tools = {
    register(definition, { when } = {}) {
      entries.set(definition.name, { definition, when })
      return () => entries.delete(definition.name)
    },
    async list({ agent } = {}) {
      const active = []
      for (const entry of entries.values()) {
        if (entry.when && !(await entry.when({ agent }))) continue
        active.push(entry.definition)
      }
      return active
    },
    async execute(name, args, exec) {
      const canonical = resolveBrowserToolName(name)
      const entry = entries.get(canonical)
      if (!entry) throw new Error(`未知工具：${name}`)
      return entry.definition.execute(args, exec)
    },
  }
  const pool = remoteBrowserPool(remoteDataDir, {
    baseUrl: remoteUrl, dotId: dot.id, key: remoteKey, adminKey: remoteKey, log: () => {},
  })
  const target = { id: dot.id, browser: true, name: '远端浏览器助手' }
  const sessionId = 'v2-browser-integration'
  registerBrowserTool({ tools, browsers: pool, dotForSession: (id) => (id === sessionId ? target : undefined) })
  const agentService = createAgentService({
    directory: serviceDir,
    llm: createLlmClient({ baseUrl: modelUrl, apiKey: 'local-test', model: 'local-test' }),
    tools,
    logger: quiet,
    waitPoints: ({ signal, since }) => pool.waitPoint(target, { signal, since }),
  })
  const { agent } = await agentService.agents.create({ sessionId })
  t.after(async () => {
    try { await agentService.dispose() } catch {}
    try { await pool.dispose() } catch {}
    await remote.close().catch(() => {})
    await new Promise(resolveClose => model.close(resolveClose))
    await new Promise(resolveClose => {
      pageServer.close(resolveClose)
      pageServer.closeAllConnections?.()
    })
    await rm(serviceDir, { recursive: true, force: true }).catch(() => {})
    await rm(remoteDataDir, { recursive: true, force: true }).catch(() => {})
  })

  agent.followup({
    role: 'user',
    content: [{ type: 'text', text: '【浏览器】请打开页面，确认后继续' }],
    source: { kind: 'user' },
  })

  // Nobody is watching while the model starts the browser, navigates and fills
  // the form. Wait until requestTakeover has actually paused the browser.
  let waiting = null
  await waitUntil(async () => {
    const info = await remoteApi(`/dots/${dot.id}`)
    const browser = info.data.browser
    if (browser?.mode === 'waiting' && browser.takeover?.id) {
      waiting = browser
      return true
    }
    return false
  }, 90_000, '模型完成无人观看填写并进入接管等待')

  const eventsBeforePanel = agent.session.snapshotEvents()
  const callsBeforePanel = eventsBeforePanel.filter(event => event.type === 'tool/call')
  assert.ok(callsBeforePanel.some(event => event.data.name === 'dshbot_browser' && event.data.arguments.includes('view')),
    '第一次调用来自旧别名 dshbot_browser')
  assert.ok(callsBeforePanel.some(event => event.data.name === 'browser_use' && event.data.arguments.includes('goto')),
    '模型应在面板打开前已打开目标页')
  assert.ok(callsBeforePanel.some(event => event.data.name === 'browser_use' && event.data.arguments.includes('小助手')),
    '模型应在面板打开前已输入小助手')
  assert.ok(callsBeforePanel.some(event => event.data.arguments.includes('requestTakeover')))
  assert.ok(!eventsBeforePanel.some(event => event.type === 'tool/result' && event.data.message?.toolCallId === 'call_takeover'),
    '接管工具应在用户交还前保持等待')
  assert.ok(captured.input, '模型应已从 view 中获得输入框坐标')
  assert.ok(captured.button, '模型应已从 view 中获得按钮坐标')
  assert.ok(requests.length >= 5, `模型应已被调用到接管步骤：${requests.length}`)

  // The panel opens mid-way: it must see the waiting state and the current page
  // frame before the human takes control.
  const panelEvents = []
  const panelFrames = []
  let viewerRef
  const panel = await pool.openViewer(target, {
    onJson(message) {
      if (message.type === 'ping') {
        viewerRef?.send({ type: 'pong', nonce: message.nonce })
        return
      }
      panelEvents.push(message)
    },
    onBinary(buffer) {
      panelFrames.push(decodeFrame(buffer))
    },
  })
  viewerRef = panel
  t.after(() => { try { panel.close() } catch {} })
  const panelWait = async (predicate, { since = 0, timeoutMs = 30_000, label = 'panel event' } = {}) => {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      for (let index = since; index < panelEvents.length; index += 1) {
        if (predicate(panelEvents[index])) return panelEvents[index]
      }
      await sleep(20)
    }
    throw new Error(`面板等待超时：${label} ${JSON.stringify(panelEvents.slice(since).filter(e => e.type !== 'ping').slice(-5))}`)
  }
  await panelWait(message => message.type === 'hello', { label: 'hello' })
  const panelState = await panelWait(message => message.type === 'state' && message.mode === 'waiting' && message.takeover?.id === waiting.takeover.id, { label: 'waiting state' })
  assert.equal(panelState.takeover.id, waiting.takeover.id)
  const frameDeadline = Date.now() + 20_000
  while (panelFrames.length === 0 && Date.now() < frameDeadline) await sleep(20)
  assert.ok(panelFrames.length > 0, '面板打开应立刻看到当前画面')
  assert.ok(panelFrames[0].jpeg.length > 100, '首帧应包含真实 JPEG')
  assert.equal(panelFrames[0].document, panelState.document)
  assert.equal(panelFrames[0].epoch, panelState.epoch)
  assert.equal(panelFrames[0].appliedInputSeq, 0)

  const panelStateMark = panelEvents.length
  panel.send({ type: 'take', opId: 'take', epoch: panelState.epoch, document: panelState.document, requestId: waiting.takeover.id })
  const panelTaken = await panelWait(message => message.type === 'ack' && message.opId === 'take', { since: panelStateMark, label: 'take ack' })
  assert.equal(panelTaken.mode, 'human')
  assert.equal(panelTaken.controllerId, panel.id)
  assert.equal(panelTaken.epoch, panelState.epoch + 1)

  const humanEpoch = panelTaken.epoch
  const humanDocument = panelTaken.document
  const inputSeq = async (seq, event) => {
    const mark = panelEvents.length
    panel.send({ type: 'input', seq, epoch: humanEpoch, document: humanDocument, event })
    const ack = await panelWait(message => message.type === 'ack' && message.seq === seq, { since: mark, label: `input ${seq}` })
    assert.equal(ack.epoch, humanEpoch)
  }
  assert.ok(captured.input, '需要模型给出的输入框坐标')
  assert.ok(captured.button, '需要模型给出的按钮坐标')
  await inputSeq(1, { type: 'click', x: captured.input.x, y: captured.input.y })
  await inputSeq(2, { type: 'text', text: '人工' })
  await inputSeq(3, { type: 'click', x: captured.button.x, y: captured.button.y })
  const humanPage = await remoteApi(`/dots/${dot.id}/page?sessionId=${encodeURIComponent(panelTaken.sessionId)}&epoch=${humanEpoch}&document=${humanDocument}`)
  // While the human controls, even a versioned agent read is paused.
  assert.equal(humanPage.status, 409)
  assert.equal(humanPage.data.code, 'paused')

  const giveMark = panelEvents.length
  panel.send({ type: 'give', opId: 'give', epoch: humanEpoch, document: humanDocument, lastSeq: 3, requestId: waiting.takeover.id })
  const panelGiven = await panelWait(message => message.type === 'ack' && message.opId === 'give', { since: giveMark, label: 'give ack' })
  assert.equal(panelGiven.mode, 'agent')
  assert.equal(panelGiven.epoch, humanEpoch + 1)
  assert.equal(panelGiven.lastSettlement?.id, waiting.takeover.id)
  assert.equal(panelGiven.lastSettlement?.outcome, 'given')

  // Wait for the agent to finish; the next model step must view the page the
  // human submitted to, and that submission must have happened exactly once.
  const idleTimer = setTimeout(() => agent.cancel({ kind: 'timeout' }), 90_000)
  await agent.whenIdle()
  clearTimeout(idleTimer)
  const events = agent.session.snapshotEvents()
  const end = events.find(event => event.type === 'turn/end')
  assert.equal(end?.data.reason.kind, 'completed', JSON.stringify(end?.data.reason))
  const calls = events.filter(event => event.type === 'tool/call').map(event => ({ name: event.data.name, arguments: event.data.arguments }))
  assert.equal(calls[0].name, 'dshbot_browser', '旧别名应映射后执行')
  assert.ok(calls.slice(1).every(call => call.name === 'browser_use'))
  const results = events.filter(event => event.type === 'tool/result')
  assert.ok(results.every(event => event.data.message.isError === false), '不应有失败或重复执行的工具结果')
  assert.ok(!events.some(event => event.data?.message?.skipped === true))
  assert.ok(captured.finalPage, '最终 view 应读到页面')
  assert.match(captured.finalPage.text, /clicked:小助手人工#1(?!\d)/, '投递按钮只被有效点击一次')
  const lastAssistant = events.filter(event => event.type === 'assistant/message').at(-1)
  assert.match(JSON.stringify(lastAssistant.data.message.content), /clicked:小助手人工#1/)
  assert.ok(panelFrames.length >= 1)
})
