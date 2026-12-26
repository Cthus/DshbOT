import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startStandalone } from '../standalone.js'

const quiet = { info() {}, log() {}, warn() {}, error() {} }
const TOKEN = 'cloud-only-test-token'

function toolCall(id, name, args) {
  return {
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  }
}

async function startModel() {
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push(body)
    const messages = Array.isArray(body.messages) ? body.messages : []
    const lastUser = messages.findLast(message => message.role === 'user')
    const text = String(lastUser?.content ?? '')
    const callsAfter = messages.slice(messages.lastIndexOf(lastUser) + 1)
      .filter(message => message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0).length
    let message
    if (text.includes('【工具】')) {
      message = callsAfter === 0
        ? toolCall('call_todo', 'todo_write', { todos: [{ content: '整理结果', status: 'in_progress' }] })
        : { role: 'assistant', content: '工具任务已处理。' }
    } else {
      message = { role: 'assistant', content: '独立 Dot 已收到。' }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-cloud-only',
      object: 'chat.completion',
      created: Date.now(),
      model: body.model,
      choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
      usage: {},
    }))
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise(resolveClose => {
      server.close(resolveClose)
      server.closeAllConnections?.()
    }),
  }
}

async function api(host, path, body, { token = TOKEN } = {}) {
  const response = await fetch(host.origin + '/dshbot-api' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let data = text
  try { data = text === '' ? null : JSON.parse(text) } catch { /* keep text */ }
  return { status: response.status, data }
}

function options(dataDir, model, extra = {}) {
  return {
    dataDir, token: TOKEN, port: 0, logger: quiet, routineTickMs: 25,
    llmOptions: { baseUrl: model?.url ?? 'http://127.0.0.1:9/v1', apiKey: 'local-test', model: 'local-test' },
    ...extra,
  }
}

test('cloud-only cold start binds one Dot without DSH, /open or idle model calls', async (t) => {
  const previousMode = process.env.DSHBOT_SERVER_MODE
  delete process.env.DSHBOT_SERVER_MODE
  t.after(() => {
    if (previousMode === undefined) delete process.env.DSHBOT_SERVER_MODE
    else process.env.DSHBOT_SERVER_MODE = previousMode
  })
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-cloud-only-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel()
  host = await startStandalone(options(dataDir, model))

  const healthResponse = await fetch(host.origin + '/dshbot-health')
  const health = await healthResponse.json()
  assert.equal(healthResponse.status, 200)
  assert.equal(health.ready, true)
  assert.equal((await api(host, '/state', undefined, { token: null })).status, 401)

  const initial = await api(host, '/state')
  assert.equal(initial.status, 200)
  assert.equal(initial.data.ready, true)
  assert.equal(initial.data.serverMode, true)
  assert.equal(initial.data.recoveryError, '')
  assert.ok(Number.isFinite(initial.data.startedAt))
  assert.ok(Number.isFinite(initial.data.lastCheckAt))
  assert.equal(initial.data.dots.length, 1)
  const dot = initial.data.dots[0]
  assert.equal(dot.id, 'dot-default')
  assert.equal(dot.attached, true)
  assert.match(dot.sessionId, /^dshbot-/)

  const disk = JSON.parse(await readFile(join(dataDir, 'state.json'), 'utf8'))
  assert.equal(disk.dots[0].conversation.dotId, 'dot-default')
  assert.equal(disk.dots[0].conversation.sessionId, dot.sessionId)
  assert.ok(await stat(join(dataDir, 'sessions', `${dot.sessionId}.json`)).catch(() => null))

  // Heartbeat advances even though no client opened the page.
  const deadline = Date.now() + 2_000
  let lastCheck = initial.data.lastCheckAt
  while (Date.now() < deadline) {
    await sleep(20)
    const state = await api(host, '/state')
    if (state.data.lastCheckAt > lastCheck) { lastCheck = state.data.lastCheckAt; break }
  }
  assert.ok(lastCheck > initial.data.lastCheckAt, '心跳没有推进')
  await sleep(120)
  assert.equal(model.requests.length, 0, '空闲时不应调用模型')

  const names = host.tools.names()
  for (const name of ['todo_write', 'send_email', 'browser_use']) {
    assert.ok(names.includes(name), '缺少工具 ' + name)
  }
  assert.ok(!names.includes('local_sessions'), '云端模式不应注册 local_sessions')
  // 旧会话仍可用别名解析到同一个 browser_use；别名不额外占用工具列表。
  assert.ok(!names.includes('dshbot_browser'))
  assert.equal(host.tools.get('dshbot_browser'), host.tools.get('browser_use'))

  for (const path of ['/session-hub', '/session-hub/channel']) {
    const hub = await api(host, path)
    assert.equal(hub.status, 501)
    assert.equal(hub.data.code, 'capability_unavailable')
    assert.equal(hub.data.capability, 'local_sessions')
  }
})

test('a corrupt state file is preserved and reported; no default Dot overwrites it', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-cloud-corrupt-'))
  const original = '{"version":3,"dots":[{"id":"dot-keep","name":"不能丢'
  await writeFile(join(dataDir, 'state.json'), original)
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  host = await startStandalone(options(dataDir, null, { logger: quiet }))

  const healthResponse = await fetch(host.origin + '/dshbot-health')
  const health = await healthResponse.json()
  assert.equal(healthResponse.status, 200)
  assert.equal(health.ready, false)

  const state = await api(host, '/state')
  assert.equal(state.status, 200)
  assert.equal(state.data.ready, false)
  assert.deepEqual(state.data.dots, [])
  assert.match(state.data.recoveryError, /读取状态文件失败/)

  for (const [path, body] of [['/message', { dotId: 'dot-default', text: '你好' }], ['/recent', undefined], ['/open', {}], ['/presence', {}]]) {
    const response = await api(host, path, body)
    assert.equal(response.status, 503, path)
    assert.equal(response.data.code, 'service_unavailable')
  }
  assert.equal(await readFile(join(dataDir, 'state.json'), 'utf8'), original)
  assert.equal(await stat(join(dataDir, 'sessions')).catch(() => null), null)
  await host.close()
  host = undefined
  assert.equal(await readFile(join(dataDir, 'state.json'), 'utf8'), original)
})

