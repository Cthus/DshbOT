import { randomUUID } from 'node:crypto'
import { definition } from './workflows.js'

export const validTime = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
const validDays = days => Array.isArray(days) && days.length > 0 && days.length <= 7 &&
  days.every(day => Number.isInteger(day) && day >= 0 && day <= 6)

// Advance by calendar days in the Host's timezone, including on clock-change days.
export function nextRun({ time, days }, after) {
  const [hour, minute] = time.split(':').map(Number)
  const start = new Date(after)
  for (let n = 0; n <= 8; n++) {
    const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + n, hour, minute)
    if (+date > after && days.includes(date.getDay()) && date.getHours() === hour && date.getMinutes() === minute) return +date
  }
  throw Error('无法计算下一次运行时间')
}

export function restoreSchedules(raw) {
  return Array.isArray(raw) ? raw.filter(item => typeof item?.id === 'string' &&
    validTime(item.time) && validDays(item.days) && Array.isArray(item.steps) &&
    (!item.enabled || Number.isFinite(item.nextAt))) : []
}

export function createSchedules({ schedules, flows, findDot, start, persist, now = Date.now }) {
  let disposed = false
  let chain = Promise.resolve()
  function serial(fn) {
    const operation = chain.then(() => { if (!disposed) return fn() })
    chain = operation.catch(() => {})
    return operation
  }
  const active = item => flows().some(flow => flow.scheduleId === item.id &&
    ['running', 'review', 'queued'].includes(flow.status))

  async function drain(item) {
    if (!item.pendingAt || active(item) || disposed) return
    const scheduledAt = item.pendingAt
    item.pendingAt = null
    item.revision++
    item.lastAt = now()
    item.error = ''
    try {
      // Creation inserts the run before the first await, so the same state
      // write records the consumed slot and its corresponding workflow.
      const flow = await start(item, { scheduleId: item.id, scheduledAt })
      item.lastFlowId = flow.id
    } catch (error) {
      item.error = error.message
    }
    await persist()
  }

  const tick = () => serial(async () => {
    const time = now()
    for (const item of schedules()) {
      if (!item.enabled || disposed) continue
      if (item.nextAt <= time) {
        const first = item.nextAt
        const due = nextRun(item, Math.max(first, time - 30 * 60000) - 1)
        item.nextAt = nextRun(item, time)
        // A short restart may cross the due minute. Never run a stale backlog.
        if (first < due) item.skippedAt = first
        if (due <= time) {
          if (item.pendingAt) item.merged = (item.merged || 0) + 1
          item.pendingAt = due
        }
        item.revision++
        await persist()
      }
      await drain(item)
    }
  })

  const command = body => serial(async () => {
    const items = schedules()
    let item = items.find(entry => entry.id === body.id)
    if (body.id !== undefined || body.action !== 'save') {
      if (!item) throw Error('计划不存在')
      if (item.revision !== body.revision) throw Error('计划已更新，请刷新后重试')
    }
    if (body.action === 'save') {
      const flow = definition(body, findDot)
      if (!validTime(body.time) || !validDays(body.days)) throw Error('请选择有效时间和至少一天')
      if (!item) {
        item = { id: 'schedule-' + randomUUID(), revision: 0, enabled: true, createdAt: now() }
        items.unshift(item)
      }
      Object.assign(item, { name: flow.name, review: flow.review, time: body.time, telegramStamp: body.telegramStamp,
        days: [...new Set(body.days)], steps: flow.steps.map(({ dotId, prompt }) => ({ dotId, prompt })),
        error: '', pendingAt: null })
      item.nextAt = item.enabled ? nextRun(item, now()) : null
    } else if (body.action === 'pause' || body.action === 'resume') {
      item.enabled = body.action === 'resume'
      item.nextAt = item.enabled ? nextRun(item, now()) : null
      item.pendingAt = null
    } else if (body.action === 'delete') {
      items.splice(items.indexOf(item), 1)
    } else if (body.action === 'skip' && item.pendingAt) {
      item.pendingAt = null
    } else if (body.action === 'run' && !active(item) && !item.pendingAt) {
      item.pendingAt = now()
      await drain(item)
      return item
    } else throw Error('已有运行或待处理记录，请稍后再试')
    item.revision++
    await persist()
    return item
  })
  return { tick, command, dispose() { disposed = true; return chain } }
}
