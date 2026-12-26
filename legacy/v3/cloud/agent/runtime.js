/**
 * DSH-shaped, standalone Agent runtime for the cloud Dot.
 *
 * The cloud service was written against DSH's `ctx.agents` / Session event
 * surface. This module implements that surface with our own model loop so the
 * service can run in a plain Node process, without DSH or DSH Web. It is a
 * compatibility boundary during the migration: tool definitions and memory
 * policy stay shared, while the model loop, Session storage and turn lifecycle
 * belong to dshbot.
 *
 * The model protocol is OpenAI-compatible chat completions with function tools.
 * Streaming frames are synthesized after each model reply; the final turn is
 * persisted to `<dataDir>/sessions/<id>.json` so a restart can resume the same
 * conversation.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Sessions written before activities existed kept one shared message list and
// events without an activityId. They are attributed to this legacy bucket so
// existing history can still be migrated; it is not a built-in activity.
const LEGACY_ACTIVITY_ID = 'activity-default'
const LEGACY_ACTIVITY_IDS = new Set(['activity-default', 'activity-schedule'])

const EVENT_LIMIT = 4_000
const MAX_STEPS = Math.max(1, Number(process.env.DSHBOT_LLM_MAX_STEPS) || 12)
const SYSTEM_PROMPT = [
  '你是运行在服务端的助手，通过聊天界面和用户对话。用户看得到的是你的回复文字，看不到服务器上的文件、命令或工具界面。',
  '用给定工具实际完成任务；只根据工具结果陈述，不要把计划或工具名称当成已完成的结果。回答使用用户的语言。',
].join('\n')

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function textOfContent(content) {
  if (Array.isArray(content)) {
    return content
      .filter(block => isObject(block) && block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
      .trim()
  }
  return typeof content === 'string' ? content.trim() : ''
}

function imagesOfContent(content) {
  if (!Array.isArray(content)) return []
  const images = []
  for (const block of content) {
    if (!isObject(block) || block.type !== 'image') continue
    const mimeType = String(block.mimeType ?? block.mime ?? '').trim().toLowerCase()
    const data = typeof block.data === 'string' ? block.data.replace(/^data:[^;]+;base64,/, '') : ''
    if (!mimeType.startsWith('image/') || data === '') continue
    images.push({ mimeType, data })
  }
  return images
}

function modelUserContent(message) {
  const text = textOfContent(message?.content)
  const images = imagesOfContent(message?.content)
  if (images.length > 0) {
    const content = []
    if (text) content.push({ type: 'text', text })
    for (const image of images) {
      content.push({ type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data}` } })
    }
    return content
  }
  return text || String(message?.text ?? '')
}

function stringifyToolResult(value) {
  if (value === undefined) return '完成。'
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function normalizeSchema(node) {
  if (Array.isArray(node)) return node.map(normalizeSchema)
  if (!isObject(node)) return node
  const required = new Set(Array.isArray(node.required) ? node.required : [])
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === 'required' && typeof value === 'boolean') continue
    if (key === 'properties' && isObject(value)) {
      out.properties = {}
      for (const [name, property] of Object.entries(value)) {
        if (isObject(property) && property.required === true) required.add(name)
        out.properties[name] = normalizeSchema(property)
      }
    } else {
      out[key] = normalizeSchema(value)
    }
  }
  if (required.size > 0) out.required = [...required]
  return out
}

function openAiTool(definition) {
  return {
    type: 'function',
    function: {
      name: definition.name,
      description: String(definition.description ?? '').slice(0, 4000),
      parameters: normalizeSchema(definition.parameters ?? { type: 'object', properties: {} }),
    },
  }
}

function sessionFile(directory, id) {
  return join(directory, 'sessions', `${encodeURIComponent(id)}.json`)
}

// Each activity inside the session owns a separate model message list.
function activityOf(message) {
  return typeof message?.activityId === 'string' && message.activityId !== ''
    ? message.activityId : LEGACY_ACTIVITY_ID
}

function legacyActivityId(value) {
  if (typeof value !== 'string' || value === '' || LEGACY_ACTIVITY_IDS.has(value)) return LEGACY_ACTIVITY_ID
  return value
}

function newState(id) {
  return {
    version: 1,
    id,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    seq: 0,
    turn: 0,
    header: { id, title: '', createdAt: Date.now() },
    events: [],
    activityMessages: {},
  }
}

async function loadState(directory, id) {
  const raw = await readFile(sessionFile(directory, id), 'utf8')
  const parsed = JSON.parse(raw)
  if (!isObject(parsed) || parsed.id !== id) throw new Error(`会话文件损坏：${id}`)
  // Older session files kept one shared modelMessages list; migrate it into
  // the default activity so existing conversations keep their context.
  const { modelMessages: legacyMessages, ...rest } = parsed
  const activityMessages = {}
  if (isObject(parsed.activityMessages)) {
    for (const [key, list] of Object.entries(parsed.activityMessages)) {
      if (typeof key !== 'string' || key === '' || !Array.isArray(list)) continue
      const activityId = legacyActivityId(key)
      activityMessages[activityId] = [...(activityMessages[activityId] ?? []), ...list]
    }
  }
  if (Object.keys(activityMessages).length === 0 && Array.isArray(legacyMessages) && legacyMessages.length > 0) {
    activityMessages[LEGACY_ACTIVITY_ID] = legacyMessages
  }
  const events = (Array.isArray(parsed.events) ? parsed.events : []).map((event) => {
    if (!isObject(event) || !isObject(event.data)) return event
    const current = event.data.activityId
    const activityId = legacyActivityId(current)
    return activityId === current ? event : { ...event, data: { ...event.data, activityId } }
  })
  return {
    ...newState(id),
    ...rest,
    header: { id, title: '', ...(isObject(parsed.header) ? parsed.header : {}) },
    events,
    activityMessages,
  }
}

async function persistState(directory, state) {
  state.updatedAt = Date.now()
  await mkdir(join(directory, 'sessions'), { recursive: true, mode: 0o700 })
  const file = sessionFile(directory, state.id)
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, JSON.stringify(state), { mode: 0o600 })
  await rename(temp, file)
}

function trimDanglingTools(messages) {
  while (messages.length > 0) {
    const last = messages[messages.length - 1]
    if (last?.role === 'tool') {
      messages.pop()
      continue
    }
    if (last?.role === 'assistant' && Array.isArray(last.tool_calls) && last.tool_calls.length > 0) {
      messages.pop()
      continue
    }
    break
  }
}

/**
 * Build an `agents` service compatible with the slice of DSH the cloud service
 * uses: create/resume/get/list plus agent.status, whenIdle, followup, steer and
 * cancel. Sessions expose snapshotEvents, deriveMessages and append.
 */
