import type { IncomingMessage, ServerResponse } from 'node:http'
import { ERROR_CODES } from '@dshbot/protocol'
import { BRIDGE_PREFIX, createCloudBridge } from './bridge.ts'

export const inject = ['webServer'] as const

interface PeerLike {
  principal?: { kind?: string }
  signal?: AbortSignal
}

interface RouteRegistration {
  kind: 'prefix'
  path: string
  auth: 'required'
  handler: (req: IncomingMessage, res: ServerResponse, peer?: PeerLike) => Promise<void>
}

interface WebServerLike {
  register?: (registration: RouteRegistration) => (() => void) | void
}

interface ContextLike {
  webServer?: WebServerLike
  effect?: (fn: () => (() => void) | void, name?: string) => void
  get?: (name: string) => { admit?: (req: IncomingMessage) => { peer?: PeerLike; rejection?: number } } | undefined
  logger?: { warn?: (msg: string) => void }
}

export function apply(ctx: ContextLike): void {
  const webServer = ctx?.webServer
  if (!webServer || typeof webServer.register !== 'function') {
    ctx?.logger?.warn?.('dshbot v4: DSH host has no webServer.register, bridge not registered')
    return
  }

  const bridge = createCloudBridge()
  const handler = async (req: IncomingMessage, res: ServerResponse, peer?: PeerLike): Promise<void> => {
    let admitted = peer
    if (admitted === undefined) {
      const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
      const admission = connection?.admit?.(req)
      if (!admission?.peer || admission.rejection) {
        const status = admission?.rejection === 403 ? 403 : 401
        const body = JSON.stringify({
          error: status === 403 ? '无权访问 DshbOT 接口' : '未登录或会话已失效',
          code: status === 403 ? ERROR_CODES.FORBIDDEN : ERROR_CODES.UNAUTHORIZED,
          layer: 'bridge',
          status,
          hint: '请先在本地 DSH 页面登录 owner 账号后重试',
          timestamp: Date.now(),
        })
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(body),
        })
        res.end(body)
        return
      }
      admitted = admission.peer
    }
    if (admitted?.principal?.kind !== 'owner' || admitted.signal?.aborted) {
      const body = JSON.stringify({
        error: '仅 owner 可访问 DshbOT 桥接接口',
        code: ERROR_CODES.FORBIDDEN,
        layer: 'bridge',
        status: 403,
        hint: '请使用 owner 账号登录本地 DSH 后重试',
        timestamp: Date.now(),
      })
      res.writeHead(403, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
      })
      res.end(body)
      return
    }
    await bridge(req, res)
  }

  const registration: RouteRegistration = {
    kind: 'prefix',
    path: BRIDGE_PREFIX,
    auth: 'required',
    handler,
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => webServer.register!(registration), 'dshbot.v4Bridge()')
  } else {
    webServer.register(registration)
  }
}