test('an existing unbound profile is not rebound; an explicit migration flag creates one session', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-cloud-unbound-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel()
  const stateFile = join(dataDir, 'state.json')
  const migration = {
    version: 3,
    dots: [{
      id: 'dot-old',
      name: '旧助手',
      emoji: '🔥',
      greet: false,
      chat: false,
      memory: { entries: [{ id: 'mem-1', kind: 'preference', text: '不吃辣', tags: [] }] },
      transcript: [{ role: 'assistant', text: '旧预览不应被当成模型历史' }],
      tasks: [],
      schedules: [],
    }],
  }
  await writeFile(stateFile, JSON.stringify(migration, null, 2))
  const before = await readFile(stateFile, 'utf8')

  host = await startStandalone(options(dataDir, model))
  const blocked = await api(host, '/state')
  assert.equal(blocked.status, 200)
  assert.equal(blocked.data.ready, false)
  assert.match(blocked.data.recoveryError, /会话绑定|迁移/)
  assert.equal(blocked.data.dots[0].id, 'dot-old')
  assert.equal(blocked.data.dots[0].sessionId, null)
  assert.equal(blocked.data.dots[0].name, '旧助手')
  for (const [path, body] of [['/open', { dotId: 'dot-old' }], ['/message', { dotId: 'dot-old', text: '你好' }], ['/presence', {}]]) {
    const response = await api(host, path, body)
    assert.equal(response.status, 503, path)
  }
  assert.equal(await readFile(stateFile, 'utf8'), before, '未迁移的档案不应被写回覆盖')
  assert.equal(await stat(join(dataDir, 'sessions')).catch(() => null), null)
  await host.close()
  host = undefined

  // The offline migration step explicitly allows a new session for this profile.
  await writeFile(stateFile, JSON.stringify({ ...migration, allowNewSession: true }, null, 2))
  host = await startStandalone(options(dataDir, model))
  const ready = await api(host, '/state')
  assert.equal(ready.data.ready, true, JSON.stringify(ready.data))
  assert.equal(ready.data.recoveryError, '')
  const dot = ready.data.dots[0]
  assert.equal(dot.id, 'dot-old')
  assert.equal(dot.name, '旧助手')
  assert.match(dot.sessionId, /^dshbot-/)
  const memory = await api(host, '/memory?dotId=dot-old')
  assert.ok(memory.data.memory.entries.some(entry => entry.text === '不吃辣'))
  const disk = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(disk.dots[0].conversation.sessionId, dot.sessionId)
  assert.equal(disk.allowNewSession, undefined)
  assert.ok(await stat(join(dataDir, 'sessions', `${dot.sessionId}.json`)).catch(() => null))
})

