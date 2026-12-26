import type { ErrorLayer } from '@dshbot/protocol'

const API_BASE = '/dshbot-api/v4'

export interface ClientErrorEnvelope {
  error: string
  code: string
  layer: ErrorLayer
  status: number
  hint: string
  requestId: string
  timestamp: number
  details: Record<string, unknown> | null
  mismatch?: boolean
}

export class ClientApiError extends Error {
  readonly code: string
  readonly layer: ErrorLayer
  readonly status: number
  readonly hint: string
  readonly requestId: string
  readonly timestamp: number
  readonly details: Record<string, unknown> | null
  readonly mismatch: boolean

  constructor(envelope: Partial<ClientErrorEnvelope> & { error?: string }) {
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

  toEnvelope(): ClientErrorEnvelope {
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

export async function api<T = Record<string, unknown>>(
  path: string,
  { method = 'GET', body, signal }: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<{ data: T; mismatch: boolean }> {
  let res: Response
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      signal,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (err) {
    const errObj = err instanceof Error ? err : null
    throw new ClientApiError({
      error: `无法连接到本地 DSH 桥接（${errObj?.message || '网络错误'}）`,
      code: 'client_network_error',
      layer: 'client',
      status: 0,
      hint: '请确认本地 DSH 服务正在运行、页面未断网，然后刷新页面重试',
      timestamp: Date.now(),
      details: { method, path, errorName: errObj?.name || 'Error' },
    })
  }

  const mismatch = res.headers.get('x-dshbot-version-mismatch') === '1'
  const headerReqId = res.headers.get('x-dshbot-request-id') || ''
  const raw = (await res.json().catch(() => ({}))) as Record<string, unknown>

  if (!res.ok) {
    const inferredLayer = (raw.layer as ErrorLayer | undefined)
      || (res.status >= 502 && res.status <= 504 ? 'bridge' : 'server')
    throw new ClientApiError({
      error: typeof raw.error === 'string' ? raw.error : `HTTP ${res.status}`,
      code: typeof raw.code === 'string' ? raw.code : `http_${res.status}`,
      layer: inferredLayer,
      status: typeof raw.status === 'number' ? raw.status : res.status,
      hint: typeof raw.hint === 'string'
        ? raw.hint
        : (mismatch ? '前后端版本不一致，请确认本地插件和云端服务均为 v4' : ''),
      requestId: typeof raw.requestId === 'string' ? raw.requestId : headerReqId,
      timestamp: typeof raw.timestamp === 'number' ? raw.timestamp : Date.now(),
      mismatch,
      details: {
        method,
        path,
        ...(raw.details && typeof raw.details === 'object' ? (raw.details as Record<string, unknown>) : {}),
      },
    })
  }

  return { data: raw as T, mismatch }
}

export function normalizeClientError(
  err: unknown,
  fallbackLayer: ErrorLayer = 'client',
): ClientErrorEnvelope | null {
  if (!err) return null
  if (err instanceof ClientApiError) return err.toEnvelope()
  if (typeof err === 'string') {
    return {
      error: err,
      code: 'error',
      layer: fallbackLayer,
      status: 0,
      hint: '',
      requestId: '',
      timestamp: Date.now(),
      details: null,
    }
  }
  const obj = err as Partial<ClientErrorEnvelope> & { message?: string }
  return {
    error: obj.message || String(err),
    code: obj.code || 'error',
    layer: obj.layer || fallbackLayer,
    status: obj.status || 0,
    hint: obj.hint || '',
    requestId: obj.requestId || '',
    timestamp: obj.timestamp || Date.now(),
    details: obj.details || null,
  }
}

export function subscribeEvents(
  handlers: Record<string, (payload: Record<string, unknown>) => void>,
  { onError, onOpen }: { onError?: (err: Event) => void; onOpen?: () => void } = {},
): () => void {
  const es = new EventSource(`${API_BASE}/events`)
  es.onopen = () => onOpen?.()
  es.onerror = (err) => onError?.(err)
  for (const [event, fn] of Object.entries(handlers)) {
    es.addEventListener(event, (ev) => {
      try {
        fn(JSON.parse((ev as MessageEvent<string>).data) as Record<string, unknown>)
      } catch {
        /* ignore malformed event */
      }
    })
  }
  return () => es.close()
}
