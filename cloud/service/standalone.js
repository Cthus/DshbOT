/**
 * Standalone Dot cloud service.
 *
 * This starts the cloud service orchestration (`cloud/service/index.js`)
 * against a small compatibility host: an HTTP server, a tool registry, and our
 * own model/tool loop in `cloud/agent/runtime.js`. DSH is not loaded, no DSH
 * Web is started, and session history is stored by dshbot.
 *
 * The data directory is passed explicitly as `options.dataDir`; the service
 * never rewrites process.env or falls back to DSH storage. The CLI (`main.js`)
 * reads the deployment env `DSHBOT_DATA_DIR` and passes it here.
 * `startStandalone(options)` accepts an injectable dataDir, port, token, model
 * (`llm` or `llmOptions`), clock and routine tick interval for tests.
 */
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { resolve } from 'node:path'
import { apply } from './index.js'
import { resolveBrowserToolName } from './browser-tool.js'
import { createAgentService } from '../agent/runtime.js'
import { createLlmClient } from '../agent/llm.js'

const DEFAULT_SHUTDOWN_TIMEOUT = 10_000
// Ports the Fetch standard / undici refuse to request. When `port: 0` lets the
// OS pick an ephemeral port, it can occasionally land on one of these (Windows
// dynamic ranges can start at 1024), which would make every `fetch` client
// (tests, local tooling, an embedded caller) fail with "bad port". Retry a
// fresh OS-assigned port instead; explicit configured ports are untouched.
const FETCH_BLOCKED_PORTS = new Set([
  20, 21, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113,
  115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526,
  530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

function defaultLogger() {
  return {
    info: (...args) => console.log('[dshbot]', ...args),
    log: (...args) => console.log('[dshbot]', ...args),
    warn: (...args) => console.warn('[dshbot]', ...args),
    error: (...args) => console.error('[dshbot]', ...args),
  }
}

function createToolRegistry(logger) {
  const entries = new Map()
  const resolve = (name) => {
    const direct = entries.get(name)
    if (direct) return direct
    const canonical = resolveBrowserToolName(name)
    return canonical === null ? undefined : entries.get(canonical)
  }
  return {
    register(definition, options = {}) {
      if (!definition || typeof definition.name !== 'string' || definition.name === '') {
        throw new Error('工具定义缺少 name')
      }
      if (entries.has(definition.name)) throw new Error(`工具已注册：${definition.name}`)
      entries.set(definition.name, {
        definition,
        when: typeof options.when === 'function' ? options.when : null,
      })
      return () => {
        if (entries.get(definition.name)?.definition === definition) entries.delete(definition.name)
      }
    },
    get(name) {
      return resolve(name)?.definition
    },
    names() {
      return [...entries.keys()]
    },
    async list({ agent, signal, modelSelection }) {
      const active = []
      for (const { definition, when } of entries.values()) {
        if (when) {
          let enabled
          try {
            enabled = await when({ agent, modelSelection, signal })
          } catch (error) {
            logger?.warn?.('dshbot: 工具激活失败', definition.name, error)
            throw error
          }
          if (!enabled) continue
        }
        active.push(definition)
      }
      return active
    },
    async execute(name, args, exec) {
      const entry = resolve(name)
      if (!entry) throw new Error(`未知工具：${name}`)
      return entry.definition.execute(args, exec)
    },
  }
}

function todoTool() {
  const statuses = ['pending', 'in_progress', 'completed']
  return {
    name: 'todo_write',
    description: '记录和更新任务清单，用来规划多步工作并显示进度。开始前给每个具体步骤建一条待办，完成后及时标记。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['todos'],
      properties: {
        todos: {
          type: 'array',
          required: true,
          description: '完整的任务清单，替换之前的清单。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['content', 'status'],
            properties: {
              content: { type: 'string', required: true, description: '一条具体的行动。' },
              status: {
                type: 'string', required: true, enum: statuses,
                description: 'pending（未开始）| in_progress（进行中）| completed（完成）。',
              },
            },
          },
        },
      },
    },
    async execute(args, exec) {
      const raw = Array.isArray(args?.todos) ? args.todos : null
      if (!raw) throw new Error('todos 必须是数组')
      const todos = []
      const seen = new Set()
      let active = 0
      for (const [index, item] of raw.entries()) {
        if (!item || typeof item !== 'object' || typeof item.content !== 'string') {
          throw new Error(`todos[${index}].content 必须是字符串`)
        }
        const content = item.content.trim()
        if (content === '') throw new Error(`todos[${index}].content 不能为空`)
        if (content.length > 200) throw new Error(`todos[${index}].content 太长`)
        if (seen.has(content)) throw new Error(`todos[${index}] 重复：${content}`)
        if (!statuses.includes(item.status)) throw new Error(`todos[${index}].status 无效`)
        if (item.status === 'in_progress') active++
        seen.add(content)
        todos.push({ content, status: item.status })
      }
      if (active > 1) throw new Error('最多只能有一个进行中的待办')
      exec.agent.session.append('todo/write', { todos })
      const completed = todos.filter(item => item.status === 'completed').length
      const pending = todos.filter(item => item.status === 'pending').length
      return `Updated todo list: ${pending} pending, ${active} in progress, ${completed} completed.`
    },
  }
}

