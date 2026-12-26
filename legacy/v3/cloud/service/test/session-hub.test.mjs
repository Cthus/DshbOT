import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const DIALOGUE = 'dot-session'

function makeAgent(id, session) {
  return {
    id,
    session,
    messages: [],
    calls: 0,
    fail: false,
    followup(message) {
      this.calls += 1
      if (this.fail) throw new Error('会话暂时不可接收')
      this.messages.push(message)
      session.events.push({ type: 'user/message', time: Date.now(), data: message })
      session.seq = session.events.length
    },
    reply(text) {
      session.events.push({
        type: 'assistant/message',
        time: Date.now(),
        data: { message: { content: [{ type: 'text', text }] } },
      })
      session.events.push({ type: 'turn/end', time: Date.now(), data: { reason: { kind: 'completed' } } })
      session.seq = session.events.length
    },
  }
}

function makeContext({ live = ['s-1'], titles = { 's-1': '前端会话', 's-2': '后端会话' } } = {}) {
  const agents = new Map()
  const sessions = new Map()
  const tools = []
  const listeners = new Map()
  const records = new Map()
  for (const id of ['s-1', 's-2']) {
    const header = { id, version: 1, createdAt: id === 's-1' ? 10 : 20, cwd: id === 's-1' ? '/one' : '/two', isSeeded: false }
    const session = { id, header, events: [], seq: 0, snapshotEvents: () => session.events }
    records.set(id, { header, live: live.includes(id), persisted: true })
    sessions.set(id, session)
    if (live.includes(id)) agents.set(id, makeAgent(id, session))
  }
  const toolRegistry = {
    register(definition, options) {
      tools.push({ definition, options })
      return () => {}
    },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: {
      get: (id) => agents.get(id),
      list: () => [...agents.values()],
    },
    tools: toolRegistry,
    on(name, handler) {
      const list = listeners.get(name) ?? []
      list.push(handler)
      listeners.set(name, list)
      return () => {}
    },
    get(name) {
      if (name === 'sessionQuery') {
        return {
          listSessions: async () => [...records.values()],
          readTitleSnapshots: async (ids) => ids.map((sessionId) => ({
            sessionId,
            status: 'fulfilled',
            value: {
              session: records.get(sessionId)?.header ?? { id: sessionId },
              ...(titles[sessionId] ? { title: { title: titles[sessionId] } } : {}),
            },
          })),
        }
      }
      if (name === 'sessions') {
        return { list: () => [...sessions.values()].filter((session) => agents.has(session.id)) }
      }
      return undefined
    },
  }
  const emit = (name, ...args) => {
    for (const handler of listeners.get(name) ?? []) handler(...args)
  }
  return { ctx, agents, sessions, records, tools, emit }
}

