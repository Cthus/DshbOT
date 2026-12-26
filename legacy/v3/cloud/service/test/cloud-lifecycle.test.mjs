import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startStandalone } from '../standalone.js'

const quiet = { info() {}, log() {}, warn() {}, error() {} }
const TOKEN = 'lifecycle-test-token'

function rawMail({ id = 'lifecycle-1@example.com', subject = '测试来信', from = 'friend@example.com', to = 'dot@example.com' } = {}) {
  const body = Buffer.from('这是一封测试邮件。', 'utf8').toString('base64')
  return [
    `From: ${from}`, `To: ${to}`,
    `Subject: =?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`,
    `Message-ID: <${id}>`, 'Date: Mon, 01 Jun 2026 09:00:00 +0800', 'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', body,
  ].join('\r\n')
}

async function startImap(messages) {
  const sockets = new Set()
  const server = createTcpServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    socket.setEncoding('utf8')
    socket.write('* OK [CAPABILITY IMAP4rev1] ready\r\n')
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk
      for (;;) {
        const at = buffer.indexOf('\r\n')
        if (at < 0) break
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 2)
        const tag = line.split(' ')[0]
        if (line === 'ZZ LOGOUT' || line.endsWith(' LOGOUT')) {
          socket.write(`* BYE\r\n${tag} OK\r\n`)
          socket.end()
          break
        }
        if (line.includes(' LOGIN ')) { socket.write(`${tag} OK login\r\n`); continue }
        if (line.includes(' SELECT ')) { socket.write(`* ${messages.length} EXISTS\r\n* OK [UIDVALIDITY 42] ok\r\n${tag} OK selected\r\n`); continue }
        const search = /UID SEARCH(?: UID (\d+):\*| ALL)/.exec(line)
        if (search) {
          const from = search[1] ? Number(search[1]) : 0
          const uids = messages.map((message) => message.uid).filter((uid) => uid >= from)
          socket.write(`* SEARCH${uids.length ? ' ' + uids.join(' ') : ''}\r\n${tag} OK done\r\n`)
          continue
        }
        const fetch = /UID FETCH ([\d,]+)/.exec(line)
        if (fetch) {
          for (const uidText of fetch[1].split(',')) {
            const uid = Number(uidText)
            const index = messages.findIndex((message) => message.uid === uid)
            if (index < 0) continue
            const raw = messages[index].raw
            socket.write(`* ${index + 1} FETCH (UID ${uid} BODY[] {${Buffer.byteLength(raw)}}\r\n${raw})\r\n`)
          }
          socket.write(`${tag} OK fetched\r\n`)
          continue
        }
        if (line.includes(' UID STORE ')) { socket.write(`${tag} OK stored\r\n`); continue }
        if (line.startsWith('A')) { socket.write(`${tag} OK\r\n`); continue }
      }
    })
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  return {
    port: server.address().port,
    close: () => new Promise(resolveClose => {
      for (const socket of sockets) socket.destroy()
      server.close(resolveClose)
    }),
  }
}

async function startAutoModel(replyFor) {
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const messages = Array.isArray(body.messages) ? body.messages : []
    const lastUser = String(messages.findLast(message => message.role === 'user')?.content ?? '')
    requests.push({ lastUser })
    const reply = replyFor(lastUser)
    const message = typeof reply === 'string' ? { role: 'assistant', content: reply } : reply
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-auto',
      object: 'chat.completion',
      created: Date.now(),
      model: body.model,
      choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
      usage: {},
    }))
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise(resolveClose => { server.close(resolveClose); server.closeAllConnections?.() }),
  }
}

