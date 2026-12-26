/**
 * Dot scheduled tasks: several daily/weekly entries can belong to one Dot.
 *
 * Each entry fires once per local calendar day at `time` (HH:MM). `weekdays`
 * uses ISO weekday numbers (Monday = 1 ... Sunday = 7); an empty list means
 * every day. The scheduler compares the host's local clock with these fields,
 * so deployments that need another zone run with TZ set accordingly.
 */
import { randomUUID } from 'node:crypto'

export const SCHEDULE_LIMIT = 20
export const SCHEDULE_PROMPT_LIMIT = 4000
export const SCHEDULE_TITLE_LIMIT = 120
export const SCHEDULE_ID_LIMIT = 80
export const SCHEDULE_SOURCE_LIMIT = 120
export const SCHEDULE_ACTIVITY_LIMIT = 80

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export function validTime(value) {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
}

const pad = (value) => String(value).padStart(2, '0')

export function localDayStamp(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** ISO weekday: Monday = 1 ... Sunday = 7. */
export function isoWeekday(date) {
  const day = date.getDay()
  return day === 0 ? 7 : day
}

function normalizeWeekdays(raw) {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.filter((day) => Number.isInteger(day) && day >= 1 && day <= 7))]
    .sort((a, b) => a - b)
}

function normalizeSchedule(raw, previous) {
  if (!isObject(raw)) return null
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim().slice(0, SCHEDULE_PROMPT_LIMIT) : ''
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, SCHEDULE_TITLE_LIMIT) : ''
  const weekdays = normalizeWeekdays(raw.weekdays)
  const fallbackDay = previous?.lastFiredDay ?? raw.lastFiredDay
  // Missing activityId keeps the previous assignment for legacy clients;
  // an explicit empty string means the shared daily-schedule activity.
  const rawActivity = typeof raw.activityId === 'string'
    ? raw.activityId.trim()
    : Object.hasOwn(raw, 'activityId') ? '' : (previous?.activityId ?? '')
  return {
    id: typeof raw.id === 'string' && raw.id !== '' ? raw.id.slice(0, SCHEDULE_ID_LIMIT) : `schedule-${randomUUID()}`,
    title,
    prompt,
    time: validTime(raw.time) ? raw.time : (previous?.time ?? '09:00'),
    // All seven days is the same as "every day"; keep the compact form.
    weekdays: weekdays.length === 7 ? [] : weekdays,
    enabled: raw.enabled === true,
    lastFiredDay: typeof fallbackDay === 'string' ? fallbackDay : '',
    source: typeof raw.source === 'string' ? raw.source.slice(0, SCHEDULE_SOURCE_LIMIT) : '',
    activityId: rawActivity.slice(0, SCHEDULE_ACTIVITY_LIMIT),
  }
}

/**
 * Normalize the saved schedule list. `rawSchedules` may also be a legacy
 * single `routine` object; `previous` is the list already held by the Dot so
 * `lastFiredDay` and stable ids survive edits that omit them.
 */
export function normalizeSchedules(rawSchedules, previous, legacyRoutine = null) {
  const source = Array.isArray(rawSchedules)
    ? rawSchedules
    : isObject(rawSchedules)
      ? [rawSchedules]
      : isObject(legacyRoutine)
        ? [legacyRoutine]
        : []
  const prior = Array.isArray(previous) ? previous : []
  const byId = new Map(prior.filter(isObject).map((item) => [item.id, item]))
  const used = new Set()
  const next = []
  for (const item of source) {
    if (!isObject(item)) continue
    let previousItem = typeof item.id === 'string' ? byId.get(item.id) : undefined
    // A legacy routine has no id; reuse the old first schedule's bookkeeping.
    if (!previousItem && !item.id && prior.length === 1) previousItem = prior[0]
    const task = normalizeSchedule(item, previousItem)
    if (!task) continue
    // Keep ids unique even when an import repeats a task.
    if (used.has(task.id)) task.id = `${task.id.slice(0, SCHEDULE_ID_LIMIT - 7)}-${randomUUID().slice(0, 6)}`
    used.add(task.id)
    next.push(task)
  }
  return next.slice(0, SCHEDULE_LIMIT)
}

/** The legacy single-routine view of the first schedule, for older clients. */
export function legacyRoutine(schedule) {
  if (!schedule) return null
  return {
    enabled: schedule.enabled === true,
    time: schedule.time,
    prompt: schedule.prompt,
    lastFiredDay: schedule.lastFiredDay,
  }
}

/** Convert an old `{ enabled, time, prompt, lastFiredDay }` patch into one schedule. */
export function normalizeLegacyRoutine(raw, previous) {
  if (!isObject(raw)) return null
  return {
    enabled: raw.enabled === true,
    time: validTime(raw.time) ? raw.time : (previous?.time ?? '09:00'),
    prompt: typeof raw.prompt === 'string' ? raw.prompt.slice(0, SCHEDULE_PROMPT_LIMIT) : '',
    lastFiredDay: previous?.lastFiredDay ?? raw.lastFiredDay ?? '',
  }
}

/** First validation problem with a submitted schedule list, or an empty string. */
export function scheduleProblem(raw) {
  if (!Array.isArray(raw)) return '定时任务要用列表保存'
  if (raw.length > SCHEDULE_LIMIT) return `定时任务最多 ${SCHEDULE_LIMIT} 个`
  for (const item of raw) {
    if (!isObject(item)) return '定时任务格式不正确'
    if (item.time !== undefined && !validTime(item.time)) return '定时时间要用 HH:MM'
    if (item.activityId !== undefined
      && (typeof item.activityId !== 'string' || item.activityId.length > SCHEDULE_ACTIVITY_LIMIT)) {
      return '定时任务归属的活动标识不正确'
    }
    if (item.weekdays !== undefined) {
      const days = item.weekdays
      if (!Array.isArray(days)
        || days.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) {
        return '星期要用 1 到 7'
      }
    }
    if (item.enabled === true) {
      if (!String(item.prompt ?? '').trim()) return '请填写定时任务内容'
      if (!validTime(item.time)) return '定时时间要用 HH:MM'
    }
  }
  return ''
}

/** Enabled tasks whose local weekday and minute match `now` and have not fired today. */
export function dueSchedules(schedules, now) {
  const stamp = `${pad(now.getHours())}:${pad(now.getMinutes())}`
  const day = localDayStamp(now)
  const weekday = isoWeekday(now)
  return (Array.isArray(schedules) ? schedules : []).filter((task) =>
    isObject(task)
    && task.enabled === true
    && typeof task.prompt === 'string' && task.prompt.trim() !== ''
    && task.time === stamp
    && (task.weekdays.length === 0 || task.weekdays.includes(weekday))
    && task.lastFiredDay !== day)
}

/** The message prefix used by scheduled turns and the activity view. */
export function schedulePrefix(schedule) {
  const title = typeof schedule?.title === 'string' ? schedule.title.trim() : ''
  return title === '' ? '（定时任务）\n\n' : `（定时任务）${title}\n\n`
}
