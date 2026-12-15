import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { telegramBridge } from '../dsh-dots/telegram.js'

const configPath = join(await mkdtemp(join(tmpdir(), 'dots-notify-')), 'telegram.json')
const dots = ['11111111', '22222222', '33333333'].map(code => ({ id: 'dot-' + code, name: 'private-name' }))
const tasks = dots.map(d => ({ id: 'dot-task-' + randomUUID(), status: 'running', browser: true, dotId: d.id }))
const state = { tasks, dots, flows: [] }
const waits = new Map()
const waiting = i => {
  const item = { id: randomUUID(), viewId: randomUUID(), taskId: tasks[i].id, reason: 'private reason' }
  waits.set(dots[i].id, item)
  return item
}
const sent = []
const updates = []
let update = 0
let polls = 0
let rejectLink = false
const list = () => updates.push({ update_id: ++update, message: {
  text: '/takeovers', from: { id: 123 }, chat: { type: 'private', id: 123 }, date: Math.floor(Date.now()/1000),
} })
async function until(fn) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return
    await sleep(10)
  }
  assert.fail('missing Telegram event')
}
const bridge = telegramBridge({
  configPath, state: () => state, persist: async () => {}, takeover: id => waits.get(id),
  request: async (url, options) => {
    let result = true
    if (url.endsWith('/getUpdates')) {
      polls++
      await sleep(10, null, { signal: options.signal })
      result = updates.splice(0)
    } else {
      assert.ok(url.endsWith('/sendMessage'))
      if (rejectLink && JSON.parse(options.body).reply_markup) {
        rejectLink = false
        return { ok: false, json: async () => ({ ok: false, error_code: 400 }) }
      }
      sent.push(JSON.parse(options.body))
    }
    return { ok: true, json: async () => ({ ok: true, result }) }
  },
})
async function load(webOrigin) {
  await writeFile(configPath, JSON.stringify({ token: '123:THIS_IS_A_FAKE_TOKEN_FOR_TESTING', userId: 123, webOrigin }))
  await bridge.configure({ action: 'reload' })
  return bridge.info().takeoverLinks
}
const grant = (i, enabled = true) => bridge.configure({ action: 'grant', id: dots[i].id, enabled })
try {
  for (const invalid of [undefined, 'http://example.org', 'https://user@example.org', 'https://example.org/?token=bad',
    'https://example.org/#private', 'https://example.org/path']) assert.equal(await load(invalid), false)
  assert.equal(await load('https://dsh.example.org/'), true)
  for (const i of [0, 1, 2]) await grant(i)
  tasks[0].telegram = { grant: dots[0].telegram.grant }
  tasks[1].flowId = 'flow'
  const steps = [{ dotId: dots[1].id, taskId: tasks[1].id }, { dotId: dots[2].id }]
  const flow = { id: 'flow', steps, index: 0, status: 'running', name: 'private-flow' }
  state.flows.push(flow)
  const privateWait = waiting(0)
  const flowWait = waiting(1)
  waiting(2) // Ordinary Web task on an authorized Dot.
  await until(() => sent.length === 1)
  const start = polls
  await until(() => polls > start + 3)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].reply_markup.inline_keyboard[0][0].url, 'https://dsh.example.org/#dots-takeover=' + privateWait.viewId)
  flow.telegramStamp = bridge.subscription({ notifyTelegram: true, steps })
  await until(() => sent.length === 2)
  assert.match(sent[1].text, /共享工作流/)
  list()
  await until(() => sent.length === 3)
  assert.equal(sent.at(-1).reply_markup.inline_keyboard.length, 2)
  assert.doesNotMatch(JSON.stringify(sent), /private|33333333/)
  for (const wait of waits.values()) assert.ok(!JSON.stringify(sent).includes(wait.id))
  await grant(2, false)
  await grant(2)
  list()
  await until(() => sent.length === 4)
  assert.ok(!JSON.stringify(sent.at(-1)).includes(flowWait.viewId))
  assert.equal(await load(undefined), false)
  waiting(0)
  await until(() => sent.length === 5)
  assert.equal(sent.at(-1).reply_markup, undefined)
  await grant(0, false)
  await grant(0)
  list()
  await until(() => sent.length === 6)
  assert.match(sent.at(-1).text, /没有已授权/)
  assert.equal(await load('https://dsh.example.org'), true)
  tasks[0].telegram = { grant: dots[0].telegram.grant }
  rejectLink = true
  waiting(0)
  await until(() => sent.length === 7)
  assert.equal(rejectLink, false)
  assert.equal(sent.at(-1).reply_markup, undefined)
  console.log('Takeover notices: private task, shared workflow, deduplication, view links and revocation OK')
} finally { await bridge.dispose() }
