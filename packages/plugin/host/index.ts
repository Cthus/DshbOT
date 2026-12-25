import { BRIDGE_PREFIX, createCloudBridge } from './bridge.ts'

export const inject = ['webServer'] as const

interface WebServerLike {
  registerPrefix?: (prefix: string, handler: ReturnType<typeof createCloudBridge>, opts?: { requireOwner?: boolean }) => void
  register?: (prefix: string, handler: ReturnType<typeof createCloudBridge>) => void
}

export function apply(ctx: { webServer?: WebServerLike }): void {
  const bridge = createCloudBridge()
  const webServer = ctx.webServer
  if (typeof webServer?.registerPrefix === 'function') {
    webServer.registerPrefix(BRIDGE_PREFIX, bridge, { requireOwner: true })
  } else if (typeof webServer?.register === 'function') {
    webServer.register(BRIDGE_PREFIX, bridge)
  }
}
