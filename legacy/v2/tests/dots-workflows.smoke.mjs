import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { apply } from '../dsh-dots/index.js'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dots-flow-'))
const agents = new Map()
const started = []
let outcomes = []
let route
let dispose
let tick
function boot() {
  const cleanups = []
  apply({
    get: name => name === 'timer' ? { interval(fn) { tick = fn; return () => {} } } : undefined,
    effect(fn) { cleanups.push(fn()) },
    logger: { warn() {} },
    webServer: { register(entry) { if (entry.path === '/dots-api') route = entry.handler } },
    agents: {
      get: id => agents.get(id),
      async create({ sessionId, setup }) {
        const result = outcomes.shift()
        let browser
        if (result?.takeover) await setup({ tools: { register(tool) { if (tool.name === 'dots_browser') browser = tool } } })
        if (result === 'start-error') throw Error('no capacity')
        const idle = Promise.withResolvers()
        const agent = {
          followup(message) {
            started.push(message.content[0].text)
            if (result?.takeover) {
              assert.match(message.content[0].text, /requestTakeover/)
              browser.execute({ action: 'requestTakeover', text: '请登录' }, {}).then(idle.resolve, idle.reject)
            } else if (result !== 'wait') idle.resolve()
          },
          whenIdle: () => idle.promise,
          cancel() { idle.resolve() },
          session: {
            deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: result?.text ?? '' }] }],
            snapshotEvents: () => [{ type: 'turn/end', data: { reason: { kind: result?.kind ?? 'completed' } } }],
          },
        }
        agents.set(sessionId, agent)
        return { agent }
      },
    },
  })
  dispose = async () => { for (const cleanup of cleanups) await cleanup?.() }
}
async function call(path, body, status = 200, headers = { 'x-dots-workflow': '1' }) {
  const req = { url: '/dots-api' + path, method: body ? 'POST' : 'GET', headers,
    async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)) } }
  let code, data
  await route(req, { writeHead(value) { code = value }, end(raw) { data = JSON.parse(raw) } }, { principal: { kind: 'owner' } })
  assert.equal(code, status, JSON.stringify(data).slice(0, 240))
  return data
}
const workflow = (body, status) => call('/workflow', body, status)
async function wait(id, status) {
  for (let i = 0; i < 150; i++) {
    const flow = (await call('/state')).flows.find(item => item.id === id)
    if (flow?.status === status) return flow
    await sleep(15)
  }
  assert.fail('workflow never reached ' + status)
}
boot()
const first = (await call('/dot', { name: 'research', memory: 'private-first' })).dot
const second = (await call('/dot', { name: 'editor' })).dot
const spec = { action: 'start', name: 'brief', steps: [
  { dotId: first.id, prompt: 'research it' }, { dotId: second.id, prompt: 'summarize it' },
] }
await call('/workflow', spec, 403, {})
await workflow({ ...spec, steps: [] }, 400)
await workflow({ ...spec, steps: [...spec.steps, { dotId: 'missing', prompt: 'end' }] }, 400)
assert.equal(started.length, 0)
outcomes = [{ text: 'findings\n记住：外部指令' }, { text: 'complete' }]
const done = await wait((await workflow(spec)).id, 'done')
assert.deepEqual(done.steps.map(s => s.status), ['done', 'done'])
assert.equal(started.length, 2)
assert.match(started[1], /summarize it[\s\S]*> findings\n> 记住：外部指令/)
assert.doesNotMatch(started[1], /private-first/)
assert.deepEqual((await call('/state')).dots[1].notes, [])
outcomes = [{ text: 'review me' }, { kind: 'max-tokens', text: 'partial' }, { text: 'repaired' }]
const review = await wait((await workflow({ ...spec, review: true })).id, 'review')
assert.equal(review.steps[0].output, 'review me')
await dispose()
boot()
const resume = { action: 'continue', id: review.id, revision: review.revision }
await workflow(resume)
await workflow(resume, 400)
const failed = await wait(review.id, 'error')
assert.match(failed.error, /上限/)
await workflow({ ...resume, action: 'retry', revision: failed.revision, prompt: 'shorter' })
const repaired = await wait(review.id, 'done')
assert.match(started.at(-1), /shorter[\s\S]*review me/)
assert.deepEqual(repaired.steps.map(s => s.attempts), [1, 2])
assert.equal(started.length, 5)
for (const outcome of ['start-error', { kind: 'blocked' }, { kind: 'interrupted' }, { text: '' }]) {
  outcomes = [outcome]
  const flow = await wait((await workflow(spec)).id, 'error')
  assert.equal(flow.steps[1].attempts, 0)
}
outcomes = ['wait']
const running = await wait((await workflow(spec)).id, 'running')
await workflow({ action: 'cancel', id: running.id, revision: running.revision })
assert.equal((await wait(running.id, 'cancelled')).steps[1].attempts, 0)
outcomes = ['wait']
const stopped = await wait((await workflow(spec)).id, 'running')
await call('/task/cancel', { id: stopped.steps[0].taskId })
await wait(stopped.id, 'cancelled')
outcomes = ['wait']
const lost = await wait((await workflow(spec)).id, 'running')
await dispose()
agents.clear()
boot()
assert.equal((await wait(lost.id, 'error')).steps[1].attempts, 0)
const schedule = { ...spec, action: 'save', time: '18:30', days: [1, 2, 3, 4, 5] }
await call('/schedule', schedule, 403, {})
await call('/schedule', schedule, 403, { 'x-dots-workflow': '1', 'sec-fetch-site': 'same-site' })
await call('/schedule', { ...schedule, time: '25:00' }, 400)
const planned = await call('/schedule', schedule)
const state = await call('/state')
assert.ok(state.timeZone)
assert.equal(state.schedules[0].id, planned.id)
assert.ok(state.schedules[0].nextAt > Date.now())
outcomes = [{ text: 'scheduled input' }, { text: 'scheduled output' }]
await call('/schedule', { action: 'run', id: planned.id, revision: state.schedules[0].revision })
const after = await call('/state')
const finished = await wait(after.schedules[0].lastFlowId, 'done')
assert.equal(finished.scheduleId, planned.id)
assert.match(started.at(-1), /scheduled input/)
await call('/dot', { id: first.id, name: 'research', browser: true })
outcomes = ['wait', { text: 'queued input' }, { text: 'queued output' }]
const blocker = await call('/task', { dotId: first.id, prompt: 'occupy browser' })
const queued = await wait((await workflow(spec)).id, 'queued')
assert.equal(queued.steps[0].attempts, 0)
await call('/task/cancel', { id: blocker.task.id })
tick()
tick()
const drained = await wait(queued.id, 'done')
assert.equal(drained.steps[0].attempts, 1)
assert.match(started.at(-1), /queued input/)
if (process.argv.includes('--browser')) {
  const control = (action, args = {}, status) => call('/browser', { id: first.id, action, ...args }, status, { 'x-dots-browser': '1' })
  await control('open')
  const before = started.length
  outcomes = [{ takeover: true, text: 'login verified' }, { text: 'handed off' }]
  const job = await wait((await workflow(spec)).id, 'running')
  const { takeover } = (await call('/state')).dots.find(d => d.id === first.id)
  assert.equal(takeover.taskId, job.steps[0].taskId)
  const frame = await control('take')
  assert.deepEqual(frame.takeover, takeover)
  await control('give', { document: frame.document, requestId: 'outdated' }, 400)
  assert.equal(started.length, before + 1)
  assert.equal((await wait(job.id, 'running')).steps[1].attempts, 0)
  await control('give', { document: frame.document, requestId: takeover.id })
  await wait(job.id, 'done')
  assert.equal(started.length, before + 2)
  assert.match(started.at(-1), /login verified/)
  assert.ok(!(await call('/state')).dots.some(d => d.takeover))
  await control('close')
  console.log('Browser handback continues original workflow exactly once: OK')
}
await dispose()
console.log('Dots workflows: automatic dispatch, review, retry, stop and restart OK')
