import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkPresence } from '../index.js'
import { startStandalone } from '../standalone.js'
import { api, bootOptions, startModel, waitUntil } from './helpers.mjs'

// Migrated from local/dsh-plugin/test/host.test.mjs: presence policy is pure
// service logic and no longer lives in the DSH host adapter.

test('online greeting, idle conversation, quiet hours and limits', () => {
  const dot = {}
  const at = (h, m = 0) => new Date(2026, 11, 13, h, m).getTime()
  const ping = (h, m, busy = false) => checkPresence(dot, at(h, m), busy)
  assert.equal(ping(8, 0).kind, 'greet')
  assert.equal(ping(8, 0), null)
  for (let i = 1; i < 60; i++) assert.equal(ping(8, i), null)
  assert.equal(ping(9, 0, true), null)
  for (let i = 1; i < 45; i++) assert.equal(ping(9, i), null)
  const first = ping(9, 45)
  assert.equal(first.kind, 'chat')
  for (let i = 46; i < 225; i++) assert.equal(ping(9, i), null)
  assert.equal(ping(12, 45).kind, 'chat')
  for (let i = 46; i < 300; i++) assert.equal(ping(12, i), null)
  assert.equal(ping(18, 0).kind, 'greet')
  assert.equal(checkPresence({ greet: false, chat: false }, at(12), false), null)
})

test('presence asks the model for greeting/idle chat, returns the notice, and owner messages dismiss it', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-presence-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel((lastUser) => {
    if (lastUser.includes('用户刚回来')) return '晚上好呀。'
    return '那就好。'
  })
  // Fixed late evening clock: greeting is allowed and stable.
  const clockNow = new Date(2026, 11, 13, 20, 0, 0).getTime()
  host = await startStandalone(bootOptions(dataDir, model, { clock: () => clockNow }))
  const dotId = (await api(host, '/state')).data.dots[0].id

  const trigger = await api(host, '/presence', {})
  assert.equal(trigger.status, 200)
  assert.equal(trigger.data.pending, true)
  await waitUntil(() => model.requests.length === 1, '主动问候没有调用模型')
  assert.match(model.requests[0].lastUser, /用户刚回来/)
  await waitUntil(async () => !(await api(host, '/state')).data.dots[0].running, '主动问候没有结束')
  await waitUntil(async () => {
    const shown = await api(host, '/presence', {})
    return shown.data.notice?.text === '晚上好呀。' ? shown : null
  }, '主动问候回复没有成为提示')
  const shown = await api(host, '/presence', {})
  assert.equal(shown.data.pending, false)

  await api(host, '/message', { dotId, text: '还行' })
  await waitUntil(async () => {
    const tasks = (await api(host, '/tasks?dotId=' + encodeURIComponent(dotId))).data.tasks ?? []
    return tasks.some(task => task.title === '还行' && task.status === 'completed')
  }, '用户消息没有完成')
  await waitUntil(async () => {
    const next = await api(host, '/presence', {})
    return next.data.notice === null ? next : null
  }, '用户回复后主动提示没有被清除')
  assert.equal((await api(host, '/presence', {})).data.pending, false)
  // Presence is still an owner-only authenticated route.
  assert.equal((await api(host, '/presence', {}, { token: null })).status, 401)
  assert.equal((await api(host, '/presence', { dotId: 'another-dot' })).status, 404)
})
