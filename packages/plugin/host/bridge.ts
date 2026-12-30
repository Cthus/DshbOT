import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import {
  API_MAJOR,
  API_PREFIX,
  API_VERSION,
  ERROR_CODES,
  HEADER_API_VERSION,
  HEADER_CLOUD_VERSION,
  HEADER_PLUGIN_VERSION,
  HEADER_VERSION_MISMATCH,
  LIMITS,
  redactSecrets,
} from '@dshbot/protocol'
import type { ErrorEnvelope } from '@dshbot/protocol'

export const BRIDGE_PREFIX = '/dshbot-api/v4'
const HEADER_REQUEST_ID = 'x-dshbot-request-id'

export type BridgeConfig =
  | { ok: true; origin: string; token: string }
  | { ok: false; error: string; code: string }

export function readBridgeConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const envUrl = String(env.DSHBOT_CLOUD_URL ?? '').trim()
  const envToken = String(env.DSHBOT_CLOUD_TOKEN ?? '').trim()
  let fileUrl = ''
  let fileToken = ''
  const cfgPath = env.DSHBOT_CLOUD_CONFIG
    || join(env.DSH_HOME || join(homedir(), '.dsh'), 'dshbot', 'bridge.json')
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as { url?: unknown; token?: unknown }
    if (typeof parsed?.url === 'string') fileUrl = parsed.url.trim()
    if (typeof parsed?.token === 'string') fileToken = parsed.token.trim()
  } catch {
    /* optional local config file */
  }
  const url = envUrl || fileUrl
  const token = envToken || fileToken
  if (!url) return { ok: false, error: '未配置云端地址（DSHBOT_CLOUD_URL）', code: ERROR_CODES.NOT_CONFIGURED }
  if (!token) return { ok: false, error: '未配置云端令牌（DSHBOT_CLOUD_TOKEN）', code: ERROR_CODES.NOT_CONFIGURED }
  let origin: string
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return { ok: false, error: 'DSHBOT_CLOUD_URL 格式非法', code: ERROR_CODES.NOT_CONFIGURED }
    }
    origin = parsed.origin
  } catch {
    return { ok: false, error: 'DSHBOT_CLOUD_URL 不是合法 URL', code: ERROR_CODES.NOT_CONFIGURED }
  }
  return { ok: true, origin, token }
}

function writeJson(
  res: ServerResponse,
  status: number,
  payload: ErrorEnvelope,
  extraHeaders: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...(payload.requestId ? { [HEADER_REQUEST_ID]: payload.requestId } : {}),
    ...extraHeaders,
  })
  res.end(body)
}

function bridgeError(
  status: number,
  code: ErrorEnvelope['code'],
  error: string,
  hint: string,
  requestId: string,
  details?: Record<string, unknown>,
): ErrorEnvelope {
  return {
    error: redactSecrets(error),
    code,
    layer: 'bridge',
    status,
    hint,
    requestId,
    timestamp: Date.now(),
    ...(details ? { details } : {}),
  }
}

