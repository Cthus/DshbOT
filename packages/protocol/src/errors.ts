/**
 * Structured error codes, layers, and envelope helpers shared across
 * protocol, agent, server, bridge, and client UI.
 */

export const ERROR_CODES = Object.freeze({
  BAD_REQUEST: 'bad_request',
  UNAUTHORIZED: 'unauthorized',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not_found',
  CONFLICT: 'conflict',
  PAYLOAD_TOO_LARGE: 'payload_too_large',
  VERSION_MISMATCH: 'version_mismatch',
  SERVICE_UNAVAILABLE: 'service_unavailable',
  NOT_CONFIGURED: 'cloud_not_configured',
  CREDENTIALS_REJECTED: 'cloud_credentials_rejected',
  UNREACHABLE: 'cloud_unreachable',
  TIMEOUT: 'cloud_timeout',
  REDIRECT_REFUSED: 'cloud_redirect_refused',
  LLM_NOT_CONFIGURED: 'llm_not_configured',
  LLM_AUTH_FAILED: 'llm_auth_failed',
  LLM_RATE_LIMIT: 'llm_rate_limit',
  LLM_REQUEST_FAILED: 'llm_request_failed',
  LLM_TIMEOUT: 'llm_timeout',
  DB_ERROR: 'db_error',
  TOOL_FAILED: 'tool_failed',
  MAILBOX_ERROR: 'mailbox_error',
  BROWSER_ERROR: 'browser_error',
  INTERNAL: 'internal_error',
} as const)

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]

export type ErrorLayer =
  | 'client'
  | 'bridge'
  | 'server'
  | 'db'
  | 'llm'
  | 'tool'
  | 'mailbox'
  | 'browser'
  | 'scheduler'

export const ERROR_LAYER_LABELS: Readonly<Record<ErrorLayer, string>> = Object.freeze({
  client: '前端面板',
  bridge: '本地桥接',
  server: '云端服务',
  db: '数据库',
  llm: '模型接口',
  tool: '工具调用',
  mailbox: '独立邮箱',
  browser: '云浏览器',
  scheduler: '定时调度',
})

export interface ErrorEnvelope {
  error: string
  code: ErrorCode
  layer: ErrorLayer
  status: number
  hint?: string
  requestId?: string
  timestamp: number
  details?: Record<string, unknown>
}

export function redactSecrets(input: unknown): string {
  return String(input ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._\-+=]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[REDACTED]')
    .replace(/(token|password|api[_-]?key|secret)\s*[:=]\s*["']?[^\s"',;}]+/gi, '$1=[REDACTED]')
}

export class ProtocolError extends Error {
  code: ErrorCode
  status: number
  layer: ErrorLayer
  hint?: string
  requestId?: string
  timestamp: number
  details?: Record<string, unknown>

  constructor(
    code: ErrorCode,
    message: string,
    status = 400,
    options?: {
      layer?: ErrorLayer
      hint?: string
      requestId?: string
      details?: Record<string, unknown>
    } | unknown,
  ) {
    super(redactSecrets(message))
    this.name = 'ProtocolError'
    this.code = code
    this.status = status
    const isOpts = options && typeof options === 'object' && !Array.isArray(options)
    const rec = isOpts ? (options as Record<string, unknown>) : null
    const hasMetaKeys = Boolean(rec && ('layer' in rec || 'hint' in rec || 'requestId' in rec || 'details' in rec))
    this.layer = (hasMetaKeys && typeof rec?.layer === 'string' ? rec.layer : 'server') as ErrorLayer
    this.hint = hasMetaKeys && typeof rec?.hint === 'string' ? rec.hint : undefined
    this.requestId = hasMetaKeys && typeof rec?.requestId === 'string' ? rec.requestId : undefined
    this.timestamp = Date.now()
    if (hasMetaKeys && rec?.details && typeof rec.details === 'object') {
      this.details = rec.details as Record<string, unknown>
    } else if (options !== undefined && !hasMetaKeys) {
      this.details = { raw: redactSecrets(options) }
    }
  }

  toJSON(): ErrorEnvelope {
    return {
      error: this.message,
      code: this.code,
      layer: this.layer,
      status: this.status,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.requestId ? { requestId: this.requestId } : {}),
      timestamp: this.timestamp,
      ...(this.details ? { details: this.details } : {}),
    }
  }
}

export function isSqlError(err: unknown): boolean {
  const msg = String((err as Error)?.message ?? '')
  return /SQLITE|sqlite|database is locked|constraint failed/i.test(msg)
}

export function toErrorEnvelope(
  err: unknown,
  fallback: { layer?: ErrorLayer; requestId?: string; status?: number; details?: Record<string, unknown> } = {},
): ErrorEnvelope {
  if (err instanceof ProtocolError) {
    const json = err.toJSON()
    return {
      ...json,
      requestId: json.requestId ?? fallback.requestId,
      details: json.details || fallback.details
        ? { ...(fallback.details ?? {}), ...(json.details ?? {}) }
        : undefined,
    }
  }
  const e = err as Error & { code?: string; status?: number }
  const dbErr = isSqlError(err)
  const layer: ErrorLayer = dbErr ? 'db' : (fallback.layer ?? 'server')
  const code: ErrorCode = dbErr ? ERROR_CODES.DB_ERROR : ERROR_CODES.INTERNAL
  const hint = dbErr
    ? 'SQLite 数据库操作失败，请检查 /var/lib/dshbot-v4 目录权限、磁盘空间或是否有并发锁'
    : '服务端未预期异常，请点击「复制诊断」并查看服务日志 (journalctl -u dshbot-v4)'
  return {
    error: redactSecrets(e?.message || String(err)),
    code,
    layer,
    status: fallback.status ?? 500,
    hint,
    ...(fallback.requestId ? { requestId: fallback.requestId } : {}),
    timestamp: Date.now(),
    details: {
      errorName: e?.name || 'Error',
      ...(fallback.details ?? {}),
    },
  }
}

export const badRequest = (message: string, details?: unknown): ProtocolError =>
  new ProtocolError(ERROR_CODES.BAD_REQUEST, message, 400, {
    layer: 'server',
    hint: '请检查输入参数格式后重试',
    details: details && typeof details === 'object' ? (details as Record<string, unknown>) : (details !== undefined ? { value: details } : undefined),
  })

export const notFound = (message = '未找到目标资源', hint = '资源可能已被删除，或前后端版本/路径不一致'): ProtocolError =>
  new ProtocolError(ERROR_CODES.NOT_FOUND, message, 404, { layer: 'server', hint })

export const conflict = (message: string, hint = '请等待当前任务完成或点击停止后重试'): ProtocolError =>
  new ProtocolError(ERROR_CODES.CONFLICT, message, 409, { layer: 'server', hint })

export const unauthorized = (message = '未授权访问'): ProtocolError =>
  new ProtocolError(ERROR_CODES.UNAUTHORIZED, message, 401, {
    layer: 'server',
    hint: '请确认本地 DSHBOT_CLOUD_TOKEN 与云端 DSHBOT_API_TOKEN 一致',
  })
