import { readFileSync } from 'node:fs'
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
} from '@dshbot/protocol'

export const BRIDGE_PREFIX = '/dshbot-api/v4'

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

function writeJson(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  })
  res.end(body)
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
    const cfg = readBridgeConfig(env)
    if (!cfg.ok) {
      return writeJson(res, 503, { error: cfg.error, code: cfg.code })
    }

    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const suffix = reqUrl.pathname.slice(BRIDGE_PREFIX.length) || '/'
    const method = req.method ?? 'GET'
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
          return writeJson(res, 413, { error: '请求体过大', code: ERROR_CODES.PAYLOAD_TOO_LARGE })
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
          ...(req.headers['content-type'] ? { 'content-type': String(req.headers['content-type']) } : {}),
          accept: isSse ? 'text/event-stream' : 'application/json',
        },
        ...(body && body.length > 0 ? { body: new Uint8Array(body) } : {}),
      })
    } catch (err) {
      if (timer) clearTimeout(timer)
      if ((err as Error)?.name === 'AbortError') {
        return writeJson(res, 504, { error: '云端服务响应超时', code: ERROR_CODES.TIMEOUT })
      }
      return writeJson(res, 502, { error: '无法连接云端服务', code: ERROR_CODES.UNREACHABLE })
    }

    if (upstream.status >= 300 && upstream.status < 400) {
      if (timer) clearTimeout(timer)
      return writeJson(res, 502, { error: '已拒绝上游重定向', code: ERROR_CODES.REDIRECT_REFUSED })
    }

    if (upstream.status === 401 || upstream.status === 403) {
      if (timer) clearTimeout(timer)
      return writeJson(res, 502, {
        error: '云端令牌被拒绝，请检查 DSHBOT_CLOUD_TOKEN',
        code: ERROR_CODES.CREDENTIALS_REJECTED,
      })
    }

    const cloudVersion = upstream.headers.get(HEADER_API_VERSION) || ''
    const cloudMajor = Number.parseInt(cloudVersion, 10)
    const mismatch = Boolean(cloudVersion) && cloudMajor !== API_MAJOR

    const headers: Record<string, string> = {
      'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      'cache-control': isSse ? 'no-cache, no-store, no-transform' : 'no-store',
      [HEADER_PLUGIN_VERSION]: API_VERSION,
      ...(cloudVersion ? { [HEADER_CLOUD_VERSION]: cloudVersion } : {}),
      ...(mismatch ? { [HEADER_VERSION_MISMATCH]: '1' } : {}),
    }

    if (isSse && upstream.body) {
      res.writeHead(upstream.status, { ...headers, connection: 'keep-alive', 'x-accel-buffering': 'no' })
      Readable.fromWeb(upstream.body as unknown as NodeReadableStream).pipe(res)
      res.on('close', () => controller.abort())
      return
    }

    const buf = Buffer.from(await upstream.arrayBuffer())
    if (timer) clearTimeout(timer)
    res.writeHead(upstream.status, { ...headers, 'content-length': buf.length })
    res.end(buf)
  }
}
