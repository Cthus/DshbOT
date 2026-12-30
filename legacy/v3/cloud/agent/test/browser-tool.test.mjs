import assert from 'node:assert/strict'
import test from 'node:test'

import {
  BROWSER_TOOL_ALIASES,
  BROWSER_TOOL_NAME,
  isBrowserToolAlias,
  registerBrowserTool,
  resolveBrowserToolName,
} from '../../service/browser-tool.js'

function createRegistry() {
  const entries = new Map()
  return {
    register(definition, options = {}) {
      if (entries.has(definition.name)) throw new Error(`duplicate ${definition.name}`)
      entries.set(definition.name, { definition, when: options.when ?? null })
      return () => { if (entries.get(definition.name)?.definition === definition) entries.delete(definition.name) }
    },
    async list({ agent }) {
      const active = []
      for (const entry of entries.values()) {
        if (entry.when && !(await entry.when({ agent }))) continue
        active.push(entry.definition)
      }
      return active
    },
    async execute(name, args, exec) {
      const resolved = name === 'dshbot_browser' && !entries.has(name) ? resolveBrowserToolName(name) : name
      const entry = entries.get(resolved)
      if (!entry) throw new Error(`未知工具：${name}`)
      return entry.definition.execute(args, exec)
    },
  }
}

test('browser tool is listed as browser_use and the old alias executes the same implementation', async () => {
  assert.equal(BROWSER_TOOL_NAME, 'browser_use')
  assert.deepEqual(BROWSER_TOOL_ALIASES, ['dshbot_browser'])
  assert.equal(resolveBrowserToolName('dshbot_browser'), 'browser_use')
  assert.equal(resolveBrowserToolName('browser_use'), 'browser_use')
  assert.equal(resolveBrowserToolName('send_email'), 'send_email')
  assert.equal(isBrowserToolAlias('dshbot_browser'), true)

  const dots = new Map([['session-1', { id: 'dot-1', browser: true }], ['session-2', { id: 'dot-2', browser: true }]])
  const executed = []
  const browsers = {
    agentActions: ['view', 'goto', 'requestTakeover'],
    agentDescription: '浏览器工具说明',
    tool(dot, canUse) {
      assert.equal(canUse(), true)
      return {
        async execute(args) {
          executed.push({ dotId: dot.id, args })
          return `浏览器结果:${dot.id}:${args.action}`
        },
      }
    },
  }
  const tools = createRegistry()
  const unregister = registerBrowserTool({
    tools,
    browsers,
    dotForSession: (sessionId) => dots.get(sessionId),
  })
  try {
    const list = await tools.list({ agent: { session: { id: 'session-1' } } })
    assert.deepEqual(list.map((definition) => definition.name), ['browser_use'])
    const definition = list[0]
    assert.equal(definition.description, '浏览器工具说明')
    assert.deepEqual(definition.parameters.properties.action.enum, ['view', 'goto', 'requestTakeover'])
    assert.deepEqual(definition.parameters.required, ['action'])

    const exec = { agent: { session: { id: 'session-1' } } }
    assert.equal(await tools.execute('browser_use', { action: 'view' }, exec), '浏览器结果:dot-1:view')
    assert.equal(await tools.execute('dshbot_browser', { action: 'view' }, exec), '浏览器结果:dot-1:view')
    assert.equal(executed.length, 2)
    assert.deepEqual(executed.map((entry) => entry.dotId), ['dot-1', 'dot-1'])

    // The same tool name resolves each session's own Dot; no shared capability.
    assert.equal(await tools.execute('dshbot_browser', { action: 'goto' }, { agent: { session: { id: 'session-2' } } }),
      '浏览器结果:dot-2:goto')
  } finally {
    unregister()
  }
  assert.deepEqual(await tools.list({ agent: { session: { id: 'session-1' } } }), [])
})

test('disabled browser Dots are not listed and wrong sessions are rejected through the alias too', async () => {
  const dots = new Map([
    ['session-1', { id: 'dot-1', browser: true }],
    ['session-disabled', { id: 'dot-2', browser: false }],
  ])
  const executed = []
  const browsers = {
    agentActions: ['view'],
    agentDescription: '说明',
    tool(dot) {
      return { async execute(args) { executed.push({ dotId: dot.id, args }); return 'ok' } }
    },
  }
  const tools = createRegistry()
  registerBrowserTool({ tools, browsers, dotForSession: (sessionId) => dots.get(sessionId) })

  assert.deepEqual(await tools.list({ agent: { session: { id: 'session-disabled' } } }), [])
  assert.equal((await tools.list({ agent: { session: { id: 'session-1' } } })).length, 1)

  // Disabled Dot: even a direct/alias execute is refused before the browser pool is touched.
  await assert.rejects(
    tools.execute('browser_use', { action: 'view' }, { agent: { session: { id: 'session-disabled' } } }),
    /云浏览器尚未启用/,
  )
  await assert.rejects(
    tools.execute('dshbot_browser', { action: 'view' }, { agent: { session: { id: 'session-disabled' } } }),
    /云浏览器尚未启用/,
  )
  // Wrong/unknown session id.
  await assert.rejects(
    tools.execute('browser_use', { action: 'view' }, { agent: { session: { id: 'missing-session' } } }),
    /只能在 Dot 对话里使用/,
  )
  await assert.rejects(
    tools.execute('dshbot_browser', { action: 'view' }, { agent: { session: { id: 'missing-session' } } }),
    /只能在 Dot 对话里使用/,
  )
  await assert.rejects(tools.execute('dshbot_browser', { action: 'view' }, {}), /只能在 Dot 对话里使用/)
  assert.equal(executed.length, 0)
})
