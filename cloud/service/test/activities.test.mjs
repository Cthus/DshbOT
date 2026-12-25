import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startStandalone } from '../standalone.js'
import { api, bootOptions, startModel, waitTaskCompleted, waitUntil } from './helpers.mjs'

function lastUserText(request) {
  const content = request.messages.findLast(message => message.role === 'user')?.content
  return typeof content === 'string' ? content : JSON.stringify(content)
}

test('activities are auto-created, isolate context, and replies can plan messages into an activity', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-activities-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel(lastUser => {
    if (lastUser.includes('活动A追问')) return 'A 追问收到'
    if (lastUser.includes('活动A消息')) return 'A 收到'
    if (lastUser.includes('这是引用回复')) return '引用收到'
    if (lastUser.includes('回到日常')) return '日常再收到'
    if (lastUser.includes('日常消息')) return '日常收到'
    return '收到。'
  })
  host = await startStandalone(bootOptions(dataDir, model))
  const dotId = (await api(host, '/state')).data.dots[0].id

  // A fresh Dot has no activities and no built-in categories.
  const listed = await api(host, '/activities?dotId=' + encodeURIComponent(dotId))
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.data.activities, [])
  assert.equal(listed.data.activeActivityId, '')
  assert.equal((await api(host, `/recent?dotId=${dotId}`)).status, 404)

  // The first message auto-creates an activity named after the message.
  assert.equal((await api(host, '/message', { dotId, text: '日常消息' })).status, 200)
  const dailyTask = await waitTaskCompleted(host, dotId, '日常消息')
  assert.equal(dailyTask.status, 'completed')
  const afterFirst = await api(host, '/state')
  assert.equal(afterFirst.data.dots[0].activities.length, 1)
  const firstActivity = afterFirst.data.dots[0].activities[0]
  assert.equal(firstActivity.title, '日常消息')
  assert.equal(dailyTask.activityId, firstActivity.id)
  assert.equal(afterFirst.data.dots[0].activeActivityId, firstActivity.id)

  // A second activity can be created, renamed and listed.
  const created = await api(host, '/activities/save', { dotId, title: '求职' })
  assert.equal(created.status, 200)
  const customId = created.data.activity.id
  assert.match(customId, /^activity-/)
  assert.equal(created.data.activities.length, 2)
  const renamed = await api(host, '/activities/save', { dotId, id: customId, title: '秋招' })
  assert.equal(renamed.status, 200)
  assert.equal(renamed.data.activity.title, '秋招')
  assert.equal((await api(host, '/activities/save', { dotId, title: '  ' })).status, 400)

  // Custom activity turn: its model request must not contain the first activity's history.
  const firstCustom = await api(host, '/message', { dotId, activityId: customId, text: '活动A消息' })
  assert.equal(firstCustom.status, 200)
  assert.equal(firstCustom.data.activityId, customId)
  const customTask = await waitTaskCompleted(host, dotId, '活动A消息')
  assert.equal(customTask.status, 'completed')
  assert.equal(customTask.activityId, customId)
  const customRequest = model.requests.find(request => lastUserText(request).includes('活动A消息'))
  assert.equal(customRequest.messages.length, 2, '新活动第一轮只有系统提示和本轮消息')
  assert.ok(!JSON.stringify(customRequest.messages).includes('日常收到'))

  // Same activity keeps its own history.
  await api(host, '/message', { dotId, activityId: customId, text: '活动A追问' })
  await waitTaskCompleted(host, dotId, '活动A追问')
  const followRequest = model.requests.find(request => lastUserText(request).includes('活动A追问'))
  assert.equal(followRequest.messages.length, 4)
  assert.ok(JSON.stringify(followRequest.messages.slice(1, -1)).includes('活动A消息'))
  assert.ok(!JSON.stringify(followRequest.messages).includes('日常收到'))

  const defaultRecent = await api(host, `/recent?dotId=${dotId}&sessionId=${encodeURIComponent((await api(host, '/state')).data.dots[0].sessionId)}&activityId=${encodeURIComponent(firstActivity.id)}`)
  assert.equal(defaultRecent.status, 200)
  assert.deepEqual(defaultRecent.data.rows.map(row => row.activityId), [firstActivity.id])
  assert.match(defaultRecent.data.rows[0].messages[0].text, /日常消息/)
  const customRecent = await api(host, `/recent?dotId=${dotId}&activityId=${encodeURIComponent(customId)}`)
  assert.deepEqual(customRecent.data.rows.map(row => row.title), ['活动A追问', '活动A消息'])
  const customConversation = await api(host, `/conversation?dotId=${dotId}&activityId=${encodeURIComponent(customId)}`)
  assert.deepEqual(customConversation.data.messages.map(entry => entry.text),
    ['活动A消息', 'A 收到', '活动A追问', 'A 追问收到'])

  // Reply quoting a message from the first activity, planned into the custom activity.
  const firstTurn = defaultRecent.data.rows[0].id
  const quoted = await api(host, '/message', {
    dotId, activityId: customId, text: '这是引用回复',
    replyTo: { turn: firstTurn, activityId: customId },
  })
  assert.equal(quoted.status, 200, JSON.stringify(quoted.data))
  assert.equal(quoted.data.activityId, customId)
  await waitTaskCompleted(host, dotId, '这是引用回复')
  const quoteRequest = model.requests.find(request => lastUserText(request).includes('这是引用回复'))
  assert.equal(quoteRequest.messages.length, 6)
  assert.ok(!JSON.stringify(quoteRequest.messages.slice(1, -1)).includes('日常收到'))
  assert.ok(JSON.stringify(quoteRequest.messages.slice(1, -1)).includes('活动A消息'))
  assert.match(lastUserText(quoteRequest), /原消息摘要如下/)
  assert.match(lastUserText(quoteRequest), /日常收到/)
  const afterQuote = await api(host, `/recent?dotId=${dotId}&activityId=${encodeURIComponent(customId)}`)
  assert.match(afterQuote.data.rows[0].messages[0].replyTo.excerpt, /日常收到/)

  // Reply without an explicit destination lands in the replied message's activity.
  const back = await api(host, '/message', {
    dotId, activityId: customId, text: '回到日常', replyTo: { turn: firstTurn },
  })
  assert.equal(back.status, 200, JSON.stringify(back.data))
  assert.equal(back.data.activityId, firstActivity.id)
  const backTask = await waitTaskCompleted(host, dotId, '回到日常')
  assert.equal(backTask.activityId, firstActivity.id)
  const backRequest = model.requests.find(request => lastUserText(request).includes('回到日常'))
  assert.equal(backRequest.messages.length, 4)
  assert.ok(JSON.stringify(backRequest.messages.slice(1, -1)).includes('日常收到'))
  assert.ok(!JSON.stringify(backRequest.messages).includes('活动A消息'))

  const defaultTasks = (await api(host, `/tasks?dotId=${dotId}&activityId=${encodeURIComponent(firstActivity.id)}`)).data.tasks
  assert.deepEqual(defaultTasks.map(task => task.title), ['日常消息', '回到日常'])
  const customTasks = (await api(host, `/tasks?dotId=${dotId}&activityId=${encodeURIComponent(customId)}`)).data.tasks
  assert.deepEqual(customTasks.map(task => task.title), ['活动A消息', '活动A追问', '这是引用回复'])
  const activityView = await api(host, `/activity?dotId=${dotId}&activityId=${encodeURIComponent(customId)}`)
  assert.deepEqual(activityView.data.rows.map(row => row.title), ['活动A消息', '活动A追问', '这是引用回复'])
  assert.ok(activityView.data.activities.some(item => item.id === customId && item.title === '秋招'))

  // Guards: unknown activity or reply target is rejected.
  assert.equal((await api(host, '/message', { dotId, activityId: 'activity-missing', text: 'x' })).status, 404)
  assert.equal((await api(host, '/message', {
    dotId, activityId: firstActivity.id, text: 'x', replyTo: { turn: 9999 },
  })).status, 400)

  // A schedule assigned to the custom activity blocks deleting it until moved.
  const saved = await api(host, '/dot/save', {
    id: dotId, name: 'Dot',
    schedules: [{
      id: 's1', title: '投递', prompt: '投递简历', time: '09:00', weekdays: [], enabled: true, activityId: customId,
    }],
  })
  assert.equal(saved.status, 200, JSON.stringify(saved.data))
  assert.equal(saved.data.dot.schedules[0].activityId, customId)
  assert.equal((await api(host, '/dot/save', {
    id: dotId, name: 'Dot',
    schedules: [{ id: 's1', title: '投递', prompt: '投递简历', time: '09:00', enabled: true, activityId: 'activity-missing' }],
  })).status, 400)
  const blocked = await api(host, '/activities/delete', { dotId, id: customId })
  assert.equal(blocked.status, 400)
  assert.match(blocked.data.error, /定时任务/)
  await api(host, '/dot/save', {
    id: dotId, name: 'Dot',
    schedules: [{ id: 's1', title: '投递', prompt: '投递简历', time: '09:00', enabled: false, activityId: '' }],
  })
  const removed = await api(host, '/activities/delete', { dotId, id: customId })
  assert.equal(removed.status, 200)
  assert.deepEqual(removed.data.activities.map(item => item.id), [firstActivity.id])
})

