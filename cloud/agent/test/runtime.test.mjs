import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createAgentService } from '../runtime.js'

const quiet = { info() {}, log() {}, warn() {}, error() {} }

function userMessage(text = '开始任务') {
  return { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

function toolCall(id, name, args = {}) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

function reply(content, calls = []) {
  return { content, toolCalls: calls }
}

async function makeRuntime({ responses, execute = async () => 'ok', waitPoints = null, maxSteps = 6 }) {
  const directory = await mkdtemp(join(tmpdir(), 'dshbot-runtime-'))
  const scripted = [...responses]
  const llmCalls = []
  const llm = {
    model: 'runtime-test',
    async chat({ messages, signal }) {
      llmCalls.push(messages)
      if (signal?.aborted) throw signal.reason ?? new Error('已停止')
      const next = scripted.shift()
      if (!next) throw new Error('测试模型回复用完了')
      return typeof next === 'function' ? next({ messages, signal }) : next
    },
  }
  const calls = []
  const definitions = [
    { name: 'browser_use', description: 'browser', parameters: { type: 'object', properties: {} } },
    { name: 'echo', description: 'echo', parameters: { type: 'object', properties: {} } },
  ]
  const tools = {
    async list() { return definitions },
    async execute(name, args, exec) {
      calls.push({ name, args, signal: exec.signal })
      return execute(name, args, exec)
    },
  }
  const service = createAgentService({ directory, llm, tools, logger: quiet, waitPoints, maxSteps })
  const { agent } = await service.agents.create({ sessionId: `runtime-test-${Math.random().toString(16).slice(2)}` })
  const events = () => agent.session.snapshotEvents()
  return {
    directory,
    agent,
    llmCalls,
    calls,
    events,
    service,
    async dispose() {
      await service.dispose()
      await rm(directory, { recursive: true, force: true }).catch(() => {})
    },
  }
}

test('wait points pause before model, after reply and before each tool without consuming steps', async () => {
  const gateCalls = []
  let token = 0
  const waitPoints = async (info) => {
    gateCalls.push({ phase: info.phase, turn: info.turn, step: info.step, name: info.name, since: info.since })
    assert.ok(info.agent?.session, '等待点应当能拿到 agent/session')
    assert.equal(typeof info.signal?.aborted, 'boolean')
    if (info.phase === 'after-reply' && info.step === 1) {
      token += 1
      return { token: `t${token}`, handoff: true }
    }
    token += 1
    return { token: `t${token}`, handoff: false }
  }
  const runtime = await makeRuntime({
    maxSteps: 2,
    waitPoints,
    responses: [
      reply(null, [toolCall('call_view', 'browser_use', { action: 'view' }), toolCall('call_click', 'browser_use', { action: 'click', x: 1, y: 2 })]),
      reply('已重新观察'),
    ],
  })
  try {
    runtime.agent.followup(userMessage())
    await runtime.agent.whenIdle()
    const events = runtime.events()
    const end = events.find((event) => event.type === 'turn/end')
    assert.equal(end.data.reason.kind, 'completed', JSON.stringify(end.data.reason))
    assert.equal(runtime.calls.length, 0, '交接后尚未执行的同批工具都不应执行')
    assert.equal(runtime.llmCalls.length, 2)
    assert.deepEqual(gateCalls.map((call) => call.phase), ['before-model', 'after-reply', 'before-model', 'after-reply'],
      '交接后跳过剩余工具时不应调用 before-tool 等待点')
    assert.equal(gateCalls[0].step, 1)
    assert.equal(gateCalls[2].step, 2, '等待和交接都不消耗 step 计数')
    const results = events.filter((event) => event.type === 'tool/result')
    assert.equal(results.length, 2, '每个已记录的 tool_call_id 都要补齐结果')
    for (const result of results) {
      assert.equal(result.data.message.skipped, true)
      assert.match(result.data.message.content[0].text, /因交接跳过，请重新观察/)
      assert.ok(['call_view', 'call_click'].includes(result.data.message.toolCallId))
    }
    assert.equal(events.filter((event) => event.type === 'tool/call').length, 2)
    const assistant = runtime.llmCalls[1]
    const toolMessages = assistant.filter((message) => message.role === 'tool')
    assert.equal(toolMessages.length, 2)
    assert.deepEqual(toolMessages.map((message) => message.tool_call_id).sort(), ['call_click', 'call_view'])
    // A turn whose model replies with final text still completes with maxSteps=1
    // even when a wait point blocked for a while before the model call.
  } finally {
    await runtime.dispose()
  }
})

test('a handoff during a tool batch skips only the remaining stale tool calls', async () => {
  const gateCalls = []
  let token = 0
  const waitPoints = async (info) => {
    gateCalls.push({ phase: info.phase, callId: info.callId, step: info.step })
    token += 1
    const handoff = info.phase === 'before-tool' && info.callId === 'call_2'
    return { token: `t${token}`, handoff }
  }
  const runtime = await makeRuntime({
    waitPoints,
    responses: [
      reply(null, [toolCall('call_1', 'echo', { step: 1 }), toolCall('call_2', 'echo', { step: 2 })]),
      reply('第二步完成'),
    ],
  })
  try {
    runtime.agent.followup(userMessage())
    await runtime.agent.whenIdle()
    assert.equal(runtime.calls.length, 1, '只执行交接前已经发出的第一个工具')
    assert.equal(runtime.calls[0].args.step, 1)
    const events = runtime.events()
    const results = events.filter((event) => event.type === 'tool/result')
    assert.equal(results.length, 2)
    assert.equal(results[0].data.message.skipped, undefined)
    assert.equal(results[0].data.message.isError, false)
    assert.equal(results[1].data.message.skipped, true)
    assert.equal(results[1].data.message.toolCallId, 'call_2')
    assert.deepEqual(gateCalls.filter((call) => call.phase === 'before-tool').map((call) => call.callId), ['call_1', 'call_2'])
    const end = events.find((event) => event.type === 'turn/end')
    assert.equal(end.data.reason.kind, 'completed')
  } finally {
    await runtime.dispose()
  }
})

test('waiting before the first model call does not consume the step budget', async () => {
  let waited = false
  const waitPoints = async (info) => {
    if (info.phase === 'before-model') {
      await new Promise((resolve) => setTimeout(resolve, 30))
      waited = true
    }
    return { token: 't1', handoff: false }
  }
  const runtime = await makeRuntime({
    maxSteps: 1,
    waitPoints,
    responses: [reply('直接回答')],
  })
  try {
    runtime.agent.followup(userMessage('聊天'))
    await runtime.agent.whenIdle()
    assert.equal(waited, true)
    const end = runtime.events().find((event) => event.type === 'turn/end')
    assert.equal(end.data.reason.kind, 'completed', JSON.stringify(end.data.reason))
    assert.equal(runtime.llmCalls.length, 1)
  } finally {
    await runtime.dispose()
  }
})

test('stop/abort while waiting ends the turn without calling the model or retrying', async () => {
  let entered
  const enteredGate = new Promise((resolve) => { entered = resolve })
  const waitPoints = ({ signal, phase }) => new Promise((resolve, reject) => {
    entered()
    if (signal.aborted) {
      reject(signal.reason ?? new Error('已停止'))
      return
    }
    signal.addEventListener('abort', () => reject(signal.reason ?? new Error('已停止')), { once: true })
  })
  const runtime = await makeRuntime({ waitPoints, responses: [reply('不该出现')] })
  try {
    runtime.agent.followup(userMessage())
    await enteredGate
    runtime.agent.cancel({ kind: 'user' })
    await runtime.agent.whenIdle()
    assert.equal(runtime.llmCalls.length, 0, '等待中被取消时不应调用模型')
    assert.equal(runtime.calls.length, 0)
    const end = runtime.events().find((event) => event.type === 'turn/end')
    assert.equal(end.data.reason.kind, 'aborted')
    assert.equal(end.data.reason.reason.kind, 'user')
  } finally {
    await runtime.dispose()
  }
})

test('cancelling during a tool call ends the turn instead of feeding the failure back to the model', async () => {
  let entered
  const toolStarted = new Promise((resolve) => { entered = resolve })
  const runtime = await makeRuntime({
    responses: [reply(null, [toolCall('call_slow', 'echo', { slow: true })]), reply('不该出现')],
    execute: (_name, _args, exec) => new Promise((resolve, reject) => {
      entered()
      if (exec.signal.aborted) {
        reject(exec.signal.reason ?? new Error('已停止'))
        return
      }
      exec.signal.addEventListener('abort', () => reject(exec.signal.reason ?? new Error('已停止')), { once: true })
    }),
  })
  try {
    runtime.agent.followup(userMessage())
    await toolStarted
    runtime.agent.cancel({ kind: 'user' })
    await runtime.agent.whenIdle()
    assert.equal(runtime.llmCalls.length, 1, '取消后不应把普通工具异常反馈给模型继续重试')
    const events = runtime.events()
    const end = events.find((event) => event.type === 'turn/end')
    assert.equal(end.data.reason.kind, 'aborted')
    assert.equal(events.filter((event) => event.type === 'tool/result').length, 0)
  } finally {
    await runtime.dispose()
  }
})

test('image blocks are forwarded to the model as OpenAI image_url parts', async () => {
  const runtime = await makeRuntime({ responses: [reply('看到了')] })
  const data = Buffer.from('fake-png-bytes').toString('base64')
  try {
    runtime.agent.followup({
      role: 'user',
      content: [
        { type: 'text', text: '看看这张图' },
        { type: 'image', mimeType: 'image/png', data },
      ],
      source: { kind: 'user' },
    })
    await runtime.agent.whenIdle()
    const sent = runtime.llmCalls[0].findLast(message => message.role === 'user')
    assert.ok(Array.isArray(sent.content))
    assert.deepEqual(sent.content[0], { type: 'text', text: '看看这张图' })
    assert.deepEqual(sent.content[1], {
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${data}` },
    })
    assert.equal(runtime.events().find(event => event.type === 'turn/end').data.reason.kind, 'completed')
  } finally {
    await runtime.dispose()
  }
})

test('ordinary tool exceptions are still returned to the model and a gate timeout ends the turn', async () => {
  const runtime = await makeRuntime({
    responses: [reply(null, [toolCall('call_boom', 'echo', {})]), reply('恢复了')],
    execute: async () => { throw new Error('普通工具异常') },
  })
  try {
    runtime.agent.followup(userMessage())
    await runtime.agent.whenIdle()
    const events = runtime.events()
    const result = events.find((event) => event.type === 'tool/result')
    assert.equal(result.data.message.isError, true)
    assert.match(result.data.message.content[0].text, /普通工具异常/)
    assert.equal(events.find((event) => event.type === 'turn/end').data.reason.kind, 'completed')
    assert.equal(runtime.llmCalls.length, 2)
  } finally {
    await runtime.dispose()
  }

  const timeoutRuntime = await makeRuntime({
    responses: [reply('不该出现')],
    waitPoints: async () => {
      const error = new Error('等待用户接管超时，任务已暂停。')
      error.code = 'takeover-timeout'
      throw error
    },
  })
  try {
    timeoutRuntime.agent.followup(userMessage())
    await timeoutRuntime.agent.whenIdle()
    const end = timeoutRuntime.events().find((event) => event.type === 'turn/end')
    assert.equal(end.data.reason.kind, 'error')
    assert.equal(end.data.reason.error.code, 'takeover-timeout')
    assert.equal(timeoutRuntime.llmCalls.length, 0)
  } finally {
    await timeoutRuntime.dispose()
  }
})

test('activities keep separate model contexts within one session and persist them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dshbot-runtime-activities-'))
  const calls = []
  const scripted = [reply('A 的回复'), reply('B 的回复'), reply('A 的第二轮'), reply('重启后 A 继续')]
  const llm = {
    model: 'runtime-test',
    async chat({ messages }) {
      calls.push(messages)
      const next = scripted.shift()
      if (!next) throw new Error('测试模型回复用完了')
      return next
    },
  }
  const tools = { async list() { return [] }, async execute() { return 'ok' } }
  const text = messages => messages.map(message =>
    typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n')
  const sessionId = `runtime-activities-${Date.now()}`
  let service = createAgentService({ directory, llm, tools, logger: quiet })
  try {
    let { agent } = await service.agents.create({ sessionId })
    agent.followup({ ...userMessage('只属于 A 的问题'), activityId: 'activity-a' })
    await agent.whenIdle()
    agent.followup({ ...userMessage('只属于 B 的问题'), activityId: 'activity-b' })
    await agent.whenIdle()
    agent.followup({ ...userMessage('A 的追问'), activityId: 'activity-a' })
    await agent.whenIdle()

    assert.match(text(calls[0]), /只属于 A 的问题/)
    assert.doesNotMatch(text(calls[1]), /只属于 A 的问题|A 的回复/)
    assert.match(text(calls[1]), /只属于 B 的问题/)
    assert.match(text(calls[2]), /只属于 A 的问题/)
    assert.match(text(calls[2]), /A 的回复/)
    assert.doesNotMatch(text(calls[2]), /只属于 B 的问题|B 的回复/)

    const events = agent.session.snapshotEvents()
    assert.deepEqual(events.filter(event => event.type === 'turn/start').map(event => event.data.activityId),
      ['activity-a', 'activity-b', 'activity-a'])
    assert.deepEqual(agent.session.deriveMessages('activity-a').map(message => message.role),
      ['user', 'assistant', 'user', 'assistant'])
    assert.deepEqual(agent.session.deriveMessages('activity-b').map(message => message.role),
      ['user', 'assistant'])

    await service.dispose()
    service = createAgentService({ directory, llm, tools, logger: quiet })
    ;({ agent } = await service.agents.resume({ resumeSessionId: sessionId }))
    agent.followup({ ...userMessage('重启后的 A'), activityId: 'activity-a' })
    await agent.whenIdle()
    assert.match(text(calls[3]), /只属于 A 的问题/)
    assert.doesNotMatch(text(calls[3]), /只属于 B 的问题/)
  } finally {
    await service.dispose()
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
})

test('a steered message for another activity waits for its own turn and context', async () => {
  let releaseFirst
  const gate = new Promise((resolve) => { releaseFirst = resolve })
  const calls = []
  const llm = {
    model: 'runtime-test',
    async chat({ messages }) {
      calls.push(messages)
      if (calls.length === 1) {
        await gate
        return reply('A 第一轮结束')
      }
      return reply('B 回复')
    },
  }
  const tools = { async list() { return [] }, async execute() { return 'ok' } }
  const text = messages => messages.map(message =>
    typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n')
  const directory = await mkdtemp(join(tmpdir(), 'dshbot-runtime-steer-'))
  const service = createAgentService({ directory, llm, tools, logger: quiet })
  try {
    const { agent } = await service.agents.create({ sessionId: `runtime-steer-${Date.now()}` })
    agent.followup({ ...userMessage('A 任务'), activityId: 'activity-a' })
    await new Promise((resolve) => setTimeout(resolve, 15))
    agent.steer({ ...userMessage('B 插话'), activityId: 'activity-b' })
    releaseFirst()
    await agent.whenIdle()
    assert.equal(calls.length, 2)
    assert.match(text(calls[1]), /B 插话/)
    assert.doesNotMatch(text(calls[1]), /A 任务|A 第一轮结束/)
    const turns = agent.session.snapshotEvents()
      .filter(event => event.type === 'turn/start').map(event => event.data.activityId)
    assert.deepEqual(turns, ['activity-a', 'activity-b'])
  } finally {
    await service.dispose()
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
})
