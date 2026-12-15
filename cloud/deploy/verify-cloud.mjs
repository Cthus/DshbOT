// Run on the DshbOT host as dshbot. Never print the boot URL, session cookies or screenshots.
import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

const origin = 'http://127.0.0.1:13080'
function check(condition, reason) {
  if (!condition) throw Error(reason)
}
// The health route becomes available before DSH finishes publishing its start URL.
let signIn
for (let i = 0; i < 60 && !signIn; i++) {
  const log = await readFile('/run/dshbot/web.log', 'utf8')
  signIn = log.match(/^dsh web: (http:\/\/127\.0\.0\.1:13080\/\?token=[\w.~%=-]+)/m)?.[1]
  if (!signIn) await sleep(500)
}
check(signIn, 'Missing local launch URL')
const anonymous = await fetch(origin + '/dshbot-api/state', { redirect: 'manual' })
check([401, 403].includes(anonymous.status), 'Unexpected anonymous access response ' + anonymous.status)
async function connect() {
  const visit = await fetch(signIn, { redirect: 'manual' })
  const cookie = visit.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
  check(cookie && visit.status < 400, 'DSH login failed')
  return async (path = '/state', data) => {
    const response = await fetch(origin + '/dshbot-api' + path, {
      method: data ? 'POST' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(30000),
      headers: { cookie, origin, 'x-dshbot-browser': '1', 'content-type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
    })
    check(response.ok, path + ' failed ' + response.status)
    return response.json()
  }
}
const client = await connect()
let state = await client()
check(state.serverMode && state.dots.length === 1, 'Expected one server Dot')
for (let i = 0; i < 15 && !state.dots[0].attached; i++) {
  await sleep(1000)
  state = await client()
}
check(state.dots[0].attached && !state.recoveryError, 'Session recovery failed')
check(state.lastCheckAt && Date.now() - state.lastCheckAt < 75000, 'Stale heartbeat')
const second = await connect()
check((await second()).dots[0].sessionId === state.dots[0].sessionId, 'Session mismatch')
console.log('Private access, shared session and heartbeat OK', state.version, state.timeZone, state.startedAt, state.lastCheckAt)
