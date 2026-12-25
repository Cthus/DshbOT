import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { browserPool, launchBrowser } from '../browser.js'

const enabled = process.env.DSHBOT_BROWSER === '1'

/**
 * A real Chromium smoke test. It uses an HTTP loopback page, so the pool is
 * started in allowLocal mode; production keeps the HTTPS-only proxy policy.
 */
test('the agent browser can read, click, type and hand control to the owner', { skip: !enabled && 'DSHBOT_BROWSER!=1' }, async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><head><title>模拟招聘</title></head><body>
      <h1>筛选岗位</h1>
      <input id="q" placeholder="搜索岗位">
      <button id="go" onclick="document.getElementById('out').textContent='已收到 '+document.getElementById('q').value">搜索</button>
      <p id="out">等待搜索</p>
      <a href="/second">第二页</a>
    </body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const directory = await mkdtemp(join(tmpdir(), 'dshbot-browser-'))
  const browsers = browserPool(directory, {
    allowLocal: true,
    start: profile => launchBrowser(profile, { allowLocal: true }),
  })
  const dot = { id: 'dot-browser-test', browser: true, manual: false }
  const tool = browsers.tool(dot, () => true)
  const exec = { signal: new AbortController().signal }
  try {
    const opened = JSON.parse(await tool.execute({ action: 'goto', text: origin + '/' }, exec))
    assert.equal(opened.title, '模拟招聘')
    assert.match(opened.text, /筛选岗位/)

    const input = opened.controls.find(control => control.label === '搜索岗位')
    const button = opened.controls.find(control => control.label === '搜索')
    assert.ok(input && button, 'the page controls should be visible')
    await tool.execute({ action: 'click', x: input.x, y: input.y }, exec)
    await tool.execute({ action: 'type', text: '前端' }, exec)
    await tool.execute({ action: 'click', x: button.x, y: button.y }, exec)
    const after = JSON.parse(await tool.execute({ action: 'view' }, exec))
    assert.match(after.text, /已收到 前端/)

    const takeover = tool.execute({ action: 'requestTakeover', text: '请确认登录' }, exec)
    let frame = null
    for (let i = 0; i < 80 && !frame?.takeover; i++) {
      await new Promise(resolve => setTimeout(resolve, 50))
      frame = await browsers.run(dot, { action: 'frame' }, false)
    }
    assert.equal(frame?.takeover?.reason, '请确认登录')
    await browsers.run(dot, { action: 'take' }, false)
    frame = await browsers.run(dot, { action: 'frame' }, false)
    assert.equal(frame.manual, true)
    await browsers.run(dot, { action: 'give', requestId: frame.takeover.id, document: frame.document }, false)
    assert.match(await takeover, /用户已交还浏览器/)
    assert.equal(dot.manual, false)
  } finally {
    await browsers.dispose()
    server.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('local browser pool auto-returns after 5-minute-equivalent human inactivity (scaled timer)', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dshbot-local-idle-'))
  const page = {
    listeners: new Map(),
    _url: 'https://example.com/',
    _closed: false,
    on(event, fn) { this.listeners.set(event, fn) },
    url() { return this._url },
    title: async () => '示例页面',
    mainFrame() { return this },
    isClosed() { return this._closed },
    bringToFront: async () => {},
    goto: async (url) => { page._url = url },
    goBack: async () => {}, goForward: async () => {},
    click: async () => {},
    mouse: { click: async () => {}, move: async () => {}, wheel: async () => {} },
    keyboard: { insertText: async () => {}, press: async () => {} },
    evaluate: async () => ({ title: '示例页面', text: '正文', controls: [] }),
    screenshot: async () => Buffer.from('jpeg'),
  }
  const context = {
    listeners: new Map(),
    _pages: [page],
    on(event, fn) { this.listeners.set(event, fn) },
    pages() { return this._pages },
    async newPage() { return page },
    setDefaultTimeout() {},
    route: async () => {},
    async close() { context.listeners.get('close')?.() },
  }
  const browsers = browserPool(directory, { humanIdleMs: 600, start: async () => context })
  // Pool timers are unref'd; hold the loop open while awaiting an unref'd callback.
  const keepAlive = setInterval(() => {}, 100)
  t.after(async () => {
    clearInterval(keepAlive)
    await browsers.dispose()
    await rm(directory, { recursive: true, force: true })
  })

  const dot = { id: 'dot-local-idle', browser: true, manual: false }
  const tool = browsers.tool(dot, () => true)
  const exec = { signal: new AbortController().signal }
  await tool.execute({ action: 'view' }, exec)

  const takeover = tool.execute({ action: 'requestTakeover', text: '请确认' }, exec)
  let frame = await browsers.run(dot, { action: 'take' }, false)
  assert.equal(dot.manual, true)
  await assert.rejects(tool.execute({ action: 'view' }, exec), /正在等待用户接管或交还/)

  // A human click resets the clock; subsequent frame polling must NOT extend it further.
  await new Promise(resolve => setTimeout(resolve, 350))
  frame = await browsers.run(dot, { action: 'click', x: 10, y: 20, document: frame.document }, false)
  for (let i = 0; i < 4; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 90))
    frame = await browsers.run(dot, { action: 'frame' }, false)
    assert.equal(frame.manual, true)
  }
  assert.match(await takeover, /用户已交还浏览器/)
  assert.equal(dot.manual, false)
  assert.equal(browsers.pending(dot.id), undefined)
  const after = JSON.parse(await tool.execute({ action: 'view' }, exec))
  assert.equal(after.text, '正文')
})
