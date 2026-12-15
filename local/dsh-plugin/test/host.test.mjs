import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const ROUTE = '/dshbot-api'

function makeAgent() {
  const messages = []
  let settle = null
  const idle = new Promise((resolve) => { settle = resolve })
  return {
    messages,
    session: {
      deriveMessages: () => messages.map((message) => ({ ...message })),
    },
    followup(message) {
      messages.push({ role: 'user', content: message.content })
    },
    whenIdle: () => idle,
    reply(text) {
      messages.push({ role: 'assistant', content: [{ type: 'text', text }] })
      settle()
    },
  }
}

function makeContext() {
  const handlers = new Map()
  const listeners = []
  const agents = []
  const tools = []
  const ctx = {
    logger: { warn() {}, info() {} },
    tools: {
      register(definition, options) {
        tools.push({ definition, options })
        return () => {}
      },
    },
    get: () => undefined,
    effect(factory) {
      factory()
    },
    on(name, handler) {
      listeners.push({ name, handler })
    },
    agents: {
      async create({ sessionId, setup }) {
        const agent = makeAgent()
        agent.session.id = sessionId
        agents.push({ sessionId, agent })
        if (setup) await setup({ tools: { register() {} } })
        return { agent }
      },
      get(sessionId) {
        return agents.find((entry) => entry.sessionId === sessionId)?.agent
      },
      async resume() {
        throw new Error('没有可恢复的会话')
      },
    },
    webServer: {
      register(options) {
        handlers.set(options.path, options.handler)
      },
    },
  }
  const emit = (name, ...args) => {
    for (const listener of listeners) if (listener.name === name) listener.handler(...args)
  }
  return { ctx, handlers, agents, tools, emit }
}

async function call(handler, { method = 'GET', path, body }, peer = { principal: { kind: 'owner' } }) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = {
    method,
    url: `${ROUTE}${path}`,
    headers: {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
  let status = 0
  let payload = ''
  const res = {
    writeHead(value) { status = value },
    end(chunk) { if (chunk) payload = String(chunk) },
  }
  await handler(req, res, peer === 'legacy' ? undefined : peer)
  return { status, body: payload === '' ? null : JSON.parse(payload) }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 30))

test('online greeting, idle conversation, quiet hours and limits', async () => {
  const { checkPresence } = await import('../src/host/index.js')
  const dot = {}
  const at = (h, m = 0) => new Date(2026, 11, 13, h, m).getTime()
  const ping = (h, m, busy = false) => checkPresence(dot, at(h, m), busy)
  assert.equal(ping(8, 0).kind, 'greet')
  assert.equal(ping(8, 0), null)
  for (let i = 1; i < 60; i++) assert.equal(ping(8, i), null)
  assert.equal(ping(9, 0, true), null)
  for (let i = 1; i < 45; i++) assert.equal(ping(9, i), null)
  const first = ping(9, 45)
  assert.equal(first.kind, 'chat')
  for (let i = 46; i < 225; i++) assert.equal(ping(9, i), null)
  assert.equal(ping(12, 45).kind, 'chat')
  for (let i = 46; i < 300; i++) assert.equal(ping(12, i), null)
  assert.equal(ping(18, 0).kind, 'greet')
  assert.equal(checkPresence({ greet: false, chat: false }, at(12), false), null)
})

test('greeting and idle chat ask the model instead of using canned lines', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dshbot-presence-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })

  const { apply } = await import('../src/host/index.js')
  const { ctx, handlers, agents, emit } = makeContext()
  apply(ctx)
  const route = handlers.get(ROUTE)

  const trigger = await call(route, { method: 'POST', path: '/presence', body: {} })
  assert.equal(trigger.status, 200)
  assert.equal(trigger.body.pending, true)
  const agent = agents[0].agent
  assert.equal(agent.messages.length, 1)
  assert.match(agent.messages[0].content[0].text, /像熟人发微信/)

  agent.reply('晚上好，今天有什么想聊的吗？')
  await tick()

  const shown = await call(route, { method: 'POST', path: '/presence', body: {} })
  assert.equal(shown.body.pending, false)
  assert.equal(shown.body.notice.text, '晚上好，今天有什么想聊的吗？')

  const dotId = (await call(route, { path: '/state' })).body.dots[0].id
  await call(route, { method: 'POST', path: '/message', body: { dotId, text: '还行' } })
  agent.reply('那就好。')
  emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await tick()

  const dismissed = await call(route, { method: 'POST', path: '/presence', body: {} })
  assert.equal(dismissed.body.notice, null)
  assert.equal(dismissed.body.pending, false)
})

