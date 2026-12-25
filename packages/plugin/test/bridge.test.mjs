import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createCloudBridge } from '../host/bridge.js'

function mockReqRes(method, path) {
  const listeners = new Map()
  const req = {
    method,
    url: path,
    headers: {},
    on: (ev, fn) => listeners.set(ev, fn),
    [Symbol.asyncIterator]: async function* () {},
  }
  let statusCode = 0
  let headers = {}
  const chunks = []
  const res = {
    writableEnded: false,
    writeHead(s, h) { statusCode = s; headers = h },
    end(b) { if (b) chunks.push(Buffer.from(b)); this.writableEnded = true },
  }
  return {
    req,
    res,
    result: () => ({ statusCode, headers, body: Buffer.concat(chunks).toString('utf8') }),
  }
}

test('bridge returns 503 when cloud config is missing', async () => {
  const bridge = createCloudBridge({ env: { DSHBOT_CLOUD_CONFIG: 'Z:/nonexistent-bridge.json' } })
  const { req, res, result } = mockReqRes('GET', '/dshbot-api/v4/state')
  await bridge(req, res)
  assert.equal(result().statusCode, 503)
  assert.equal(JSON.parse(result().body).code, 'cloud_not_configured')
})

test('bridge forwards bearer token and flags version mismatch', async () => {
  const upstream = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer secret-v4')
    assert.equal(req.url, '/api/v4/state')
    res.writeHead(200, {
      'content-type': 'application/json',
      'x-dshbot-api-version': '3.5.0',
    })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const port = upstream.address().port
  try {
    const bridge = createCloudBridge({
      env: { DSHBOT_CLOUD_URL: `http://127.0.0.1:${port}`, DSHBOT_CLOUD_TOKEN: 'secret-v4' },
    })
    const { req, res, result } = mockReqRes('GET', '/dshbot-api/v4/state')
    await bridge(req, res)
    const out = result()
    assert.equal(out.statusCode, 200)
    assert.equal(out.headers['x-dshbot-version-mismatch'], '1')
    assert.equal(out.headers['x-dshbot-cloud-version'], '3.5.0')
  } finally {
    upstream.close()
  }
})

test('bridge maps upstream 401 to 502 cloud_credentials_rejected', async () => {
  const upstream = createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'bad token' }))
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const port = upstream.address().port
  try {
    const bridge = createCloudBridge({
      env: { DSHBOT_CLOUD_URL: `http://127.0.0.1:${port}`, DSHBOT_CLOUD_TOKEN: 'wrong' },
    })
    const { req, res, result } = mockReqRes('GET', '/dshbot-api/v4/state')
    await bridge(req, res)
    assert.equal(result().statusCode, 502)
    assert.equal(JSON.parse(result().body).code, 'cloud_credentials_rejected')
  } finally {
    upstream.close()
  }
})