export function createCloudBridge({
  env = process.env,
  fetchImpl = globalThis.fetch,
}: {
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof globalThis.fetch
} = {}) {
  const timeoutMs = Math.max(5000, Number(env.DSHBOT_CLOUD_TIMEOUT_MS ?? 180000))

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestId = `req-${randomUUID().slice(0, 8)}`
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const suffix = reqUrl.pathname.slice(BRIDGE_PREFIX.length) || '/'
    const method = req.method ?? 'GET'

    const cfg = readBridgeConfig(env)
    if (!cfg.ok) {
      return writeJson(
        res,
        503,
        bridgeError(
          503,
          ERROR_CODES.NOT_CONFIGURED,
          cfg.error,
          '请设置环境变量 DSHBOT_CLOUD_URL / DSHBOT_CLOUD_TOKEN，或检查 ~/.dsh/dshbot/bridge.json',
          requestId,
          { method, path: suffix },
        ),
      )
    }

    const isSse = suffix === '/events' && method === 'GET'
    const upstreamUrl = `${cfg.origin}${API_PREFIX}${suffix}${reqUrl.search}`

    let body: Buffer | undefined
    if (!['GET', 'HEAD'].includes(method)) {
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
        total += buf.length
        if (total > LIMITS.MAX_MESSAGE_BYTES) {
          return writeJson(
            res,
            413,
            bridgeError(413, ERROR_CODES.PAYLOAD_TOO_LARGE, '请求体过大', '请减少图片数量或压缩体积后重试', requestId, { method, path: suffix }),
          )
        }
        chunks.push(buf)
      }
      body = Buffer.concat(chunks)
    }

    const controller = new AbortController()
    const timer = isSse ? null : setTimeout(() => controller.abort(), timeoutMs)
    req.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })

    let upstream: Response
    try {
      upstream = await fetchImpl(upstreamUrl, {
        method,
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${cfg.token}`,
          [HEADER_REQUEST_ID]: requestId,
          ...(req.headers['content-type'] ? { 'content-type': String(req.headers['content-type']) } : {}),
          accept: isSse ? 'text/event-stream' : 'application/json',
        },
        ...(body && body.length > 0 ? { body: new Uint8Array(body) } : {}),
      })
    } catch (err) {
      if (timer) clearTimeout(timer)
      const e = err as Error & { cause?: { code?: string } }
      if (e?.name === 'AbortError') {
        return writeJson(
          res,
          504,
          bridgeError(
            504,
            ERROR_CODES.TIMEOUT,
            `云端服务响应超时（>${Math.round(timeoutMs / 1000)}s）`,
            '请检查网络/SSH 隧道是否卡住，或查看云端服务日志 (journalctl -u dshbot-v4)',
            requestId,
            { upstreamOrigin: cfg.origin, method, path: suffix },
          ),
        )
      }
      const causeCode = e?.cause?.code || e?.name || 'NETWORK_ERROR'
      const hint = causeCode === 'ECONNREFUSED'
        ? `目标端口拒绝连接：请确认 SSH 隧道或 ${cfg.origin} 上的 dshbot-v4 服务正在运行`
        : '请检查本地 SSH 隧道、网络连接或 DSHBOT_CLOUD_URL 配置'
      return writeJson(
        res,
        502,
        bridgeError(
          502,
          ERROR_CODES.UNREACHABLE,
          `无法连接云端服务（${causeCode}）`,
          hint,
          requestId,
          { upstreamOrigin: cfg.origin, method, path: suffix, cause: causeCode },
        ),
      )
    }

    if (upstream.status >= 300 && upstream.status < 400) {
      if (timer) clearTimeout(timer)
      return writeJson(
        res,
        502,
        bridgeError(
          502,
          ERROR_CODES.REDIRECT_REFUSED,
          `已拒绝上游重定向（HTTP ${upstream.status}）`,
          '请把 DSHBOT_CLOUD_URL 直接指向最终的服务地址，不要经过会跳转的入口',
          requestId,
          { upstreamOrigin: cfg.origin, method, path: suffix, upstreamStatus: upstream.status },
        ),
      )
    }

    if (upstream.status === 401 || upstream.status === 403) {
      if (timer) clearTimeout(timer)
      return writeJson(
        res,
        502,
        bridgeError(
          502,
          ERROR_CODES.CREDENTIALS_REJECTED,
          `云端令牌被拒绝（HTTP ${upstream.status}）`,
          '请检查本地 DSHBOT_CLOUD_TOKEN / bridge.json 是否与云端 /etc/dshbot/dshbot-v4.env 的 DSHBOT_API_TOKEN 一致',
          requestId,
          { upstreamOrigin: cfg.origin, method, path: suffix, upstreamStatus: upstream.status },
        ),
      )
    }

    const cloudVersion = upstream.headers.get(HEADER_API_VERSION) || ''
    const cloudMajor = Number.parseInt(cloudVersion, 10)
    const mismatch = Boolean(cloudVersion) && cloudMajor !== API_MAJOR

    const headers: Record<string, string> = {
      'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      'cache-control': isSse ? 'no-cache, no-store, no-transform' : 'no-store',
      [HEADER_PLUGIN_VERSION]: API_VERSION,
      [HEADER_REQUEST_ID]: upstream.headers.get(HEADER_REQUEST_ID) || requestId,
      ...(cloudVersion ? { [HEADER_CLOUD_VERSION]: cloudVersion } : {}),
      ...(mismatch ? { [HEADER_VERSION_MISMATCH]: '1' } : {}),
    }

    if (isSse && upstream.body) {
      res.writeHead(upstream.status, { ...headers, connection: 'keep-alive', 'x-accel-buffering': 'no' })
      const stream = Readable.fromWeb(upstream.body as unknown as NodeReadableStream)
      stream.on('error', () => {
        if (!res.writableEnded) res.end()
      })
      res.on('error', () => {
        stream.destroy()
      })
      stream.pipe(res)
      res.on('close', () => {
        stream.destroy()
        try { controller.abort() } catch { /* ignore */ }
      })
      return
    }

    const buf = Buffer.from(await upstream.arrayBuffer())
    if (timer) clearTimeout(timer)
    res.writeHead(upstream.status, { ...headers, 'content-length': buf.length })
    res.end(buf)
  }
}