test('upgrade keeps the existing conversation and archives other profiles once', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dshbot-upgrade-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const dir = join(home, 'storages', 'dshbot')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'state.json')
  const other = { id: 'other', name: 'Other', routine: { enabled: true, time: '09:00', prompt: 'hello' } }
  await writeFile(file, JSON.stringify({ dots: [other, { id: 'main', sessionId: 'old-session' }] }))
  const { apply } = await import('../src/host/index.js')
  for (let i = 0; i < 2; i++) {
    const { ctx, handlers } = makeContext()
    apply(ctx)
    const route = handlers.get(ROUTE)
    const state = await call(route, { path: '/state' })
    assert.deepEqual(state.body.dots.map(dot => dot.sessionId), ['old-session'])
    const saved = await call(route, { method: 'POST', path: '/dot/save', body: { id: 'main', name: 'Dot' } })
    assert.equal(saved.status, 200)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).archivedDots, [other])
  }
})

test('opening and resuming Dot keeps one session independent of workspaces', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dshbot-open-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const { apply } = await import('../src/host/index.js')
  const { ctx, handlers, agents } = makeContext()
  const workspaceCalls = []
  const contexts = new Map()
  ctx.get = key => key === 'workspaceRegistry' ? {
    async create(path) {
      workspaceCalls.push(path)
      return { async attachSession(id) { workspaceCalls.push(id) } }
    },
  } : key === 'systemPrompt' ? {
    context(entry) { contexts.set(entry.name, entry) },
  } : undefined
  apply(ctx)
  const route = handlers.get(ROUTE)
  const saved = await call(route, { method: 'POST', path: '/dot/save', body: { id: (await call(route, { path: '/state' })).body.dots[0].id, name: '日常' } })
  const open = () => call(route, { method: 'POST', path: '/open', body: { dotId: saved.body.dot.id } })
  const [first, second] = await Promise.all([open(), open()])
  assert.equal(first.status, 200)
  assert.equal(first.body.sessionId, second.body.sessionId)
  assert.equal(agents.length, 1)
  const render = contexts.get('dshbot-brief').text
  assert.equal(render({ agent: { session: { id: 'another-session' } } }), '')
  assert.match(render(agents[0]), /你叫日常.*长期相处/)
  await call(route, { method: 'POST', path: '/dot/save',
    body: { id: saved.body.dot.id, name: '日常', brief: '用粤语聊天' } })
  assert.doesNotMatch(render(agents[0]), /用粤语聊天/)
  assert.equal((await open()).body.sessionId, first.body.sessionId)
  agents.length = 0
  assert.equal((await open()).status, 500)
  assert.equal(agents.length, 0)
  assert.equal((await call(route, { path: '/state' })).body.dots[0].sessionId, first.body.sessionId)
  ctx.agents.resume = async () => ({ agent: makeAgent() })
  assert.equal((await open()).body.sessionId, first.body.sessionId)
  assert.deepEqual(workspaceCalls, [])
})

