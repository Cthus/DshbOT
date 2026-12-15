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

export function resolveConfig(env = process.env) {
  return {
    host: env.DSHBOT_BIND || '127.0.0.1',
    port: number(env.DSHBOT_PORT, 8787),
    dataDir: env.DSHBOT_DATA_DIR || join(ROOT, 'data'),
    publicDir: join(ROOT, 'public'),
    chromiumPath: env.DSHBOT_CHROMIUM || '',
    candidates: CHROMIUM_CANDIDATES,
    sandbox: env.DSHBOT_NO_SANDBOX !== '1',
    adminKey: env.DSHBOT_ADMIN_KEY || '',
    adminKeyFile: env.DSHBOT_ADMIN_KEY_FILE || '',
    idleMs: number(env.DSHBOT_IDLE_MS, 15 * 60 * 1000),
    ticketTtlMs: number(env.DSHBOT_TICKET_TTL_MS, 60 * 1000),
    webOrigin: env.DSHBOT_WEB_ORIGIN || '',
  }
}
