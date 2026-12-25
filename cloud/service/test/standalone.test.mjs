import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startStandalone } from '../standalone.js'

const quiet = { info() {}, log() {}, warn() {}, error() {} }

function toolCall(id, name, args) {
  return {
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  }
}

test('the standalone service runs without DSH, tools, memory, mail, ask and restart', async (t) => {
  const requests = []
  const model = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push(body)
    const messages = Array.isArray(body.messages) ? body.messages : []
    const lastUserIndex = messages.findLastIndex(message => message.role === 'user')
    const userText = String(messages[lastUserIndex]?.content ?? '')
    const afterUser = messages.slice(lastUserIndex + 1)
    const callsAfter = afterUser.filter(message => message.role === 'assistant'
      && Array.isArray(message.tool_calls) && message.tool_calls.length > 0).length
    let message
    if (userText.includes('记住我不吃辣')) {
      message = { role: 'assistant', content: '已记入偏好。' }
    } else if (userText.includes('【工具】')) {
      if (callsAfter === 0) {
        message = toolCall('call_todo', 'todo_write', {
          todos: [{ content: '发送汇总邮件', status: 'in_progress' }],
        })
      } else if (callsAfter === 1) {
        message = toolCall('call_mail', 'send_email', {
          to: 'me@example.com', subject: '汇总', text: '已完成。',
        })
      } else {
        message = { role: 'assistant', content: '已记录并发送汇总邮件。' }
      }
    } else if (userText.includes('【ASK】')) {
      message = { role: 'assistant', content: '已确认并继续。' }
    } else if (userText.includes('继续上一轮')) {
      message = { role: 'assistant', content: '我记得上一轮。' }
    } else {
      message = { role: 'assistant', content: '你好，我是独立运行的 Dot。' }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      created: Date.now(),
      model: body.model,
      choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }))
  })
  await new Promise(resolveListen => model.listen(0, '127.0.0.1', resolveListen))
  const modelUrl = `http://127.0.0.1:${model.address().port}/v1`
  const previousDataDir = process.env.DSHBOT_DATA_DIR
  const home = await mkdtemp(join(tmpdir(), 'dshbot-standalone-'))
  const token = 'standalone-test-token'
  const options = {
    dataDir: home, token, port: 0, logger: quiet,
    llmOptions: { baseUrl: modelUrl, apiKey: 'local-test', model: 'local-test' },
  }
  let host = await startStandalone(options)
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    await new Promise(resolveClose => model.close(resolveClose))
    await rm(home, { recursive: true, force: true }).catch(() => {})
    if (previousDataDir === undefined) delete process.env.DSHBOT_DATA_DIR
    else process.env.DSHBOT_DATA_DIR = previousDataDir
  })

  const api = async (path, body, { auth = true } = {}) => {
    const response = await fetch(host.origin + '/dshbot-api' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(auth ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let data = text
    try { data = text === '' ? null : JSON.parse(text) } catch { /* keep text */ }
    return { status: response.status, data }
  }

  const health = await fetch(host.origin + '/dshbot-health')
  assert.equal(health.status, 200)
  assert.equal((await api('/state', undefined, { auth: false })).status, 401)

  const initial = await api('/state')
  assert.equal(initial.status, 200)
  const dotId = initial.data.dots[0].id
  const saved = await api('/dot/save', {
    id: dotId, name: '独立助手',
    mailbox: { enabled: true, mode: 'local', localpart: 'assistant', name: '独立助手', autoReply: true },
  })
  assert.equal(saved.status, 200, JSON.stringify(saved.data))

  async function waitIdle() {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const state = await api('/state')
      if (!state.data.dots[0].running) return
      await sleep(80)
    }
    assert.fail('Dot 没有进入空闲状态')
  }

  async function waitTask(marker, { answerAsk = false } = {}) {
    const deadline = Date.now() + 20_000
    let asks = 0
    while (Date.now() < deadline) {
      const tasks = await api('/tasks?dotId=' + encodeURIComponent(dotId))
      const task = (tasks.data.tasks ?? []).find(item => item.title.includes(marker))
      if (task && task.status !== 'running') return { task, asks }
      if (answerAsk) {
        const pending = await api('/ask?dotId=' + encodeURIComponent(dotId))
        if (pending.data.ask) {
          assert.match(pending.data.ask.question, /确认/)
          const answered = await api('/ask/answer', {
            dotId, id: pending.data.ask.id, answer: '确认',
          })
          assert.equal(answered.status, 200)
          asks += 1
        }
      }
      await sleep(80)
    }
    assert.fail('任务没有结束：' + marker)
  }

  await api('/message', { dotId, text: '你好' })
  const greeting = await waitTask('你好')
  await waitIdle()
  assert.equal(greeting.task.status, 'completed')
  assert.match(greeting.task.reply, /独立运行的 Dot/)

  await api('/message', { dotId, text: '记住我不吃辣' })
  const remembered = await waitTask('记住我不吃辣')
  await waitIdle()
  assert.equal(remembered.task.status, 'completed')
  const memory = await api('/memory?dotId=' + encodeURIComponent(dotId))
  assert.ok(memory.data.memory.entries.some(entry => entry.kind === 'preference' && entry.text.includes('不吃辣')))

  await api('/message', { dotId, text: '【工具】请记录待办并把结果发到我的邮箱' })
  const worked = await waitTask('【工具】')
  await waitIdle()
  assert.equal(worked.task.status, 'completed')
  assert.ok(worked.task.plan.some(step => step.content === '发送汇总邮件'))
  assert.ok(worked.task.toolSteps.some(step => step.name === 'todo_write' && step.status === 'done'))
  assert.ok(worked.task.toolSteps.some(step => step.name === 'send_email' && step.status === 'done'))
  assert.match(worked.task.reply, /已记录并发送汇总邮件/)
  const mailbox = await api('/mailbox?dotId=' + encodeURIComponent(dotId))
  assert.ok(mailbox.data.mailbox.recent.some(entry => entry.direction === 'out'
    && entry.to === 'me@example.com' && entry.subject === '汇总'))

  await api('/message', { dotId, text: '【ASK】请确认后继续' })
  const asked = await waitTask('【ASK】')
  await waitIdle()
  assert.equal(asked.asks, 0)
  assert.equal(asked.task.status, 'completed')
  assert.ok(!asked.task.toolSteps.some(step => step.name === 'dshbot_ask'))
  assert.match(asked.task.reply, /已确认并继续/)

  const sessionId = (await api('/state')).data.dots[0].sessionId
  await host.close()
  host = await startStandalone(options)
  const reopened = await api('/open', { dotId })
  assert.equal(reopened.status, 200)
  assert.equal(reopened.data.sessionId, sessionId)
  const before = requests.length
  await api('/message', { dotId, text: '继续上一轮' })
  const continued = await waitTask('继续上一轮')
  await waitIdle()
  assert.equal(continued.task.status, 'completed')
  assert.match(continued.task.reply, /我记得上一轮/)
  const request = requests.slice(before).find(body => (body.messages ?? []).some(message =>
    message.role === 'user' && String(message.content).includes('继续上一轮')))
  assert.ok(request, '没有找到继续上一轮的模型请求')
  assert.ok(request.messages.some(message => message.role === 'user' && String(message.content).includes('【工具】')),
    '重启后模型上下文缺少上一轮')
  assert.ok((await api('/memory?dotId=' + encodeURIComponent(dotId))).data.memory.entries
    .some(entry => entry.text.includes('不吃辣')), '重启后记忆丢失')
})