test('daily schedules auto-create one activity per task and reuse it across runs', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-activities-schedules-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel(lastUser => {
    if (lastUser.includes('整理早报')) return '早报完成'
    if (lastUser.includes('整理晚报')) return '晚报完成'
    if (lastUser.includes('投递跟进')) return '跟进完成'
    return '收到。'
  })
  let clockNow = new Date(2026, 5, 1, 9, 0, 30).getTime()
  host = await startStandalone(bootOptions(dataDir, model, { clock: () => clockNow }))
  const dotId = (await api(host, '/state')).data.dots[0].id
  const custom = await api(host, '/activities/save', { dotId, title: '求职' })
  const customId = custom.data.activity.id

  // Two daily schedules without activityId each get their own auto-created activity.
  const saved = await api(host, '/dot/save', {
    id: dotId, name: 'Dot',
    schedules: [
      { id: 'morning', title: '早报', prompt: '整理早报', time: '09:00', weekdays: [], enabled: true },
      { id: 'evening', title: '晚报', prompt: '整理晚报', time: '09:01', weekdays: [], enabled: true },
      { id: 'job', title: '求职跟进', prompt: '投递跟进', time: '09:02', weekdays: [], enabled: true, activityId: customId },
    ],
  })
  assert.equal(saved.status, 200, JSON.stringify(saved.data))
  const morning = await waitTaskCompleted(host, dotId, '整理早报')
  assert.notEqual(morning.activityId, customId)

  clockNow = new Date(2026, 5, 1, 9, 1, 30).getTime()
  const evening = await waitTaskCompleted(host, dotId, '整理晚报')
  assert.notEqual(evening.activityId, customId)
  assert.notEqual(evening.activityId, morning.activityId)

  clockNow = new Date(2026, 5, 1, 9, 2, 30).getTime()
  const job = await waitTaskCompleted(host, dotId, '投递跟进')
  assert.equal(job.activityId, customId)
  const jobRequest = model.requests.find(request => lastUserText(request).includes('投递跟进'))
  const jobHistory = JSON.stringify(jobRequest.messages.slice(1, -1))
  assert.ok(!jobHistory.includes('整理早报'))
  assert.ok(!jobHistory.includes('整理晚报'))

  const state = (await api(host, '/state')).data.dots[0]
  const byId = Object.fromEntries(state.activities.map(item => [item.id, item]))
  assert.equal(byId[morning.activityId].title, '早报')
  assert.equal(byId[evening.activityId].title, '晚报')
  assert.equal(byId[customId].title, '求职')
  assert.equal(state.schedules.find(task => task.id === 'morning').activityId, morning.activityId)

  const sharedTasks = (await api(host, `/tasks?dotId=${dotId}&activityId=${encodeURIComponent(morning.activityId)}`)).data.tasks
  assert.deepEqual(sharedTasks.map(task => task.title), ['（定时任务）早报\n\n整理早报'])
  assert.ok(sharedTasks.every(task => task.activityId === morning.activityId))
  const morningRecent = await waitUntil(async () => {
    const page = await api(host, `/recent?dotId=${dotId}&activityId=${encodeURIComponent(morning.activityId)}`)
    return page.data.rows?.length === 1 ? page.data : null
  }, '早报活动应包含定时任务记录')
  assert.ok(morningRecent.rows.every(row => row.activityId === morning.activityId))
  assert.ok(morningRecent.rows.every(row => row.messages[0].scheduled === true))

  // Next day the same task reuses its activity and sees the previous run's context.
  clockNow = new Date(2026, 5, 2, 9, 0, 30).getTime()
  await waitUntil(() => model.requests.filter(request => lastUserText(request).includes('整理早报')).length >= 2,
    '第二天早报没有执行')
  const secondMorning = model.requests.filter(request => lastUserText(request).includes('整理早报')).at(-1)
  assert.match(JSON.stringify(secondMorning.messages.slice(1, -1)), /整理早报/)
  assert.match(JSON.stringify(secondMorning.messages.slice(1, -1)), /早报完成/)
  const after = (await api(host, '/state')).data.dots[0]
  assert.equal(after.activities.filter(item => item.title === '早报').length, 1)
  assert.equal(after.schedules.find(task => task.id === 'morning').activityId, morning.activityId)
})

