import assert from 'node:assert/strict'
import test from 'node:test'
import {
  addActivity, activityById, normalizeActivities, publicActivities, removeActivity, renameActivity,
  resolveActivityId, scheduleActivityId, validActivityId,
} from '../activities.js'

test('normalizeActivities keeps only auto-created activities and drops retired built-in ids', () => {
  assert.deepEqual(normalizeActivities(undefined, { now: 1000 }), [])
  assert.deepEqual(normalizeActivities([], { now: 1000 }), [])
  const list = normalizeActivities([
    { id: 'activity-job', title: ' 求职 ', kind: 'custom', createdAt: 5, updatedAt: 6 },
    { id: 'bad id', title: 'x' },
    { id: 'activity-job', title: '重复' },
    { id: 'activity-default', title: '日常' },
    { id: 'activity-schedule', title: '每日计划' },
    { id: 'activity-trip', title: '' },
  ], { now: 1000 })
  assert.deepEqual(list.map(item => [item.id, item.title]), [
    ['activity-job', '求职'],
    ['activity-trip', '未命名活动'],
  ])
  assert.equal(list[0].createdAt, 5)
  assert.equal(list[0].updatedAt, 6)
  assert.equal(list[1].createdAt, 1000)
  assert.equal('kind' in list[0], false)
  assert.equal(publicActivities(list).length, 2)
  assert.equal('kind' in publicActivities(list)[0], false)
})

test('activities can be created, renamed and removed with schedule guard', () => {
  const base = normalizeActivities(undefined, { now: 10 })
  const added = addActivity(base, { title: '求职' }, 20)
  const id = added.activity.id
  assert.equal(validActivityId(id), true)
  assert.equal(added.activities.length, 1)
  assert.equal(activityById(added.activities, id).title, '求职')
  assert.throws(() => addActivity(base, { title: '  ' }), /请填写活动名称/)
  const renamed = renameActivity(added.activities, id, '秋招', 30)
  assert.equal(activityById(renamed.activities, id).title, '秋招')
  assert.equal(activityById(renamed.activities, id).updatedAt, 30)
  assert.throws(() => renameActivity(added.activities, 'activity-missing', 'x'), /活动不存在/)
  assert.throws(() => removeActivity(added.activities, id, [{ activityId: id }]), /还有定时任务/)
  const removed = removeActivity(added.activities, id)
  assert.equal(activityById(removed.activities, id), null)
  assert.equal(publicActivities(removed.activities).length, 0)
})

test('activity resolution falls back to the first activity, or empty when none exist', () => {
  assert.equal(resolveActivityId([], 'activity-missing'), '')
  const activities = normalizeActivities([
    { id: 'activity-job', title: '求职' },
    { id: 'activity-trip', title: '旅行' },
  ], { now: 1 })
  assert.equal(resolveActivityId(activities, 'activity-job'), 'activity-job')
  assert.equal(resolveActivityId(activities, 'activity-missing'), 'activity-job')
  assert.equal(resolveActivityId(activities, ''), 'activity-job')
  assert.equal(resolveActivityId(activities, '', 'activity-trip'), 'activity-trip')
  // No assignment on a schedule means the service auto-creates one per task.
  assert.equal(scheduleActivityId({}, activities), '')
  assert.equal(scheduleActivityId({ activityId: '' }, activities), '')
  assert.equal(scheduleActivityId({ activityId: 'activity-job' }, activities), 'activity-job')
  assert.equal(scheduleActivityId({ activityId: 'activity-gone' }, activities), '')
})