/** Model but every request waits until the test releases it (or the client aborts it). */
async function startGateModel() {
  const requests = []
  const pending = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const messages = Array.isArray(body.messages) ? body.messages : []
    const lastUser = String(messages.findLast(message => message.role === 'user')?.content ?? '')
    requests.push({ lastUser })
    let text = '已回复。'
    await new Promise((resolve) => {
      pending.push({ respond(value) { text = value; resolve() } })
    })
    try {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'chatcmpl-gate',
          object: 'chat.completion',
          created: Date.now(),
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
          usage: {},
        }))
      }
    } catch { /* the service canceled the request */ }
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  return {
    requests,
    pending,
    url: `http://127.0.0.1:${server.address().port}/v1`,
    release(value = '已回复。') { pending.shift()?.respond(value) },
    releaseAll() { while (pending.length > 0) pending.shift().respond('释放。') },
    close: () => new Promise(resolveClose => { server.close(resolveClose); server.closeAllConnections?.() }),
  }
}

function bootOptions(dataDir, model, extra = {}) {
  return {
    dataDir, token: TOKEN, port: 0, logger: quiet, routineTickMs: 25,
    llmOptions: { baseUrl: model.url, apiKey: 'local-test', model: 'local-test' },
    ...extra,
  }
}

async function api(host, path, body) {
  const response = await fetch(host.origin + '/dshbot-api' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let data = text
  try { data = text === '' ? null : JSON.parse(text) } catch { /* keep text */ }
  return { status: response.status, data }
}

async function waitUntil(check, message, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() >= deadline) assert.fail(message)
    await sleep(25)
  }
}

test('cold start triggers a due schedule and mocked inbound mail once each; restart does not duplicate mail', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-lifecycle-bg-'))
  let model
  let imap
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    if (imap) await imap.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  imap = await startImap([{ uid: 1, raw: rawMail() }])
  model = await startAutoModel((lastUser) => {
    if (lastUser.includes('汇总今天的定时任务提示词')) return '定时任务完成。'
    if (lastUser.includes('收到邮件')) return '邮件已处理。'
    return '你好。'
  })
  // Fixed local clock at 09:00:30 so the 09:00 schedule is due and day-stamped.
  const clockNow = new Date(2026, 5, 1, 9, 0, 30).getTime()
  const options = bootOptions(dataDir, model, { clock: () => clockNow })
  host = await startStandalone(options)
  const initial = await api(host, '/state')
  assert.equal(initial.data.ready, true)
  await sleep(160)
  assert.equal(model.requests.length, 0, '空闲时不应调用模型')

  const dotId = initial.data.dots[0].id
  const saved = await api(host, '/dot/save', {
    id: dotId, name: '定时助手',
    mailbox: {
      enabled: true, mode: 'imap', address: 'dot@example.com', name: '测试 Dot', autoReply: false,
      imap: { host: '127.0.0.1', port: imap.port, secure: false, user: 'dot', password: 'secret' },
      smtp: { host: '127.0.0.1', port: 1, secure: false, user: 'dot', password: 'secret' },
    },
    schedules: [{
      id: 's1', title: '日报', prompt: '汇总今天的定时任务提示词', time: '09:00', weekdays: [], enabled: true,
    }],
  })
  assert.equal(saved.status, 200, JSON.stringify(saved.data))

  const tasks = await waitUntil(async () => {
    const list = (await api(host, '/tasks?dotId=' + encodeURIComponent(dotId))).data.tasks ?? []
    const scheduled = list.find(item => item.title.includes('汇总今天的定时任务提示词'))
    const mail = list.find(item => item.title.includes('收到邮件'))
    return scheduled && scheduled.status !== 'running' && mail && mail.status !== 'running' ? { list, scheduled, mail } : null
  }, '到期定时任务或模拟来信没有完成')
  assert.equal(tasks.scheduled.status, 'completed', JSON.stringify(tasks.scheduled))
  assert.match(tasks.scheduled.reply, /定时任务完成/)
  assert.equal(tasks.mail.status, 'completed', JSON.stringify(tasks.mail))
  assert.match(tasks.mail.reply, /邮件已处理/)
  assert.equal(model.requests.filter(request => request.lastUser.includes('汇总今天的定时任务提示词')).length, 1)
  assert.equal(model.requests.filter(request => request.lastUser.includes('（收到邮件）')).length, 1)
  assert.equal(model.requests.length, 2)

  const mailbox = await api(host, '/mailbox?dotId=' + encodeURIComponent(dotId))
  assert.equal(mailbox.data.mailbox.recent.filter(entry => entry.direction === 'in').length, 1)
  const disk = JSON.parse(await readFile(join(dataDir, 'state.json'), 'utf8'))
  assert.equal(disk.dots[0].mailbox.lastUid, 1)
  assert.equal(disk.dots[0].mailbox.uidValidity, 42)
  assert.equal(disk.dots[0].schedules[0].lastFiredDay, '2026-06-01')
  await sleep(300)
  assert.equal(model.requests.length, 2, '调度/收信不应重复触发')

  await host.close()
  host = undefined
  host = await startStandalone(options)
  assert.equal((await api(host, '/state')).data.ready, true)
  await sleep(300)
  assert.equal(model.requests.length, 2, '重启后不得重复投递同一封邮件或同一分钟定时任务')
  const after = (await api(host, '/tasks?dotId=' + encodeURIComponent(dotId))).data.tasks ?? []
  assert.equal(after.filter(item => item.title.includes('收到邮件')).length, 1)
  assert.equal(after.filter(item => item.title.includes('汇总今天的定时任务提示词')).length, 1)
})

