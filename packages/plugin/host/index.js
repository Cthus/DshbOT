import { BRIDGE_PREFIX, createCloudBridge } from './bridge.js'

export const inject = ['webServer']

export function apply(ctx) {
  const bridge = createCloudBridge()
  const webServer = ctx.webServer
  if (typeof webServer?.registerPrefix === 'function') {
    webServer.registerPrefix(BRIDGE_PREFIX, bridge, { requireOwner: true })
  } else if (typeof webServer?.register === 'function') {
    webServer.register(BRIDGE_PREFIX, bridge)
  }
}