test('a bound session file that is missing blocks dispatch and is preserved; restoring it recovers', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-cloud-missing-session-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel()
  const stateFile = join(dataDir, 'state.json')
  const sessionId = 'dshbot-11111111-2222-4333-8444-555555555555'
  const original = JSON.stringify({
    version: 3,
    dots: [{
      id: 'dot-one',
      name: '持久 Dot',
      conversation: { dotId: 'dot-one', sessionId },
      memory: { entries: [{ id: 'mem-1', kind: 'fact', text: '旧记忆', tags: [] }] },
    }],
  }, null, 2)
  await writeFile(stateFile, original)

  host = await startStandalone(options(dataDir, model))
  const blocked = await api(host, '/state')
  assert.equal(blocked.status, 200)
  assert.equal(blocked.data.ready, false)
  assert.match(blocked.data.recoveryError, /恢复 Dot 会话失败|找不到会话历史/)
  assert.equal(blocked.data.dots[0].sessionId, sessionId)
  for (const [path, body] of [['/message', { dotId: 'dot-one', text: '你好' }], ['/open', { dotId: 'dot-one' }], ['/presence', {}]]) {
    const response = await api(host, path, body)
    assert.equal(response.status, 503, path)
  }
  assert.equal(await readFile(stateFile, 'utf8'), original)
  assert.equal(await stat(join(dataDir, 'sessions')).catch(() => null), null)
  assert.equal(model.requests.length, 0)
  await host.close()
  host = undefined
  assert.equal(await readFile(stateFile, 'utf8'), original)

  // Restoring the session file lets the same binding resume without /open.
  await import('node:fs/promises').then(({ mkdir }) => mkdir(join(dataDir, 'sessions'), { recursive: true }))
  await writeFile(join(dataDir, 'sessions', `${sessionId}.json`), JSON.stringify({ id: sessionId }))
  host = await startStandalone(options(dataDir, model))
  const recovered = await api(host, '/state')
  assert.equal(recovered.data.ready, true, JSON.stringify(recovered.data))
  assert.equal(recovered.data.recoveryError, '')
  assert.equal(recovered.data.dots[0].sessionId, sessionId)
  assert.equal(recovered.data.dots[0].attached, true)
  const opened = await api(host, '/open', { dotId: 'dot-one' })
  assert.equal(opened.status, 200)
  assert.equal(opened.data.sessionId, sessionId)
  const memory = await api(host, '/memory?dotId=dot-one')
  assert.ok(memory.data.memory.entries.some(entry => entry.text === '旧记忆'))
  assert.equal(await readFile(stateFile, 'utf8'), original)
})

test('schedule-import keeps DSH-linked items pending and imports plain task lists once', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-cloud-import-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel()
  const importFile = join(dataDir, 'schedule-import.json')

  // First boot creates the binding and an empty schedule list.
  host = await startStandalone(options(dataDir, model))
  assert.equal((await api(host, '/state')).data.ready, true)
  await host.close()
  host = undefined

  const linked = JSON.stringify({
    version: 1,
    tasks: [{ title: '旧任务', prompt: '汇总旧任务', time: '10:00', weekdays: [], enabled: true, dshScheduleId: 'sched-1' }],
  })
  await writeFile(importFile, linked)
  host = await startStandalone(options(dataDir, model))
  const pending = await api(host, '/state')
  assert.equal(pending.status, 200)
  assert.match(pending.data.migrationNotice, /dshScheduleId/)
  assert.match(pending.data.migrationNotice, /已保留/)
  assert.deepEqual(pending.data.dots[0].schedules, [])
  assert.equal(await readFile(importFile, 'utf8'), linked)
  await sleep(80)
  assert.equal(model.requests.length, 0, '等待迁移的导入项不应被派发')
  await host.close()
  host = undefined

  await writeFile(importFile, JSON.stringify({
    version: 1,
    tasks: [{ id: 'plain-1', title: '日报', prompt: '汇总今日工作', time: '09:00', weekdays: [], enabled: false }],
  }))
  host = await startStandalone(options(dataDir, model))
  const imported = await api(host, '/state')
  assert.equal(imported.data.migrationNotice, undefined)
  assert.deepEqual(imported.data.dots[0].schedules.map(task => task.id), ['plain-1'])
  assert.equal(await stat(importFile).catch(() => null), null)
  const disk = JSON.parse(await readFile(join(dataDir, 'state.json'), 'utf8'))
  assert.equal(disk.dots[0].schedules[0].id, 'plain-1')
})

test('restart without /open resumes the bound session and remembers the conversation', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-cloud-restart-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel()
  host = await startStandalone(options(dataDir, model))
  const dotId = (await api(host, '/state')).data.dots[0].id
  const sent = await api(host, '/message', { dotId, text: '【工具】请记录待办' })
  assert.equal(sent.status, 200)
  const deadline = Date.now() + 8_000
  let task
  while (Date.now() < deadline) {
    const tasks = await api(host, '/tasks?dotId=' + encodeURIComponent(dotId))
    task = (tasks.data.tasks ?? []).find(item => item.title.includes('【工具】'))
    if (task && task.status !== 'running') break
    await sleep(30)
  }
  assert.ok(task, '没有找到工具任务')
  assert.equal(task.status, 'completed', JSON.stringify(task))
  assert.ok(task.plan.some(step => step.content === '整理结果'))
  const sessionId = (await api(host, '/state')).data.dots[0].sessionId
  await host.close()
  host = undefined

  host = await startStandalone(options(dataDir, model))
  const restarted = await api(host, '/state')
  assert.equal(restarted.data.ready, true, JSON.stringify(restarted.data))
  assert.equal(restarted.data.dots[0].sessionId, sessionId)
  assert.equal(restarted.data.dots[0].attached, true)
  const conversation = await api(host, '/conversation?dotId=' + encodeURIComponent(dotId))
  assert.ok(conversation.data.messages.some(message => String(message.text).includes('【工具】')))
  const tasks = await api(host, '/tasks?dotId=' + encodeURIComponent(dotId))
  assert.ok((tasks.data.tasks ?? []).some(item => item.title.includes('【工具】') && item.status === 'completed'))
})
