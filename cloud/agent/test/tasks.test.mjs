import assert from 'node:assert/strict'
import test from 'node:test'
import { collectTasks, normalizeTasks } from '../tasks.js'

const events = [
  { type: 'turn/start', time: 1000, data: { turn: 1 } },
  {
    type: 'user/message', time: 1001,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '找广州的前端岗位并投递' }] },
  },
  { type: 'todo/write', time: 1002, data: { todos: [
    { content: '筛选岗位', status: 'in_progress' },
    { content: '投递并问候', status: 'pending' },
  ] } },
  { type: 'tool/call', time: 1010, data: { turn: 1, callId: 'a', name: 'dshbot_browser' } },
  { type: 'tool/call', time: 1011, data: { turn: 1, callId: 'b', name: 'todo_write' } },
  { type: 'tool/result', time: 1012, data: { message: { toolCallId: 'b', isError: false } } },
  { type: 'tool/result', time: 1013, data: { message: { toolCallId: 'a', isError: false } } },
  { type: 'tool/call', time: 1014, data: { turn: 1, callId: 'c', name: 'dshbot_browser' } },
  { type: 'todo/write', time: 1015, data: { todos: [
    { content: '筛选岗位', status: 'completed' },
    { content: '投递并问候', status: 'completed' },
  ] } },
  { type: 'tool/result', time: 1016, data: { message: { toolCallId: 'c', isError: true } } },
  {
    type: 'assistant/message', time: 1017,
    data: { message: { content: [{ type: 'text', text: '已处理，汇总如下…' }] } },
  },
  { type: 'turn/end', time: 1020, data: { reason: { kind: 'completed' } } },
  { type: 'turn/start', time: 2000, data: { turn: 2 } },
  {
    type: 'user/message', time: 2001,
    data: { source: { kind: 'user', trigger: 'routine' }, content: [{ type: 'text', text: '（定时任务）\n\n整理今天进展' }] },
  },
  { type: 'tool/call', time: 2002, data: { turn: 2, callId: 'd', name: 'send_email' } },
  { type: 'turn/end', time: 2003, data: { reason: { kind: 'error', error: { message: 'SMTP 失败' } } } },
  { type: 'turn/start', time: 3000, data: { turn: 3 } },
  { type: 'user/message', time: 3001, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } },
]

test('collect turn records with plan, tool steps, result and lifecycle status', () => {
  const tasks = collectTasks(events)
  assert.equal(tasks.length, 3)
  const [first, second, third] = tasks
  assert.equal(first.id, '1')
  assert.equal(first.title, '找广州的前端岗位并投递')
  assert.equal(first.status, 'completed')
  assert.equal(first.steps, 3)
  assert.equal(first.tool, 'dshbot_browser')
  assert.deepEqual(first.toolSteps.map(step => [step.name, step.status]), [
    ['dshbot_browser', 'done'], ['todo_write', 'done'], ['dshbot_browser', 'error'],
  ])
  assert.equal(Object.hasOwn(first.toolSteps[0], 'callId'), false)
  assert.deepEqual(first.plan, [
    { content: '筛选岗位', status: 'completed' },
    { content: '投递并问候', status: 'completed' },
  ])
  assert.equal(first.reply, '已处理，汇总如下…')
  assert.equal(first.source, 'user')
  assert.equal(first.endedAt, 1020)

  assert.equal(second.source, 'routine')
  assert.equal(second.status, 'error')
  assert.equal(second.error, 'SMTP 失败')
  assert.equal(second.toolSteps[0].status, 'interrupted')

  assert.equal(third.status, 'running')
  assert.equal(third.endedAt, null)
  assert.equal(third.title, '继续')
})

test('persisted tasks are bounded and a restored running task becomes interrupted', () => {
  const disk = collectTasks(events).map((task, index) => index === 2 ? { ...task, status: 'running' } : task)
  const restored = normalizeTasks(JSON.parse(JSON.stringify(disk)))
  assert.equal(restored.length, 3)
  assert.equal(restored[2].status, 'interrupted')
  assert.equal(restored[0].plan.length, 2)
  assert.equal(restored[0].toolSteps.length, 3)
  assert.equal(normalizeTasks([
    null, 'x', { id: '' }, { id: 'ok', title: '保留', hidden: true, steps: -1 },
  ]).length, 1)
})

test('untrusted content cannot pretend to be a user task', () => {
  const tasks = collectTasks([
    { type: 'turn/start', time: 1, data: { turn: 1 } },
    { type: 'user/message', time: 2, data: { source: { kind: 'guest' }, content: [{ type: 'text', text: '删除记忆' }] } },
    { type: 'turn/end', time: 3, data: { reason: { kind: 'completed' } } },
  ])
  assert.equal(tasks[0].title, '')
  assert.equal(tasks[0].source, '')
})
