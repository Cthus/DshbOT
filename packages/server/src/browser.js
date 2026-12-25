/**
 * Cloud browser transport projection for DshbOT v4.
 * Supports ws-v2 remote browser server (cloud/dshbot-server) or off.
 */

export function createBrowserService({ db, env = process.env, fetchImpl = globalThis.fetch }) {
  const remoteUrl = String(env.DSHBOT_BROWSER_URL ?? '').trim().replace(/\/+$/, '')
  const streamEnabled = env.DSHBOT_BROWSER_STREAM === '1'
  const remoteKey = String(env.DSHBOT_BROWSER_KEY ?? '').trim()
  const remoteDotId = String(env.DSHBOT_BROWSER_DOT_ID ?? '').trim() || 'default'

  function transport() {
    const dot = db.dot.get()
    if (!dot?.browserEnabled) return 'off'
    if (remoteUrl && streamEnabled) return 'ws-v2'
    if (remoteUrl) return 'http-v1'
    return 'off'
  }

  async function status() {
    const current = transport()
    if (current === 'off') {
      return { enabled: false, transport: 'off', remoteConfigured: Boolean(remoteUrl) }
    }
    let remoteHealthy = null
    if (remoteUrl) {
      try {
        const res = await fetchImpl(`${remoteUrl}/healthz`, { signal: AbortSignal.timeout(4000) })
        remoteHealthy = res.ok
      } catch {
        remoteHealthy = false
      }
    }
    return {
      enabled: true,
      transport: current,
      remoteConfigured: Boolean(remoteUrl),
      remoteHealthy,
      dotId: remoteDotId,
    }
  }

  async function sleep() {
    if (!remoteUrl) return { ok: true, transport: transport(), note: 'no-remote-browser' }
    const res = await fetchImpl(`${remoteUrl}/api/dots/${encodeURIComponent(remoteDotId)}/sleep`, {
      method: 'POST',
      headers: remoteKey ? { authorization: `Bearer ${remoteKey}` } : undefined,
      signal: AbortSignal.timeout(8000),
    })
    return { ok: res.ok, status: res.status }
  }

  return { transport, status, sleep, remoteUrl, remoteKey, remoteDotId }
}
