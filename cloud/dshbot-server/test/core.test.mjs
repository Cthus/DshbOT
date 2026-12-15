import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { WebSocket } from 'ws'

import { AuthLimiter, TicketStore, createKeyRecord, verifyKey } from '../src/auth.js'
import { isPublicUrl } from '../src/browser.js'
import { createDshbotServer } from '../src/server.js'

async function startInstance() {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-test-'))
  const { key } = createKeyRecord({ name: 'bootstrap', scope: 'admin' })
  const instance = await createDshbotServer(
    { dataDir, port: 0, host: '127.0.0.1', adminKey: key, ticketTtlMs: 500 },
    { log: () => {} },
  )
  const { url } = await instance.listen()
  return {
    url,
    dataDir,
    adminKey: key,
    close: async () => {
      await instance.close()
      await rm(dataDir, { recursive: true, force: true })
    },
  }
}

function auth(key) {
  return { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
}

test('key records verify only the exact secret', () => {
  const { record, key } = createKeyRecord({ name: 'device', scope: 'device' })
  const keys = new Map([[record.id, record]])
  assert.equal(verifyKey(key, keys)?.id, record.id)
  assert.equal(verifyKey(`${key}x`, keys), null)
  assert.equal(verifyKey('nonsense', keys), null)
  assert.equal(verifyKey(key, new Map()), null)
})

test('tickets are single-use, purpose-bound and expiring', async () => {
  const tickets = new TicketStore({ ttlMs: 30 })
  const { token } = tickets.issue('dot1', 'control')
  assert.equal(tickets.consume(token, 'view'), null)
  const second = tickets.issue('dot1', 'control')
  assert.equal(tickets.consume(second.token, 'control')?.dotId, 'dot1')
  assert.equal(tickets.consume(second.token, 'control'), null)
  const expiring = tickets.issue('dot1', 'control')
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(tickets.consume(expiring.token, 'control'), null)
})

test('auth limiter blocks after too many failures', () => {
  const limiter = new AuthLimiter({ max: 3 })
  assert.equal(limiter.allow('a'), true)
  limiter.fail('a')
  limiter.fail('a')
  limiter.fail('a')
  assert.equal(limiter.allow('a'), false)
  assert.equal(limiter.allow('b'), true)
})

test('only public http(s) URLs are navigable', () => {
  assert.equal(isPublicUrl('https://example.com/a'), true)
  assert.equal(isPublicUrl('http://news.site:8080/'), true)
  for (const blocked of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'http://localhost:8787/',
    'http://127.0.0.1/',
    'http://10.0.0.5/',
    'http://192.168.1.4/',
    'http://169.254.169.254/latest/meta-data/',
    'http://foo.local/',
    'http://[::1]/',
    'http://172.20.0.1/',
  ]) {
    assert.equal(isPublicUrl(blocked), false, blocked)
  }
})

test('http surface: auth, keys, dots, tickets', async (t) => {
  const instance = await startInstance()
  t.after(() => instance.close())

  const health = await fetch(`${instance.url}/healthz`)
  assert.equal(health.status, 200)

  assert.equal((await fetch(`${instance.url}/api/dots`)).status, 401)
  assert.equal((await fetch(`${instance.url}/api/dots`, { headers: auth('dshbot_deadbeef_bogusbogusbogusbogus') })).status, 401)

  const me = await fetch(`${instance.url}/api/me`, { headers: auth(instance.adminKey) })
  assert.equal(me.status, 200)
  assert.equal((await me.json()).key.scope, 'admin')

  const created = await fetch(`${instance.url}/api/keys`, {
    method: 'POST',
    headers: auth(instance.adminKey),
    body: JSON.stringify({ name: '手机', scope: 'device' }),
  })
  assert.equal(created.status, 201)
  const device = await created.json()

  const denied = await fetch(`${instance.url}/api/dots`, {
    method: 'POST',
    headers: auth(device.key),
    body: JSON.stringify({ name: '设备不该能建' }),
  })
  assert.equal(denied.status, 403)

  const dotResponse = await fetch(`${instance.url}/api/dots`, {
    method: 'POST',
    headers: auth(instance.adminKey),
    body: JSON.stringify({ name: '调研助手', emoji: '🔎' }),
  })
  assert.equal(dotResponse.status, 201)
  const { dot } = await dotResponse.json()

  const listed = await (await fetch(`${instance.url}/api/dots`, { headers: auth(device.key) })).json()
  assert.deepEqual(listed.dots.map((entry) => entry.id), [dot.id])

  const ticket = await fetch(`${instance.url}/api/dots/${dot.id}/ticket`, {
    method: 'POST',
    headers: auth(device.key),
  })
  assert.equal(ticket.status, 200)
  const { ticket: token } = await ticket.json()
  assert.equal(typeof token, 'string')

  const lastAdmin = await fetch(`${instance.url}/api/keys/${(await (await fetch(`${instance.url}/api/keys`, { headers: auth(instance.adminKey) })).json()).keys.find((key) => key.scope === 'admin').id}`, {
    method: 'DELETE',
    headers: auth(instance.adminKey),
  })
  assert.equal(lastAdmin.status, 409)
})

test('websocket refuses invalid tickets', async (t) => {
  const instance = await startInstance()
  t.after(() => instance.close())

  const dot = await (await fetch(`${instance.url}/api/dots`, {
    method: 'POST',
    headers: auth(instance.adminKey),
    body: JSON.stringify({ name: 'ws' }),
  })).json()

  const outcome = await new Promise((resolve) => {
    const socket = new WebSocket(instance.url.replace('http', 'ws') + `/ws?ticket=bogus&dot=${dot.dot.id}`)
    socket.on('open', () => {
      socket.close()
      resolve('open')
    })
    socket.on('error', () => resolve('rejected'))
    socket.on('unexpected-response', () => resolve('rejected'))
  })
  assert.equal(outcome, 'rejected')
})

test('repeated auth failures are throttled', async (t) => {
  const instance = await startInstance()
  t.after(() => instance.close())

  let last = 0
  for (let index = 0; index < 20; index += 1) {
    const response = await fetch(`${instance.url}/api/dots`, {
      headers: auth(`dshbot_deadbeef_wrongsecretwrongsecret${index}`),
    })
    last = response.status
    if (last === 429) break
  }
  assert.equal(last, 429)
})
