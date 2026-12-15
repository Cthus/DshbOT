import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { apply } from '../dsh-dots/index.js'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dots-tg-'))
const directory = join(process.env.DSH_HOME, 'storages', 'dsh-dots')
const config = join(directory, 'telegram.json')
const token = '888888:FAKE_TEST_TOKEN_NOT_FOR_REAL_USE'
const sent = []
const documents = []
const report = join(process.env.DSH_HOME, 'report.pdf')
const cards = []
const answers = []
let onAck
function tap(data, from = 123) {
  const id = String(updateId++)
  updates.push({ update_id: Number(id), callback_query: { id, data, from: { id: from },
    message: { chat: { type: 'private', id: 123 }, from: { id: 888888, is_bot: true } } } })
}
const button = name => cards.at(-1).reply_markup?.inline_keyboard.flat().find(b => b.text === name)?.callback_data
const offsets = []
const prompts = []
const agents = new Map()
const headers = { 'x-dots-telegram': '1' }
let updates = []
let failOnce = false
let handler
let dispose
let updateId = 100
function incoming(text, patch = {}) {
  const update = { update_id: updateId++, message: {
    text, date: Math.floor(Date.now() / 1000), chat: { id: 123, type: 'private' }, from: { id: 123 }, ...patch,
  } }
  updates.push(update)
  return update
}
const response = result => ({ ok: true, json: async () => ({ ok: true, result }) })
// No real network: all HTTP requests from the plugin end here.
globalThis.fetch = async (url, options) => {
  if (url.endsWith('/sendDocument')) {
    assert.equal(options.body.get('chat_id'), '123')
    const doc = options.body.get('document')
    documents.push([doc.name, await doc.text()])
    return response({})
  }
  const body = JSON.parse(options.body)
  assert.equal(options.redirect, 'error')
  if (url.endsWith('/getUpdates')) {
    assert.deepEqual(body.allowed_updates, ['message', 'callback_query'])
    offsets.push(body.offset)
    await sleep(12, undefined, { signal: options.signal })
    return response(updates.splice(0, 10))
  }
  if (url.endsWith('/answerCallbackQuery')) {
    answers.push(body)
    if (onAck) { const fn = onAck; onAck = null; await fn() }
    return response(true)
  }
  assert.ok(url.endsWith('/sendMessage'))
  assert.equal(String(body.chat_id), '123')
  if (failOnce) { failOnce = false; throw Error('sensitive ' + token) }
  sent.push(body.text)
  cards.push(body)
  return response({ message_id: sent.length })
}
function boot() {
  const cleanups = []
  apply({
    effect(fn) { cleanups.push(fn()) },
    logger: { warn() {} },
    get: () => undefined,
    webServer: { register(entry) { if (entry.path === '/dots-api') handler = entry.handler } },
    agents: {
      get: id => agents.get(id),
      async create({ sessionId }) {
        let result = 'answer'
        const idle = Promise.withResolvers()
        const agent = {
          followup(message) {
            const text = message.content[0].text
            prompts.push(text)
            result = text.includes('long') ? '😀'.repeat(2000) : 'answer ' + text
            if (!text.includes('wait')) idle.resolve()
          },
          cancel() { idle.resolve() },
          whenIdle: () => idle.promise,
          session: {
            deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: result }] }],
            snapshotEvents: () => [
              { type: 'deliverables/presented', data: { files: [report, config, join(directory, 'private.txt'),
                join(process.env.DSH_HOME, '.hidden.txt')].map(path => ({ path })) } },
              { type: 'turn/end', data: { reason: { kind: 'completed' } } }],
          },
        }
        agents.set(sessionId, agent)
        return { agent }
      },
    },
  })
  dispose = async () => { for (const fn of cleanups) await fn?.() }
}
async function call(path, body, expected = 200, auth = headers, kind = 'owner') {
  let result, code
  await handler({ url: '/dots-api' + path, method: body ? 'POST' : 'GET', headers: auth,
    async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)) } },
  { writeHead(status) { code = status }, end(raw) { result = JSON.parse(raw) } }, { principal: { kind } })
  assert.equal(code, expected, JSON.stringify(result).slice(0, 80))
  assert.ok(!JSON.stringify(result).includes(token))
  return result
}
async function until(fn) {
  for (let i = 0; i < 300; i++) {
    if (await fn()) return
    await sleep(15)
  }
  assert.fail('condition timed out')
}
const reload = () => call('/telegram', { action: 'reload' })
boot()
try {
  const dot = (await call('/dot', { name: 'Test' })).dot
  const key = dot.id.slice(4, 12)
  const privateDot = (await call('/dot', { name: 'local only' })).dot
  const local = (await call('/task', { dotId: dot.id, prompt: 'web only' })).task
  const grant = { action: 'grant', id: dot.id, enabled: true }
  assert.equal((await reload()).status, 'off')
  await writeFile(config, '{}')
  assert.equal((await reload()).status, 'invalid')
  await writeFile(config, JSON.stringify({ token, userId: '123' }))
  assert.equal((await reload()).status, 'ready')
  await call('/telegram', grant, 403, {})
  await call('/telegram', grant, 403, headers, 'api')
  await call('/telegram', grant, 403, { ...headers, 'sec-fetch-site': 'cross-site' })
  assert.equal(offsets.length, 0)
  await call('/telegram', grant)
  incoming('not owner', { from: { id: 456 } })
  incoming('group', { chat: { type: 'group', id: 123 } })
  incoming('bot', { from: { id: 123, is_bot: true } })
  incoming('forwarded', { forward_origin: { type: 'user' } })
  incoming('stale', { date: 1 })
  incoming('/dots')
  incoming('/use ' + key)
  incoming('/run ' + privateDot.id.slice(4, 12) + ' never')
  incoming('/result ' + local.id.slice(9,17))
  const first = incoming('hello')
  updates.push(first)
  await until(() => sent.some(text => text.includes('answer hello')))
  assert.deepEqual(prompts, ['web only', 'hello'])
  assert.equal(sent.length, 6)
  assert.ok(!sent.join('').includes('web only'))
  assert.ok(!sent.join('').includes('local only'))
  const id = sent.find(text => text.includes('已交给')).split(' ')[0]
  incoming('native reply', { reply_to_message: { from: { id: 888888, is_bot: true }, text: sent.at(-1) } })
  await until(() => sent.at(-1).includes('answer native reply'))
  assert.equal((await call('/state')).tasks.filter(t => t.fromTelegram).length, 1)
  incoming('/files ' + id)
  await until(() => sent.at(-1).includes('未开启文件取回'))
  await writeFile(report, 'version1')
  await writeFile(join(directory, 'private.txt'), 'private')
  await writeFile(join(process.env.DSH_HOME, '.hidden.txt'), 'hidden')
  await writeFile(config, JSON.stringify({ token, userId: '123', exportDir: process.env.DSH_HOME }))
  assert.equal((await reload()).fileReturn, true)
  const list = async () => {
    const count = sent.length
    incoming('/files ' + id)
    await until(() => sent.length > count)
    assert.match(sent.at(-1), /report\.pdf/)
    assert.doesNotMatch(sent.at(-1), /private|hidden|telegram\.json/)
    return sent.at(-1).split('\n').at(-1)
  }
  const stale = await list()
  await writeFile(report, 'version2')
  incoming(stale)
  await until(() => sent.at(-1).includes('取件码失效'))
  assert.equal(documents.length, 0)
  const valid = await list()
  incoming(valid)
  await until(() => documents.length === 1)
  assert.deepEqual(documents, [['report.pdf', 'version2']])
  incoming(valid)
  await until(() => sent.at(-1).includes('取件码失效'))
  assert.equal(documents.length, 1)
  incoming('unknown reference', { reply_to_message: { from: { id: 123 }, text: sent.at(-1) } })
  await until(() => sent.at(-1).includes('/help') || sent.at(-1).includes('查看已授权'))
  assert.ok(!prompts.includes('unknown reference'))
  incoming('/reply ' + id + ' long')
  await until(() => sent.some(text => text.includes('1/2')))
  incoming('/result ' + id + ' 2')
  await until(() => sent.some(text => text.includes('2/2')))
  assert.ok(sent.every(text => text.length <= 4096))
  incoming('/run ' + key + ' wait')
  await until(() => sent.filter(text => text.includes('已交给')).length === 2)
  incoming('/stop ' + sent.at(-1).split(' ')[0])
  await until(() => sent.at(-1).includes('已停止'))
  failOnce = true
  incoming('/tasks')
  await until(async () => (await call('/state')).telegram.status === 'retry')
  const count = sent.length
  await dispose()
  boot()
  await until(() => sent.length > count)
  assert.ok(offsets.at(-1) > first.update_id)
  updates.push(first)
  incoming('/dots')
  await until(() => sent.at(-1).includes('Test'))
  assert.equal(prompts.filter(text => text === 'hello').length, 1)
  const remote = (await call('/state')).tasks.find(t => t.prompt === 'hello')
  await call('/task/message', { id: remote.id, text: 'new web detail' })
  incoming('/result ' + id)
  await until(() => sent.at(-1).includes('未找到'))
  assert.ok(!sent.join('').includes('new web detail'))
  const flowHeaders = { 'x-dots-workflow': '1' }
  const run = (spec, status = 200) => call('/workflow', spec, status, flowHeaders)
  const schedule = spec => call('/schedule', spec, 200, flowHeaders)
  const spec = { name: 'Two steps', action: 'start', review: true, notifyTelegram: true,
    steps: [{ dotId: dot.id, prompt: 'long' }, { dotId: privateDot.id, prompt: 'send summary' }] }
  await run(spec, 400)
  const otherGrant = { ...grant, id: privateDot.id }
  await call('/telegram', otherGrant)
  await run({ ...spec, notifyTelegram: false, name: 'hidden flow' })
  const visible = await run(spec)
  const lookup = async ref => (await call('/state')).flows.find(f => f.id === ref.id)
  await until(() => button('下一页'))
  assert.equal((await lookup(visible)).notifyTelegram, true)
  assert.equal(button('确认交接'), undefined)
  const stop = button('停止工作流')
  tap(button('下一页'))
  await until(() => button('确认交接'))
  const confirm = button('确认交接')
  const beforeNext = prompts.length
  tap(confirm, 456)
  tap(confirm + 'invalid')
  await until(() => answers.at(-1).text.includes('失效'))
  assert.equal(prompts.length, beforeNext)
  tap(confirm)
  tap(confirm)
  await until(() => sent.some(text => text.includes('Two steps · 已完成')))
  assert.equal(prompts.length, beforeNext + 1)
  tap(stop)
  incoming('/flows')
  await until(() => sent.at(-1).includes('最近共享'))
  assert.equal(cards.at(-1).reply_markup.inline_keyboard.length, 1)
  assert.ok(!JSON.stringify(cards).includes('hidden flow'))
  assert.equal((await lookup(visible)).status, 'done')
  const shortSpec = { ...spec, name: 'Web race', steps: [{ dotId: dot.id, prompt: 'short' }, spec.steps[1]] }
  const race = await run(shortSpec)
  await until(() => button('确认交接'))
  const countBeforeRace = prompts.length
  const current = await lookup(race)
  onAck = () => run({ action: 'continue', id: current.id, revision: current.revision })
  tap(button('确认交接'))
  await until(() => sent.some(text => text.includes('Web race · 已完成')))
  assert.equal(prompts.length, countBeforeRace + 1)
  const plan = await schedule({ ...shortSpec, name: 'Weekly', action: 'save', time: '11:30', days: [5] })
  const saved = (await call('/state')).schedules.find(s => s.id === plan.id)
  assert.equal(saved.notifyTelegram, true)
  assert.equal(saved.telegramStamp, undefined)
  await schedule({ action: 'run', id: plan.id, revision: saved.revision })
  await until(() => sent.at(-1).includes('Weekly · 等待确认'))
  tap(button('停止工作流'))
  await until(() => sent.at(-1).includes('Weekly · 已停止'))
  const revoked = await run({ ...shortSpec, name: 'Revoke' })
  await until(() => sent.at(-1).includes('Revoke · 等待确认'))
  const old = button('确认交接')
  const unshared = await run({ ...shortSpec, name: 'Temporary' })
  await until(() => sent.at(-1).includes('Temporary · 等待确认'))
  const temporary = button('确认交接')
  await run({ action: 'unshare', id: unshared.id, revision: (await lookup(unshared)).revision })
  tap(temporary)
  incoming('/flows')
  await until(() => sent.at(-1).includes('最近共享'))
  assert.equal((await lookup(unshared)).status, 'review')
  assert.ok(!JSON.stringify(cards.at(-1)).includes('Temporary'))
  await call('/telegram', { ...otherGrant, enabled: false })
  await call('/telegram', otherGrant)
  tap(old)
  incoming('/flows')
  await until(() => sent.at(-1).includes('没有已授权'))
  assert.equal((await lookup(revoked)).status, 'review')
  assert.equal((await lookup(revoked)).notifyTelegram, false)
  assert.equal((await call('/state')).schedules[0].notifyTelegram, false)
  assert.ok(cards.every(card => card.text.length <= 4096))
  for (const card of cards) for (const btn of card.reply_markup?.inline_keyboard.flat() ?? []) {
    assert.ok(Buffer.byteLength(btn.callback_data) <= 64)
  }
  await call('/telegram', { ...otherGrant, enabled: false })
  console.log('Telegram workflows: pagination, scheduled runs, web race, stop, replay and revocation OK')
  await call('/telegram', { ...grant, enabled: false })
  const before = offsets.length
  await sleep(50)
  assert.equal(offsets.length, before)
  assert.ok(!(await readFile(join(directory, 'state.json'), 'utf8')).includes(token))
  console.log('Telegram: consent, private chat, dispatch, follow-up, pagination, cancellation, retries, restart and revocation OK')
} finally { await dispose() }
