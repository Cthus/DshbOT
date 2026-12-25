#!/usr/bin/env node
/**
 * Repeatable browser-stream measurement harness.
 *
 * It measures the cloud service stream gateway + cloud/dshbot-server path with
 * a real Chromium and a generated local test page. It does NOT measure the DSH
 * Web canvas decoder, the local bridge, real WAN latency/packet loss or a real
 * input method: those remain manual checks. Output contains only timings,
 * counts and the machine/browser description, never page content.
 *
 * Usage:
 *   npm --prefix cloud/service run perf:browser -- --samples 30 --open-samples 10
 *   ... -- --rtt-ms 50 --out .tmp/browser-perf.json
 *
 * `--rtt-ms` adds that one-way delay before an input is sent, as a synthetic
 * path-latency approximation; it is not real network shaping.
 */
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { startStandalone } from '../standalone.js'
import { api as serviceApi, quiet, TOKEN, waitUntil } from '../test/helpers.mjs'

const SERVICE_TOKEN = TOKEN
const quietLogs = quiet
const args = process.argv.slice(2)
function flag(name, fallback) {
  const index = args.findIndex(arg => arg === name || arg.startsWith(name + '='))
  if (index < 0) return fallback
  const arg = args[index]
  if (arg.includes('=')) return Number(arg.slice(arg.indexOf('=') + 1)) || fallback
  const next = args[index + 1]
  return Number(next) > 0 ? Number(next) : fallback
}
function textFlag(name) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
const sampleCount = Math.max(3, flag('--samples', 15))
const openSamples = Math.max(1, flag('--open-samples', 5))
const rttMs = Math.max(0, flag('--rtt-ms', 0))
const outFile = textFlag('--out')

function quantile(values, q) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))
  return Number(sorted[index].toFixed(2))
}
function summarize(values, failures, timeouts) {
  return {
    samples: values.length + failures,
    successes: values.length,
    failures,
    timeouts: timeouts || 0,
    p50Ms: quantile(values, 0.5),
    p95Ms: quantile(values, 0.95),
    minMs: values.length ? Number(Math.min(...values).toFixed(2)) : null,
    maxMs: values.length ? Number(Math.max(...values).toFixed(2)) : null,
  }
}

