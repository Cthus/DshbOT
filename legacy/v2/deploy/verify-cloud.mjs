// Run on the Dots host as dshdots. Never print the boot URL, session cookies or screenshots.
import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

const origin = 'http://127.0.0.1:13080'
function check(condition, reason) {
  if (!condition) throw Error(reason)
}
// The health route becomes available before DSH finishes publishing its start URL.
let signIn
for (let i = 0; i < 60 && !signIn; i++) {
  const log = await readFile('/run/dsh-dots/web.log', 'utf8')
  signIn = log.match(/^dsh web: (http:\/\/127\.0\.0\.1:13080\/\?token=[\w.~%=-]+)/m)?.[1]
  if (!signIn) await sleep(500)
}
check(signIn, 'Missing local launch URL')
const anonymous = await fetch(origin + '/dots-api/state', { redirect: 'manual' })
check([401, 403].includes(anonymous.status), 'Unexpected anonymous access response ' + anonymous.status)
async function connect() {
  const visit = await fetch(signIn, { redirect: 'manual' })
  const cookie = visit.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
  check(cookie && visit.status < 400, 'DSH login failed')
  return async (path = '/state', data) => {
    const response = await fetch(origin + '/dots-api' + path, {
      method: data ? 'POST' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(30000),
      headers: { cookie, origin, 'x-dots-browser': '1', 'content-type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
    })
    check(response.ok, path + ' failed ' + response.status)
    return response.json()
  }
}
const desktop = await connect()
const phone = await connect()
const state = await desktop()
check(state.version === (await phone()).version, 'Versions differ')
console.log('Authenticated clients OK, anonymous access denied. Dots', state.version)
if (process.argv.includes('--initialize')) {
  check(!state.dots.length && !state.tasks.length, 'Initialization only applies to an empty profile')
  const { dot } = await desktop('/dot', { name: '云端助手', browser: true })
  const id = dot.id
  check((await phone()).dots.some(d => d.id === id), 'Dot not shared')
  const control = (client, action, extra = {}) => client('/browser', { id, action, ...extra })
  const opened = await control(desktop, 'open')
  check(opened.image && opened.document && !opened.manual, 'No cloud browser')
  const taken = await control(phone, 'take')
  check(taken.manual && opened.document === taken.document, 'Takeover mismatch')
  check((await control(desktop, 'frame')).manual, 'Desktop missed handoff')
  const next = await control(phone, 'newTab', { document: taken.document })
  const current = await control(desktop, 'frame')
  check(next.document === current.document && current.tabs === 2, 'Tabs not synchronized')
  await control(phone, 'closeTab', { document: next.document })
  await control(phone, 'give')
  check(!(await control(desktop, 'frame')).manual, 'Browser not returned')
  await control(desktop, 'close')
  console.log('Shared cloud browser, manual takeover, synchronized tabs, return and sleep OK')
}
