/**
 * Same-origin browser stream gateway for the standalone Dot service.
 *
 * One local panel connection maps to one upstream viewer connection in
 * `cloud/dshbot-server`. The browser-service ticket stays server-side; the
 * client only supplies the local Dot id. Messages are forwarded as JSON text
 * or raw binary (v2 frames), never Base64. Closing a panel only detaches the
 * viewer; it never stops the browser or the running task.
 */
import { WebSocketServer } from 'ws'

export const BROWSER_STREAM_ROUTE = '/dshbot-api/browser/stream'
export const STREAM_JSON_LIMIT = 64 * 1024
export const STREAM_EARLY_MESSAGES = 32

const STATUS_TEXT = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  413: 'Payload Too Large',
  503: 'Service Unavailable',
}

function rejectUpgrade(socket, status, body) {
  const payload = Buffer.from(JSON.stringify(body))
  const head = [
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}`,
    'content-type: application/json; charset=utf-8',
    'cache-control: no-store',
    `content-length: ${payload.length}`,
    'connection: close',
    '',
    '',
  ].join('\r\n')
  try {
    socket.write(head)
    socket.write(payload)
  } catch { /* socket may already be gone */ }
  try { socket.end() } catch { /* ignore */ }
  try { socket.destroy() } catch { /* ignore */ }
}

function oneDotId(url) {
  const values = url.searchParams.getAll('dotId')
  if (values.length !== 1) return ''
  const value = values[0]
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(value)) return ''
  return value
}

function errorMessage(error, fallback) {
  const code = typeof error?.code === 'string' && error.code !== '' ? error.code : ''
  if (code === 'v2-not-enabled' || code === 'upgrade-required') {
    return '浏览器服务尚未对这个 Dot 启用实时流（v2）。请核对浏览器的 DSHBOT_STREAM_V2_DOTS 与服务设置；不会回退为旧版 HTTP 操作。'
  }
  if (code === 'browser-unreachable') {
    return '无法连接云端浏览器服务，请检查 DSHBOT_BROWSER_URL 与网络；旧版 HTTP 写入不会自动接管。'
  }
  return String(error?.message ?? error ?? fallback)
}

/**
 * @param {object} options
 * @param {object} options.browsers remote browser pool (`openViewer` required)
 * @param {() => Promise<object|undefined>} options.getDot current Dot (after ensureLoaded)
 * @param {() => boolean} options.isEnabled DSHBOT_BROWSER_STREAM gate
 * @param {(dot: object) => Promise<string>} options.resolveTransport current transport
 * @param {(line: string) => void} [options.log]
 */
export function createBrowserStream({ browsers, getDot, isEnabled, resolveTransport, log }) {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: STREAM_JSON_LIMIT })
  /** @type {Set<{close: (code?: number, reason?: string) => void, upstream: object|null}>} */
  const clients = new Set()

  const handleUpgrade = async (req, socket, head, peer) => {
    try {
      if (!isEnabled()) {
        rejectUpgrade(socket, 409, {
          error: '云端浏览器实时流未启用（需要 DSHBOT_BROWSER_STREAM=1 与远端浏览器服务）。',
          code: 'browser-stream-disabled',
        })
        return
      }
      if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted) {
        rejectUpgrade(socket, 403, { error: 'forbidden' })
        return
      }
      const url = new URL(req.url ?? '/', 'http://dshbot.invalid')
      if (url.pathname !== BROWSER_STREAM_ROUTE) {
        rejectUpgrade(socket, 404, { error: 'unknown route' })
        return
      }
      const dotId = oneDotId(url)
      if (dotId === '') {
        rejectUpgrade(socket, 400, { error: '缺少或重复了 dotId', code: 'bad-dot' })
        return
      }
      const dot = await getDot()
      if (!dot || dot.id !== dotId) {
        rejectUpgrade(socket, 404, { error: '没有这个 dot' })
        return
      }
      if (dot.browser !== true) {
        rejectUpgrade(socket, 403, { error: 'Dot 的云浏览器尚未启用', code: 'browser-disabled' })
        return
      }
      if (typeof browsers.openViewer !== 'function') {
        rejectUpgrade(socket, 409, {
          error: '当前浏览器池不支持实时流（需要配置 DSHBOT_BROWSER_URL 指向 v2 浏览器服务）。',
          code: 'browser-stream-unavailable',
        })
        return
      }
      const transport = await resolveTransport(dot)
      if (transport !== 'ws-v2') {
        rejectUpgrade(socket, 409, {
          error: '实时流当前不可用或浏览器服务未通告 v2 能力；不会静默回退为旧版 HTTP 操作。请确认浏览器服务健康状态、DSHBOT_BROWSER_STREAM 与 DSHBOT_STREAM_V2_DOTS。',
          code: 'browser-stream-unavailable',
          transport,
        })
        return
      }
      wss.handleUpgrade(req, socket, head, (client) => {
        runViewer(client, dot)
      })
    } catch (error) {
      log?.('dshbot: 浏览器流升级失败：' + String(error?.message ?? error))
      rejectUpgrade(socket, 503, { error: '浏览器流暂时不可用', code: 'browser-stream-unavailable' })
    }
  }

  const runViewer = (client, dot) => {
    const record = { upstream: null, closed: false }
    clients.add(record)
    /** @type {{data: string, bytes: number}[]} */
    const early = []
    let earlyBytes = 0
    let viewer = null
    let opening = false

    const closeClient = (code = 1011, reason = 'browser stream closed') => {
      if (record.closed) return
      record.closed = true
      clearTimeout(openTimer)
      clients.delete(record)
      try {
        if (client.readyState === 1) client.close(code, reason)
        else if (client.readyState !== 3) client.terminate()
      } catch { /* ignore */ }
      try { viewer?.close?.(1000, 'panel closed') } catch { /* ignore */ }
      record.upstream = null
    }
    let openTimer = setTimeout(() => {
      if (!viewer) {
        sendError('browser-stream-timeout', '无法在限定时间内连接云端浏览器流，请重试；不会回退为旧版 HTTP 操作。')
        closeClient(1011, 'upstream timeout')
      }
    }, 15_000)
    openTimer.unref?.()

    const sendError = (code, message, extra = {}) => {
      if (client.readyState !== 1) return
      try {
        client.send(JSON.stringify({ type: 'error', code, message, ...extra }))
      } catch { /* closing */ }
    }

    client.on('message', (data, isBinary) => {
      if (viewer) {
        forwardClientMessage(data, isBinary)
        return
      }
      if (isBinary) {
        sendError('bad-input', '浏览器流上行只接受 JSON 文本，二进制输入已拒绝。')
        return
      }
      const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
      if (Buffer.byteLength(text) > STREAM_JSON_LIMIT || early.length >= STREAM_EARLY_MESSAGES || earlyBytes + Buffer.byteLength(text) > STREAM_JSON_LIMIT * 2) {
        sendError('too-many-messages', '上游尚未就绪，连接缓冲已满；请稍后重试。')
        closeClient(1009, 'buffer full')
        return
      }
      early.push({ data: text, bytes: Buffer.byteLength(text) })
      earlyBytes += Buffer.byteLength(text)
    })
    client.on('close', () => {
      record.closed = true
      clearTimeout(openTimer)
      clients.delete(record)
      try { viewer?.close?.(1000, 'panel closed') } catch { /* ignore */ }
      viewer = null
      record.upstream = null
    })
    client.on('error', () => {
      record.closed = true
      clearTimeout(openTimer)
      clients.delete(record)
      try { viewer?.close?.(1011, 'client error') } catch { /* ignore */ }
    })

    const forwardClientMessage = (data, isBinary) => {
      if (!viewer) return
      if (isBinary) {
        sendError('bad-input', '浏览器流上行只接受 JSON 文本，二进制输入已拒绝。')
        return
      }
      const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
      if (Buffer.byteLength(text) > STREAM_JSON_LIMIT) {
        sendError('too-large', '浏览器流上行消息超过 64 KiB，已拒绝。')
        return
      }
      try { viewer.send(text) } catch { /* viewer closed; close event handles cleanup */ }
    }

    opening = true
    Promise.resolve()
      .then(() => browsers.openViewer(dot, {
        onJson: (message) => {
          if (client.readyState === 1) {
            try { client.send(JSON.stringify(message)) } catch { /* closing */ }
          }
        },
        onBinary: (buffer) => {
          if (client.readyState === 1) {
            try { client.send(buffer, { binary: true }) } catch { /* closing */ }
          }
        },
        onClose: (event) => {
          viewer = null
          record.upstream = null
          if (record.closed) return
          const code = event?.code === 1000 ? 1000 : 1011
          closeClient(code, 'browser stream closed')
        },
      }))
      .then((opened) => {
        viewer = opened
        record.upstream = opened
        clearTimeout(openTimer)
        if (record.closed || client.readyState !== 1) {
          try { opened.close(1000, 'panel closed') } catch { /* ignore */ }
          return
        }
        for (const item of early.splice(0)) {
          if (item.bytes > STREAM_JSON_LIMIT) {
            sendError('too-large', '浏览器流上行消息超过 64 KiB，已拒绝。')
            continue
          }
          try { opened.send(item.data) } catch { /* close handler */ }
        }
      })
      .catch((error) => {
        clearTimeout(openTimer)
        if (record.closed || client.readyState !== 1) return
        const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'browser-stream-unavailable'
        sendError(code, errorMessage(error, '无法连接云端浏览器流'), {
          retryable: code !== 'upgrade-required' && code !== 'v2-not-enabled' && code !== 'browser-stream-unavailable' ? false : true,
        })
        closeClient(1011, 'upstream unavailable')
      })
      .finally(() => { opening = false })
  }

  const close = () => {
    for (const record of [...clients]) {
      try { record.upstream?.close?.(1000, 'service closing') } catch { /* ignore */ }
    }
    for (const client of wss.clients) {
      try { client.close(1001, 'service closing') } catch { /* ignore */ }
      try { client.terminate?.() } catch { /* ignore */ }
    }
    clients.clear()
    try { wss.close() } catch { /* ignore */ }
  }

  return {
    route: BROWSER_STREAM_ROUTE,
    handleUpgrade,
    close,
    get active() { return clients.size },
  }
}

export default createBrowserStream