function tokenMatches(req, token) {
  const header = req.headers.authorization
  let provided = ''
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) provided = header.slice(7).trim()
  else if (typeof req.headers['x-dshbot-token'] === 'string') provided = req.headers['x-dshbot-token']
  const expected = Buffer.from(token)
  const actual = Buffer.from(provided)
  return expected.length > 0 && expected.length === actual.length && timingSafeEqual(expected, actual)
}

function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function findHandler(handlers, pathname) {
  for (const entry of handlers) {
    if (entry.kind === 'exact' && pathname === entry.path) return entry
    if (entry.kind === 'prefix' && (pathname === entry.path || pathname.startsWith(entry.path))) return entry
  }
  return null
}

function originOf(bind, port) {
  if (bind === '0.0.0.0') return `http://127.0.0.1:${port}`
  if (bind === '::' || bind === '[::]') return `http://[::1]:${port}`
  return bind.includes(':') ? `http://[${bind}]:${port}` : `http://${bind}:${port}`
}

function withTimeout(promise, ms, message) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer))
}

/**
 * Start the standalone Dot service.
 * @param {object} options dataDir/token/port/bind/llm/llmOptions/logger/
 *   routineTickMs/clock/shutdownTimeoutMs; dataDir is required and explicit.
 * @returns {Promise<{server,origin,port,token,dataDir,llm,tools,close}>}
 */