async function main() {
  const remoteDataDir = await mkdtemp(join(tmpdir(), 'dshbot-browser-perf-remote-'))
  const serviceDir = await mkdtemp(join(tmpdir(), 'dshbot-browser-perf-service-'))
  const pageHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Browser perf fixture</title>
    <style>html,body{height:100%;margin:0;font-family:sans-serif}#hit{position:fixed;inset:100px 100px 100px 100px;
    display:grid;place-items:center;background:#dde8ff;font-size:32px;cursor:pointer}</style></head>
    <body><div id="hit" onclick="this.textContent='clicked '+ (++window.__n||(window.__n=1)); this.style.background='#c8f7d4'">click target</div>
    <script>window.__n=0</script></body></html>`
  const pageServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(pageHtml)
  })
  await new Promise(resolveListen => pageServer.listen(0, '127.0.0.1', resolveListen))
  const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`

  let remote
  let host
  let viewer
  const notes = []
  try {
    const { createKeyRecord } = await import('../../dshbot-server/src/auth.js')
    const { createDshbotServer } = await import('../../dshbot-server/src/server.js')
    const remoteKey = createKeyRecord({ name: 'browser-perf', scope: 'admin' }).key
    remote = await createDshbotServer({
      dataDir: remoteDataDir, port: 0, host: '127.0.0.1', adminKey: remoteKey, idleMs: 600_000,
      allowLocal: true, streamV2Dots: '*', heartbeatMs: 5_000,
    }, { log: () => {} })
    const { url: remoteUrl } = await remote.listen()
    const remoteHeaders = { authorization: `Bearer ${remoteKey}`, 'content-type': 'application/json' }
    const remoteApi = async (path, { method = 'GET', body } = {}) => {
      const response = await fetch(`${remoteUrl}/api${path}`, {
        method, headers: remoteHeaders, body: body === undefined ? undefined : JSON.stringify(body),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(`remote ${method} ${path}: ${response.status} ${data.error ?? ''}`)
      return data
    }
    const { dot: remoteDot } = await remoteApi('/dots', { method: 'POST', body: { name: 'perf-browser' } })
    await remoteApi(`/dots/${remoteDot.id}/start`, { method: 'POST' })
    let control = (await remoteApi(`/dots/${remoteDot.id}`)).browser
    if (!control) throw new Error('remote browser did not start')
    await remoteApi(`/dots/${remoteDot.id}/action`, {
      method: 'POST',
      body: { action: 'goto', text: pageUrl, sessionId: control.sessionId, epoch: control.epoch, document: control.document },
    })
    await sleep(200)

    process.env.DSHBOT_BROWSER_URL = remoteUrl
    process.env.DSHBOT_BROWSER_KEY = remoteKey
    process.env.DSHBOT_BROWSER_ADMIN_KEY = remoteKey
    process.env.DSHBOT_BROWSER_DOT_ID = remoteDot.id
    process.env.DSHBOT_BROWSER_STREAM = '1'
    host = await startStandalone({
      dataDir: serviceDir, token: SERVICE_TOKEN, port: 0, logger: quietLogs, browserStream: true, routineTickMs: 60_000,
      llmOptions: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'local-test', model: 'local-test' },
    })
    const state = await waitUntil(async () => {
      const current = await serviceApi(host, '/state')
      return current.data.ready === true && current.data.dots?.[0] ? current.data : null
    }, 'service ready')
    const localDotId = state.dots[0].id
    const saved = await serviceApi(host, '/dot/save', { id: localDotId, name: 'perf', browser: true })
    if (saved.data.dot.browserTransport !== 'ws-v2') {
      throw new Error('service did not select browserTransport ws-v2: ' + saved.data.dot.browserTransport)
    }

    const streamUrl = host.origin.replace(/^http/, 'ws') + '/dshbot-api/browser/stream?dotId=' + encodeURIComponent(localDotId)
    const connectViewer = () => new Promise((resolveOpen, rejectOpen) => {
      const ws = new WebSocket(streamUrl, { headers: { authorization: `Bearer ${SERVICE_TOKEN}` }, perMessageDeflate: false })
      ws.once('open', () => resolveOpen(ws))
      ws.once('unexpected-response', (_req, res) => {
        res.resume()
        rejectOpen(new Error('stream upgrade refused: ' + res.statusCode))
        ws.terminate()
      })
      ws.once('error', rejectOpen)
    })

    let messages = []
    let frames = []
    let socketMessages = []
    const attach = (ws) => {
      ws.on('message', (data, isBinary) => {
        const at = performance.now()
        if (isBinary) {
          const buffer = Buffer.from(data)
          const header = {
            document: buffer.readUInt32BE(0), epoch: buffer.readUInt32BE(4),
            frameSeq: buffer.readUInt32BE(8), appliedInputSeq: buffer.readUInt32BE(12),
          }
          frames.push({ ...header, at, bytes: buffer.length })
        } else {
          let message
          try { message = JSON.parse(buffer(data).toString('utf8')) } catch { return }
          messages.push({ ...message, at })
          socketMessages.push({ ...message, at })
        }
      })
    }
    function buffer(data) { return Buffer.isBuffer(data) ? data : Buffer.from(data) }
    const openViewer = async () => {
      const ws = await connectViewer()
      attach(ws)
      const hello = await waitUntil(() => messages.find(message => message.type === 'hello'), 'hello', 8_000)
      return { ws, hello }
    }
    const takeControl = async (ws, stateNow) => {
      const epoch = stateNow.epoch
      const opId = 'take-' + Math.random().toString(36).slice(2)
      const began = performance.now()
      ws.send(JSON.stringify({ type: 'take', opId, epoch, document: stateNow.document }))
      const human = await waitUntil(() => messages.find(message => message.type === 'state' && message.mode === 'human'), 'human state', 4_000)
      const frame = await waitUntil(() => frames.find(item => item.epoch === human.epoch && item.at >= began), 'first frame of new epoch', 4_000)
      return { human, latency: frame.at - began }
    }
    const giveControl = async (ws, stateNow, seq) => {
      const before = performance.now()
      ws.send(JSON.stringify({
        type: 'give', opId: 'give-' + Math.random().toString(36).slice(2), epoch: stateNow.epoch,
        document: stateNow.document, lastSeq: seq,
      }))
      await waitUntil(() => messages.find(message => message.type === 'state' && message.mode === 'agent' && message.at >= before), 'agent state after give', 4_000)
    }

    // Warm-up viewer and take/give cycle.
    let opened = await openViewer()
    viewer = opened.ws
    const initialHello = opened.hello
    if (initialHello.viewport) notes.push('viewport=' + initialHello.viewport.width + 'x' + initialHello.viewport.height)
    let current = { epoch: initialHello.epoch, document: initialHello.document, viewerId: initialHello.viewerId }
    const latestState = () => {
      const last = [...messages].reverse().find(message => message.type === 'state')
      return last || current
    }
    const takeSample = async (ws, targetEpoch) => {
      // A fresh viewer starts in agent mode; current epochs come from the last state.
      let stateNow = latestState()
      if (stateNow.mode === 'human') { await giveControl(ws, stateNow, 0); stateNow = latestState() }
      return takeControl(ws, { epoch: stateNow.epoch, document: stateNow.document })
    }
    // Establish baseline: warm-up take and give.
    const warmupTake = await takeSample(viewer)
    await giveControl(viewer, warmupTake.human, 0)
    await sleep(150)
    const afterWarmup = latestState()
    if (afterWarmup.mode !== 'agent') notes.push('warmup give did not settle to agent')

    // Reconnect for fresh per-sample cycles; viewer connection is per panel.
    try { viewer.close() } catch { /* ignore */ }
    viewer = null
    await sleep(100)

    const takeLatencies = []
    const inputLatencies = []
    const inputFailures = []
    let inputTimeouts = 0
    for (let index = 0; index < sampleCount; index += 1) {
      try {
        messages = []
        frames = []
        socketMessages = []
        opened = await openViewer()
        viewer = opened.ws
        let stateNow = { epoch: opened.hello.epoch, document: opened.hello.document }
        const take = await takeControl(viewer, stateNow)
        const human = take.human
        if (index >= 3) takeLatencies.push(take.latency)
        const seq = 1
        const began = performance.now()
        if (rttMs > 0) await sleep(rttMs)
        viewer.send(JSON.stringify({ type: 'input', seq, epoch: human.epoch, document: human.document, event: { type: 'click', x: 640, y: 400 } }))
        try {
          const changed = await waitUntil(() => frames.find(item => item.epoch === human.epoch && item.appliedInputSeq >= seq), 'frame after click', 4_000)
          if (index >= 3) inputLatencies.push(changed.at - began)
        } catch {
          if (index >= 3) { inputTimeouts += 1; inputFailures.push({ index, reason: 'timeout' }) }
        }
        await sleep(80)
        viewer.send(JSON.stringify({
          type: 'give', opId: 'give-' + index, epoch: human.epoch, document: human.document, lastSeq: seq,
        }))
        const gaveAt = performance.now()
        await waitUntil(() => messages.find(message => message.type === 'state' && message.mode === 'agent' && message.at >= gaveAt), 'agent state after give', 4_000)
        viewer.close()
        viewer = null
        await sleep(60)
      } catch (error) {
        inputFailures.push({ index, reason: String(error?.message ?? error).slice(0, 120) })
        try { viewer?.close() } catch { /* ignore */ }
        viewer = null
        await sleep(100)
      }
    }

    // Hot start: existing browser, fresh panel connection to first binary frame.
    messages = []
    frames = []
    socketMessages = []
    const openLatencies = []
    let openFailures = 0
    for (let index = 0; index < openSamples; index += 1) {
      const began = performance.now()
      try {
        const ws = await connectViewer()
        attach(ws)
        await waitUntil(() => frames.length > 0, 'first frame', 5_000)
        openLatencies.push(frames[0].at - began)
        ws.close()
        await sleep(120)
        messages = []
        frames = []
        socketMessages = []
      } catch {
        openFailures += 1
        await sleep(120)
      }
    }

    const result = {
      generatedAt: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: process.platform + ' ' + process.arch,
        testPage: 'generated local fixture (not a user page)',
        browserService: 'cloud/dshbot-server with real Chromium',
        path: 'service stream gateway -> browser service v2 viewer',
        simulatedInputDelayMs: rttMs,
      },
      notes: [
        'hotStartMs measures panel WebSocket connect + viewer attach to first binary frame (no UI decode/draw).',
        'takeMs measures take message to first frame of the new epoch (no UI paint).',
        'inputMs measures input send to a frame whose appliedInputSeq covers it; it is a frame/processing upper bound, not a pixel-level visual change and not UI rendering.',
        'No real input method (IME), real DSH UI canvas, local bridge, WAN bandwidth/packet loss or a slow second viewer was measured here; those remain manual checks.',
        ...notes,
      ],
      hotStartMs: summarize(openLatencies, openFailures, 0),
      takeMs: summarize(takeLatencies, 0, 0),
      inputToAppliedFrameMs: summarize(inputLatencies, inputFailures.length, inputTimeouts),
      failures: inputFailures,
      bandwidthNote: 'No bandwidth throttling is applied; --rtt-ms only inserts a synthetic delay before inputs.',
    }
    const serialized = JSON.stringify(result, null, 2)
    if (outFile) {
      const target = resolve(outFile)
      await writeFile(target, serialized + '\n', 'utf8')
      console.log('wrote ' + target)
    }
    console.log(serialized)
  } finally {
    try { viewer?.close() } catch { /* ignore */ }
    try { await host?.close() } catch { /* ignore */ }
    try { await remote?.close() } catch { /* ignore */ }
    await new Promise(resolveClose => {
      pageServer.close(resolveClose)
      pageServer.closeAllConnections?.()
    })
    await rm(remoteDataDir, { recursive: true, force: true }).catch(() => {})
    await rm(serviceDir, { recursive: true, force: true }).catch(() => {})
    delete process.env.DSHBOT_BROWSER_URL
    delete process.env.DSHBOT_BROWSER_KEY
    delete process.env.DSHBOT_BROWSER_ADMIN_KEY
    delete process.env.DSHBOT_BROWSER_DOT_ID
    delete process.env.DSHBOT_BROWSER_STREAM
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error('browser perf failed:', error?.stack || error)
    process.exitCode = 1
  })
}
