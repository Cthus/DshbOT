import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { startStandalone } from '../../../cloud/service/standalone.js'

const enabled = process.env.DSHBOT_AGENT_E2E === '1'
const debug = process.env.DSHBOT_AGENT_E2E_DEBUG === '1'
const ROUTE = '/dshbot-api'
const SERVICE_TOKEN = 'agent-e2e-token'
const MARK_A = '【E2E-A】'
const MARK_B = '【E2E-B】'

/**
 * End-to-end acceptance for the generic task agent on the standalone service,
 * with DSH Web only hosting the packaged plugin and bridging the Dot API.
 *
 * A local scripted OpenAI-compatible model drives the real standalone runtime
 * (cloud/agent/runtime.js). The first task follows the BOSS 直聘 template on a
 * local mock recruitment site: search → chat → confirm through dshbot_ask →
 * apply → summary email. The second task visits a different mock site, looks
 * up an order and emails the result through the same browser/email/ask loop.
 */
test('the Dot completes a mock recruitment task and reuses the agent for an order task', { skip: !enabled && 'DSHBOT_AGENT_E2E!=1' }, async t => {
  const applications = []
  let orderVisits = 0
  const site = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/apply') {
      let body = ''
      for await (const chunk of req) body += chunk
      try { applications.push(JSON.parse(body)) } catch { applications.push({ bad: body }) }
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
      return
    }
    if (req.url?.startsWith('/orders')) orderVisits += 1
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    if (req.url?.startsWith('/orders')) {
      res.end(`<!doctype html><html><head><title>模拟商店</title></head><body>
        <h1>订单 123</h1><p>状态：已发货</p></body></html>`)
      return
    }
    res.end(`<!doctype html><html><head><title>模拟招聘站</title><style>
      html,body{margin:0;padding:0;font-family:sans-serif}
      #q{position:absolute;left:40px;top:40px;width:300px;height:40px;box-sizing:border-box}
      #search{position:absolute;left:360px;top:40px;width:100px;height:40px}
      #greet{position:absolute;left:40px;top:160px;width:400px;height:40px;box-sizing:border-box}
      #apply{position:absolute;left:460px;top:160px;width:160px;height:40px}
      #confirm{position:absolute;left:40px;top:240px;width:160px;height:40px;display:none}
      #state{position:absolute;left:40px;top:320px}
    </style></head><body>
      <h1 style="position:absolute;left:40px;top:0;margin:0;font-size:20px">模拟招聘站</h1>
      <input id="q" placeholder="搜索岗位">
      <button id="search">筛选</button>
      <input id="greet" placeholder="问候语">
      <button id="apply">投递并问候</button>
      <button id="confirm">确认投递</button>
      <div id="state">等待筛选</div>
      <script>
        const q = document.getElementById('q'), greet = document.getElementById('greet')
        const state = document.getElementById('state'), confirm = document.getElementById('confirm')
        document.getElementById('search').onclick = () => {
          state.textContent = '找到岗位：前端工程师（广州），匹配关键词 ' + q.value
        }
        document.getElementById('apply').onclick = () => {
          confirm.style.display = 'block'
          state.textContent = '请确认投递并问候'
        }
        confirm.onclick = async () => {
          await fetch('/apply', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: q.value, greeting: greet.value, job: '前端工程师（广州）' }) })
          state.textContent = '已投递：前端工程师（广州）'
          confirm.style.display = 'none'
        }
      </script>
    </body></html>`)
  })
  await new Promise(resolveListen => site.listen(0, '127.0.0.1', resolveListen))
  t.after(() => site.close())
  const siteOrigin = `http://127.0.0.1:${site.address().port}`

  const scripts = {
    A: [
      { tool: 'todo_write', input: { todos: [
        { content: '打开模拟招聘站并筛选前端岗位', status: 'in_progress' },
        { content: '确认后投递并发送问候', status: 'pending' },
        { content: '把已投递岗位汇总发到 me@example.com', status: 'pending' },
      ] } },
      { tool: 'dshbot_browser', input: { action: 'goto', text: siteOrigin + '/' } },
      { tool: 'dshbot_browser', input: { action: 'click', x: 190, y: 60 } },
      { tool: 'dshbot_browser', input: { action: 'type', text: '前端' } },
      { tool: 'dshbot_browser', input: { action: 'click', x: 410, y: 60 } },
      { tool: 'dshbot_browser', input: { action: 'click', x: 240, y: 180 } },
      { tool: 'dshbot_browser', input: { action: 'type', text: '您好，我很看好这个岗位，期待沟通。' } },
      { tool: 'dshbot_browser', input: { action: 'click', x: 540, y: 180 } },
      { tool: 'dshbot_ask', input: { question: '即将投递「前端工程师（广州）」并发送问候，确认继续吗？', options: ['确认', '取消'] } },
      { tool: 'dshbot_browser', input: { action: 'click', x: 120, y: 260 } },
      { tool: 'todo_write', input: { todos: [
        { content: '打开模拟招聘站并筛选前端岗位', status: 'completed' },
        { content: '确认后投递并发送问候', status: 'completed' },
        { content: '把已投递岗位汇总发到 me@example.com', status: 'completed' },
      ] } },
      { tool: 'send_email', input: {
        to: 'me@example.com', subject: '已投递岗位汇总',
        text: '已投递并问候：前端工程师（广州）\nhttps://mock.example/jobs/frontend',
      } },
      { text: '已完成：筛选了前端岗位，投递并问候了 1 个岗位，汇总邮件已发到 me@example.com。' },
    ],
    B: [
      { tool: 'todo_write', input: { todos: [{ content: '查看模拟商店订单 123 状态并发邮件', status: 'in_progress' }] } },
      { tool: 'dshbot_browser', input: { action: 'goto', text: siteOrigin + '/orders?id=123' } },
      { tool: 'send_email', input: {
        to: 'me@example.com', subject: '订单 123 状态', text: '订单 123 当前状态：已发货。',
      } },
      { tool: 'todo_write', input: { todos: [{ content: '查看模拟商店订单 123 状态并发邮件', status: 'completed' }] } },
      { text: '订单 123 当前状态：已发货。已把状态发到 me@example.com。' },
    ],
  }

  function currentScript(messages) {
    if (!Array.isArray(messages)) return null
    let start = -1
    let text = ''
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (message?.role !== 'user') continue
      const blocks = Array.isArray(message.content) ? message.content : [{ type: 'text', text: String(message.content ?? '') }]
      const joined = blocks.filter(block => block?.type === 'text').map(block => block.text).join('\n')
      if (joined.includes(MARK_A) || joined.includes(MARK_B)) { start = i; text = joined; break }
    }
    if (start < 0) return null
    let step = 0
    for (let i = start + 1; i < messages.length; i++) {
      if (messages[i]?.role === 'tool') step += 1
    }
    return { task: text.includes(MARK_B) ? 'B' : 'A', step }
  }

  // OpenAI-compatible scripted model for the standalone runtime. DSH Web
  // itself no longer runs the Dot agent; its own model calls get a plain
  // Anthropic SSE fallback so any DSH-side requests still complete.
  const model = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (debug) await writeFile(join(resolve(process.env.DSHBOT_AGENT_E2E_DEBUG_DIR ?? '.'), 'model-request.json'), body)
    let request
    try { request = JSON.parse(body) } catch { request = {} }
    if (req.url?.startsWith('/v1/')) {
      const selected = currentScript(request.messages)
      const script = selected ? scripts[selected.task]?.[selected.step] : null
      const browserName = Array.isArray(request.tools) && request.tools.some(tool => tool?.function?.name === 'browser_use')
        ? 'browser_use' : 'dshbot_browser'
      const toolName = script?.tool === 'dshbot_browser' ? browserName : script?.tool
      const message = script?.tool
        ? {
            role: 'assistant', content: null,
            tool_calls: [{
              id: 'call_' + randomUUID(), type: 'function',
              function: { name: toolName, arguments: JSON.stringify(script.input ?? {}) },
            }],
          }
        : { role: 'assistant', content: script?.text ?? '测试模型没有匹配到任务步骤' }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-' + randomUUID(), object: 'chat.completion', created: Date.now(), model: request.model,
        choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }))
      return
    }
    const usage = { input_tokens: 10, output_tokens: 5 }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    emit('message_start', { message: {
      id: 'msg_' + randomUUID(), role: 'assistant', type: 'message', model: request.model, content: [], usage,
    } })
    emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } })
    emit('content_block_stop', { index: 0 })
    emit('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage })
    emit('message_stop', {})
    res.end()
  })
  await new Promise(resolveListen => model.listen(0, '127.0.0.1', resolveListen))
  const modelBase = `http://127.0.0.1:${model.address().port}`
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    await new Promise(resolveClose => { model.close(resolveClose); model.closeAllConnections?.() })
  })

  const cli = resolve(process.env.DSH_REPO ?? 'D:/deepseek-harness', 'apps/cli/lib/bin.js')
  const home = await mkdtemp(join(tmpdir(), 'dshbot-agent-e2e-'))
  const profile = join(home, 'profiles', 'web')
  await mkdir(join(profile, 'node_modules'), { recursive: true })
  await symlink(resolve('.'), join(profile, 'node_modules', 'dshbot'), 'junction')
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true,
    dependencies: { dshbot: `link:${resolve('.')}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dshbot'] } },
  }))
  const dotId = 'dot-agent-e2e'
  const serviceData = join(home, 'service-data')
  await mkdir(serviceData, { recursive: true })
  await writeFile(join(serviceData, 'state.json'), JSON.stringify({
    version: 3,
    // Simulates the state produced by migrate-data for a DSH-hosted profile:
    // profile settings are kept and the service creates its own bound session.
    allowNewSession: true,
    dots: [{
      id: dotId, name: 'E2E 助手', emoji: '🧪', greet: false, chat: false, browser: true,
      mailbox: { enabled: true, mode: 'local', localpart: 'dot', name: 'E2E 助手', autoReply: true },
      routine: { enabled: false, time: '09:00', prompt: '', lastFiredDay: '' },
      createdAt: Date.now(), transcript: [],
    }],
  }))

  const browserEnvKeys = ['DSHBOT_BROWSER_URL', 'DSHBOT_BROWSER_KEY', 'DSHBOT_BROWSER_ADMIN_KEY', 'DSHBOT_BROWSER_DOT_ID', 'DSHBOT_BROWSER_ALLOW_LOCAL']
  const savedBrowserEnv = Object.fromEntries(browserEnvKeys.map(key => [key, process.env[key]]))
  for (const key of ['DSHBOT_BROWSER_URL', 'DSHBOT_BROWSER_KEY', 'DSHBOT_BROWSER_ADMIN_KEY', 'DSHBOT_BROWSER_DOT_ID']) delete process.env[key]
  process.env.DSHBOT_BROWSER_ALLOW_LOCAL = '1'
  host = await startStandalone({
    dataDir: serviceData, token: SERVICE_TOKEN, port: 0, routineTickMs: 50,
    logger: { info() {}, log() {}, warn() {}, error() {} },
    llmOptions: { baseUrl: modelBase + '/v1', apiKey: 'local-test', model: 'e2e-test' },
    maxSteps: 20,
  })
  // The standalone service must be ready before DSH Web starts bridging to it.
  for (let i = 0; i < 100; i++) {
    const response = await fetch(host.origin + '/dshbot-api/state', { headers: { authorization: `Bearer ${SERVICE_TOKEN}` } })
    if (response.status === 200) {
      const state = await response.json()
      if (state.ready === true && state.dots?.[0]?.attached === true) break
    }
    if (i === 99) assert.fail('独立服务没有就绪')
    await sleep(100)
  }

  const childEnv = {
    ...process.env,
    DSHBOT_CLOUD_URL: host.origin,
    DSHBOT_CLOUD_TOKEN: SERVICE_TOKEN,
    DSH_HOME: home,
    DEEPSEEK_API_KEY: 'local-test',
    DEEPSEEK_BASE_URL: modelBase + '/anthropic',
  }
  delete childEnv.DSHBOT_SERVER_MODE
  const child = spawn(process.execPath, [cli, 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: home, windowsHide: true,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill()
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 3000)
        child.once('exit', () => { clearTimeout(timer); resolve() })
      })
    }
    if (host) { await host.close().catch(() => {}); host = undefined }
    for (const key of browserEnvKeys) {
      if (savedBrowserEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedBrowserEnv[key]
    }
    if (debug) console.log('E2E debug home:', home)
    else await rm(home, { recursive: true, force: true }).catch(() => {})
  })

  const launchUrl = await new Promise((resolveUrl, reject) => {
    const timer = setTimeout(() => reject(new Error('DSH Web 没有启动 ' + log.slice(-500))), 60000)
    const onData = chunk => {
      log += chunk
      const match = log.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)\s/)
      if (match) { clearTimeout(timer); resolveUrl(match[1]) }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`DSH Web 退出 ${code} ${log.slice(-500)}`)) })
  })
  const origin = new URL(launchUrl).origin
  const visit = await fetch(launchUrl, { redirect: 'manual' })
  const cookie = visit.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  assert.ok(cookie, 'DSH login did not return a cookie')

  async function api(path, body) {
    const response = await fetch(origin + ROUTE + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(30000),
      headers: {
        cookie, origin, 'x-dshbot-browser': '1',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let data = null
    try { data = text === '' ? null : JSON.parse(text) } catch { data = text }
    if (!response.ok) throw new Error(`${path} ${response.status} ${text.slice(0, 300)}`)
    return data
  }

  // Wait until the plugin route is ready.
  let ready = false
  for (let i = 0; i < 120 && !ready; i++) {
    try { await api('/state'); ready = true } catch { await sleep(500) }
  }
  assert.ok(ready, 'dshbot API did not become ready ' + log.slice(-500))

  async function waitForTask(marker, answerAsks) {
    const deadline = Date.now() + 120000
    let answers = 0
    while (Date.now() < deadline) {
      const { tasks } = await api('/tasks')
      const task = (tasks ?? []).find(item => item.title.includes(marker))
      if (task && task.status !== 'running') {
        assert.equal(task.status, 'completed', JSON.stringify({ task, log: log.slice(-500) }))
        return { task, answers }
      }
      const { ask } = await api('/ask')
      if (ask) {
        if (!answerAsks) assert.fail('unexpected question: ' + ask.question)
        assert.match(ask.question, /确认/)
        assert.deepEqual(ask.options, ['确认', '取消'])
        await api('/ask/answer', { dotId, id: ask.id, answer: '确认' })
        answers += 1
      }
      await sleep(250)
    }
    assert.fail('task did not finish: ' + marker + ' ' + log.slice(-500))
  }

  async function waitIdle() {
    for (let i = 0; i < 80; i++) {
      const state = await api('/state')
      if (!state.dots[0].running) return
      await sleep(250)
    }
    assert.fail('Dot stayed busy')
  }

  await api('/message', { dotId, text: `${MARK_A} 请在模拟招聘站筛选「前端」岗位，投递并问候，然后把已投递岗位汇总发到 me@example.com。` })
  const first = await waitForTask(MARK_A, true)
  await waitIdle()
  assert.equal(first.answers, 1)
  assert.equal(first.task.status, 'completed')
  assert.ok(first.task.plan.some(step => step.content.includes('投递并发送问候')),
    'task plan missing: ' + JSON.stringify(first.task))
  assert.ok(first.task.toolSteps.some(step => step.name === 'dshbot_ask'))
  assert.ok(first.task.toolSteps.some(step => step.name === 'send_email'))
  assert.equal(first.task.toolSteps.find(step => step.name === 'dshbot_ask').status, 'done')

  await api('/message', { dotId, text: `${MARK_B} 帮我查一下模拟商店订单 123 的状态，并发邮件告诉我。` })
  const second = await waitForTask(MARK_B, false)
  await waitIdle()
  assert.equal(second.answers, 0)
  assert.equal(second.task.status, 'completed')
  assert.ok(second.task.toolSteps.some(step => step.name === 'dshbot_browser' || step.name === 'browser_use'))
  assert.ok(second.task.toolSteps.some(step => step.name === 'send_email'))

  const applied = await (async () => {
    for (let i = 0; i < 40; i++) {
      const found = applications.find(entry => entry.job === '前端工程师（广州）')
      if (found) return found
      await sleep(100)
    }
    return applications[0]
  })()
  assert.deepEqual(applied, {
    query: '前端', greeting: '您好，我很看好这个岗位，期待沟通。', job: '前端工程师（广州）',
  })
  assert.ok(orderVisits > 0, 'the second task never visited the order page')
  const mailbox = await api('/mailbox?dotId=' + encodeURIComponent(dotId))
  const outbound = mailbox.mailbox.recent.filter(entry => entry.direction === 'out' && entry.to === 'me@example.com')
  assert.ok(outbound.some(entry => entry.subject === '已投递岗位汇总' && entry.text.includes('前端工程师')))
  assert.ok(outbound.some(entry => entry.subject === '订单 123 状态' && entry.text.includes('已发货')))
  await api('/dot/save', { id: dotId, name: 'E2E 助手', browser: false })
})
