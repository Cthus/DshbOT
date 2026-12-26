import { randomBytes } from 'node:crypto'

import { MAX_EARLY_MESSAGES, ERROR_TEXT, JSON_LIMIT, messageForCode } from './protocol.js'

/**
 * Version 2 viewer connections: one WebSocket per viewer, JSON uplink only,
 * binary JPEG frames downlink. All mutations go through BrowserManager's
 * arbiter; this module only handles transport, limits, heartbeats and acks.
 */
export function createStreamGateway({ browsers, config, log = () => {} }) {
  const heartbeatMs = config.heartbeatMs ?? 5_000
  const heartbeatMisses = config.heartbeatMisses ?? 3
  const inputRatePerSecond = config.inputRatePerSecond ?? 300

  function errorPayload(code, { message, opId, seq, state } = {}) {
    return {
      type: 'error',
      code,
      message: message ?? ERROR_TEXT[code] ?? messageForCode(code),
      ...(opId !== undefined ? { opId } : {}),
      ...(seq !== undefined ? { seq } : {}),
      ...(state !== undefined && state !== null ? { state } : {}),
    }
  }

  async function handleConnection(ws, dot) {
    const viewer = {
      id: randomBytes(8).toString('hex'),
      kind: 'v2',
      name: '',
      subscribed: true,
      closed: false,
      session: null,
      inputEpoch: null,
      inputSeq: 0,
      ops: new Map(),
      pendingFrame: null,
      frameTimer: null,
      blockedSince: 0,
      heartbeat: null,
      pendingPing: null,
      missedPings: 0,
      lastPongAt: Date.now(),
      pending: 0,
      json(payload) {
        if (ws.readyState !== 1) return
        try { ws.send(JSON.stringify(payload)) } catch {}
      },
      binary(buffer, done) {
        if (ws.readyState !== 1) {
          done?.()
          return
        }
        try {
          ws.send(buffer, { binary: true }, () => {
            try { done?.() } catch {}
          })
        } catch {
          try { done?.() } catch {}
        }
      },
      bufferedAmount() {
        return ws.bufferedAmount ?? 0
      },
      close(code = 1000, reason = '') {
        try { ws.close(code, reason) } catch {}
      },
    }

    let attached = false
    let finalized = false
    const early = []
    let earlyBytes = 0
    let chain = Promise.resolve()
    const enqueue = (task) => {
      chain = chain
        .then(task)
        .catch((error) => log(`dot ${dot.id} v2 消息处理失败`, error))
    }

    viewer.heartbeat = setInterval(() => {
      if (viewer.closed) return
      if (viewer.pendingPing) {
        viewer.missedPings += 1
        if (viewer.missedPings >= heartbeatMisses) {
          viewer.json(errorPayload('heartbeat-timeout'))
          viewer.close(1011, 'heartbeat-timeout')
          return
        }
      }
      viewer.pendingPing = randomBytes(6).toString('hex')
      viewer.json({ type: 'ping', nonce: viewer.pendingPing })
    }, heartbeatMs)
    viewer.heartbeat.unref?.()

    const finalize = () => {
      if (finalized) return
      finalized = true
      viewer.closed = true
      if (viewer.heartbeat) {
        clearInterval(viewer.heartbeat)
        viewer.heartbeat = null
      }
      if (viewer.frameTimer) {
        clearTimeout(viewer.frameTimer)
        viewer.frameTimer = null
      }
      viewer.pendingFrame = null
      browsers.detachViewer(viewer.session, viewer)
    }

    async function handleMessage(raw, isBinary) {
      const current = viewer.session && !viewer.session.closed ? viewer.session : browsers.session(dot.id)
      if (!current) {
        viewer.json(errorPayload('browser-closed', { state: browsers.stateSnapshot(dot.id) }))
        return
      }
      if (isBinary) {
        viewer.json(errorPayload('bad-input', { message: '上行只接受 JSON' }))
        return
      }
      if (raw.length > JSON_LIMIT) {
        viewer.json(errorPayload('bad-input', { message: '消息超过 64 KiB', state: browsers.stateSnapshot(dot.id) }))
        return
      }
      let message
      try {
        message = JSON.parse(String(raw))
      } catch {
        viewer.json(errorPayload('bad-input', { message: '消息不是合法 JSON', state: browsers.stateSnapshot(dot.id) }))
        return
      }
      if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') {
        viewer.json(errorPayload('bad-input', { message: '消息缺少 type', state: browsers.stateSnapshot(dot.id) }))
        return
      }
      if (message.type === 'ping') {
        viewer.json({ type: 'pong', nonce: message.nonce })
        browsers.touch(current)
        return
      }
      if (message.type === 'pong') {
        if (typeof message.nonce === 'string' && (!viewer.pendingPing || message.nonce === viewer.pendingPing)) {
          viewer.pendingPing = null
          viewer.missedPings = 0
          viewer.lastPongAt = Date.now()
        }
        return
      }
      try {
        switch (message.type) {
          case 'take': {
            const ack = await browsers.viewerTake(current, viewer, message)
            viewer.json(ack)
            break
          }
          case 'give': {
            const ack = await browsers.viewerGive(current, viewer, message)
            viewer.json(ack)
            break
          }
          case 'input': {
            const ack = await browsers.viewerInput(current, viewer, message)
            viewer.json(ack)
            break
          }
          case 'subscribe': {
            const ack = await browsers.viewerSubscribe(current, viewer, message)
            if (ack) viewer.json(ack)
            break
          }
          default:
            viewer.json(errorPayload('bad-message', {
              message: `未知的消息类型：${message.type}`,
              opId: message.opId,
              state: browsers.stateSnapshot(dot.id),
            }))
        }
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'bad-input'
        viewer.json(errorPayload(code, {
          message: error?.message,
          opId: message.opId,
          seq: message.type === 'input' ? message.seq : undefined,
          state: error?.state ?? browsers.stateSnapshot(dot.id),
        }))
      }
    }

    ws.on('message', (raw, isBinary) => {
      if (viewer.closed) return
      const now = Date.now()
      if (!viewer.rate || now - viewer.rate.start >= 1000) viewer.rate = { start: now, count: 0 }
      viewer.rate.count += 1
      if (viewer.rate.count > inputRatePerSecond) {
        viewer.json(errorPayload('rate-limited', { state: browsers.stateSnapshot(dot.id) }))
        viewer.close(1008, 'rate-limited')
        return
      }
      if (!attached) {
        // Never buffer without bound while Chromium is still starting.
        if (early.length >= MAX_EARLY_MESSAGES || earlyBytes + raw.length > JSON_LIMIT) {
          viewer.json(errorPayload('rate-limited', { message: '启动前缓存消息过多' }))
          viewer.close(1008, 'too-fast')
          return
        }
        early.push([raw, isBinary])
        earlyBytes += raw.length
        return
      }
      viewer.pending += 1
      if (viewer.pending > 64) {
        viewer.json(errorPayload('rate-limited', { message: '消息积压过多', state: browsers.stateSnapshot(dot.id) }))
        viewer.close(1008, 'too-fast')
        return
      }
      enqueue(async () => {
        try {
          await handleMessage(raw, isBinary)
        } finally {
          viewer.pending -= 1
        }
      })
    })
    ws.on('close', finalize)
    ws.on('error', finalize)

    try {
      await browsers.attachViewer(dot, viewer)
    } catch (error) {
      viewer.json(errorPayload(typeof error?.code === 'string' ? error.code : 'start-failed', {
        message: error?.message,
        state: error?.state ?? browsers.stateSnapshot(dot.id),
      }))
      viewer.close(1011, 'attach-failed')
      finalize()
      return
    }
    if (viewer.closed) {
      finalize()
      return
    }
    attached = true
    for (const [raw, isBinary] of early.splice(0)) {
      viewer.pending += 1
      enqueue(async () => {
        try {
          await handleMessage(raw, isBinary)
        } finally {
          viewer.pending -= 1
        }
      })
    }
  }

  return { handleConnection }
}
