import assert from 'node:assert/strict'
import test from 'node:test'
import {
  dueSchedules, legacyRoutine, normalizeLegacyRoutine, normalizeSchedules, schedulePrefix,
  scheduleProblem, validTime,
} from '../schedules.js'

test('schedule times and weekday lists are validated', () => {
  assert.equal(validTime('00:00'), true)
  assert.equal(validTime('23:59'), true)
  assert.equal(validTime('24:00'), false)
  assert.equal(validTime('9:00'), false)
  assert.equal(scheduleProblem([]), '')
  assert.equal(scheduleProblem([{ enabled: true, time: '09:00', prompt: '简报' }]), '')
  assert.equal(scheduleProblem([{ enabled: true, time: '09:00', prompt: '' }]), '请填写定时任务内容')
  assert.equal(scheduleProblem([{ enabled: true, time: '09:00', prompt: 'x', weekdays: [0] }]), '星期要用 1 到 7')
  assert.equal(scheduleProblem([{ enabled: false, time: '9:00', prompt: 'x' }]), '定时时间要用 HH:MM')
  assert.equal(scheduleProblem('daily'), '定时任务要用列表保存')
  assert.ok(scheduleProblem(Array.from({ length: 21 }, () => ({ enabled: false, time: '09:00' }))))
})

test('schedules keep ids and last-fired days across edits', () => {
  const previous = normalizeSchedules([{
    id: 'a', title: '简报', prompt: '旧内容', time: '09:00', weekdays: [1, 2, 3, 4, 5, 6, 7],
    enabled: true, lastFiredDay: '2026-12-15',
  }], [])
  assert.deepEqual(previous[0].weekdays, [])
  const next = normalizeSchedules([{
    id: 'a', title: '新简报', prompt: '新内容', time: '10:30', weekdays: [5],
    enabled: true,
  }], previous)
  assert.equal(next[0].lastFiredDay, '2026-12-15')
  assert.equal(next[0].time, '10:30')
  assert.deepEqual(next[0].weekdays, [5])
  const fresh = normalizeSchedules([{ prompt: 'x', enabled: true }], [])
  assert.match(fresh[0].id, /^schedule-/)
  assert.equal(fresh[0].time, '09:00')
})

test('a legacy routine becomes one schedule and stays readable in the old shape', () => {
  const legacy = { enabled: true, time: '09:00', prompt: '整理今天的日程', lastFiredDay: '2026-12-14' }
  const schedules = normalizeSchedules(undefined, [], legacy)
  assert.equal(schedules.length, 1)
  assert.equal(schedules[0].time, '09:00')
  assert.equal(schedules[0].prompt, '整理今天的日程')
  assert.deepEqual(legacyRoutine(schedules[0]), legacy)
  assert.equal(legacyRoutine(undefined), null)
  assert.deepEqual(normalizeLegacyRoutine({ enabled: false, time: 'bad', prompt: 'p' }, legacy),
    { enabled: false, time: '09:00', prompt: 'p', lastFiredDay: '2026-12-14' })
})

test('only due tasks are selected for the current local day', () => {
  // 2026-12-15 is a Tuesday (ISO weekday 2).
  const now = new Date(2026, 11, 15, 9, 0)
  const base = { enabled: true, time: '09:00', weekdays: [], lastFiredDay: '' }
  const tasks = [
    { ...base, id: 'daily', prompt: '每天' },
    { ...base, id: 'weekly-tue', prompt: '周二', weekdays: [2] },
    { ...base, id: 'weekly-fri', prompt: '周五', weekdays: [5] },
    { ...base, id: 'fired', prompt: '已跑', lastFiredDay: '2026-12-15' },
    { ...base, id: 'off', prompt: '关', enabled: false },
    { ...base, id: 'empty', prompt: '  ' },
    { ...base, id: 'later', prompt: '稍后', time: '10:00' },
  ]
  assert.deepEqual(dueSchedules(tasks, now).map(task => task.id), ['daily', 'weekly-tue'])
  assert.deepEqual(dueSchedules(tasks, new Date(2026, 11, 15, 10, 0)).map(task => task.id), ['later'])
  assert.deepEqual(dueSchedules(tasks, new Date(2026, 11, 14, 9, 0)).map(task => task.id), ['daily', 'fired'])
})

test('schedule prefix carries the task title into activity rows', () => {
  assert.equal(schedulePrefix({ title: '每日简报' }), '（定时任务）每日简报\n\n')
  assert.equal(schedulePrefix({ title: '' }), '（定时任务）\n\n')
  assert.equal(schedulePrefix({}), '（定时任务）\n\n')
})

test('schedules keep their activity assignment and reject malformed activity ids', () => {
  const previous = normalizeSchedules([{
    id: 'daily', title: '简报', prompt: '旧内容', time: '09:00', weekdays: [], enabled: true,
    activityId: 'activity-job',
  }], [])
  assert.equal(previous[0].activityId, 'activity-job')
  // Legacy clients that omit activityId keep the previous assignment.
  const kept = normalizeSchedules([{ id: 'daily', title: '简报', prompt: '新内容', time: '09:00', enabled: true }], previous)
  assert.equal(kept[0].activityId, 'activity-job')
  // An explicit empty string moves it back to the shared daily-schedule activity.
  const shared = normalizeSchedules([{ id: 'daily', prompt: 'x', enabled: true, activityId: '' }], previous)
  assert.equal(shared[0].activityId, '')
  const moved = normalizeSchedules([{ id: 'daily', prompt: 'x', enabled: true, activityId: 'activity-other' }], previous)
  assert.equal(moved[0].activityId, 'activity-other')
  assert.match(scheduleProblem([{ enabled: true, time: '09:00', prompt: 'x', activityId: 12 }]), /活动标识/)
  assert.ok(scheduleProblem([{ enabled: false, time: '09:00', activityId: 'a'.repeat(81) }]))
  assert.equal(scheduleProblem([{ enabled: true, time: '09:00', prompt: 'x', activityId: 'activity-job' }]), '')
})
