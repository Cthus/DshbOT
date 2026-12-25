import { API_VERSION, HEADER_API_VERSION, SSE_EVENTS } from '@dshbot/protocol'

export function createEventHub() {
  const clients = new Set()

  function writeFrame(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    } catch {
      clients.delete(res)
    }
  }

  function subscribe(req, res, initialPayload = {}) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      [HEADER_API_VERSION]: API_VERSION,
    })
    clients.add(res)
    writeFrame(res, SSE_EVENTS.HELLO, { version: API_VERSION, ...initialPayload })
    req.on('close', () => clients.delete(res))
    req.on('error', () => clients.delete(res))
  }

  function emit(event, data) {
    for (const res of clients) {
      writeFrame(res, event, data)
    }
  }

  function heartbeat() {
    emit(SSE_EVENTS.HEARTBEAT, { at: Date.now() })
  }

  function close() {
    for (const res of clients) {
      try { res.end() } catch { /* ignore */ }
    }
    clients.clear()
  }

  return { subscribe, emit, heartbeat, close, size: () => clients.size }
}