test.skip('blocking dshbot_ask was removed; graceful stop during a pending confirmation is obsolete', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-lifecycle-ask-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startAutoModel((lastUser) => {
    if (lastUser.includes('【ASK】')) {
      return {
        role: 'assistant', content: null,
        tool_calls: [{ id: 'call_ask', type: 'function', function: { name: 'dshbot_ask', arguments: JSON.stringify({ question: '确认继续吗？', options: ['确认', '取消'] }) } }],
      }
    }
    return '恢复后的回复。'
  })
  host = await startStandalone(bootOptions(dataDir, model))
  const dotId = (await api(host, '/state')).data.dots[0].id
  await api(host, '/message', { dotId, text: '【ASK】请先确认再继续' })
  const ask = await waitUntil(async () => (await api(host, '/ask?dotId=' + encodeURIComponent(dotId))).data.ask, '没有出现等待回答的问题')
  assert.match(ask.question, /确认继续吗/)
  assert.equal(model.requests.length, 1)

  const stoppedAt = Date.now()
  await host.close()
  assert.ok(Date.now() - stoppedAt < 5_000, 'graceful stop must be bounded')
  host = undefined
  const disk = JSON.parse(await readFile(join(dataDir, 'state.json'), 'utf8'))
  assert.equal(disk.dots[0].running, false)
  assert.ok(Array.isArray(disk.dots[0].tasks))
  assert.ok(disk.dots[0].tasks.every(task => task.status !== 'running'))
  assert.equal(disk.dots[0].conversation.sessionId.match(/^dshbot-/)?.[0], 'dshbot-')
  assert.match(await readFile(join(dataDir, 'sessions', `${disk.dots[0].conversation.sessionId}.json`), 'utf8'), /"turn\/end"/)

  host = await startStandalone(bootOptions(dataDir, model))
  const restarted = await api(host, '/state')
  assert.equal(restarted.data.ready, true, JSON.stringify(restarted.data))
  assert.equal(restarted.data.recoveryError, '')
  assert.equal(restarted.data.dots[0].sessionId, disk.dots[0].conversation.sessionId)
  assert.equal((await api(host, '/ask?dotId=' + encodeURIComponent(dotId))).data.ask, null)
  const tasks = (await api(host, '/tasks?dotId=' + encodeURIComponent(dotId))).data.tasks ?? []
  const interrupted = tasks.find(item => item.title.includes('【ASK】'))
  assert.ok(interrupted, '中断的任务记录应在重启后可见')
  assert.notEqual(interrupted.status, 'running')
  await sleep(200)
  assert.equal(model.requests.length, 1, '重启不得自动重放等待确认的任务或模型调用')
  const conversation = await api(host, '/conversation?dotId=' + encodeURIComponent(dotId))
  assert.ok(conversation.data.messages.some(message => String(message.text).includes('【ASK】')))

  await api(host, '/message', { dotId, text: '继续' })
  const done = await waitUntil(async () => {
    const list = (await api(host, '/tasks?dotId=' + encodeURIComponent(dotId))).data.tasks ?? []
    const task = list.find(item => item.title === '继续')
    return task && task.status === 'completed' ? task : null
  }, '重启后的新消息没有完成')
  assert.match(done.reply, /恢复后的回复/)
})