test('an archived Dot conversation is restored before the next message', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dshbot-archive-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })

  const { apply } = await import('../src/host/index.js')
  const { ctx, handlers, agents, emit } = makeContext()
  const archived = new Set()
  const restored = []
  ctx.get = key => key === 'workspaceRegistry' ? {
    get archivedSessionIds() { return [...archived] },
    async unarchiveSession(id) {
      restored.push(id)
      archived.delete(id)
    },
  } : undefined
  apply(ctx)
  const route = handlers.get(ROUTE)
  const dotId = (await call(route, { path: '/state' })).body.dots[0].id
  await call(route, { method: 'POST', path: '/open', body: { dotId } })
  const sessionId = agents[0].sessionId

  archived.add(sessionId)
  const sent = await call(route, { method: 'POST', path: '/message', body: { dotId, text: '还在吗' } })
  assert.equal(sent.status, 200)
  assert.deepEqual(restored, [sessionId])
  assert.equal(archived.has(sessionId), false)
  assert.match(agents[0].agent.messages.at(-1).content[0].text, /还在吗/)

  // A turn DSH rejected as blocked asks the user to resend and restores the session.
  archived.add(sessionId)
  emit('session/event', agents[0].agent.session, { type: 'turn/end', data: { reason: { kind: 'blocked' } } })
  await tick()
  assert.equal(archived.has(sessionId), false)
  assert.match((await readFile(join(home, 'storages', 'dshbot', 'state.json'), 'utf8')), /归档/)
})

