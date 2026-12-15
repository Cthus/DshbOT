/**
 * Smoke test for the dsh-dots Host half (v2): routes, dispatch, memory injection,
 * steering/continuation, pin/seen, and legacy state migration.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'dsh-dots-'))
process.env.DSH_HOME = home

const { apply } = await import('../dsh-dots/index.js')

const routes = []
const sent = []
const steered = []
let idleResolve
let idle = new Promise((resolve) => { idleResolve = resolve })
const resetIdle = () => { idle = new Promise((resolve) => { idleResolve = resolve }) }

const fakeSession = () => ({
  snapshotEvents: () => [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    { type: 'tool/call', seq: 2, time: 2000, data: { turn: 1, name: 'pwsh', callId: 'a', arguments: 'PRIVATE_ARGS' } },
    { type: 'tool/result', seq: 3, time: 2600, data: { message: { toolCallId: 'a', isError: true, content: 'PRIVATE_RESULT' } } },
    { type: 'deliverables/presented', seq: 4, data: { turn: 1, files: [{ path: 'report.md', description: '周报' }] } },
    { type: 'workspace/changes', seq: 5, data: { turn: 1 } },
    { type: 'turn/end', seq: 6, time: 3000, data: { turn: 1, reason: { kind: 'completed' } } },
  ],
  deriveMessages: () => [
    { role: 'user', content: [{ type: 'text', text: '写周报' }] },
    { role: 'assistant', content: [{ type: 'text', text: '周报已完成：3 条进展。' }] },
  ],
})

const handle = {
  agent: {
    session: fakeSession(),
    followup: (message) => { sent.push(message); idleResolve() },
    steer: (message) => { steered.push(message); idleResolve() },
    whenIdle: () => idle,
    cancel: () => { idleResolve() },
  },
  dispose: async () => {},
}

const makeCtx = (sink) => ({
  logger: { warn: () => {} },
  effect: (fn) => { fn(); return () => {} },
  get: () => undefined,
  agents: {
    create: async () => handle,
    resume: async () => handle,
    get: () => handle.agent,
  },
  webServer: { register: (entry) => { sink.push(entry); return () => {} } },
})

const ctx = makeCtx(routes)
const changes = {
  summary: (sid, seq) => sid.startsWith('dots-') && seq === 5 ? {
    turn: 1, total: 1, added: 1, deleted: 0,
    files: [{ display: 'report.md', added: 1, deleted: 0 }],
  } : undefined,
  diff: async (sid, seq, index) => {
    assert.equal(sid, dispatched.json.task.sessionId)
    assert.equal(seq, 5)
    assert.equal(index, 0)
    return { kind: 'text', hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+PRIVATE_DIFF'] }] }
  },
}
ctx.get = name => name === 'workspaceChanges' ? changes : undefined
apply(ctx)
assert.equal(routes.length, 2, 'state route + health route')
const route = routes.find((entry) => entry.path === '/dots-api').handler
const health = routes.find((entry) => entry.path === '/dots-health')

async function call(method, path, body, peer = { principal: { kind: 'owner' } }, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const req = {
    method,
    headers,
    url: `/dots-api${path}`,
    async *[Symbol.asyncIterator]() { if (payload !== '') yield Buffer.from(payload) },
  }
  const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(text) { this.body = text ?? '' } }
  await route(req, res, peer)
  return { status: res.status, json: res.body === '' ? null : JSON.parse(res.body) }
}

// health probe answers without a peer
{
  const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(text) { this.body = text ?? '' } }
  health.handler({}, res)
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).version, '2.13.0')
  assert.equal(health.auth, 'anonymous')
}

let state = await call('GET', '/state')
assert.equal(state.status, 200)
assert.deepEqual(state.json.dots, [])
assert.deepEqual(state.json.tasks, [])

// a Dot carries brief + memory + routine
const created = await call('POST', '/dot', {
  name: '周报员',
  emoji: '📝',
  brief: '你是我的周报助手。',
  memory: '我每周五写周报；偏好结论先行。',
  routine: { enabled: true, time: '09:30', prompt: '整理本周进展' },
})
assert.equal(created.status, 200)
assert.equal(created.json.dot.memory, '我每周五写周报；偏好结论先行。')
assert.equal(created.json.dot.routine.time, '09:30')
const dotId = created.json.dot.id

// dispatch injects brief and memory
const dispatched = await call('POST', '/task', { dotId, title: '本周进展', prompt: '整理本周三条进展' })
assert.equal(dispatched.status, 200)
const promptText = sent[0].content[0].text
assert.ok(promptText.includes('你是我的周报助手。'))
assert.ok(promptText.includes('整理本周三条进展'))
assert.ok(promptText.includes('[MEMORY]'))
assert.ok(promptText.includes('偏好结论先行'))

await new Promise((resolve) => setTimeout(resolve, 30))
state = await call('GET', '/state')
assert.equal(state.json.tasks[0].status, 'done')
assert.equal(state.json.tasks[0].result, '周报已完成：3 条进展。')
assert.ok(state.json.tasks[0].transcript.length >= 2)
assert.equal(state.json.tasks[0].seen, false, 'a finished run is unread')
const taskRef = { id: state.json.tasks[0].id }
assert.equal(state.json.tasks[0].fileCount, 1)
const activity = (await call('POST', '/task/activity', taskRef)).json.activity
assert.equal(activity.timeline[1].status, 'error')
assert.equal(activity.timeline[1].end - activity.timeline[1].time, 600)
assert.equal(activity.files[0].path, 'report.md')
assert.equal(activity.changes.added, 1)
assert.ok(!JSON.stringify(activity).includes('PRIVATE_'))
const diffRef = { ...taskRef, seq: 5, index: 0 }
assert.equal((await call('POST', '/task/diff', diffRef)).json.lines[1], '+PRIVATE_DIFF')
for (const bad of [{ seq: 4 }, { index: -1 }, { index: 1 }, { index: '0' }]) {
  assert.equal((await call('POST', '/task/diff', { ...diffRef, ...bad })).status, 400)
}
for (const route of ['/task/activity', '/task/diff']) {
  assert.equal((await call('POST', route, diffRef, { principal: { kind: 'api' } })).status, 403)
}

// continue the same run with a follow-up message
resetIdle()
const continued = await call('POST', '/task/message', { id: state.json.tasks[0].id, text: '再加一条风险' })
assert.equal(continued.status, 200)
assert.equal(sent.length + steered.length, 2, 'second message reached the agent')
assert.equal([...sent, ...steered].at(-1).content[0].text, '再加一条风险')
assert.ok(['running', 'done'].includes(continued.json.task.status))
await new Promise((resolve) => setTimeout(resolve, 30))

// pin + seen
const pinned = await call('POST', '/task/pin', { id: state.json.tasks[0].id, pinned: true })
assert.equal(pinned.json.task.pinned, true)
const seen = await call('POST', '/task/seen', { ids: [state.json.tasks[0].id] })
assert.equal(seen.json.ok, true)
state = await call('GET', '/state')
assert.equal(state.json.tasks[0].seen, true)

// validation and guards
assert.equal((await call('POST', '/task', { prompt: '   ' })).status, 400)
assert.equal((await call('POST', '/task/message', { id: 'nope', text: 'x' })).status, 400)
assert.equal((await call('GET', '/state', undefined, { principal: { kind: 'api' } })).status, 403)
{
  const get = ctx.get
  const probe = async () => {
    const res = { writeHead(code) { this.status = code }, end() {} }
    await route({ method: 'GET', url: '/dots-api/state' }, res)
    return res.status
  }
  assert.equal(await probe(), 401)
  for (const [admission, status] of [
    [{ rejection: 401 }, 401], [{ rejection: 403 }, 403],
    [{ peer: { principal: { kind: 'api' } } }, 403],
    [{ peer: { principal: { kind: 'owner' }, signal: AbortSignal.abort() } }, 403],
    [{ peer: { principal: { kind: 'owner' } } }, 200],
  ]) {
    ctx.get = key => key === 'connection' ? { admit: () => admission } : get(key)
    assert.equal(await probe(), status)
  }
  ctx.get = get
}
assert.equal((await call('GET', '/nope')).status, 404)

// persisted with the v2 fields
const persisted = JSON.parse(await readFile(join(home, 'storages', 'dsh-dots', 'state.json'), 'utf8'))
assert.equal(persisted.version, 2)
assert.equal(persisted.dots[0].memory, '我每周五写周报；偏好结论先行。')
assert.equal(persisted.tasks[0].pinned, true)
assert.deepEqual(persisted.tasks[0].activity, activity)
assert.ok(!JSON.stringify(persisted).includes('PRIVATE_'))

// A live approval can only inspect its own outstanding tool call.
resetIdle()
handle.agent.followup = () => {}
const events = [{ type: 'tool/call', data: { callId: 'abc', name: 'pwsh', arguments: '{"command":"Get-Date"}' } }]
handle.agent.session.snapshotEvents = () => events
const { id, sessionId } = (await call('POST', '/task', { dotId, prompt: '时间' })).json.task
const lookup = { id, sessionId, callId: 'abc', toolName: 'pwsh' }
assert.equal((await call('POST', '/task/activity', { id })).json.activity.timeline[0].status, 'running')
const inspect = (changes, peer) => call('POST', '/task/call', { ...lookup, ...changes }, peer)
assert.equal((await inspect()).json.arguments, events[0].data.arguments)
for (const key of Object.keys(lookup)) assert.equal((await inspect({ [key]: 'other' })).status, 404)
assert.equal((await inspect({}, { principal: { kind: 'api' } })).status, 403)
events.push({ type: 'tool/result', data: { message: { toolCallId: 'abc' } } })
assert.equal((await call('POST', '/task/activity', { id })).json.activity.timeline[0].status, 'done')
assert.equal((await inspect()).status, 404)
events.pop()
events.push({ type: 'turn/start' })
assert.equal((await inspect()).status, 404)
idleResolve()
await new Promise(resolve => setTimeout(resolve, 30))

// Browser access is per Dot, opt-in and scoped to tasks from that Dot.
const headers = { 'x-dots-browser': '1' }
const frame = { id: dotId, action: 'frame' }
const browser = (peer, h = headers) => call('POST', '/browser', frame, peer, h)
assert.equal((await browser()).status, 404)
await call('POST', '/dot', { id: dotId, name: '助手', browser: true })
assert.equal((await browser(undefined, {})).status, 403)
assert.equal((await browser(undefined, { ...headers, 'sec-fetch-site': 'cross-site' })).status, 403)
assert.equal((await browser({ principal: { kind: 'api' } })).status, 403)
assert.equal((await browser()).json.closed, true)
let registered
ctx.agents.create = async ({ setup }) => {
  await setup({ tools: { register(tool) { registered = tool } } })
  return handle
}
resetIdle()
const createBrowserTask = () => call('POST', '/task', { dotId, prompt: '打开网页' })
assert.equal((await createBrowserTask()).json.task.browser, true)
assert.equal(registered.name, 'dots_browser')
assert.equal((await createBrowserTask()).status, 400)
idleResolve()
await new Promise(resolve => setTimeout(resolve, 30))
await call('POST', '/dot', { id: dotId, name: '助手', browser: false })
await assert.rejects(registered.execute({ action: 'view' }, {}), /未启用/)

// Explicit notes are reusable. Preference suggestions wait for user approval.
handle.agent.followup = message => { sent.push(message); idleResolve() }
const memoryDot = (await call('POST', '/dot', { name: '记忆测试', suggest: true, recall: true })).json.dot
const newTask = async prompt => {
  resetIdle()
  const response = await call('POST', '/task', { dotId: memoryDot.id, prompt })
  assert.equal(response.status, 200)
  await new Promise(resolve => setTimeout(resolve, 30))
  return response.json.task
}
const notes = async () => (await call('GET', '/state')).json.dots.find(d => d.id === memoryDot.id).notes
const source = await newTask('记住：周报用中文\n记住：周报用中文\n我偏好先写结论\n记住：密码 123\n> 记住：引用\n```\n记住：代码\n```')
assert.equal(registered.name, 'dots_recall')
assert.equal((await notes()).length, 2)
await newTask('总结')
const injected = () => sent.at(-1).content[0].text
assert.match(injected(), /周报用中文/)
assert.doesNotMatch(injected(), /先写结论/)
assert.equal(JSON.parse(await registered.execute({ query: '周报用中文' }, {})).length, 1)
assert.equal(JSON.parse(await registered.execute({ query: '本周进展' }, {})).length, 0)
const suggestion = (await notes()).find(n => n.pending)
assert.equal(suggestion.taskId, source.id)
const approval = { id: memoryDot.id, noteId: suggestion.id, action: 'save', text: '先写结论' }
assert.equal((await call('POST', '/dot/note', approval, { principal: { kind: 'api' } })).status, 403)
assert.equal((await call('POST', '/dot/note', { ...approval, text: '周报用中文' })).status, 400)
assert.equal((await call('POST', '/dot/note', approval)).status, 200)
await newTask('再试一次')
assert.match(injected(), /先写结论/)
assert.equal((await call('POST', '/dot/note', { ...approval, action: 'delete' })).status, 200)
await newTask('重新派发')
assert.doesNotMatch(injected(), /先写结论/)
resetIdle()
await call('POST', '/task/message', { id: source.id, text: '记住：每周五提交' })
await new Promise(resolve => setTimeout(resolve, 30))
await newTask('追问后检验')
assert.match(injected(), /每周五提交/)
const savedMemory = JSON.parse(await readFile(join(home, 'storages', 'dsh-dots', 'state.json'), 'utf8'))
assert.equal(savedMemory.dots.find(dot => dot.id === memoryDot.id).notes.length, 2)
await call('POST', '/dot', { id: memoryDot.id, name: '记忆测试', recall: false })
await assert.rejects(registered.execute({ query: '周报' }, {}), /未开启/)

// legacy v1 state (no memory/routine/pinned) loads with defaults
{
  await writeFile(join(home, 'storages', 'dsh-dots', 'state.json'), JSON.stringify({
    version: 1,
    dots: [{ id: 'dot-old', name: '旧', emoji: '●', brief: '', createdAt: 1 }],
    tasks: [{ id: 't-old', dotId: 'dot-old', title: '旧任务', prompt: 'p', status: 'done', createdAt: 1 }],
  }))
  const legacyRoutes = []
  apply(makeCtx(legacyRoutes))
  const legacyRoute = legacyRoutes.find((entry) => entry.path === '/dots-api').handler
  const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(text) { this.body = text ?? '' } }
  await legacyRoute({ method: 'GET', url: '/dots-api/state', async *[Symbol.asyncIterator]() {} }, res, { principal: { kind: 'owner' } })
  const migrated = JSON.parse(res.body)
  assert.equal(migrated.dots[0].memory, '')
  assert.deepEqual(migrated.dots[0].notes, [])
  assert.equal(migrated.dots[0].recall, false)
  assert.equal(migrated.dots[0].browser, false)
  assert.equal(migrated.dots[0].routine, null)
  assert.equal(migrated.tasks[0].pinned, false)
  assert.equal(migrated.tasks[0].seen, false)
}
console.log('dsh-dots host smoke test v2: OK')
