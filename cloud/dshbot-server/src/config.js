import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const ROOT = join(here, '..')

const CHROMIUM_CANDIDATES = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/local/bin/chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
]

export const VIEWPORT = { width: 1280, height: 800 }

function number(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * DSHBOT_STREAM_V2_DOTS enables the versioned stream protocol for the listed
 * remote Dot ids (`*` enables it for every Dot, e.g. on a dedicated browser
 * host). Dots not listed keep the legacy v1 HTTP/WS browser interface.
 */
export function normalizeDotList(value) {
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.all === 'boolean') {
    return { all: value.all, ids: new Set([...(value.ids ?? [])].map(String)) }
  }
  const items = Array.isArray(value) || value instanceof Set
    ? [...value].map((entry) => String(entry).trim()).filter(Boolean)
    : String(value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean)
  const all = items.includes('*')
  return { all, ids: new Set(items.filter((entry) => entry !== '*')) }
}

export function dotListIncludes(list, id) {
  if (!list) return false
  if (list.all === true) return true
  return Boolean(list.ids?.has?.(String(id)))
}

export function resolveConfig(env = process.env) {
  return {
    host: env.DSHBOT_BIND || '127.0.0.1',
    port: number(env.DSHBOT_PORT, 8787),
    dataDir: env.DSHBOT_DATA_DIR || join(ROOT, 'data'),
    publicDir: join(ROOT, 'public'),
    chromiumPath: env.DSHBOT_CHROMIUM || '',
    candidates: CHROMIUM_CANDIDATES,
    sandbox: env.DSHBOT_NO_SANDBOX !== '1',
    allowLocal: env.DSHBOT_ALLOW_LOCAL === '1',
    adminKey: env.DSHBOT_ADMIN_KEY || '',
    adminKeyFile: env.DSHBOT_ADMIN_KEY_FILE || '',
    idleMs: number(env.DSHBOT_IDLE_MS, 15 * 60 * 1000),
    humanIdleMs: number(env.DSHBOT_HUMAN_IDLE_MS, 5 * 60 * 1000),
    ticketTtlMs: number(env.DSHBOT_TICKET_TTL_MS, 60 * 1000),
    webOrigin: env.DSHBOT_WEB_ORIGIN || '',
    streamV2Dots: normalizeDotList(env.DSHBOT_STREAM_V2_DOTS || ''),
    heartbeatMs: number(env.DSHBOT_HEARTBEAT_MS, 5_000),
    heartbeatMisses: number(env.DSHBOT_HEARTBEAT_MISSES, 3),
    slowViewerMs: number(env.DSHBOT_SLOW_VIEWER_MS, 2_000),
    frameHighWaterBytes: number(env.DSHBOT_FRAME_HIGH_WATER, 256 * 1024),
    maxViewers: number(env.DSHBOT_MAX_VIEWERS, 8),
    maxConnections: number(env.DSHBOT_MAX_CONNECTIONS, 64),
    inputRatePerSecond: number(env.DSHBOT_INPUT_RATE, 300),
    navCommitTimeoutMs: number(env.DSHBOT_NAV_COMMIT_TIMEOUT_MS, 10_000),
    navLoadTimeoutMs: number(env.DSHBOT_NAV_LOAD_TIMEOUT_MS, 5_000),
    inputWaitTimeoutMs: number(env.DSHBOT_INPUT_WAIT_TIMEOUT_MS, 1_000),
  }
}