test('a dot is one conversation: send, capture the reply, keep it on disk', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dshbot-host-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })

  const { apply } = await import('../src/host/index.js')
  const { ctx, handlers, agents } = makeContext()
  apply(ctx)
  const route = handlers.get(ROUTE)
  assert.ok(route, '插件应该注册 /dshbot-api')
  assert.equal((await call(route, { path: '/state' }, 'legacy')).status, 401)
  assert.equal((await call(route, { path: '/activity' }, { principal: { kind: 'guest' } })).status, 403)
  ctx.get = key => key === 'connection' ? { admit: () => ({ peer: { principal: { kind: 'owner' } } }) } : undefined
  assert.equal((await call(route, { path: '/state' }, 'legacy')).status, 200)

  const saved = await call(route, {
    method: 'POST',
    path: '/dot/save',
    body: { id: (await call(route, { path: '/state' })).body.dots[0].id, name: '测试 dot', emoji: '🧪' },
  })
  assert.equal(saved.status, 200)
  const dotId = saved.body.dot.id

  const empty = await call(route, { path: '/conversation?dotId=' + dotId })
  assert.deepEqual(empty.body.messages, [])

  const sent = await call(route, {
    method: 'POST',
    path: '/message',
    body: { dotId, text: '帮我看下今天的日程' },
  })
  assert.equal(sent.status, 200)

  const running = await call(route, { path: '/conversation?dotId=' + dotId })
  assert.equal(running.body.dot.running, true)
  assert.equal(running.body.messages.at(-1).text, '帮我看下今天的日程')

  const agent = agents[0].agent
  const events = [
    { type: 'turn/start', data: { turn: 1 }, time: 1 },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '请求' }] } },
    { type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'hidden' }] } },
    { type: 'tool/call', data: { name: 'search' } },
  ]
  agent.session.snapshotEvents = () => events
  agent.session.seq = events.length
  agent.status = 'running'
  const partial = await call(route, { path: '/recent' })
  assert.equal(partial.body.running, true)
  assert.equal(partial.body.rows[0].tool, 'search')
  assert.deepEqual(partial.body.rows[0].messages, [{ role: 'user', text: '请求' }])
  assert.equal((await call(route, { path: '/recent?seq=4' })).body.rows, undefined)
  events.push({ type: 'assistant/message', data: { message: { content: [
    { type: 'reasoning', text: 'hidden' }, { type: 'text', text: '回复' },
  ] } } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  agent.session.seq = events.length
  agent.status = 'idle'
  const finished = await call(route, { path: '/recent?seq=4' })
  assert.deepEqual(finished.body.rows[0].messages.map(m => m.text), ['请求', '回复'])
  const prompt = agent.messages[0].content[0].text
  assert.match(prompt, /熟悉的搭档/)
  assert.match(prompt, /闲聊时一句能说清就停/)
  assert.match(prompt, /帮我看下今天的日程/)

  agent.reply('今天上午开会，下午整理周报。')
  await tick()

  const settled = await call(route, { path: '/conversation?dotId=' + dotId })
  assert.equal(settled.body.dot.running, false)
  assert.deepEqual(settled.body.messages.map((entry) => entry.role), ['user', 'assistant'])
  assert.equal(settled.body.messages[0].text, '帮我看下今天的日程')
  assert.equal(settled.body.messages[1].text, '今天上午开会，下午整理周报。')
  assert.equal(settled.body.cached, false)
  assert.deepEqual(settled.body.rows[0].messages.map((entry) => entry.text), ['请求', '回复'])
  const defaulted = await call(route, { path: '/conversation' })
  assert.equal(defaulted.status, 200)
  assert.equal(defaulted.body.dot.id, dotId)

  const disk = JSON.parse(await readFile(join(home, 'storages', 'dshbot', 'state.json'), 'utf8'))
  assert.equal(disk.dots[0].cache.sessionId, agent.session.id)
  assert.deepEqual(disk.dots[0].cache.rows[0].messages.map((entry) => entry.role), ['user', 'assistant'])

  // The cache still renders the last Turn while the Session is recovering.
  ctx.agents.get = () => undefined
  const offline = await call(route, { path: '/recent' })
  assert.equal(offline.status, 200)
  assert.equal(offline.body.cached, true)
  assert.equal(offline.body.seq, null)
  assert.deepEqual(offline.body.rows[0].messages.map((entry) => entry.text), ['请求', '回复'])
  const offlineConversation = await call(route, { path: '/conversation' })
  assert.equal(offlineConversation.body.cached, true)
  assert.equal(offlineConversation.body.rows[0].id, 1)

  // A restart keeps the cache, but only for the Session it belongs to.
  const restart = makeContext()
  apply(restart.ctx)
  const restoredRoute = restart.handlers.get(ROUTE)
  const restoredRecent = await call(restoredRoute, { path: '/recent' })
  assert.equal(restoredRecent.status, 200)
  assert.equal(restoredRecent.body.cached, true)
  assert.deepEqual(restoredRecent.body.rows[0].messages.map((entry) => entry.text), ['请求', '回复'])
  const restoredConversation = await call(restoredRoute, { path: '/conversation' })
  assert.equal(restoredConversation.body.dot.sessionId, agent.session.id)
  assert.equal(restoredConversation.body.rows.length, 1)

  const removed = await call(route, { method: 'POST', path: '/dot/delete', body: { id: dotId } })
  assert.equal(removed.status, 403)
  for (const id of [undefined, 'another']) {
    const added = await call(route, { method: 'POST', path: '/dot/save', body: { id, name: 'extra' } })
    assert.equal(added.status, 403)
  }
  const state = await call(route, { path: '/state' })
  assert.deepEqual(state.body.dots.map(dot => dot.id), [dotId])
  assert.equal(state.body.dots[0].messageCount, 2)
})

test('saving settings keeps the existing conversation', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dshbot-host-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })

  const { apply } = await import('../src/host/index.js')
  const { ctx, handlers, agents } = makeContext()
  apply(ctx)
  const route = handlers.get(ROUTE)

  const first = await call(route, { method: 'POST', path: '/dot/save', body: { id: (await call(route, { path: '/state' })).body.dots[0].id, name: '日常', emoji: '🌤' } })
  const dotId = first.body.dot.id
  await call(route, { method: 'POST', path: '/message', body: { dotId, text: '早' } })
  agents[0].agent.reply('早，今天有 3 个会。')
  await tick()

  const renamed = await call(route, {
    method: 'POST',
    path: '/dot/save',
    body: {
      id: dotId,
      name: '日常助理',
      emoji: '🌤',
      routine: { enabled: true, time: '09:00', prompt: '整理今天的日程' },
    },
  })
  assert.equal(renamed.body.dot.name, '日常助理')
  assert.equal(renamed.body.dot.routine.time, '09:00')

  const after = await call(route, { path: '/conversation?dotId=' + dotId })
  assert.equal(after.body.messages.length, 2)

  const invalid = await call(route, {
    method: 'POST',
    path: '/dot/save',
    body: { id: dotId, name: '日常助理', routine: { enabled: true, time: '25:99', prompt: 'x' } },
  })
  assert.equal(invalid.status, 400)
})

