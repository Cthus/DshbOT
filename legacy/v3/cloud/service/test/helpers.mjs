import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'

export const quiet = { info() {}, log() {}, warn() {}, error() {} }
export const TOKEN = 'standalone-test-token'

/** OpenAI-compatible mock model; `replyFor(lastUserContent)` returns text or an assistant message object. */
export async function startModel(replyFor = () => '收到。') {
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const messages = Array.isArray(body.messages) ? body.messages : []
    const lastUserContent = messages.findLast(message => message.role === 'user')?.content ?? ''
    const lastUser = typeof lastUserContent === 'string'
      ? lastUserContent
      : Array.isArray(lastUserContent)
        ? lastUserContent.filter(part => part?.type === 'text').map(part => part.text ?? '').join('\n')
        : ''
    requests.push({ body, messages, lastUser, lastUserContent })
    const reply = replyFor(lastUser)
    const message = typeof reply === 'string' ? { role: 'assistant', content: reply } : reply
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-routes',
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

export function bootOptions(dataDir, model, extra = {}) {
  return {
    dataDir, token: TOKEN, port: 0, logger: quiet, routineTickMs: 25,
    llmOptions: { baseUrl: model?.url ?? 'http://127.0.0.1:9/v1', apiKey: 'local-test', model: 'local-test' },
    ...extra,
  }
}

export async function api(host, path, body, { token = TOKEN } = {}) {
  const response = await fetch(host.origin + '/dshbot-api' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let data = text
  try { data = text === '' ? null : JSON.parse(text) } catch { /* keep text */ }
  return { status: response.status, data }
}

export async function waitUntil(check, message, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() >= deadline) throw new Error('等待超时：' + message)
    await sleep(20)
  }
}

export async function waitTaskCompleted(host, dotId, titleIncludes, timeoutMs = 8_000) {
  return waitUntil(async () => {
    const tasks = (await api(host, '/tasks?dotId=' + encodeURIComponent(dotId))).data.tasks ?? []
    const task = tasks.find(item => item.title.includes(titleIncludes))
    return task && task.status !== 'running' ? task : null
  }, '任务没有完成：' + titleIncludes, timeoutMs)
}