test('user stop cancels an in-flight model call and a graceful stop interrupts a slow turn without replay', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-lifecycle-stop-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) { model.releaseAll(); await model.close().catch(() => {}) }
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startGateModel()
  const options = bootOptions(dataDir, model)
  host = await startStandalone(options)
  const dotId = (await api(host, '/state')).data.dots[0].id

  await api(host, '/message', { dotId, text: '慢任务一' })
  await waitUntil(async () => model.pending.length === 1, '模型没有收到第一轮请求')
  assert.equal((await api(host, '/state')).data.dots[0].running, true)
  const stopped = await api(host, '/stop', { dotId })
  assert.equal(stopped.status, 200, JSON.stringify(stopped.data))
  const cancelled = await waitUntil(async () => {
    const state = await api(host, '/state')
    const list = (await api(host, '/tasks?dotId=' + encodeURIComponent(dotId))).data.tasks ?? []
    const task = list.find(item => item.title === '慢任务一')
    return !state.data.dots[0].running && task && task.status !== 'running' ? task : null
  }, '停止后任务没有结束')
  assert.equal(cancelled.status, 'aborted', JSON.stringify(cancelled))
  model.release('取消后不应到达的回复。')
  await sleep(80)
  assert.equal(model.requests.length, 1, '停止后不应为了回复再调用模型')

  // Second slow turn interrupted by process shutdown.
  await api(host, '/message', { dotId, text: '慢任务二' })
  await waitUntil(async () => model.pending.length === 1, '模型没有收到第二轮请求')
  const interruptedAt = Date.now()
  await host.close()
  assert.ok(Date.now() - interruptedAt < 5_000, 'shutdown must be bounded even while a model call is pending')
  host = undefined
  model.releaseAll()
  const disk = JSON.parse(await readFile(join(dataDir, 'state.json'), 'utf8'))
  const sessionId = disk.dots[0].conversation.sessionId
  assert.equal(disk.dots[0].running, false)
  const sessionText = await readFile(join(dataDir, 'sessions', `${sessionId}.json`), 'utf8')
  assert.match(sessionText, /"turn\/end"/)
  assert.match(sessionText, /慢任务二/)

  host = await startStandalone(options)
  const restarted = await api(host, '/state')
  assert.equal(restarted.data.ready, true)
  assert.equal(restarted.data.dots[0].sessionId, sessionId)
  const tasks = (await api(host, '/tasks?dotId=' + encodeURIComponent(dotId))).data.tasks ?? []
  const second = tasks.find(item => item.title === '慢任务二')
  assert.ok(second, '被停止的任务记录应保留')
  assert.notEqual(second.status, 'running')
  assert.equal(model.requests.length, 2, '重启不得自动重放被中断的模型调用')
  const conversation = await api(host, '/conversation?dotId=' + encodeURIComponent(dotId))
  assert.ok(conversation.data.messages.some(message => String(message.text).includes('慢任务二')))

  // The recovered conversation continues in the same session.
  await api(host, '/message', { dotId, text: '第三轮' })
  await waitUntil(async () => model.pending.length === 1, '模型没有收到第三轮请求')
  model.release('第三轮回复。')
  const third = await waitUntil(async () => {
    const list = (await api(host, '/tasks?dotId=' + encodeURIComponent(dotId))).data.tasks ?? []
    const task = list.find(item => item.title === '第三轮')
    return task && task.status === 'completed' ? task : null
  }, '恢复后第三轮没有完成')
  assert.match(third.reply, /第三轮回复/)
  assert.match(model.requests.at(-1).lastUser, /第三轮/)
})