test('the Dot has an independent mailbox that feeds and replies in the conversation', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dshbot-mail-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })

  const { apply } = await import('../src/host/index.js')
  const { ctx, handlers, agents, tools, emit } = makeContext()
  apply(ctx)
  const route = handlers.get(ROUTE)
  const dotId = (await call(route, { path: '/state' })).body.dots[0].id

  const saved = await call(route, {
    method: 'POST',
    path: '/dot/save',
    body: {
      id: dotId,
      name: '调研助手',
      mailbox: { enabled: true, mode: 'local', localpart: 'assistant', name: '调研助手', autoReply: true },
    },
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.dot.mailbox.address, 'assistant@dshbot.local')
  assert.equal(saved.body.dot.mailbox.imap.password, undefined)
  await call(route, { method: 'POST', path: '/open', body: { dotId } })
  assert.equal(tools.length, 4)
  assert.equal(tools[0].definition.name, 'send_email')
  assert.equal(tools[1].definition.name, 'dshbot_browser')
  assert.equal(tools[2].definition.name, 'dshbot_ask')
  assert.equal(tools[3].definition.name, 'local_sessions')
  assert.equal(tools[1].options.when({ agent: agents[0].agent }), false)
  assert.equal(tools[2].options.when({ agent: agents[0].agent }), true)
  assert.equal(tools[3].options.when({ agent: agents[0].agent }), true)
  assert.equal(tools[0].options.when({ agent: agents[0].agent }), true)
  assert.equal(tools[0].options.when({ agent: { session: { id: 'another-session' } } }), false)

  const received = await call(route, {
    method: 'POST',
    path: '/mailbox/receive',
    body: { dotId, from: 'friend@example.com', fromName: '朋友', subject: '合作方案', text: '下周能通个电话吗？' },
  })
  assert.equal(received.status, 200)
  assert.equal(received.body.mailbox.unread, 1)
  assert.equal(received.body.mailbox.recent[0].subject, '合作方案')
  assert.equal((await call(route, { path: '/mailbox?dotId=' + dotId })).body.mailbox.unread, 0)
  assert.match(agents[0].agent.messages[0].content[0].text, /收到邮件/)
  assert.match(agents[0].agent.messages[0].content[0].text, /下周能通个电话吗？/)

  agents[0].agent.reply('可以，周三下午。')
  emit('session/event', agents[0].agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await tick()
  const conversation = await call(route, { path: '/conversation?dotId=' + dotId })
  assert.match(conversation.body.messages[0].text, /收到邮件/)

  const sent = await call(route, {
    method: 'POST',
    path: '/mailbox/send',
    body: { dotId, to: 'friend@example.com', subject: 'Re: 合作方案', text: '可以，周三下午。' },
  })
  assert.equal(sent.status, 200)
  assert.equal(sent.body.local, true)
  assert.equal(sent.body.mailbox.recent[0].direction, 'out')
  assert.equal(sent.body.mailbox.recent.length, 2)

  const viaTool = await tools[0].definition.execute({
    to: 'friend@example.com', subject: 'Re: 合作方案', text: '收到。',
  }, { agent: agents[0].agent })
  assert.match(viaTool, /已写入本地邮箱/)

  const invalid = await call(route, {
    method: 'POST',
    path: '/dot/save',
    body: { id: dotId, name: '调研助手', mailbox: { enabled: true, mode: 'imap', address: 'dot@example.com' } },
  })
  assert.equal(invalid.status, 400)
})