export async function startStandalone(options = {}) {
  const logger = { ...defaultLogger(), ...(options.logger ?? {}) }
  const dataDirOption = typeof options.dataDir === 'string' ? options.dataDir.trim() : ''
  if (dataDirOption === '') {
    throw new Error('缺少 Dot 数据目录：startStandalone 需要显式传入 dataDir（CLI 从 DSHBOT_DATA_DIR 读取后传入）')
  }
  const dataDir = resolve(dataDirOption)
  const bind = options.bind ?? process.env.DSHBOT_BIND ?? '127.0.0.1'
  const port = options.port ?? (Number(process.env.DSHBOT_PORT) || 13080)
  const configuredToken = String(options.token ?? process.env.DSHBOT_API_TOKEN ?? '').trim()
  const generatedToken = configuredToken === ''
  const token = generatedToken ? randomBytes(24).toString('base64url') : configuredToken
  const llm = options.llm ?? createLlmClient(options.llmOptions)
  const shutdownTimeoutMs = Number.isFinite(Number(options.shutdownTimeoutMs)) && Number(options.shutdownTimeoutMs) > 0
    ? Number(options.shutdownTimeoutMs)
    : DEFAULT_SHUTDOWN_TIMEOUT
  const tools = createToolRegistry(logger)
  const listeners = new Map()
  const handlers = []
  const upgrades = []
  const upgradedSockets = new Set()
  const waits = { current: null }
  const effects = []
  const services = new Map()
  services.set('workingDirectory', { defaultDirectory: options.workingDirectory ?? process.cwd() })

  const emit = (name, ...args) => {
    for (const listener of listeners.get(name) ?? []) {
      try {
        const result = listener(...args)
        if (result && typeof result.catch === 'function') {
          result.catch(error => logger.warn?.('dshbot: 事件监听失败', error))
        }
      } catch (error) {
        logger.warn?.('dshbot: 事件监听失败', error)
      }
    }
  }

  const agentService = createAgentService({
    directory: dataDir, llm, tools, logger, emit, maxSteps: options.maxSteps,
    waitPoints: (info) => {
      try {
        return waits.current ? waits.current(info) : { token: null, handoff: false }
      } catch (error) {
        logger.warn?.('dshbot: 浏览器等待点失败', error)
        return { token: null, handoff: false }
      }
    },
  })

  const ctx = {
    logger,
    tools,
    agents: agentService.agents,
    get(name) {
      return services.get(name)
    },
    on(name, listener) {
      if (typeof listener !== 'function') return () => {}
      const set = listeners.get(name) ?? new Set()
      set.add(listener)
      listeners.set(name, set)
      return () => set.delete(listener)
    },
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') effects.push(dispose)
      return dispose
    },
    webServer: {
      register(entry) {
        handlers.push(entry)
        return () => {
          const index = handlers.indexOf(entry)
          if (index >= 0) handlers.splice(index, 1)
        }
      },
      registerUpgrade(entry) {
        if (!entry || typeof entry.path !== 'string' || typeof entry.handler !== 'function') {
          throw new Error('registerUpgrade 需要 path 与 handler')
        }
        if (upgrades.some(item => item.path === entry.path)) {
          throw new Error(`重复的升级路由：${entry.path}`)
        }
        upgrades.push(entry)
        return () => {
          const index = upgrades.indexOf(entry)
          if (index >= 0) upgrades.splice(index, 1)
        }
      },
    },
  }

  async function cleanup() {
    for (const dispose of effects.splice(0).reverse()) {
      try {
        await dispose()
      } catch (error) {
        logger.warn?.('dshbot: 清理失败', error)
      }
    }
    await agentService.dispose()
  }

  let service
  try {
    service = await apply(ctx, {
      dataDir,
      routineTickMs: options.routineTickMs,
      clock: options.clock,
      shutdownTimeoutMs,
      waitPointsRef: waits,
      browserStream: options.browserStream,
    })
    ctx.effect(() => ctx.tools.register(todoTool(), { when: ({ agent }) => Boolean(agent?.session) }))
  } catch (error) {
    await cleanup()
    throw error
  }

  const authorized = (req) => tokenMatches(req, token)
  const onRequest = async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://dshbot.invalid')
      const entry = findHandler(handlers, url.pathname)
      if (!entry) return json(res, 404, { error: 'not found' })
      if (entry.auth !== 'anonymous' && !authorized(req)) return json(res, 401, { error: 'unauthorized' })
      await entry.handler(req, res, { principal: { kind: 'owner' } })
    } catch (error) {
      if (!res.headersSent) {
        json(res, 500, { error: String(error?.message ?? error) })
      } else {
        res.end()
      }
    }
  }
  let server

  function rejectUpgrade(socket, status, body) {
    const payload = Buffer.from(JSON.stringify(body))
    const text = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : status === 409 ? 'Conflict' : status === 503 ? 'Service Unavailable' : 'Bad Request'
    try {
      socket.write([
        `HTTP/1.1 ${status} ${text}`,
        'content-type: application/json; charset=utf-8',
        'cache-control: no-store',
        `content-length: ${payload.length}`,
        'connection: close',
        '',
        '',
      ].join('\r\n'))
      socket.write(payload)
    } catch { /* socket already gone */ }
    try { socket.end() } catch { /* ignore */ }
    try { socket.destroy() } catch { /* ignore */ }
  }

  const onUpgrade = (req, socket, head) => {
    let target
    try {
      target = new URL(req.url ?? '/', 'http://dshbot.invalid')
    } catch {
      rejectUpgrade(socket, 400, { error: 'bad request' })
      return
    }
    const entry = upgrades.find(item => item.path === target.pathname)
    if (!entry) {
      rejectUpgrade(socket, 404, { error: 'not found' })
      return
    }
    if (entry.auth !== 'anonymous' && !authorized(req)) {
      rejectUpgrade(socket, 401, { error: 'unauthorized' })
      return
    }
    upgradedSockets.add(socket)
    socket.once('close', () => upgradedSockets.delete(socket))
    const abort = new AbortController()
    socket.once('close', () => abort.abort())
    socket.on('error', () => {})
    Promise.resolve()
      .then(() => entry.handler(req, socket, head, { principal: { kind: 'owner' }, signal: abort.signal }))
      .catch((error) => {
        logger.warn?.('dshbot: 升级连接失败', error)
        if (socket.writable && !socket.destroyed) rejectUpgrade(socket, 500, { error: 'upgrade failed' })
      })
  }

  let actualPort
  for (let attempt = 0; ; attempt += 1) {
    server = createServer(onRequest)
    server.on('upgrade', onUpgrade)
    try {
      await new Promise((resolveListen, reject) => {
        server.once('error', reject)
        server.listen(port, bind, resolveListen)
      })
    } catch (error) {
      await cleanup()
      throw error
    }
    actualPort = server.address().port
    if (port !== 0 || !FETCH_BLOCKED_PORTS.has(actualPort) || attempt >= 5) break
    await new Promise(resolveClose => server.close(resolveClose))
    server.closeAllConnections?.()
  }

  const origin = originOf(bind, actualPort)
  logger.info?.(`独立云端服务已启动：${origin}`)
  if (generatedToken) {
    logger.warn?.('dshbot: 未设置 DSHBOT_API_TOKEN，本次启动使用随机 API token（仅适合本地测试；生产部署必须固定 DSHBOT_API_TOKEN）')
  }

  let closed = false
  let closing = null
  /**
   * Graceful stop. Stops accepting new HTTP work, asks the service to cancel
   * waits/turns and flush state, closes the server and disposes resources.
   * Bounded by shutdownTimeoutMs so SIGTERM cannot hang forever.
   */
  function close() {
    if (closed) return closing ?? Promise.resolve()
    closed = true
    closing = (async () => {
      const serverClosed = new Promise((resolveClose) => {
        server.close(() => resolveClose())
        server.closeIdleConnections?.()
      })
      const results = await Promise.allSettled([
        withTimeout(Promise.resolve(service?.shutdown?.()), shutdownTimeoutMs, '服务停止超时'),
        withTimeout(serverClosed, shutdownTimeoutMs, 'HTTP 服务关闭超时'),
      ])
      for (const result of results) {
        if (result.status === 'rejected') logger.warn?.('dshbot: 停止云端服务时出现错误', result.reason)
      }
      // Drop sockets that did not finish within the bounded wait.
      server.closeAllConnections?.()
      for (const socket of [...upgradedSockets]) {
        try { socket.destroy() } catch { /* ignore */ }
      }
      upgradedSockets.clear()
      try {
        await withTimeout(cleanup(), shutdownTimeoutMs, '资源清理超时')
      } catch (error) {
        logger.warn?.('dshbot: 清理云端服务失败', error)
      }
    })()
    return closing
  }

  return { server, origin, port: actualPort, token, dataDir, llm, tools, close }
}

export default startStandalone
