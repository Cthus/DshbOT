import { LIMITS, RUN_STATUS, SSE_EVENTS, safeJsonParse } from '@dshbot/protocol'
import { buildSystemPrompt, messageToLlmFormat } from './context.js'
import { createToolRegistry } from './tools.js'

export async function runAgentTurn({
  db,
  llm,
  emit,
  triggerMessage,
  topicId = null,
  signal,
  maxSteps = LIMITS.DEFAULT_MAX_STEPS,
  services = {},
}) {
  const registry = createToolRegistry({ db, emit, services })
  let currentTopicId = topicId
  let plan = []
  const steps = []

  const run = db.runs.create({
    topicId: currentTopicId,
    triggerMessageId: triggerMessage.id,
    status: RUN_STATUS.RUNNING,
  })
  emit(SSE_EVENTS.RUN_STARTED, { run })

  const updatePlan = (nextPlan) => {
    plan = nextPlan
    const updated = db.runs.update(run.id, { plan })
    emit(SSE_EVENTS.RUN_UPDATED, { run: updated })
  }

  const setTopicId = (nextTopicId) => {
    currentTopicId = nextTopicId
    db.runs.update(run.id, { topicId: nextTopicId })
  }

  const dot = db.dot.get()
  const topics = db.topics.list()
  const activeTopic = currentTopicId ? topics.find((t) => t.id === currentTopicId) : null
  const systemPrompt = buildSystemPrompt({
    dot,
    memories: db.memories.list(),
    topics,
    activeTopic,
  })

  const history = db.messages.recentForContext({ topicId: currentTopicId, limit: 24 })
  const llmMessages = [
    { role: 'system', content: systemPrompt },
    ...history.map(messageToLlmFormat),
  ]

  let finalText = ''
  try {
    for (let step = 0; step < maxSteps; step++) {
      if (signal?.aborted) {
        const stopped = db.runs.update(run.id, {
          status: RUN_STATUS.INTERRUPTED,
          plan,
          steps,
          endedAt: Date.now(),
        })
        emit(SSE_EVENTS.RUN_UPDATED, { run: stopped })
        return stopped
      }

      const result = await llm.chat({
        messages: llmMessages,
        tools: registry.definitions,
        signal,
        onDelta: (delta) => {
          emit(SSE_EVENTS.RUN_DELTA, { runId: run.id, topicId: currentTopicId, delta })
        },
      })

      if (result.toolCalls.length === 0) {
        finalText = result.content || ''
        break
      }

      llmMessages.push({
        role: 'assistant',
        content: result.content || null,
        tool_calls: result.toolCalls,
      })

      for (const tc of result.toolCalls) {
        const toolName = tc.function.name
        const parsedArgs = safeJsonParse(tc.function.arguments, {})
        const stepEntry = { name: toolName, status: 'running' }
        steps.push(stepEntry)
        emit(SSE_EVENTS.RUN_UPDATED, { run: db.runs.update(run.id, { steps }) })

        try {
          const out = await registry.execute(toolName, parsedArgs, {
            topicId: currentTopicId,
            setTopicId,
            updatePlan,
          })
          stepEntry.status = out?.ok === false ? 'error' : 'done'
          llmMessages.push({
            role: 'tool',
            tool_call_id: tc.id || `call_${steps.length}`,
            content: JSON.stringify(out),
          })
        } catch (err) {
          stepEntry.status = 'error'
          llmMessages.push({
            role: 'tool',
            tool_call_id: tc.id || `call_${steps.length}`,
            content: JSON.stringify({ ok: false, error: String(err?.message ?? err) }),
          })
        }
        emit(SSE_EVENTS.RUN_UPDATED, { run: db.runs.update(run.id, { steps }) })
      }
    }

    const replyMessage = db.messages.create({
      topicId: currentTopicId,
      runId: run.id,
      role: 'assistant',
      content: finalText.trim() || '（本轮未生成文本回复）',
    })
    emit(SSE_EVENTS.MESSAGE_CREATED, { message: replyMessage })

    const completed = db.runs.update(run.id, {
      topicId: currentTopicId,
      replyMessageId: replyMessage.id,
      status: RUN_STATUS.COMPLETED,
      plan,
      steps,
      endedAt: Date.now(),
    })
    emit(SSE_EVENTS.RUN_UPDATED, { run: completed })
    return completed
  } catch (err) {
    const aborted = signal?.aborted || err?.name === 'AbortError'
    const failed = db.runs.update(run.id, {
      status: aborted ? RUN_STATUS.INTERRUPTED : RUN_STATUS.ERROR,
      plan,
      steps,
      error: aborted ? '' : String(err?.message ?? err),
      endedAt: Date.now(),
    })
    emit(SSE_EVENTS.RUN_UPDATED, { run: failed })
    return failed
  }
}