test('the cloud browser setting exposes the agent tool and the owner takeover route', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dshbot-browser-host-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const { apply } = await import('../src/host/index.js')
  const { ctx, handlers, agents, tools } = makeContext()
  apply(ctx)
  const route = handlers.get(ROUTE)
  const dotId = (await call(route, { path: '/state' })).body.dots[0].id

  assert.equal((await call(route, { path: '/state' })).body.dots[0].browser, false)
  assert.equal((await call(route, { method: 'POST', path: '/browser', body: { dotId, action: 'frame' } })).status, 400)
  await call(route, { method: 'POST', path: '/open', body: { dotId } })
  assert.equal(tools[1].options.when({ agent: agents[0].agent }), false)

  const enabled = await call(route, { method: 'POST', path: '/dot/save', body: { id: dotId, name: 'Dot', browser: true } })
  assert.equal(enabled.status, 200)
  assert.equal(enabled.body.dot.browser, true)
  assert.equal(tools[1].options.when({ agent: agents[0].agent }), true)
  const frame = await call(route, { method: 'POST', path: '/browser', body: { dotId, action: 'frame' } })
  assert.equal(frame.status, 200)
  assert.deepEqual(frame.body, { closed: true })

  const disabled = await call(route, { method: 'POST', path: '/dot/save', body: { id: dotId, name: 'Dot', browser: false } })
  assert.equal(disabled.status, 200)
  assert.equal(disabled.body.dot.browser, false)
  assert.equal((await call(route, { method: 'POST', path: '/browser', body: { dotId, action: 'frame' } })).status, 400)
})

test('dshbot_ask pauses the turn until the owner answers from the panel', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dshbot-ask-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const { apply } = await import('../src/host/index.js')
  const { ctx, handlers, agents, tools } = makeContext()
  apply(ctx)
  const route = handlers.get(ROUTE)
  const dotId = (await call(route, { path: '/state' })).body.dots[0].id
  await call(route, { method: 'POST', path: '/open', body: { dotId } })
  const askTool = tools.find(tool => tool.definition.name === 'dshbot_ask').definition
  assert.equal((await call(route, { path: '/ask' })).body.ask, null)

  const pending = askTool.execute(
    { question: '确认投递这个岗位吗？', options: ['确认', '取消'] },
    { agent: agents[0].agent },
  )
  const view = await call(route, { path: '/ask' })
  assert.equal(view.status, 200)
  assert.equal(view.body.ask.question, '确认投递这个岗位吗？')
  assert.deepEqual(view.body.ask.options, ['确认', '取消'])

  const invalid = await call(route, {
    method: 'POST', path: '/ask/answer', body: { dotId, id: view.body.ask.id, answer: '其他' },
  })
  assert.equal(invalid.status, 400)
  assert.equal((await call(route, { path: '/ask' })).body.ask.id, view.body.ask.id)

  const answered = await call(route, {
    method: 'POST', path: '/ask/answer', body: { dotId, id: view.body.ask.id, answer: '确认' },
  })
  assert.equal(answered.status, 200)
  assert.equal(await pending, '确认')
  assert.equal((await call(route, { path: '/ask' })).body.ask, null)
  assert.equal((await call(route, {
    method: 'POST', path: '/ask/answer', body: { dotId, id: view.body.ask.id, answer: '确认' },
  })).status, 409)
})