test('Dot auto-creates and switches activities mid-turn through dshbot_activity', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-activities-tool-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  let createCalled = false
  let switchCalled = false
  let firstActivityId = ''
  model = await startModel(lastUser => {
    if (lastUser.includes('开始新话题') && !createCalled) {
      createCalled = true
      return {
        role: 'assistant', content: '',
        tool_calls: [{
          id: 'call_create', type: 'function',
          function: { name: 'dshbot_activity', arguments: JSON.stringify({ action: 'create', title: '旅行计划' }) },
        }],
      }
    }
    if (lastUser.includes('切回刚才的话题') && !switchCalled) {
      switchCalled = true
      return {
        role: 'assistant', content: '',
        tool_calls: [{
          id: 'call_switch', type: 'function',
          function: { name: 'dshbot_activity', arguments: JSON.stringify({ action: 'switch', activityId: firstActivityId }) },
        }],
      }
    }
    if (lastUser.includes('开始新话题')) return '已切到旅行计划。'
    if (lastUser.includes('切回刚才的话题')) return '已切回原来的活动。'
    return '收到。'
  })
  host = await startStandalone(bootOptions(dataDir, model))
  const dotId = (await api(host, '/state')).data.dots[0].id

  // First message auto-creates activity A; the model opens activity B mid-turn.
  const first = await api(host, '/message', { dotId, text: '开始新话题：想去日本' })
  assert.equal(first.status, 200, JSON.stringify(first.data))
  firstActivityId = first.data.activityId
  await waitTaskCompleted(host, dotId, '开始新话题')
  const afterCreate = await waitUntil(async () => {
    const list = (await api(host, '/activities')).data
    return list.activities.length === 2 && list.activeActivityId !== firstActivityId ? list : null
  }, 'Dot 应自动新建并切换到旅行计划活动')
  const trip = afterCreate.activities.find(item => item.title === '旅行计划')
  assert.ok(trip)
  assert.equal(afterCreate.activeActivityId, trip.id)

  // The whole turn moved to the new activity, including the user message and reply.
  const tripRecent = await waitUntil(async () => {
    const page = await api(host, `/recent?dotId=${dotId}&activityId=${encodeURIComponent(trip.id)}`)
    return page.data.rows?.length === 1 ? page.data : null
  }, '新活动应包含本轮对话')
  assert.match(tripRecent.rows[0].title, /开始新话题/)
  assert.ok(JSON.stringify(tripRecent.rows[0].messages).includes('已切到旅行计划'))
  assert.ok(tripRecent.rows.every(row => row.activityId === trip.id))
  const oldRecent = await api(host, `/recent?dotId=${dotId}&activityId=${encodeURIComponent(firstActivityId)}`)
  assert.equal(oldRecent.data.rows.length, 0)

  // A later turn can switch back to the earlier activity through the tool.
  const back = await api(host, '/message', { dotId, activityId: trip.id, text: '切回刚才的话题' })
  assert.equal(back.status, 200, JSON.stringify(back.data))
  await waitTaskCompleted(host, dotId, '切回刚才的话题')
  await waitUntil(async () => {
    const list = (await api(host, '/activities')).data
    return list.activeActivityId === firstActivityId ? list : null
  }, 'Dot 应切回原来的活动')
  const backRecent = await waitUntil(async () => {
    const page = await api(host, `/recent?dotId=${dotId}&activityId=${encodeURIComponent(firstActivityId)}`)
    return page.data.rows?.length === 1 ? page.data : null
  }, '原活动应包含切回后的一轮')
  assert.match(backRecent.rows[0].title, /切回刚才的话题/)
  assert.equal((await api(host, '/state')).data.dots[0].activities.length, 2)
})

