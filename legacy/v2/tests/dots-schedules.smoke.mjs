import assert from 'node:assert/strict'
import { createSchedules, nextRun, restoreSchedules } from '../dsh-dots/schedules.js'
import { createWorkflows, restoreFlows } from '../dsh-dots/workflows.js'

const at = (day, hour, minute = 0) => +new Date(2026, 11, day, hour, minute)
let time = at(11, 8)
let items = []
let runs = []
const dots = [{ id: 'd', name: 'tester', manual: false }]
const tasks = []
let stored
const findDot = id => dots.find(d => d.id === id)
const persist = async () => { stored = JSON.stringify({ items, runs }) }
const spec = { action: 'save', name: 'weekdays', time: '09:00', days: [1,2,3,4,5], review: true,
  steps: [{ dotId: 'd', prompt: 'first' }, { dotId: 'd', prompt: 'second' }] }
let engine, scheduler
function boot() {
  engine = createWorkflows({
    findDot, flows: () => runs, findTask: id => tasks.find(task => task.id === id), persist,
    dispatch: async (_, title, prompt, routine, link) => {
      tasks.push({ ...link, prompt, status: 'running', result: 'ok' })
    },
    waitReason: dot => dot.manual ? 'manual' : tasks.some(t => t.status === 'running') ? 'busy' : '',
  })
  scheduler = createSchedules({
    schedules: () => items, flows: () => runs, findDot, now: () => time, persist,
    start: (item, origin) => engine.command({ ...item, action: 'start' }, origin),
  })
}
const change = (item, action) => scheduler.command({ id: item.id, revision: item.revision, action })
const finish = async task => { task.status = 'done'; await engine.settled(task) }
boot()
assert.equal(nextRun(spec, at(11, 9)), at(14, 9))
assert.equal(nextRun({ ...spec, days: [0] }, at(13, 9)), at(20, 9))
for (const bad of [{ time: '24:00' }, { time: '00:67' }, { days: [] }, { days: [7] }, { days: ['1'] }]) {
  await assert.rejects(scheduler.command({ ...spec, ...bad }))
}
assert.equal(items.length, 0)
let item = await scheduler.command(spec)
assert.equal(item.nextAt, at(11, 9))
await scheduler.tick()
assert.equal(tasks.length, 0)
time = at(11, 9)
await Promise.all([scheduler.tick(), scheduler.tick(), scheduler.tick()])
assert.equal(tasks.length, 1)
assert.equal(runs[0].scheduleId, item.id)
assert.equal(item.nextAt, at(14, 9))
await finish(tasks[0])
assert.equal(runs[0].status, 'review')
time = at(14, 9)
await scheduler.tick()
assert.equal(item.pendingAt, time)
time = at(15, 9)
await scheduler.tick()
assert.equal(item.merged, 1)
assert.equal(runs.length, 1)
await scheduler.dispose()
engine.dispose()
const saved = JSON.parse(stored)
items = restoreSchedules(saved.items)
runs = restoreFlows(saved.runs)
item = items[0]
boot()
await scheduler.tick()
assert.equal(tasks.length, 1)
await engine.command({ action: 'continue', id: runs[0].id, revision: runs[0].revision })
await finish(tasks[1])
dots[0].manual = true
await scheduler.tick()
assert.equal(item.pendingAt, null)
assert.equal(runs[0].status, 'queued')
assert.equal(runs[0].steps[0].attempts, 0)
assert.equal(tasks.length, 2)
await engine.drain()
assert.equal(tasks.length, 2)
dots[0].manual = false
await Promise.all([engine.drain(), engine.drain()])
assert.equal(tasks.length, 3)
assert.equal(runs[0].status, 'running')
await assert.rejects(change(item, 'run'))
time = at(16, 9)
await scheduler.tick()
await change(item, 'skip')
assert.equal(item.pendingAt, null)
const stale = { ...item }
await change(item, 'pause')
await assert.rejects(change(stale, 'resume'))
time = at(17, 9)
await scheduler.tick()
assert.equal(item.nextAt, null)
await change(item, 'resume')
assert.equal(item.nextAt, at(18, 9))
time = at(18, 10)
await scheduler.tick()
assert.equal(item.skippedAt, at(18, 9))
assert.equal(item.nextAt, at(21, 9))
time = at(21, 9, 25)
await scheduler.tick()
assert.equal(item.pendingAt, at(21, 9))
await change(item, 'delete')
assert.equal(items.length, 0)
assert.equal(runs.length, 2)

// Queue ordering and cancellation work independently of the schedule.
const queuedA = await engine.command({ ...spec, action: 'start' })
const queuedB = await engine.command({ ...spec, action: 'start' })
assert.equal(queuedA.status, 'queued')
await finish(tasks[2])
await engine.drain()
assert.equal(queuedA.status, 'running')
assert.equal(queuedB.status, 'queued')
await engine.command({ id: queuedB.id, action: 'cancel', revision: queuedB.revision })
await finish(tasks[3])
await engine.drain()
assert.equal(queuedB.status, 'cancelled')
assert.equal(tasks.length, 4)

const longPause = await scheduler.command(spec)
assert.equal(longPause.nextAt, at(22, 9))
time = at(25, 9, 5)
await scheduler.tick()
assert.equal(longPause.skippedAt, at(22, 9))
assert.equal(runs[0].scheduledAt, at(25, 9))
assert.equal(longPause.nextAt, at(28, 9))
await scheduler.tick()
assert.equal(tasks.length, 5)
console.log('Schedules: calendar, recovery, deduplication, overlap, pause, cancellation and queue order OK')