test('turn task records persist plans and tool steps across a restart', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dshbot-tasks-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const { apply } = await import('../src/host/index.js')
  const { ctx, handlers, agents, emit } = makeContext()
  apply(ctx)
  const route = handlers.get(ROUTE)
  const dotId = (await call(route, { path: '/state' })).body.dots[0].id
  await call(route, { method: 'POST', path: '/open', body: { dotId } })
  const { agent } = agents[0]
  const events = []
  agent.session.snapshotEvents = () => events
  await call(route, { method: 'POST', path: '/message', body: { dotId, text: '找广州的前端岗位并投递' } })
  events.push(
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'user/message', time: 1001, data: {
      source: { kind: 'user' }, content: [{ type: 'text', text: '找广州的前端岗位并投递' }] } },
    { type: 'todo/write', time: 1002, data: { todos: [
      { content: '筛选岗位', status: 'completed' }, { content: '投递并问候', status: 'in_progress' }] } },
    { type: 'tool/call', time: 1003, data: { turn: 1, callId: 'call-1', name: 'dshbot_browser' } },
    { type: 'tool/result', time: 1004, data: { message: { toolCallId: 'call-1', isError: false } } },
    { type: 'tool/call', time: 1005, data: { turn: 1, callId: 'call-2', name: 'send_email' } },
    { type: 'tool/result', time: 1006, data: { message: { toolCallId: 'call-2', isError: false } } },
    { type: 'assistant/message', time: 1007, data: { message: { content: [{ type: 'text', text: '已完成筛选和投递。' }] } } },
    { type: 'turn/end', time: 1008, data: { reason: { kind: 'completed' } } },
  )
  agent.reply('已完成筛选和投递。')
  emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await tick()
  await tick()

  const live = await call(route, { path: '/activity' })
  assert.equal(live.status, 200)
  assert.equal(live.body.rows.length, 1)
  const [task] = live.body.rows
  assert.equal(task.title, '找广州的前端岗位并投递')
  assert.equal(task.status, 'completed')
  assert.equal(task.steps, 2)
  assert.equal(task.tool, 'send_email')
  assert.deepEqual(task.toolSteps.map(step => [step.name, step.status]), [
    ['dshbot_browser', 'done'], ['send_email', 'done'],
  ])
  assert.deepEqual(task.plan, [
    { content: '筛选岗位', status: 'completed' },
    { content: '投递并问候', status: 'in_progress' },
  ])
  assert.equal(task.reply, '已完成筛选和投递。')
  const listed = await call(route, { path: '/tasks' })
  assert.equal(listed.body.tasks[0].title, '找广州的前端岗位并投递')

  const restart = makeContext()
  apply(restart.ctx)
  const restored = await call(restart.handlers.get(ROUTE), { path: '/activity' })
  assert.equal(restored.body.rows.length, 1)
  assert.equal(restored.body.rows[0].title, '找广州的前端岗位并投递')
  assert.equal(restored.body.rows[0].toolSteps.length, 2)
  assert.equal(restored.body.rows[0].plan.length, 2)
})

test('a running Dot turn can be stopped through the task lifecycle route', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dshbot-stop-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const { apply } = await import('../src/host/index.js')
  const { ctx, handlers, agents } = makeContext()
  apply(ctx)
  const route = handlers.get(ROUTE)
  const dotId = (await call(route, { path: '/state' })).body.dots[0].id
  assert.equal((await call(route, { method: 'POST', path: '/stop', body: { dotId } })).status, 409)
  await call(route, { method: 'POST', path: '/open', body: { dotId } })
  const { agent } = agents[0]
  let cancelled = null
  agent.cancel = reason => { cancelled = reason }
  await call(route, { method: 'POST', path: '/message', body: { dotId, text: '开始一个任务' } })
  const stopped = await call(route, { method: 'POST', path: '/stop', body: { dotId } })
  assert.equal(stopped.status, 200)
  assert.deepEqual(cancelled, { kind: 'user' })
})

