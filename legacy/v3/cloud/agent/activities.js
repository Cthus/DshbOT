/**
 * Activities: the context-management unit inside the single long Dot conversation.
 *
 * A Dot still owns exactly one execution session, but the conversation is
 * partitioned into activities. Activities are created automatically — the Dot
 * opens a new one when a topic or task changes, and the service falls back to
 * creating one for the first message, scheduled task, mail or proactive turn.
 * There are no built-in categories. Each activity keeps its own model context
 * and turns; turns in different activities never share context or interfere
 * with each other.
 */
import { randomUUID } from 'node:crypto'

export const ACTIVITY_LIMIT = 30
export const ACTIVITY_TITLE_LIMIT = 40
export const ACTIVITY_ID_LIMIT = 80

// Ids written by the retired built-in "日常"/"每日计划" activities. They are
// migrated into a single history activity instead of being exposed as-is.
export const LEGACY_ACTIVITY_IDS = new Set(['activity-default', 'activity-schedule'])

const ACTIVITY_ID = /^activity-[A-Za-z0-9_-]{1,64}$/

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export function validActivityId(value) {
  return typeof value === 'string' && value.length <= ACTIVITY_ID_LIMIT && ACTIVITY_ID.test(value)
}

export function normalizeActivityTitle(value, fallback = '') {
  const title = typeof value === 'string' ? value.trim().slice(0, ACTIVITY_TITLE_LIMIT) : ''
  return title === '' ? fallback : title
}

/**
 * Normalize the saved activity list. Only auto-created activities exist; the
 * retired built-in ids are dropped here and migrated by the service.
 */
export function normalizeActivities(raw, { now = Date.now() } = {}) {
  const saved = Array.isArray(raw) ? raw.filter(isObject) : []
  const activities = []
  const seen = new Set()
  for (const item of saved) {
    if (!validActivityId(item.id) || seen.has(item.id) || LEGACY_ACTIVITY_IDS.has(item.id)) continue
    if (activities.length >= ACTIVITY_LIMIT) break
    seen.add(item.id)
    const createdAt = Number.isFinite(item.createdAt) ? item.createdAt : now
    activities.push({
      id: item.id,
      title: normalizeActivityTitle(item.title, '未命名活动'),
      createdAt,
      updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : createdAt,
    })
  }
  return activities
}

export function activityById(activities, id) {
  if (!Array.isArray(activities) || typeof id !== 'string' || id === '') return null
  return activities.find((item) => item.id === id) ?? null
}

/**
 * Resolve an explicit activity id. An unknown or empty id falls back to
 * `fallback` when it names an existing activity, then to the first activity;
 * returns an empty string when the Dot has no activities yet.
 */
export function resolveActivityId(activities, id, fallback = '') {
  if (validActivityId(id) && activityById(activities, id)) return id
  if (validActivityId(fallback) && activityById(activities, fallback)) return fallback
  return Array.isArray(activities) && activities[0] ? activities[0].id : ''
}

/**
 * Activity that runs a schedule. An explicit existing id wins; otherwise an
 * empty string tells the service to create/reuse the task's own activity.
 */
export function scheduleActivityId(schedule, activities) {
  const explicit = typeof schedule?.activityId === 'string' ? schedule.activityId : ''
  if (explicit !== '' && validActivityId(explicit) && activityById(activities, explicit)) return explicit
  return ''
}

export function publicActivities(activities) {
  return (Array.isArray(activities) ? activities : []).map((item) => ({
    id: item.id,
    title: item.title,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }))
}

/** Create an activity. Returns `{ activities, activity }`; throws with a user-facing message. */
export function addActivity(activities, raw, now = Date.now()) {
  const title = normalizeActivityTitle(raw?.title, '')
  if (title === '') throw new Error('请填写活动名称')
  const current = normalizeActivities(activities, { now })
  if (current.length >= ACTIVITY_LIMIT) throw new Error(`活动最多 ${ACTIVITY_LIMIT} 个`)
  const activity = {
    id: `activity-${randomUUID()}`,
    title,
    createdAt: now,
    updatedAt: now,
  }
  return { activities: [...current, activity], activity }
}

/** Rename an existing activity. */
export function renameActivity(activities, id, rawTitle, now = Date.now()) {
  const current = normalizeActivities(activities, { now })
  const target = current.find((item) => item.id === id)
  if (!target) throw new Error('活动不存在')
  const title = normalizeActivityTitle(rawTitle, '')
  if (title === '') throw new Error('请填写活动名称')
  const next = current.map((item) => (item.id === id ? { ...item, title, updatedAt: now } : item))
  return { activities: next, activity: next.find((item) => item.id === id) }
}

/** Remove an activity that no schedule points at. */
export function removeActivity(activities, id, schedules = [], now = Date.now()) {
  const current = normalizeActivities(activities, { now })
  const target = current.find((item) => item.id === id)
  if (!target) throw new Error('活动不存在')
  if ((Array.isArray(schedules) ? schedules : []).some((task) => task?.activityId === id)) {
    throw new Error('还有定时任务属于这个活动，请先把它们改到其他活动')
  }
  return { activities: current.filter((item) => item.id !== id) }
}
