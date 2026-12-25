const API_BASE = '/dshbot-api/v4'

export class ClientApiError extends Error {
  constructor(envelope) {
    super(envelope.error || '请求失败')
    this.name = 'ClientApiError'
    this.code = envelope.code || 'unknown_error'
    this.layer = envelope.layer || 'client'
    this.status = envelope.status ?? 0
    this.hint = envelope.hint || ''
    this.requestId = envelope.requestId || ''
    this.timestamp = envelope.timestamp || Date.now()
    this.details = envelope.details || null
    this.mismatch = Boolean(envelope.mismatch)
  }

  toEnvelope() {
    return {
      error: this.message,
      code: this.code,
      layer: this.layer,
      status: this.status,
      hint: this.hint,
      requestId: this.requestId,
      timestamp: this.timestamp,
      details: this.details,
    }
  }
}

export async function api(path, { method = 'GET', body, signal } = {}) {
  let res
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      signal,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (err) {
    throw new ClientApiError({
      error: `无法连接到本地 DSH 桥接（${err?.message || '网络错误'}）`,
      code: 'client_network_error',
      layer: 'client',
      status: 0,
      hint: '请确认本地 DSH 服务正在运行、页面未断网，然后刷新页面重试',
      timestamp: Date.now(),
      details: { method, path, errorName: err?.name || 'Error' },
    })
  }
  const mismatch = res.headers.get('x-dshbot-version-mismatch') === '1'
  const headerReqId = res.headers.get('x-dshbot-request-id') || ''
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const inferredLayer = data.layer || (res.status >= 502 && res.status <= 504 ? 'bridge' : 'server')
    throw new ClientApiError({
      error: data.error || `HTTP ${res.status}`,
      code: data.code || `http_${res.status}`,
      layer: inferredLayer,
      status: data.status || res.status,
      hint: data.hint || (mismatch ? '前后端版本不一致，请确认本地插件和云端服务均为 v4' : ''),
      requestId: data.requestId || headerReqId,
      timestamp: data.timestamp || Date.now(),
      mismatch,
      details: {
        method,
        path,
        ...(data.details && typeof data.details === 'object' ? data.details : {}),
      },
    })
  }
  return { data, mismatch }
}

export function normalizeClientError(err, fallbackLayer = 'client') {
  if (!err) return null
  if (err instanceof ClientApiError) return err.toEnvelope()
  if (typeof err === 'string') {
    return { error: err, code: 'error', layer: fallbackLayer, status: 0, hint: '', requestId: '', timestamp: Date.now(), details: null }
  }
  return {
    error: err.message || String(err),
    code: err.code || 'error',
    layer: err.layer || fallbackLayer,
    status: err.status || 0,
    hint: err.hint || '',
    requestId: err.requestId || '',
    timestamp: err.timestamp || Date.now(),
    details: err.details || null,
  }
}

export function subscribeEvents(handlers, { onError, onOpen } = {}) {
  const es = new EventSource(`${API_BASE}/events`)
  es.onopen = () => onOpen?.()
  es.onerror = (err) => onError?.(err)
  for (const [event, fn] of Object.entries(handlers)) {
    es.addEventListener(event, (ev) => {
      try {
        fn(JSON.parse(ev.data))
      } catch {
        /* ignore malformed frame */
      }
    })
  }
  return () => es.close()
}