test('only admitted Dot turns change memory, tool steps keep context, edits survive reload', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dshbot-dialogue-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const { apply } = await import('../src/host/index.js')
  const { ctx, handlers, agents } = makeContext()
  let step, render
  const on = ctx.on
  ctx.on = (event, handler) => {
    if (event === 'agent/pre-step') step = handler
    else on(event, handler)
  }
  ctx.get = key => key === 'systemPrompt' ? {
    context(entry) { if (entry.name === 'dshbot-dialogue') render = entry.text },
  } : undefined
  apply(ctx)
  const route = handlers.get(ROUTE)
  const state = async handler => (await call(handler, { path: '/state' })).body.dots[0]
  const initial = await state(route)
  await call(route, { method: 'POST', path: '/open', body: { dotId: initial.id } })
  const { agent } = agents[0]
  const other = { session: { id: 'another' } }
  const run = async (turn, text, source = { kind: 'user' }, target = agent, kind = 'enter') => {
    const messages = text ? [{ content: [{ type: 'text', text }], source }] : []
    const decision = { kind, messages }
    assert.equal(await step({ agent: target, turn, messages }, async () => decision), decision)
    return render({ agent: target })
  }
  assert.equal(await run(1, '记住我不吃辣', undefined, other), '')
  await run(2, '记住我不吃辣', undefined, agent, 'reject')
  await run(3, '记住我不吃辣', { kind: 'user', trigger: 'routine' })
  await run(4, '记住我不吃辣', { kind: 'user', principal: { kind: 'guest' } })
  await run(5, '记住我不吃辣', { kind: 'email' })
  assert.doesNotMatch(await run(5, '查看我的记忆'), /我不吃辣/)
  assert.match(await run(6, '记住我不吃辣'), /已记入偏好/)
  const task = await run(7, '帮我点餐')
  assert.match(task, /按当前请求办事[\s\S]*我不吃辣/)
  assert.equal(await run(7), task)
  assert.doesNotMatch(await run(8, '收到邮件', { kind: 'email' }), /我不吃辣|按当前请求办事/)
  const save = body => call(route, { method: 'POST', path: '/dot/save', body: { id: initial.id, name: 'Dot', ...body } })
  for (const patch of [{ brief: '改变角色' }, { style: { voice: 'direct' } }, { notes: {} }, { notesRevision: 2 }, { memory: {} }]) {
    assert.equal((await save(patch)).status, 400)
  }
  const saved = await save({ greet: false })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.dot.greet, false)
  for (const key of ['brief', 'style', 'notes', 'notesRevision']) assert.ok(!(key in saved.body.dot))
  assert.equal(saved.body.dot.memory.total, 1)
  assert.equal(saved.body.dot.memory.entries, undefined)
  assert.match(await run(9, '查看我的记忆'), /我不吃辣/)
  const disk = JSON.parse(await readFile(join(home, 'storages', 'dshbot', 'state.json'), 'utf8'))
  assert.deepEqual(disk.dots[0].memory.entries.map(entry => [entry.kind, entry.text]), [['preference', '我不吃辣']])
  assert.equal(disk.dots[0].notes, undefined)

  const listed = await call(route, { path: '/memory?dotId=' + initial.id })
  assert.equal(listed.status, 200)
  assert.equal(listed.body.memory.total, 1)
  const manual = await call(route, {
    method: 'POST', path: '/memory/save',
    body: { dotId: initial.id, kind: 'todo', text: '取快递' },
  })
  assert.equal(manual.status, 200)
  assert.equal(manual.body.memory.total, 2)
  assert.equal(manual.body.memory.entries[0].label, '待办')
  const duplicate = await call(route, {
    method: 'POST', path: '/memory/save',
    body: { dotId: initial.id, kind: 'todo', text: '取快递' },
  })
  assert.equal(duplicate.status, 400)
  const removed = await call(route, {
    method: 'POST', path: '/memory/delete',
    body: { dotId: initial.id, id: manual.body.memory.entries[0].id },
  })
  assert.equal(removed.status, 200)
  assert.equal(removed.body.memory.total, 1)
  const restart = makeContext()
  let restoredContext
  restart.ctx.get = key => key === 'systemPrompt' ? {
    context(entry) { if (entry.name === 'dshbot-dialogue') restoredContext = entry.text },
  } : undefined
  apply(restart.ctx)
  const restored = await state(restart.handlers.get(ROUTE))
  assert.match(restoredContext({ agent: { session: { id: restored.sessionId } } }), /我不吃辣/)
  assert.equal(restored.greet, false)
  assert.equal(restored.sessionId, agent.session.id)
})