test('retired built-in categories migrate into one history activity', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-activities-migrate-'))
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  await mkdir(join(dataDir, 'sessions'), { recursive: true })
  await writeFile(join(dataDir, 'sessions', 'dshbot-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.json'), JSON.stringify({
    version: 1, id: 'dshbot-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', createdAt: 1, updatedAt: 1, seq: 4, turn: 1,
    header: { id: 'dshbot-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', title: '', createdAt: 1 },
    events: [
      { seq: 1, time: 1, type: 'turn/start', data: { turn: 1, activityId: 'activity-default' } },
      { seq: 2, time: 1, type: 'user/message', data: { content: [{ type: 'text', text: '旧消息' }], source: { kind: 'user' }, activityId: 'activity-default' } },
      { seq: 3, time: 2, type: 'assistant/message', data: { turn: 1, step: 1, activityId: 'activity-schedule', message: { role: 'assistant', content: [{ type: 'text', text: '旧回复' }] } } },
      { seq: 4, time: 2, type: 'turn/end', data: { turn: 1, activityId: 'activity-default', reason: { kind: 'completed' } } },
    ],
    activityMessages: {},
  }))
  await writeFile(join(dataDir, 'state.json'), JSON.stringify({
    version: 3,
    dots: [{
      id: 'dot-old',
      name: '旧助手',
      greet: false,
      chat: false,
      conversation: { dotId: 'dot-old', sessionId: 'dshbot-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
      activities: [
        { id: 'activity-default', title: '日常', kind: 'default' },
        { id: 'activity-schedule', title: '每日计划', kind: 'schedule' },
        { id: 'activity-job', title: '求职', kind: 'custom' },
      ],
      transcript: [
        { role: 'user', text: '旧消息', activityId: 'activity-default', at: 1 },
        { role: 'assistant', text: '旧回复', activityId: 'activity-schedule', at: 2 },
      ],
      createdAt: 1,
    }],
    archivedDots: [],
    detachedConversations: [],
  }))
  host = await startStandalone(bootOptions(dataDir, null))
  const list = await api(host, '/activities')
  assert.deepEqual(list.data.activities.map(item => [item.id, item.title]), [
    ['activity-default', '历史对话'],
    ['activity-job', '求职'],
  ])
  const conversation = await api(host, '/conversation')
  assert.deepEqual(conversation.data.messages.map(entry => entry.text), ['旧消息', '旧回复'])
  assert.ok(conversation.data.messages.every(entry => entry.activityId === 'activity-default'))
})
