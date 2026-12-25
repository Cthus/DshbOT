import { timingSafeEqual } from 'node:crypto'
import {
  API_VERSION,
  ERROR_CODES,
  HEADER_API_VERSION,
  LIMITS,
  ProtocolError,
} from '@dshbot/protocol'

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    [HEADER_API_VERSION]: API_VERSION,
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

export function checkBearer(req, expectedToken) {
  const header = String(req.headers.authorization ?? '')
  if (!header.startsWith('Bearer ')) return false
  const got = Buffer.from(header.slice(7).trim())
  const exp = Buffer.from(String(expectedToken ?? ''))
  if (got.length === 0 || got.length !== exp.length) return false
  return timingSafeEqual(got, exp)
}

export async function readJson(req, maxBytes = LIMITS.MAX_MESSAGE_BYTES) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) {
      throw new ProtocolError(ERROR_CODES.PAYLOAD_TOO_LARGE, '请求体超过大小限制', 413)
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new ProtocolError(ERROR_CODES.BAD_REQUEST, 'JSON 格式无效', 400)
  }
}

export function matchPath(pathname, pattern) {
  const pParts = pathname.split('/').filter(Boolean)
  const tParts = pattern.split('/').filter(Boolean)
  if (pParts.length !== tParts.length) return null
  const params = {}
  for (let i = 0; i < tParts.length; i++) {
    if (tParts[i].startsWith(':')) {
      params[tParts[i].slice(1)] = decodeURIComponent(pParts[i])
    } else if (tParts[i] !== pParts[i]) {
      return null
    }
  }
  return params
}
