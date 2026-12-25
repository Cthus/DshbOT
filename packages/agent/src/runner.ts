import { LIMITS, RUN_STATUS, SSE_EVENTS, safeJsonParse } from '@dshbot/protocol'
import type { Message, Run, RunPlanStep, RunToolStep, SseEventName } from '@dshbot/protocol'
import { buildSystemPrompt, messageToLlmFormat } from './context.ts'
import type { LlmChatMessage, LlmClient } from './llm.ts'
import { createToolRegistry } from './tools.ts'
import type { AgentDb, AgentServices } from './tools.ts'

export async function runAgentTurn({
  db,
  llm,
  emit,
  triggerMessage,
  topicId = null,
  signal,
  maxSteps = LIMITS.DEFAULT_MAX_STEPS,
  services = {},
}: {
  db: AgentDb
  llm: LlmClient
  emit: (event: SseEventName, data: unknown) => void
  triggerMessage: Message
  topicId?: string | null
  signal?: AbortSignal
  maxSteps?: number
  services?: AgentServices
}): Promise<Run | null> {
  const registry = createToolRegistry({ db, emit, services })
  let currentTopicId: string | null = topicId
  let plan: RunPlanStep[] = []
  const steps: RunToolStep[] = []

  const run = db.runs.create({
    topicId: currentTopicId,
    triggerMessageId: triggerMessage.id,
    status: RUN_STATUS.RUNNING,
  })
  emit(SSE_EVENTS.RUN_STARTED, { run })

  const updatePlan = (nextPlan: RunPlanStep[]): void => {
    plan = nextPlan
    const updated = db.runs.update(run.id, { plan })
    emit(SSE_EVENTS.RUN_UPDATED, { run: updated })
  }

  const setTopicId = (nextTopicId: string | null): void => {
    currentTopicId = nextTopicId
    db.runs.update(run.id, { topicId: nextTopicId })
  }

  const dot = db.dot.get()
  if (!dot) throw new Error('Dot profile missing')
  const topics = db.topics.list()
  const activeTopic = currentTopicId ? (topics.find((t) => t.id === currentTopicId) ?? null) : null
  const systemPrompt = buildSystemPrompt({
    dot,
    memories: db.memories.list(),
    topics,
    activeTopic,
  })

  const history = db.messages.recentForContext({ topicId: currentTopicId, limit: 24 })
  const llmMessages: LlmChatMessage[] = [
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
        const parsedArgs = safeJsonParse<Record<string, unknown>>(tc.function.arguments, {})
        const stepEntry: RunToolStep = { name: toolName, status: 'running' }
        steps.push(stepEntry)
        emit(SSE_EVENTS.RUN_UPDATED, { run: db.runs.update(run.id, { steps }) })

        try {
          const out = await registry.execute(toolName, parsedArgs, {
            topicId: currentTopicId,
            setTopicId,
            updatePlan,
          })
          const failed = out && typeof out === 'object' && (out as { ok?: boolean }).ok === false
          stepEntry.status = failed ? 'error' : 'done'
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
            content: JSON.stringify({ ok: false, error: String((err as Error)?.message ?? err) }),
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
    const e = err as Error
    const aborted = Boolean(signal?.aborted || e?.name === 'AbortError')
    const failed = db.runs.update(run.id, {
      status: aborted ? RUN_STATUS.INTERRUPTED : RUN_STATUS.ERROR,
      plan,
      steps,
      error: aborted ? '' : String(e?.message ?? err),
      endedAt: Date.now(),
    })
    emit(SSE_EVENTS.RUN_UPDATED, { run: failed })
    return failed
  }
}