async function setup(t, options) {
  const directory = await mkdtemp(join(tmpdir(), 'dshbot-session-hub-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const fake = makeContext(options)
  const delivered = []
  const { createSessionHub } = await import('../session-hub.js')
  const hub = createSessionHub({
    ctx: fake.ctx,
    directory,
    isDotSession: (id) => id === DIALOGUE,
    deliverToDot: async (text) => { delivered.push(text) },
  })
  await hub.ensureLoaded()
  t.after(() => {})
  return { ...fake, directory, hub, delivered }
}

test('Dot creates a channel, delivers to a local Session and gets its reply', async (t) => {
  const { hub, agents, sessions, tools, delivered } = await setup(t)
  const channel = await hub.createChannel({ name: '联调', topic: '接口对齐', members: ['s-1'] })
  assert.equal(channel.members[0].name, '前端会话')
  const message = await hub.sendMessage({ channelId: channel.id, text: '请确认登录接口的描述。' })
  const agent = agents.get('s-1')
  assert.equal(agent.messages.length, 1)
  assert.equal(agent.messages[0].source.kind, 'dshbot')
  assert.equal(agent.messages[0].source.trigger, 'session-hub')
  assert.match(agent.messages[0].content[0].text, /请确认登录接口的描述/)
  assert.equal(message.deliveries[0].status, 'delivered')

  const turn = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  agent.reply('接口字段已确认。')
  hub.onSessionEvent(sessions.get('s-1'), turn)
  for (let i = 0; i < 200 && delivered.length < 1; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(delivered.length, 1)
  assert.match(delivered[0], /接口字段已确认/)
  assert.match(delivered[0], new RegExp(`#${channel.id}`))
  const state = hub.state()
  assert.equal(state.channels[0].messages[0].replies[0].text, '接口字段已确认。')
  assert.equal(state.channels[0].messages[0].deliveries[0].status, 'replied')

  const tool = tools.find((entry) => entry.definition.name === 'local_sessions')
  assert.equal(tool.options.when({ agent: { session: { id: DIALOGUE } } }), true)
  assert.equal(tool.options.when({ agent: { session: { id: 's-1' } } }), false)
  const listed = await tool.definition.execute({ action: 'sessions' }, { agent: { session: { id: DIALOGUE } } })
  assert.match(listed, /s-1/)
  assert.match(listed, /前端会话/)
  await assert.rejects(
    tool.definition.execute({ action: 'sessions' }, { agent: { session: { id: 's-1' } } }),
    /只能在 Dot 对话里使用/,
  )
})

test('a mismatched live agent never receives another member’s queued delivery', async t => {
  const { hub, agents } = await setup(t)
  const channel = await hub.createChannel({ name: '协作', members: ['s-2'] })
  agents.set('s-2', agents.get('s-1'))
  const message = await hub.sendMessage({ channelId: channel.id, text: '只给成员 2' })
  assert.equal(message.deliveries[0].status, 'queued')
  assert.deepEqual(agents.get('s-1').messages, [])
})

test('offline members keep messages queued and receive them when they appear', async (t) => {
  const { hub, agents, sessions, directory, delivered } = await setup(t, { live: [] })
  const channel = await hub.createChannel({ name: '待办', members: ['s-2'] })
  const message = await hub.sendMessage({ channelId: channel.id, text: '页面改版后请复核一次。' })
  assert.equal(message.deliveries[0].status, 'queued')
  assert.equal(agents.has('s-2'), false)

  // A restarted hub reads the same queue instead of losing the message.
  const { createSessionHub } = await import('../session-hub.js')
  const restarted = createSessionHub({
    ctx: { ...makeContext({ live: [] }).ctx, agents: { get: (id) => agents.get(id), list: () => [...agents.values()] } },
    directory,
    isDotSession: (id) => id === DIALOGUE,
    deliverToDot: async (text) => { delivered.push(text) },
  })
  await restarted.ensureLoaded()
  assert.equal(restarted.state().channels[0].messages[0].deliveries[0].status, 'queued')

  agents.set('s-2', makeAgent('s-2', sessions.get('s-2')))
  await restarted.maintain()
  assert.equal(agents.get('s-2').messages.length, 1)
  assert.equal(restarted.state().channels[0].messages[0].deliveries[0].status, 'delivered')
  assert.equal(hub.state().channels[0].id, restarted.state().channels[0].id)
})

test('a failed delivery backs off, can be retried, and a retried reply reaches Dot', async (t) => {
  const { hub, agents, sessions } = await setup(t)
  const channel = await hub.createChannel({ name: '重试', members: ['s-1'] })
  const agent = agents.get('s-1')
  agent.fail = true
  const message = await hub.sendMessage({ channelId: channel.id, text: '请回复状态。' })
  const delivery = hub.state().channels[0].messages[0].deliveries[0]
  assert.equal(delivery.status, 'queued')
  assert.equal(delivery.attempts, 1)
  delivery.nextAttemptAt = 0
  await hub.maintain()
  delivery.nextAttemptAt = 0
  await hub.maintain()
  delivery.nextAttemptAt = 0
  await hub.maintain()
  assert.equal(delivery.status, 'failed')
  assert.equal(delivery.attempts, 4)

  agent.fail = false
  assert.equal(await hub.retry({ messageId: message.id }), 1)
  assert.equal(agent.messages.length, 1)
  agent.reply('已恢复。')
  await hub.maintain()
  assert.equal(hub.state().channels[0].messages[0].replies[0].text, '已恢复。')
  assert.equal(hub.readChannel(channel.id).messages[0].replies[0].text, '已恢复。')
})

test('management routes expose channels, send as Dot, and archive without deleting history', async (t) => {
  const { hub } = await setup(t)
  const created = await hub.handle({
    method: 'POST',
    path: '/session-hub/channel',
    body: { action: 'create', name: '界面管理', members: ['s-1'] },
  })
  assert.equal(created.status, 200)
  const id = created.body.hub.channels[0].id
  const sent = await hub.handle({
    method: 'POST',
    path: '/session-hub/send',
    body: { channelId: id, text: '来自管理接口的消息' },
  })
  assert.equal(sent.status, 200)
  assert.equal(sent.body.message.text, '来自管理接口的消息')

  const page = await hub.handle({ method: 'GET', path: '/session-hub' })
  assert.equal(page.status, 200)
  assert.equal(page.body.hub.channels[0].messages.length, 1)
  assert.equal(page.body.sessions.length, 2)
  assert.equal((await hub.handle({ method: 'POST', path: '/session-hub/channel', body: { action: 'archive', channelId: id } })).status, 200)
  const archived = await hub.handle({ method: 'GET', path: '/session-hub' })
  assert.equal(archived.body.hub.channels[0].archived, true)
  assert.equal(archived.body.hub.channels[0].messages.length, 1)
  const closed = await hub.handle({
    method: 'POST',
    path: '/session-hub/send',
    body: { channelId: id, text: '归档后不应再发送' },
  })
  assert.equal(closed.status, 400)
})
