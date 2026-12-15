import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const harness = resolve(process.env.DSH_REPO || '../../deepseek-harness')
const require = createRequire(resolve(harness, 'packages/client/ui-approval/package.json'))
const { JSDOM } = require('jsdom')
const { window } = new JSDOM('<div id="root"></div>', { url: 'https://dots.invalid/' })
const notices = []
window.Notification = class {
  static permission = 'granted'
  static async requestPermission() { return 'granted' }
  constructor(title, options) { notices.push([title, options.body]) }
}
window.localStorage.setItem('dots.notify', 'on')
let flows = [{ id: 'flow', status: 'done', name: 'private', revision: 1, index: 0, steps: [] }]
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
const React = require('react')
const { act } = React
const root = require('react-dom/client').createRoot(document.querySelector('#root'))
async function contract(name) {
  const src = await readFile(resolve(harness, 'packages/client', name, 'src/client/contract/slots.ts'), 'utf8')
  const ts = require('typescript')
  const js = ts.transpile(src, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext })
  return import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'))
}
const { PendingApproval } = await contract('ui-approval')
const { PendingQuestion, createWaterfallRequest } = await contract('ui-user-questions')
let Glyph, Panel, snapshot = new Map()
let downloadName
window.HTMLAnchorElement.prototype.click = function () { downloadName = this.download }
const listeners = new Set()
const source = {
  getSnapshot: () => snapshot,
  subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
}
// The panel row toggles the main-panel selection through ctx.layout; this fake
// reports the selection so the harness can mount the page component.
const layoutListeners = new Set()
let activePanel = null
const layout = {
  selectPanel(id) {
    if (id !== null && id !== 'dots') throw Error('unknown panel ' + id)
    activePanel = id
    layoutListeners.forEach(fn => fn())
  },
}
window.__ModuleLoader__ = { load: ({ factory }) => factory(require).apply({
  remote: { workspaceFiles: {
    read: async (sessionId, path, range) => {
      assert.deepEqual([sessionId, path, range.offset], ['s', 'plan.md', 1])
      return { ok: true, value: { text: '<script>example</script>', eof: true } }
    },
    readBytes: async () => ({ ok: true, value: { data: new Uint8Array([1, 2]), eof: true } }),
  } },
  uiSession: process.argv.includes('--release') ? { sessionStatus: source } : { pendingInteractions: source },
  locale: { resolveText: () => '原因' },
  get: name => name === 'layout' ? layout : undefined,
  slots: {
    inject: (_, fn) => fn(),
    register: (options, component) => {
      if (options.name === 'main') Panel = component
      else if (options.name === 'sidebar.panellist') Glyph = component
    },
  },
}) }
function Shell() {
  const [open, setOpen] = React.useState(false)
  React.useEffect(() => {
    const sync = () => setOpen(activePanel === 'dots')
    layoutListeners.add(sync)
    return () => { layoutListeners.delete(sync) }
  }, [])
  return React.createElement(React.Fragment, null,
    React.createElement(Glyph, { size: 16, active: open }),
    open ? React.createElement(Panel) : null)
}
await import('../dsh-dots/client.js')
const task = { id: 't', dotId: 'd', dotName: '助手', sessionId: 's', status: 'running', seen: true, transcript: [], error: '', result: '' }
let manual = false
let takeover
const actions = []
let seenCalls = 0
globalThis.fetch = async (url, init) => {
  if (url.endsWith('/task/seen')) seenCalls++
  if (url.endsWith('/task/activity')) return { ok: true, json: async () => ({ activity: {
    timeline: [{ kind: 'tool', name: 'dots_browser', time: 1000, end: 2200, status: 'done', seq: 1 }], total: 1,
    files: [{ path: 'plan.md', description: '计划' }], fileCount: 1,
    changes: { seq: 2, turn: 1, added: 1, deleted: 0, total: 1, files: [{ display: 'plan.md', added: 1, deleted: 0 }] },
  } }) }
  if (url.endsWith('/task/diff')) {
    assert.deepEqual(JSON.parse(init.body), { id: 't', seq: 2, index: 0 })
    return { ok: true, json: async () => ({ lines: ['+计划内容'] }) }
  }
  if (url.endsWith('/browser')) {
    assert.equal(init.headers['x-dots-browser'], '1')
    const args = JSON.parse(init.body)
    assert.equal(args.id, 'd')
    actions.push(args.action)
    if (args.action === 'take') manual = true
    if (args.action === 'give') {
      assert.equal(args.requestId, takeover?.id)
      manual = false
      takeover = undefined
    }
    return { ok: true, json: async () => ({ manual, takeover, image: 'fake', url: 'about:blank', tabs: 1 }) }
  }
  return ({ ok: true, json: async () => url.endsWith('/state')
  ? { dots: [{ id: 'd', name: '助手', browser: true, manual, takeover }], tasks: [task], flows }
  : { arguments: '{"command":"Get-Date"}' } })
}
const setPending = request => act(async () => {
  snapshot = new Map([[request.sessionId, process.argv.includes('--release') ? { pendingInteraction: request } : request]])
  listeners.forEach(fn => fn())
})
const button = text => [...document.querySelectorAll('button')].find(node => node.textContent === text)
const approval = (sid, callId) => new PendingApproval(sid, { toolName: 'pwsh', callId, reason: '查看时间' })
try {
  await act(async () => root.render(React.createElement(Shell)))
  await setPending(approval('other', 'call'))
  assert.equal(document.querySelector('.dots-badge'), null)
  const first = approval('s', 'call')
  await setPending(first)
  assert.equal(document.querySelector('.dots-badge').textContent, '1')
  await act(async () => document.querySelector('.dots-glyph').click())
  assert.deepEqual(notices, [])
  await act(async () => button('云浏览器').click())
  flows = [{ ...flows[0], revision: 2, status: 'review', steps: [{ taskId: 'one', output: 'private' }, { name: 'next' }] }]
  await act(async () => button('我要接管').click())
  await act(async () => button('下滚').click())
  await act(async () => button('交还给 Dot').click())
  assert.deepEqual(notices, [['Dots', '工作流等待交接确认']])
  takeover = { id: 'wait-1', reason: '请核对登录账号', taskId: 'one' }
  await act(async () => button('← 返回对话').click())
  assert.deepEqual(notices.at(-1), ['Dots', '云浏览器等待接管'])
  await act(async () => document.querySelector('.dots-glyph').click())
  await act(async () => button('查看并接管').click())
  assert.match(document.body.textContent, /请核对登录账号/)
  assert.equal(button('休眠'), undefined)
  await act(async () => button('我要接管').click())
  await act(async () => button('交还并继续任务').click())
  assert.equal(takeover, undefined)
  await act(async () => button('关闭浏览器通知').click())
  assert.equal(window.localStorage.getItem('dots.notify'), 'off')
  assert.deepEqual(actions, ['open', 'take', 'scroll', 'give', 'open', 'take', 'give'])
  assert.equal(button('下滚'), undefined)
  await act(async () => button('收起浏览器').click())
  await act(async () => button('展开').click())
  assert.match(document.querySelector('.dots-event').textContent, /dots_browser1.2 秒已完成/)
  assert.ok(document.querySelector('.dots-follow input'))
  assert.equal(document.querySelector('.dots-delivery code').textContent, 'plan.md')
  await act(async () => button('预览文本').click())
  assert.equal(document.querySelector('.dots-delivery pre').textContent, '<script>example</script>')
  assert.equal(document.querySelector('.dots-delivery script'), null)
  const timer = globalThis.setTimeout
  try {
    globalThis.setTimeout = (fn, ms) => timer(fn, ms === 30000 ? 0 : ms)
    await act(async () => button('下载当前文件').click())
    assert.equal(downloadName, 'plan.md')
  } finally { globalThis.setTimeout = timer }
  await act(async () => document.querySelector('.dots-change').click())
  assert.match(document.querySelector('.dots-diff .is-add').textContent, /计划内容/)
  await act(async () => button('收起').click())
  assert.match(document.body.textContent, /Get-Date/)
  await act(async () => { button('仅批准本次').click(); button('仅批准本次').click() })
  assert.equal(await first.result, 'allowed-once')
  const second = approval('s')
  await setPending(second)
  assert.ok(button('仅批准本次').disabled)
  await act(async () => button('拒绝').click())
  assert.equal(await second.result, 'rejected')
  const stale = approval('s', 'call')
  await setPending(stale)
  await stale.answer('rejected')
  await act(async () => button('仅批准本次').click())
  assert.match(document.body.textContent, /已失效/)
  for (const plan of [false, true]) {
    const req = new PendingQuestion('s', [{ id: 'q', question: '继续吗？', detail: '具体计划',
      options: [{ label: '继续' }, { label: '暂停' }],
      intent: plan ? { kind: 'plan-review', approve: '继续' } : undefined }])
    const channel = createWaterfallRequest(undefined, undefined, () => {})
    req.attachWaterfall(channel.channel)
    await setPending(req)
    const submit = button(plan ? '提交计划意见' : '提交回答')
    assert.ok(submit.disabled)
    await act(async () => document.querySelectorAll('.dots-decision input')[1].click())
    await act(async () => submit.click())
    assert.deepEqual(await channel.result, { answers: [{ id: 'q', selected: ['暂停'] }] })
  }
  await act(async () => button('← 返回对话').click())
  const viewId = '11111111-2222-4333-8444-555555555555'
  const follow = () => act(async () => {
    window.history.replaceState(null, '', '/#dots-takeover=' + viewId)
    window.dispatchEvent(new window.Event('hashchange'))
  })
  takeover = { id: 'secret-id', viewId, reason: '请手动确认', taskId: 'one' }
  task.seen = false
  const before = actions.length
  const beforeRead = seenCalls
  await follow()
  assert.equal(window.location.hash, '')
  assert.deepEqual(actions.slice(before), ['open'])
  assert.ok(button('我要接管'))
  await act(async () => button('← 返回对话').click())
  takeover = undefined
  await follow()
  assert.match(document.body.textContent, /接管请求已结束/)
  assert.deepEqual(actions.slice(before), ['open'])
  assert.equal(seenCalls, beforeRead)
} finally {
  await act(async () => root.unmount())
  window.close()
}
assert.equal(listeners.size, 0)
console.log('dsh-dots client smoke test: OK')
