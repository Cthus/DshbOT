import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { WebSocket } from 'ws'

import { createKeyRecord } from '../src/auth.js'
import { createDshbotServer } from '../src/server.js'

const enabled = process.env.DSHBOT_SMOKE === '1'

/**
 * 真浏览器烟雾测试：需要本机装 Chrome/Edge，或设置 DSHBOT_CHROMIUM。
 * 默认跳过，因为它会启动 Chromium 并且访问网络。
 */
test('remote browser streams frames and accepts navigation', { skip: !enabled && 'DSHBOT_SMOKE!=1' }, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-smoke-'))
  const { key } = createKeyRecord({ name: 'smoke', scope: 'admin' })
  const instance = await createDshbotServer(
    { dataDir, port: 0, host: '127.0.0.1', adminKey: key, idleMs: 5_000 },
    { log: () => {} },
  )
  const { url } = await instance.listen()
  t.after(async () => {
    await instance.close()
    await rm(dataDir, { recursive: true, force: true })
  })

  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
  const { dot } = await (await fetch(`${url}/api/dots`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: '烟雾测试' }),
  })).json()

  const started = await fetch(`${url}/api/dots/${dot.id}/start`, { method: 'POST', headers })
  assert.equal(started.status, 200)

  const navigation = await fetch(`${url}/api/dots/${dot.id}/navigate`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ url: 'https://example.com/' }),
  })
  assert.equal(navigation.status, 200)

  const { ticket } = await (await fetch(`${url}/api/dots/${dot.id}/ticket`, { method: 'POST', headers })).json()
  const socket = new WebSocket(url.replace('http', 'ws') + `/ws?ticket=${encodeURIComponent(ticket)}`)
  let frames = 0
  let hello = null
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('超时：没有收到浏览器画面')), 20_000)
    socket.on('message', (data, isBinary) => {
      if (!isBinary) {
        const event = JSON.parse(String(data))
        if (event.type === 'hello') hello = event
        return
      }
      frames += 1
      if (frames >= 2) {
        clearTimeout(timer)
        resolve()
      }
    })
    socket.on('error', reject)
  })
  assert.ok(hello, '应该先收到 hello')
  assert.ok(frames >= 2, '应该持续收到画面帧')

  socket.send(JSON.stringify({ type: 'takeover', name: 'smoke' }))
  const navigated = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 15_000)
    socket.on('message', (data, isBinary) => {
      if (isBinary) return
      const event = JSON.parse(String(data))
      if (event.type === 'nav' && String(event.url).includes('example.com')) {
        clearTimeout(timer)
        resolve(true)
      }
    })
    socket.send(JSON.stringify({ type: 'navigate', url: 'https://example.com/?from=ws' }))
  })
  socket.close()
  assert.equal(navigated, true, '导航后应该回报新的 URL')
})
