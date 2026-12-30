/**
 * Turn-level task records derived from a DSH Session event log.
 *
 * A turn is the natural unit of work in the single Dot conversation: the user
 * states a goal, the Agent plans with todo_write, calls tools, then replies.
 * These records keep only a bounded, content-free execution history (tool
 * names, statuses, plan items and the final reply). Raw tool arguments and
 * results stay in the Session, not in dshbot's state file.
 */

export const TASK_LIMIT = 60
const TITLE_LIMIT = 100
const PROMPT_LIMIT = 4000
const REPLY_LIMIT = 2000
const ERROR_LIMIT = 500
const STEP_LIMIT = 40
const PLAN_LIMIT = 40
const PLAN_TEXT_LIMIT = 200

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const statuses = new Set(['pending', 'in_progress', 'completed'])

function textOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => isObject(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

// Older hosts put the dialogue context in the user message. Keep it out of task titles.
const contextStart = '<dshbot-context>\n'
const contextEndMarker = '</dshbot-context>'
function visibleInput(text) {
  if (!text.startsWith(contextStart)) return text
  const end = text.indexOf(contextEndMarker)
  if (end < 0) return text
  const rest = text.slice(end + contextEndMarker.length)
  return rest.startsWith('\n\n') ? rest.slice(2) : rest.trimStart()
}

function hasImage(blocks) {
  return Array.isArray(blocks) && blocks.some((block) => isObject(block) && block.type === 'image')
}

// Older Dot sessions recorded scheduled input as a user message.
export function isScheduledSource(source) {
  return source?.trigger === 'routine' && (source.kind === 'dshbot' || source.kind === 'user')
}

function normalizePlan(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item) => isObject(item) && typeof item.content === 'string' && statuses.has(item.status))
    .slice(-PLAN_LIMIT)
    .map((item) => ({ content: item.content.slice(0, PLAN_TEXT_LIMIT), status: item.status }))
}

function normalizeStep(raw) {
  if (!isObject(raw) || typeof raw.name !== 'string' || raw.name === '') return null
  return {
    name: raw.name.slice(0, 80),
    status: ['running', 'done', 'error', 'interrupted'].includes(raw.status) ? raw.status : 'interrupted',
    at: Number.isFinite(raw.at) ? raw.at : null,
    end: Number.isFinite(raw.end) ? raw.end : null,
  }
}

export function normalizeTasks(raw) {
  if (!Array.isArray(raw)) return []
  const tasks = []
  for (const item of raw) {
    if (!isObject(item) || typeof item.id !== 'string' || item.id === '') continue
    // A task that was running when the host stopped cannot still be running.
    const status = item.status === 'running' ? 'interrupted' : (typeof item.status === 'string' ? item.status.slice(0, 20) : 'interrupted')
    tasks.push({
      id: item.id,
      title: typeof item.title === 'string' ? item.title.slice(0, TITLE_LIMIT) : '',
      prompt: typeof item.prompt === 'string' ? item.prompt.slice(0, PROMPT_LIMIT) : '',
      status,
      source: typeof item.source === 'string' ? item.source.slice(0, 20) : '',
      activityId: typeof item.activityId === 'string' ? item.activityId.slice(0, 80) : '',
      at: Number.isFinite(item.at) ? item.at : Date.now(),
      endedAt: Number.isFinite(item.endedAt) ? item.endedAt : null,
      reply: typeof item.reply === 'string' ? item.reply.slice(0, REPLY_LIMIT) : '',
      error: typeof item.error === 'string' ? item.error.slice(0, ERROR_LIMIT) : '',
      steps: Number.isInteger(item.steps) && item.steps >= 0 ? item.steps : 0,
      tool: typeof item.tool === 'string' ? item.tool.slice(0, 80) : '',
      toolSteps: (Array.isArray(item.toolSteps) ? item.toolSteps.map(normalizeStep).filter(Boolean) : []).slice(-STEP_LIMIT),
      plan: normalizePlan(item.plan),
    })
  }
  return tasks.slice(-TASK_LIMIT)
}

/** Build task records from chronological Session events. The newest task may be running. */
export function collectTasks(events, limit = TASK_LIMIT) {
  const tasks = []
  let task = null
  const closeOpenSteps = (time) => {
    for (const step of task?.toolSteps ?? []) {
      if (step.status === 'running') { step.status = 'interrupted'; step.end = time }
    }
  }
  for (const event of events ?? []) {
    if (!isObject(event) || !isObject(event.data)) continue
    const { type, data, time } = event
    if (type === 'turn/start') {
      if (task) {
        closeOpenSteps(time)
        if (task.status === 'running') task.status = 'interrupted'
        tasks.push(task)
      }
      task = {
        id: String(data.turn ?? tasks.length + 1),
        title: '', prompt: '', status: 'running', source: '',
        activityId: typeof data.activityId === 'string' ? data.activityId.slice(0, 80) : '',
        at: Number.isFinite(time) ? time : Date.now(), endedAt: null,
        reply: '', error: '', steps: 0, tool: '', toolSteps: [], plan: [],
      }
      continue
    }
    if (!task) continue
    if (type === 'user/message') {
      if (task.activityId === '' && typeof data.activityId === 'string') task.activityId = data.activityId.slice(0, 80)
      const scheduled = isScheduledSource(data.source)
      if (!scheduled && !['user', 'email'].includes(data.source?.kind)) continue
      const text = visibleInput(textOf(data.content)).trim()
      const imageOnly = text === '' && hasImage(data.content)
      if (text === '' && !imageOnly) continue
      if (task.title === '') task.title = (text || '图片').slice(0, TITLE_LIMIT)
      if (task.prompt === '') task.prompt = (text || '图片').slice(0, PROMPT_LIMIT)
      if (task.source === '') task.source = scheduled ? 'routine' : data.source.kind
    } else if (type === 'assistant/message') {
      const text = textOf(data.message?.content)
      if (text !== '') task.reply = text.slice(0, REPLY_LIMIT)
    } else if (type === 'tool/call') {
      const name = typeof data.name === 'string' && data.name !== '' ? data.name.slice(0, 80) : 'tool'
      task.steps += 1
      task.tool = name
      task.toolSteps.push({
        callId: typeof data.callId === 'string' ? data.callId : '',
        name, status: 'running', at: Number.isFinite(time) ? time : null, end: null,
      })
      if (task.toolSteps.length > STEP_LIMIT) task.toolSteps.shift()
    } else if (type === 'tool/result') {
      const callId = data.message?.toolCallId
      const step = task.toolSteps.findLast((entry) => entry.callId === callId)
        ?? task.toolSteps.findLast((entry) => entry.status === 'running')
      if (step) {
        step.status = data.message?.isError || data.error ? 'error' : 'done'
        step.end = Number.isFinite(time) ? time : null
      }
    } else if (type === 'todo/write') {
      task.plan = normalizePlan(data.todos)
    } else if (type === 'turn/end') {
      closeOpenSteps(time)
      task.status = typeof data.reason?.kind === 'string' ? data.reason.kind : 'interrupted'
      task.error = String(data.reason?.error?.message ?? '').slice(0, ERROR_LIMIT)
      task.endedAt = Number.isFinite(time) ? time : null
      tasks.push(task)
      task = null
    }
  }
  if (task) tasks.push(task)
  return tasks.slice(-limit).map((item) => ({
    ...item,
    toolSteps: item.toolSteps.slice(-STEP_LIMIT).map(({ callId: _callId, ...step }) => step),
    plan: item.plan.slice(-PLAN_LIMIT),
  }))
}
