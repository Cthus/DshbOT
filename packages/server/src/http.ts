import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  API_VERSION,
  ERROR_CODES,
  HEADER_API_VERSION,
  LIMITS,
  ProtocolError,
} from '@dshbot/protocol'

export const HEADER_REQUEST_ID = 'x-dshbot-request-id'

export function sendJson(res: ServerResponse, status: number, payload: unknown, requestId?: string): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    [HEADER_API_VERSION]: API_VERSION,
    ...(requestId ? { [HEADER_REQUEST_ID]: requestId } : {}),
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

export function checkBearer(req: IncomingMessage, expectedToken: string): boolean {
  const header = String(req.headers.authorization ?? '')
  if (!header.startsWith('Bearer ')) return false
  const got = Buffer.from(header.slice(7).trim())
  const exp = Buffer.from(String(expectedToken ?? ''))
  if (got.length === 0 || got.length !== exp.length) return false
  return timingSafeEqual(got, exp)
}

export async function readJson(req: IncomingMessage, maxBytes = LIMITS.MAX_MESSAGE_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buf.length
    if (total > maxBytes) {
      throw new ProtocolError(ERROR_CODES.PAYLOAD_TOO_LARGE, '请求体超过大小限制', 413, {
        layer: 'server',
        hint: '请减少上传图片数量或压缩图片大小后重试',
        details: { maxBytes, receivedBytes: total },
      })
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    throw new ProtocolError(ERROR_CODES.BAD_REQUEST, 'JSON 格式无效', 400, {
      layer: 'server',
      hint: '请求体不是合法 JSON',
    })
  }
}

export function matchPath(pathname: string, pattern: string): Record<string, string> | null {
  const pParts = pathname.split('/').filter(Boolean)
  const tParts = pattern.split('/').filter(Boolean)
  if (pParts.length !== tParts.length) return null
  const params: Record<string, string> = {}
  for (let i = 0; i < tParts.length; i++) {
    if (tParts[i].startsWith(':')) {
      params[tParts[i].slice(1)] = decodeURIComponent(pParts[i])
    } else if (tParts[i] !== pParts[i]) {
      return null
    }
  }
  return params
}
