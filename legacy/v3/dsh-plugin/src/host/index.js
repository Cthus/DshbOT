/**
 * Local DSH adapter for Dot.
 *
 * DSH only hosts the UI; the Dot service itself runs as the standalone cloud
 * process (`cloud/service/main.js`). This module declares the DSH service it
 * needs — `webServer` — and forwards same-origin `/dshbot-api` requests to the
 * configured cloud service. It never imports cloud service source, never
 * reads/writes Dot data, and never registers a Dot Agent, tools or mail checks.
 * The optional tunnel supervisor only keeps a local SSH forward process alive;
 * it does not run Dot state, timers or the agent loop in DSH. The plugin is
 * independently packageable and must work without the repository's `cloud/`
 * directory.
 */
import { applyCloudBridge } from './cloud-bridge.js'
import startTunnelSupervisor from './tunnel-supervisor.js'

export const inject = ['webServer']

export function apply(ctx) {
  applyCloudBridge(ctx)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => startTunnelSupervisor(ctx), 'dshbot.tunnelSupervisor()')
  } else {
    startTunnelSupervisor(ctx)
  }
}
