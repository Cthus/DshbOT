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
})

export class ProtocolError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message)
    this.name = 'ProtocolError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }

  toJSON() {
    return {
      error: this.message,
      code: this.code,
      ...(this.details !== undefined ? { details: this.details } : {}),
    }
  }
}

export const badRequest = (message, details) =>
  new ProtocolError(ERROR_CODES.BAD_REQUEST, message, 400, details)

export const notFound = (message = '未找到目标资源') =>
  new ProtocolError(ERROR_CODES.NOT_FOUND, message, 404)

export const conflict = (message, details) =>
  new ProtocolError(ERROR_CODES.CONFLICT, message, 409, details)

export const unauthorized = (message = '未授权访问') =>
  new ProtocolError(ERROR_CODES.UNAUTHORIZED, message, 401)
