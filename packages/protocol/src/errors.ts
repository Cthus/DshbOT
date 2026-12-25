/**
 * Structured error codes shared across server, bridge, and client UI.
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
  INTERNAL: 'internal_error',
} as const)

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]

export class ProtocolError extends Error {
  code: ErrorCode
  status: number
  details?: unknown

  constructor(code: ErrorCode, message: string, status = 400, details?: unknown) {
    super(message)
    this.name = 'ProtocolError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }

  toJSON(): { error: string; code: ErrorCode; details?: unknown } {
    return {
      error: this.message,
      code: this.code,
      ...(this.details !== undefined ? { details: this.details } : {}),
    }
  }
}

export const badRequest = (message: string, details?: unknown): ProtocolError =>
  new ProtocolError(ERROR_CODES.BAD_REQUEST, message, 400, details)

export const notFound = (message = '未找到目标资源'): ProtocolError =>
  new ProtocolError(ERROR_CODES.NOT_FOUND, message, 404)

export const conflict = (message: string, details?: unknown): ProtocolError =>
  new ProtocolError(ERROR_CODES.CONFLICT, message, 409, details)

export const unauthorized = (message = '未授权访问'): ProtocolError =>
  new ProtocolError(ERROR_CODES.UNAUTHORIZED, message, 401)
