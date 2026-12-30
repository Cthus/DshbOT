import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  API_PREFIX,
  API_VERSION,
  ERROR_CODES,
  HEALTH_PATH,
  PRODUCT_NAME,
  ProtocolError,
  SSE_EVENTS,
  normalizeExcerpt,
  notFound,
  toErrorEnvelope,
  unauthorized,
  validateDotPatch,
  validateMemoryInput,
  validateMessageInput,
  validateScheduleInput,
  validateTopicInput,
} from '@dshbot/protocol'
import type { Message, Run } from '@dshbot/protocol'
import { runAgentTurn } from '@dshbot/agent'
import type { LlmClient } from '@dshbot/agent'
import { openDatabase } from './db/database.ts'
import { createEventHub } from './events.ts'
import { HEADER_REQUEST_ID, checkBearer, matchPath, readJson, sendJson } from './http.ts'
import { createScheduler } from './scheduler.ts'
import { createMailboxService } from './mailbox.ts'
import { createBrowserService } from './browser.ts'
import type { BrowserDriver } from './browser.ts'
import { handleBrowserMcpRequest } from './browser/mcp.ts'

export function createV4Server({
  dbPath,
  apiToken,
  llm,
  timeZone = 'Asia/Hong_Kong',
  maxSteps = 12,
  tickMs = 30000,
  browserDriver,
  browserEnv,
}: {
  dbPath: string
  apiToken: string
  llm: LlmClient
  timeZone?: string
  maxSteps?: number
  tickMs?: number
  browserDriver?: BrowserDriver
  browserEnv?: NodeJS.ProcessEnv
}) {
  const db = openDatabase(dbPath)
  db.runs.interruptRunning()

  const events = createEventHub()
  const startedAt = Date.now()
  let lastCheckAt = startedAt
  let activeAbort: AbortController | null = null
  let activeRunPromise: Promise<Run | null> | null = null

  const browser = createBrowserService({
    db,
    env: browserEnv ?? process.env,
    emit: events.emit,
    driver: browserDriver,
  })
  const mailbox = createMailboxService({
    db,
    emit: events.emit,
    onInboundMessage: (msg) => {
      if (!activeAbort) {
        try { startTurn({ triggerMessage: msg, topicId: msg.topicId ?? null }) } catch { /* ignore */ }
      }
    },
  })

  function statePayload() {
    const dot = db.dot.get()
    return {
      version: API_VERSION,
      ready: true,
      startedAt,
      lastCheckAt,
      timeZone,
      running: Boolean(activeAbort),
      latestSeq: db.messages.latestSeq(),
      dot: dot ? { ...dot, browserTransport: browser.transport() } : null,
      topics: db.topics.list(),
      schedulesCount: db.schedules.list().length,
      memoriesCount: db.memories.list().length,
    }
  }

  function startTurn({ triggerMessage, topicId }: { triggerMessage: Message; topicId: string | null }) {
    if (activeAbort) {
      throw new ProtocolError(ERROR_CODES.CONFLICT, 'Dot 正在回复中，请稍候或先停止当前任务', 409)
    }
    const controller = new AbortController()
    activeAbort = controller
    const promise = runAgentTurn({
      db,
      llm,
      emit: events.emit,
      triggerMessage,
      topicId,
      signal: controller.signal,
      maxSteps,
      services: {
        sendEmail: (args) => mailbox.send(args),
        browser: {
          status: () => browser.status(),
          liveView: () => browser.liveView(),
          listProfiles: () => browser.listProfiles(),
          useProfile: (opts) => browser.useProfile({ ...opts, actor: 'agent' }),
          execute: (input) => browser.execute({ ...input, actor: 'agent' } as Parameters<typeof browser.execute>[0]),
          runScript: (input) => browser.runScript({ ...input, actor: 'agent' }),
        },
      },
    }).finally(() => {
      if (activeAbort === controller) {
        activeAbort = null
        activeRunPromise = null
      }
    })
    activeRunPromise = promise
    return promise
  }

  const scheduler = createScheduler({
    db,
    timeZone,
    tickMs,
    onHeartbeat: () => {
      lastCheckAt = Date.now()
      events.heartbeat()
      if (!activeAbort) void mailbox.checkInbound().catch(() => {})
    },
    onFire: async (sch) => {
      if (activeAbort) return
      const label = sch.name ? `【${sch.name}】\n${sch.prompt}` : sch.prompt
      const msg = db.messages.create({
        topicId: sch.topicId ?? null,
        role: 'scheduled',
        content: label,
      })
      events.emit(SSE_EVENTS.MESSAGE_CREATED, { message: msg })
      startTurn({ triggerMessage: msg, topicId: sch.topicId ?? null })
    },
  })

  async function handleRequest(req: IncomingMessage, res: ServerResponse, requestId: string): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    const method = req.method ?? 'GET'

    if (path === HEALTH_PATH && method === 'GET') {
      return sendJson(res, 200, { plugin: PRODUCT_NAME, version: API_VERSION, ready: true }, requestId)
    }
    const liveMatch = matchPath(path, '/live/browser/:token')
    if (liveMatch && method === 'GET') {
      if (!browser.verifyLiveToken(liveMatch.token)) {
        return sendJson(res, 403, unauthorized('Live View 令牌无效或已过期').toJSON(), requestId)
      }
      const html = browser.renderLiveViewHtml()
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(html),
      })
      res.end(html)
      return
    }
    if (!path.startsWith(API_PREFIX)) {
      return sendJson(res, 404, notFound(`接口不存在：${method} ${path}`, '请检查前后端版本是否一致（v4 使用 /api/v4/*）').toJSON(), requestId)
    }
    if (!checkBearer(req, apiToken)) {
      return sendJson(res, 401, unauthorized('Bearer 令牌无效').toJSON(), requestId)
    }

    const sub = path.slice(API_PREFIX.length) || '/'

    if (sub === '/events' && method === 'GET') {
      return events.subscribe(req, res, { latestSeq: db.messages.latestSeq(), running: Boolean(activeAbort) })
    }
    if (sub === '/state' && method === 'GET') {
      return sendJson(res, 200, statePayload())
    }
    if (sub === '/dot' && (method === 'PATCH' || method === 'POST')) {
      const patch = validateDotPatch(await readJson(req))
      const dot = db.dot.update(patch)
      events.emit(SSE_EVENTS.DOT_UPDATED, { dot })
      return sendJson(res, 200, { dot })
    }
    if (sub === '/messages' && method === 'GET') {
      const rawTopic = url.searchParams.get('topicId')
      const topicId = rawTopic && rawTopic !== 'all' ? rawTopic : null
      const beforeSeq = url.searchParams.has('beforeSeq') ? Number(url.searchParams.get('beforeSeq')) : null
      const afterSeq = url.searchParams.has('afterSeq') ? Number(url.searchParams.get('afterSeq')) : null
      const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined
      const page = db.messages.list({
        topicId,
        beforeSeq: Number.isInteger(beforeSeq) ? beforeSeq : null,
        afterSeq: Number.isInteger(afterSeq) ? afterSeq : null,
        limit,
      })
      return sendJson(res, 200, { ...page, latestSeq: db.messages.latestSeq(), running: Boolean(activeAbort) })
    }
    if (sub === '/messages' && method === 'POST') {
      if (activeAbort) {
        throw new ProtocolError(ERROR_CODES.CONFLICT, 'Dot 正在回复中，请先等待完成或点击停止', 409)
      }
      const input = validateMessageInput(await readJson(req))
      let topicId = input.topicId
      if (topicId && !db.topics.get(topicId)) {
        throw notFound('没有这个话题')
      }
      let replyToId: string | null = null
      let replyExcerpt = ''
      if (input.replyToId) {
        const ref = db.messages.getById(input.replyToId)
        if (!ref) throw notFound('引用的消息不存在')
        replyToId = ref.id
        replyExcerpt = normalizeExcerpt(ref.content) || '（图片）'
        if (!topicId && ref.topicId) topicId = ref.topicId
      }
      const msg = db.messages.create({
        topicId,
        role: 'user',
        content: input.content,
        attachments: input.attachments,
        replyToId,
        replyExcerpt,
      })
      events.emit(SSE_EVENTS.MESSAGE_CREATED, { message: msg })
      startTurn({ triggerMessage: msg, topicId })
      return sendJson(res, 202, { message: msg, topicId })
    }
    if (sub === '/stop' && method === 'POST') {
      if (!activeAbort) {
        throw new ProtocolError(ERROR_CODES.CONFLICT, '当前没有正在运行的任务', 409)
      }
      activeAbort.abort()
      return sendJson(res, 200, { ok: true })
    }

    if (sub === '/topics' && method === 'GET') {
      return sendJson(res, 200, { topics: db.topics.list() })
    }
    if (sub === '/topics' && method === 'POST') {
      const input = validateTopicInput(await readJson(req))
      const topic = db.topics.create({ title: input.title ?? '新话题', color: input.color })
      events.emit(SSE_EVENTS.TOPIC_UPDATED, { topics: db.topics.list() })
      return sendJson(res, 201, { topic })
    }
    const topicMatch = matchPath(sub, '/topics/:id')
    if (topicMatch) {
      if (method === 'PATCH') {
        const input = validateTopicInput(await readJson(req), { requireTitle: false })
        const topic = db.topics.update(topicMatch.id, input)
        if (!topic) throw notFound('没有这个话题')
        events.emit(SSE_EVENTS.TOPIC_UPDATED, { topics: db.topics.list() })
        return sendJson(res, 200, { topic })
      }
      if (method === 'DELETE') {
        const ok = db.topics.delete(topicMatch.id)
        if (!ok) throw notFound('没有这个话题')
        events.emit(SSE_EVENTS.TOPIC_UPDATED, { topics: db.topics.list() })
        return sendJson(res, 200, { ok: true })
      }
    }

    if (sub === '/runs' && method === 'GET') {
      const rawTopic = url.searchParams.get('topicId')
      const topicId = rawTopic && rawTopic !== 'all' ? rawTopic : null
      const status = url.searchParams.get('status') || null
      const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 60
      return sendJson(res, 200, { runs: db.runs.list({ topicId, status, limit }) })
    }
    const runMatch = matchPath(sub, '/runs/:id')
    if (runMatch && method === 'GET') {
      const run = db.runs.get(runMatch.id)
      if (!run) throw notFound('没有这个运行记录')
      return sendJson(res, 200, { run })
    }

    if (sub === '/memories' && method === 'GET') {
      return sendJson(res, 200, { memories: db.memories.list() })
    }
    if (sub === '/memories' && method === 'POST') {
      const input = validateMemoryInput(await readJson(req))
      const memory = db.memories.create(input)
      events.emit(SSE_EVENTS.MEMORY_UPDATED, { memories: db.memories.list() })
      return sendJson(res, 201, { memory })
    }
    const memMatch = matchPath(sub, '/memories/:id')
    if (memMatch) {
      if (method === 'PATCH') {
        const body = await readJson(req)
        const updated = db.memories.update(memMatch.id, {
          ...(body.kind !== undefined ? { kind: String(body.kind) as 'note' } : {}),
          ...(body.tag !== undefined ? { tag: String(body.tag).trim().slice(0, 30) } : {}),
          ...(body.content !== undefined ? { content: String(body.content).trim().slice(0, 200) } : {}),
          ...(body.pinned !== undefined ? { pinned: Boolean(body.pinned) } : {}),
        })
        if (!updated) throw notFound('没有这条记忆')
        events.emit(SSE_EVENTS.MEMORY_UPDATED, { memories: db.memories.list() })
        return sendJson(res, 200, { memory: updated })
      }
      if (method === 'DELETE') {
        const ok = db.memories.delete(memMatch.id)
        if (!ok) throw notFound('没有这条记忆')
        events.emit(SSE_EVENTS.MEMORY_UPDATED, { memories: db.memories.list() })
        return sendJson(res, 200, { ok: true })
      }
    }

    if (sub === '/schedules' && method === 'GET') {
      return sendJson(res, 200, { schedules: db.schedules.list() })
    }
    if (sub === '/schedules' && method === 'POST') {
      const input = validateScheduleInput(await readJson(req))
      if (input.topicId && !db.topics.get(input.topicId)) throw notFound('没有这个话题')
      const schedule = db.schedules.create(input)
      events.emit(SSE_EVENTS.SCHEDULE_UPDATED, { schedules: db.schedules.list() })
      return sendJson(res, 201, { schedule })
    }
    const schMatch = matchPath(sub, '/schedules/:id')
    if (schMatch) {
      if (method === 'PATCH') {
        const body = await readJson(req)
        const cur = db.schedules.get(schMatch.id)
        if (!cur) throw notFound('没有这个定时任务')
        const merged = validateScheduleInput({ ...cur, ...body })
        const updated = db.schedules.update(schMatch.id, merged)
        events.emit(SSE_EVENTS.SCHEDULE_UPDATED, { schedules: db.schedules.list() })
        return sendJson(res, 200, { schedule: updated })
      }
      if (method === 'DELETE') {
        const ok = db.schedules.delete(schMatch.id)
        if (!ok) throw notFound('没有这个定时任务')
        events.emit(SSE_EVENTS.SCHEDULE_UPDATED, { schedules: db.schedules.list() })
        return sendJson(res, 200, { ok: true })
      }
    }

    if (sub === '/mailbox' && method === 'GET') {
      return sendJson(res, 200, { mailbox: mailbox.getPublic(), messages: mailbox.list() })
    }
    if (sub === '/mailbox/config' && (method === 'POST' || method === 'PATCH')) {
      const saved = mailbox.saveConfig(await readJson(req))
      return sendJson(res, 200, { mailbox: saved })
    }
    if (sub === '/mailbox/send' && method === 'POST') {
      const result = await mailbox.send(await readJson(req))
      return sendJson(res, 200, result)
    }
    if (sub === '/mailbox/simulate' && method === 'POST') {
      const result = mailbox.simulateInbound(await readJson(req))
      return sendJson(res, 201, result)
    }
    if (sub === '/mailbox/check' && method === 'POST') {
      const result = await mailbox.checkInbound()
      return sendJson(res, 200, result)
    }
    if (sub === '/mailbox/test' && method === 'POST') {
      const body = await readJson(req)
      const result = await mailbox.test(body.mailbox)
      return sendJson(res, 200, result)
    }

    if (sub === '/browser/status' && method === 'GET') {
      return sendJson(res, 200, await browser.status(), requestId)
    }
    if (sub === '/browser/sleep' && method === 'POST') {
      return sendJson(res, 200, await browser.sleep(), requestId)
    }
    if (sub === '/browser/live' && method === 'GET') {
      return sendJson(res, 200, browser.liveView(), requestId)
    }
    if (sub === '/browser/takeover' && method === 'POST') {
      const body = await readJson(req)
      const session = browser.setTakeover({ active: Boolean(body.active) })
      return sendJson(res, 200, { ok: true, session }, requestId)
    }
    if (sub === '/browser/profiles' && method === 'GET') {
      return sendJson(res, 200, browser.listProfiles(), requestId)
    }
    if (sub === '/browser/profiles' && method === 'POST') {
      const profile = browser.createProfile(await readJson(req))
      return sendJson(res, 201, { profile }, requestId)
    }
    if (sub === '/browser/profiles/use' && method === 'POST') {
      const body = await readJson(req)
      const id = body.authProfileId === null || body.id === null
        ? null
        : (typeof body.authProfileId === 'string'
          ? body.authProfileId
          : (typeof body.id === 'string' ? body.id : undefined))
      const name = typeof body.name === 'string' ? body.name : undefined
      const result = await browser.useProfile({
        id,
        name,
        navigate: body.navigate !== false,
        actor: 'human',
      })
      return sendJson(res, 200, result, requestId)
    }
    const bpMatch = matchPath(sub, '/browser/profiles/:id')
    if (bpMatch) {
      if (method === 'PATCH') {
        const profile = browser.updateProfile(bpMatch.id, await readJson(req))
        return sendJson(res, 200, { profile }, requestId)
      }
      if (method === 'DELETE') {
        const ok = browser.deleteProfile(bpMatch.id)
        if (!ok) throw notFound('账号配置不存在')
        return sendJson(res, 200, { ok: true }, requestId)
      }
    }
    if (sub === '/browser/action' && method === 'POST') {
      const body = await readJson(req)
      const result = await browser.execute(body as unknown as Parameters<typeof browser.execute>[0])
      return sendJson(res, 200, result, requestId)
    }
    if (sub === '/browser/script' && method === 'POST') {
      const body = await readJson(req)
      const result = await browser.runScript({
        code: String(body.code ?? ''),
        timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
        actor: body.actor === 'human' ? 'human' : 'agent',
      })
      return sendJson(res, 200, result, requestId)
    }
    if (sub === '/browser/frame' && method === 'GET') {
      const frame = browser.getFrame()
      if (!frame) return sendJson(res, 404, notFound('暂无画面帧').toJSON(), requestId)
      return sendJson(res, 200, frame, requestId)
    }
    if (sub === '/mcp/browser') {
      await handleBrowserMcpRequest({ req, res, browser, requestId })
      return
    }

    throw notFound('接口不存在')
  }

  const server = createServer((req, res) => {
    const incomingId = String(req.headers[HEADER_REQUEST_ID] ?? '').trim()
    const requestId = incomingId || `req-${randomUUID().slice(0, 8)}`
    handleRequest(req, res, requestId).catch((err: unknown) => {
      const envelope = toErrorEnvelope(err, {
        layer: 'server',
        requestId,
        details: { method: req.method, path: req.url },
      })
      return sendJson(res, envelope.status, envelope, requestId)
    })
  })

  return {
    db,
    server,
    async listen({ host = '127.0.0.1', port = 13080 } = {}) {
      await new Promise<void>((resolve) => server.listen(port, host, resolve))
      scheduler.start()
      const addr = server.address()
      return { host, port: typeof addr === 'object' && addr ? addr.port : port }
    },
    async close() {
      scheduler.stop()
      if (activeAbort) {
        activeAbort.abort()
        await activeRunPromise?.catch(() => {})
      }
      browser.close()
      events.close()
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
      db.close()
    },
  }
}