export function createAgentService({ directory, llm, tools, logger = console, emit = () => {}, maxSteps = MAX_STEPS, waitPoints = null }) {
  if (!directory) throw new Error('createAgentService 需要 directory')
  if (!llm || typeof llm.chat !== 'function') throw new Error('createAgentService 需要 llm.chat')
  if (!tools || typeof tools.list !== 'function' || typeof tools.execute !== 'function') {
    throw new Error('createAgentService 需要 tools.list/execute')
  }
  const live = new Map()
  let disposed = false

  // Optional service-provided wait points. `waitPoints` may be a function or an
  // object with a `wait` method. Contract:
  //   wait({ agent, session, signal, turn, step, phase, since, name, callId })
  //     phase: 'before-model' | 'after-reply' | 'before-tool'
  //     Resolves when model access may continue (waiting must not call the model
  //     or consume maxSteps). It rejects on abort/timeout.
  //     Returns { token, handoff }: `token` is an opaque control generation and
  //     `handoff` is true when a control handoff happened since `since`.
  async function callWaitPoint(info) {
    if (!waitPoints) return undefined
    if (typeof waitPoints === 'function') return waitPoints(info)
    if (typeof waitPoints.wait === 'function') return waitPoints.wait(info)
    return undefined
  }

  function makeAgent(state) {
    const session = {
      id: state.id,
      get header() { return state.header },
      get seq() { return state.seq },
      get events() { return state.events },
      snapshotEvents() { return state.events.slice() },
      // Without an argument all visible messages are returned (legacy callers);
      // with an activityId only that activity's messages are returned.
      deriveMessages(activityId) {
        const filter = typeof activityId === 'string' && activityId !== '' ? activityId : null
        const messages = []
        for (const event of state.events) {
          const eventActivity = typeof event.data?.activityId === 'string' && event.data.activityId !== ''
            ? event.data.activityId : LEGACY_ACTIVITY_ID
          if (filter && eventActivity !== filter) continue
          if (event.type === 'user/message') {
            messages.push({
              role: 'user',
              content: event.data?.content ?? [],
              source: event.data?.source,
              ...(event.data?.replyTo ? { replyTo: event.data.replyTo } : {}),
              activityId: eventActivity,
            })
          } else if (event.type === 'assistant/message' && event.data?.message) {
            messages.push({
              role: 'assistant',
              content: event.data.message.content ?? [],
              source: event.data.message.source,
              activityId: eventActivity,
            })
          }
        }
        return messages
      },
      append(type, data) {
        const event = { seq: ++state.seq, time: Date.now(), type, data }
        state.events.push(event)
        if (state.events.length > EVENT_LIMIT) state.events.splice(0, state.events.length - EVENT_LIMIT)
        emit('session/event', session, event)
        return event
      },
    }

    let pending = []
    let steering = []
    let running = false
    let controller = null
    let idleWaiters = []

    function resolveIdle() {
      const waiters = idleWaiters
      idleWaiters = []
      for (const resolve of waiters) resolve()
    }

    function scheduleAgentCreated() {
      const timer = setTimeout(() => emit('agent/created', { agent }), 0)
      timer.unref?.()
    }

    function streamText(text) {
      if (!text) return
      emit('agent/assistant-stream', { agent, frame: { type: 'start' } })
      emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text } } })
      emit('agent/assistant-stream', { agent, frame: { type: 'end' } })
    }

    // Only messages for the current turn's activity join its context; other
    // activities' steered messages wait for their own turn in `drive()`.
    const drainSteering = (signal, activityId, messages) => {
      const mine = []
      const rest = []
      for (const extra of steering) {
        if (activityOf(extra) === activityId) mine.push(extra)
        else rest.push(extra)
      }
      steering = rest
      for (const extra of mine) {
        if (signal.aborted) throw signal.reason ?? new Error('已停止')
        session.append('user/message', { ...extra, activityId })
        messages.push({ role: 'user', content: modelUserContent(extra) })
      }
    }

    async function runTurn(message, signal) {
      let activityId = activityOf(message)
      let messages = state.activityMessages[activityId] ??= []
      const turn = state.turn + 1
      state.turn = turn
      const turnStartSeq = state.seq + 1
      const turnMessageStart = messages.length
      session.append('turn/start', { turn, activityId })
      session.append('user/message', { ...message, activityId, turn })
      messages.push({ role: 'user', content: modelUserContent(message) })

      // A tool (dshbot_activity) may move the current turn to another activity.
      // Everything produced by this turn — events and model messages — follows
      // it, so the new activity owns the full exchange from the start.
      const switchActivity = (nextId) => {
        if (typeof nextId !== 'string' || nextId === '' || nextId === activityId) return false
        const source = state.activityMessages[activityId] ??= []
        const moved = source.splice(turnMessageStart)
        const target = state.activityMessages[nextId] ??= []
        target.push(...moved)
        messages = target
        activityId = nextId
        for (const event of state.events) {
          if (event.seq >= turnStartSeq && isObject(event.data)) event.data.activityId = nextId
        }
        return true
      }

      let reason = { kind: 'completed' }
      let finished = false
      let step = 0
      let controlToken
      const skipText = '因交接跳过，请重新观察。'
      try {
        while (step < maxSteps) {
          if (signal.aborted) throw signal.reason ?? new Error('已停止')
          // Wait point before the model call. Waiting happens outside the step
          // budget: the counter only advances once the model is actually called.
          const before = await callWaitPoint({
            agent, session, signal, turn, step: step + 1, phase: 'before-model', since: controlToken, activityId,
          })
          if (signal.aborted) throw signal.reason ?? new Error('已停止')
          if (before && before.token !== undefined) controlToken = before.token
          drainSteering(signal, activityId, messages)
          step += 1
          const activeTools = await tools.list({
            agent,
            signal,
            modelSelection: { provider: 'dshbot-standalone', model: llm.model },
          })
          const response = await llm.chat({
            messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages],
            tools: activeTools.map(openAiTool),
            signal,
          })
          if (signal.aborted) throw signal.reason ?? new Error('已停止')
          const content = String(response?.content ?? '').trim()
          const toolCalls = Array.isArray(response?.toolCalls) ? response.toolCalls : []
          // Wait point after the reply: a takeover that happened while the
          // model was thinking pauses here, and the reply's tool calls are
          // stale once control has changed hands.
          const after = await callWaitPoint({
            agent, session, signal, turn, step, phase: 'after-reply', since: controlToken, activityId,
          })
          if (signal.aborted) throw signal.reason ?? new Error('已停止')
          let staleTools = after?.handoff === true
          if (after && after.token !== undefined) controlToken = after.token
          const blocks = []
          if (content) blocks.push({ type: 'text', text: content })
          for (const call of toolCalls) {
            blocks.push({
              type: 'tool-call',
              id: call.id,
              name: call.function?.name,
              arguments: typeof call.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function?.arguments ?? {}),
            })
          }
          session.append('assistant/message', {
            turn,
            step,
            activityId,
            message: {
              role: 'assistant',
              content: blocks,
              source: { kind: 'model', provider: 'dshbot-standalone', model: llm.model },
            },
          })
          streamText(content)

          if (toolCalls.length === 0) {
            if (!content) throw new Error('模型没有返回内容或工具调用')
            messages.push({ role: 'assistant', content })
            if (steering.some(extra => activityOf(extra) === activityId) && step < maxSteps) {
              drainSteering(signal, activityId, messages)
              continue
            }
            finished = true
            break
          }

          messages.push({
            role: 'assistant',
            content: content || null,
            tool_calls: toolCalls.map(call => ({
              id: call.id,
              type: 'function',
              function: {
                name: call.function.name,
                arguments: typeof call.function.arguments === 'string'
                  ? call.function.arguments
                  : JSON.stringify(call.function.arguments ?? {}),
              },
            })),
          })

          for (const call of toolCalls) {
            if (signal.aborted) throw signal.reason ?? new Error('已停止')
            const name = call.function?.name ?? ''
            const callId = call.id || `call_${randomUUID()}`
            const argsText = typeof call.function?.arguments === 'string'
              ? call.function.arguments
              : JSON.stringify(call.function?.arguments ?? {})
            session.append('tool/call', { turn, step, callId, name, arguments: argsText, activityId })
            if (!staleTools) {
              // Wait point before every tool call: a takeover during the batch
              // stops the remaining stale operations.
              const pre = await callWaitPoint({
                agent, session, signal, turn, step, phase: 'before-tool', since: controlToken, callId, name, activityId,
              })
              if (signal.aborted) throw signal.reason ?? new Error('已停止')
              if (pre && pre.token !== undefined) controlToken = pre.token
              if (pre?.handoff === true) staleTools = true
            }
            if (staleTools) {
              // Every recorded tool_call_id still gets a result so the model
              // history stays valid and the next observation is fresh.
              const clipped = skipText
              session.append('tool/result', {
                turn,
                step,
                activityId,
                message: {
                  role: 'tool',
                  source: { kind: 'tool', callId },
                  toolCallId: callId,
                  content: [{ type: 'text', text: clipped }],
                  isError: false,
                  skipped: true,
                },
              })
              messages.push({ role: 'tool', tool_call_id: callId, content: clipped })
              continue
            }
            let resultText
            let isError = false
            try {
              let args = {}
              if (argsText.trim() !== '') args = JSON.parse(argsText)
              if (!isObject(args)) throw new Error('工具参数必须是 JSON 对象')
              resultText = stringifyToolResult(await tools.execute(name, args, { agent, signal, callId, switchActivity }))
            } catch (error) {
              if (signal.aborted) throw signal.reason ?? error
              isError = true
              resultText = `工具执行失败：${String(error?.message ?? error)}`
            }
            const clipped = String(resultText).slice(0, 20_000)
            session.append('tool/result', {
              turn,
              step,
              activityId,
              message: {
                role: 'tool',
                source: { kind: 'tool', callId },
                toolCallId: callId,
                content: [{ type: 'text', text: clipped }],
                isError,
              },
            })
            messages.push({ role: 'tool', tool_call_id: callId, content: clipped })
          }
        }
        if (!finished) throw new Error(`工具调用超过 ${maxSteps} 步，任务未完成`)
      } catch (error) {
        trimDanglingTools(messages)
        if (signal.aborted) {
          reason = { kind: 'aborted', reason: signal.reason ?? { kind: 'user' } }
        } else {
          const messageText = String(error?.message ?? error)
          reason = { kind: 'error', error: { message: messageText.slice(0, 500), code: error?.code ?? 'UNKNOWN' } }
          logger?.warn?.('dshbot: 独立 Agent 回合失败', error)
        }
      } finally {
        session.append('turn/end', { turn, activityId, reason })
        await persistState(directory, state).catch(error => logger?.warn?.('dshbot: 写入会话失败', error))
      }
    }

    async function drive() {
      running = true
      try {
        while (pending.length > 0 || steering.length > 0) {
          if (steering.length > 0) pending.push(...steering.splice(0, steering.length))
          const message = pending.shift()
          controller = new AbortController()
          try {
            await runTurn(message, controller.signal)
          } catch (error) {
            logger?.warn?.('dshbot: 独立 Agent 驱动异常', error)
          } finally {
            controller = null
          }
        }
      } finally {
        running = false
        controller = null
        resolveIdle()
      }
    }

    function enqueue(message) {
      if (disposed) throw new Error('Agent 已关闭')
      pending.push(message)
      if (!running) void drive()
    }

    function steer(message) {
      if (disposed) throw new Error('Agent 已关闭')
      if (running && controller && !controller.signal.aborted) {
        steering.push(message)
        return
      }
      enqueue(message)
    }

    const agent = {
      id: state.id,
      session,
      get status() { return running || pending.length > 0 || steering.length > 0 ? 'running' : 'idle' },
      whenIdle() {
        if (!running && pending.length === 0 && steering.length === 0) return Promise.resolve()
        return new Promise(resolve => idleWaiters.push(resolve))
      },
      followup(message) { enqueue(message) },
      steer(message) { steer(message) },
      cancel(cause = { kind: 'user' }) {
        pending = []
        steering.length = 0
        if (controller && !controller.signal.aborted) controller.abort(cause)
      },
    }

    scheduleAgentCreated()
    return agent
  }

  async function create(options = {}) {
    if (disposed) throw new Error('Agent 服务已关闭')
    const sessionId = String(options.sessionId || `dshbot-${randomUUID()}`)
    const existing = live.get(sessionId)
    if (existing) return { agent: existing }
    const state = newState(sessionId)
    const agent = makeAgent(state)
    live.set(sessionId, agent)
    if (typeof options.setup === 'function') {
      try { await options.setup({ agent, session: agent.session, tools }) } catch (error) { logger?.warn?.('dshbot: Agent setup 失败', error) }
    }
    await persistState(directory, state).catch(error => logger?.warn?.('dshbot: 写入新会话失败', error))
    return { agent }
  }

  async function resume(options = {}) {
    if (disposed) throw new Error('Agent 服务已关闭')
    const sessionId = String(options.resumeSessionId || '')
    if (sessionId === '') throw new Error('缺少要恢复的会话 ID')
    const existing = live.get(sessionId)
    if (existing) return { agent: existing }
    let state
    try {
      state = await loadState(directory, sessionId)
    } catch (error) {
      throw new Error(`找不到会话历史：${sessionId}（${String(error?.message ?? error)}）`)
    }
    const agent = makeAgent(state)
    live.set(sessionId, agent)
    if (typeof options.setup === 'function') {
      try { await options.setup({ agent, session: agent.session, tools }) } catch (error) { logger?.warn?.('dshbot: Agent setup 失败', error) }
    }
    return { agent }
  }

  function get(sessionId) {
    return live.get(sessionId)
  }

  function list() {
    return [...live.values()]
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    for (const agent of live.values()) {
      try { agent.cancel({ kind: 'disposed' }) } catch { /* ignore */ }
    }
    live.clear()
  }

  return {
    agents: { create, resume, get, list },
    dispose,
    activeCount: () => live.size,
  }
}

export default createAgentService
