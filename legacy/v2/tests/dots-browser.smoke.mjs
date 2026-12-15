import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { browserPool, launch } from '../dsh-dots/browser.js'

const home = await mkdtemp(join(tmpdir(), 'dots-browser-'))
let failNextFrame = false
const pool = browserPool(home, async profile => {
  const context = await launch(profile)
  const page = context.pages()[0]
  const screenshot = page.screenshot.bind(page)
  page.screenshot = async options => {
    if (failNextFrame) {
      failNextFrame = false
      throw Error('Page.captureScreenshot: Unable to capture screenshot')
    }
    return screenshot(options)
  }
  // Serve a synthetic origin inside Chrome. No external accounts or traffic required.
  await page.route('https://demo.invalid/**', route => route.fulfill({
    contentType: 'text/html',
    body: `<title>Login test</title><input placeholder="Name"><button onclick="document.cookie='demo=ok; Max-Age=3600; Secure';document.body.append(document.querySelector('input').value)">Save</button>
      <script>document.body.append(document.cookie || 'guest')</script>`,
  }))
  return context
})
const dot = { id: 'dot-1', browser: true, manual: false }
const second = { ...dot, id: 'dot-2' }
const visit = { action: 'goto', text: 'https://demo.invalid/' }
const invoke = async (tool, args) => JSON.parse(await tool.execute(args, { signal: new AbortController().signal }))
try {
  const tool = pool.tool(dot, () => true)
  const page = await invoke(tool, visit)
  assert.match(page.text, /guest/)
  const [field, save] = page.controls
  assert.equal(field.label, 'Name')
  const frame = await pool.run(dot, { action: 'take' })
  assert.equal(frame.manual, true)
  assert.equal(Buffer.from(frame.image, 'base64').readUInt16BE(), 0xffd8)
  await assert.rejects(invoke(tool, { action: 'view' }), /接管/)
  await assert.rejects(invoke(tool, { action: 'give' }), /不支持/)
  assert.equal(frame.tabList[0].host, 'demo.invalid')
  assert.equal(frame.tabList[0].title, 'Login test')
  const other = await pool.run(dot, { action: 'newTab', document: frame.document })
  assert.equal(other.tabs, 2)
  assert.equal(other.tab, 1)
  await assert.rejects(pool.run(dot, { action: 'type', text: 'wrong tab', document: frame.document }), /切换/)
  const original = await pool.run(dot, { action: 'tab', tabId: frame.tabList[0].id, document: other.document })
  assert.equal(original.tab, 0)
  const blank = await pool.run(dot, { action: 'tab', tabId: other.tabList[1].id, document: original.document })
  const single = await pool.run(dot, { action: 'closeTab', document: blank.document })
  assert.equal(single.tabs, 1)
  await assert.rejects(pool.run(dot, { action: 'closeTab', document: single.document }), /保留/)
  const refreshed = await pool.run(dot, { action: 'reload', document: single.document })
  assert.notEqual(refreshed.document, single.document)
  await assert.rejects(pool.run(dot, { action: 'type', text: 'stale', document: single.document }), /切换/)
  await pool.run(dot, { ...field, action: 'click', document: refreshed.document })
  failNextFrame = true
  await pool.run(dot, { action: 'type', text: 'DotTester', document: refreshed.document })
  assert.equal(failNextFrame, false)
  await pool.run(dot, { action: 'give' })
  await assert.rejects(pool.run(dot, { action: 'click', x: 10, y: 20 }), /接管/)
  assert.equal((await invoke(tool, { ...save, action: 'click' })).text.split('DotTester').length, 2)
  assert.equal((await invoke(tool, { action: 'newTab' })).tabs, 2)
  assert.equal((await invoke(tool, { action: 'tab', x: 0 })).tabList[0].title, 'Login test')
  await assert.rejects(invoke(tool, { action: 'closeTab' }), /不支持/)
  await assert.rejects(invoke(tool, { action: 'tab', x: 9 }), /编号/)
  const login = pool.tool(dot, () => true, 'task-login')
  const request = { action: 'requestTakeover', text: '请登录' }
  const resumed = invoke(login, request)
  const wait = pool.pending(dot.id)
  assert.equal(wait.taskId, 'task-login')
  assert.equal(wait.reason, '请登录')
  await assert.rejects(invoke(login, request), /已有/)
  await assert.rejects(invoke(tool, { action: 'view' }), /等待/)
  await assert.rejects(pool.run(dot, { action: 'close' }), /交还/)
  await assert.rejects(pool.run(dot, { action: 'give', requestId: wait.id }), /更新/)
  const taken = await pool.run(dot, { action: 'take' })
  assert.deepEqual(taken.takeover, wait)
  const give = { action: 'give', requestId: wait.id, document: taken.document }
  await assert.rejects(pool.run(dot, { ...give, requestId: 'stale' }), /更新/)
  await assert.rejects(pool.run(dot, { ...give, document: 'stale' }), /更新/)
  assert.equal(pool.pending(dot.id), wait)
  await pool.run(dot, give)
  assert.equal((await resumed).returned, true)
  assert.equal(pool.pending(dot.id), undefined)
  assert.equal((await invoke(login, { action: 'view' })).title, 'Login test')
  const controller = new AbortController()
  const aborted = login.execute(request, { signal: controller.signal })
  controller.abort()
  await assert.rejects(aborted, /取消/)
  const stopped = invoke(login, request)
  pool.cancelWait(dot.id, 'different-task')
  assert.ok(pool.pending(dot.id))
  pool.cancelWait(dot.id, 'task-login')
  await assert.rejects(stopped, /取消/)
  assert.equal(pool.pending(dot.id), undefined)
  console.log('Takeover wait, stale handback, resume and abort: OK')
  await pool.close(dot.id)
  assert.match((await invoke(pool.tool(dot, () => true), visit)).text, /demo=ok/)
  assert.match((await invoke(pool.tool(second, () => true), visit)).text, /guest/)
  await assert.rejects(invoke(tool, { action: 'goto', text: 'file:///etc/hosts' }), /HTTPS/)
  await assert.rejects(invoke(tool, { action: 'goto', text: 'https://127.0.0.1/' }), /ERR_/)
  await assert.rejects(invoke(pool.tool(dot, () => false), visit), /无法使用/)
  console.log('Dots browser isolation, takeover and cookie persistence: OK')
} finally { await pool.dispose() }
