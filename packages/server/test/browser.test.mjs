import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  RefMap,
  compactSnapshotContent,
  formatCompactDomSnapshot,
  isSensitivePath,
  parseRef,
  resolveScratchPath,
  rewriteSnapshotRefIds,
  validateNavigationUrl,
} from '../src/browser.ts'
import { annotateMcpTool } from '../src/browser/policy.ts'
import { createV4Server } from '../src/server.ts'

function createMockDriver() {
  let currentUrl = ''
  let currentTitle = ''
  let activeProfile = null
  const clicks = []
  const fills = []
  let navigations = 0

  const makeSnap = () =>
    formatCompactDomSnapshot({
      url: currentUrl,
      title: currentTitle,
      text: `Profile=${activeProfile ?? 'default'} Page=${currentTitle} Fills=${fills.length}`,
      controls: [
        { role: 'textbox', name: 'Search [ref=fake]', selector: '#q' },
        { role: 'button', name: 'Go', selector: '#go' },
      ],
    })

  return {
    kind: 'custom',
    stats: () => ({ currentUrl, activeProfile, clicks, fills, navigations }),
    async health() { return true },
    async switchProfile(profile) {
      activeProfile = profile ? profile.name : null
    },
    async navigate(url) {
      navigations += 1
      currentUrl = url
      currentTitle = `Title:${new URL(url).hostname}`
      return makeSnap()
    },
    async snapshot() {
      return makeSnap()
    },
    async action(input, opts) {
      if (input.action === 'click') clicks.push(opts?.refTarget ?? input.ref ?? `${input.x},${input.y}`)
      if (input.action === 'fill') fills.push({ target: opts?.refTarget ?? input.ref, text: input.text })
      return makeSnap()
    },
    async screenshot() {
      return { mime: 'image/png', data: Buffer.from('fake-png-bytes').toString('base64') }
    },
    async sleep() {
      return { ok: true }
    },
  }
}

test('snapshot compaction, quote-aware ref rewrite, and RefMap (ego-lite pattern)', () => {
  const raw = [
    'page url="https://example.com"',
    'root',
    '  container',
    '    text "   "',
    '    container',
    '      button "Click [ref=99]" [ref=1, loc=unstable]',
    '  container',
    '    link "Docs" [ref=2, loc=ambiguous]',
  ].join('\n')

  const compacted = compactSnapshotContent(raw)
  assert.ok(!compacted.includes('text "   "'))
  assert.ok(!compacted.includes('loc=unstable'))
  assert.ok(!compacted.includes('loc=ambiguous'))
  assert.ok(compacted.includes('button "Click [ref=99]" [ref=1]'))
  assert.ok(compacted.includes('link "Docs" [ref=2]'))

  const rewritten = rewriteSnapshotRefIds(compacted, new Map([['1', '10'], ['2', '20']]))
  assert.ok(rewritten.includes('button "Click [ref=99]" [ref=10]'))
  assert.ok(rewritten.includes('link "Docs" [ref=20]'))

  assert.equal(parseRef('@12'), '12')
  assert.equal(parseRef('ref=34'), '34')
  assert.equal(parseRef('56'), '56')
  assert.equal(parseRef('not-a-ref'), null)

  const refMap = new RefMap()
  refMap.add({ refId: '10', role: 'button', name: 'Go', loc: '#go' })
  assert.equal(refMap.get('@10')?.loc, '#go')
  assert.equal(refMap.get('ref=10')?.role, 'button')
})

test('browser URL, sensitive path, and MCP annotation policies (browsewright pattern)', () => {
  assert.equal(validateNavigationUrl('https://example.com/a'), 'https://example.com/a')
  assert.throws(() => validateNavigationUrl('file:///etc/passwd'), /禁止访问协议/)
  assert.throws(() => validateNavigationUrl('javascript:alert(1)'), /禁止访问协议/)
  assert.throws(() => validateNavigationUrl('http://127.0.0.1:8080'), /禁止访问本机或内网地址/)
  assert.throws(() => validateNavigationUrl('https://192.168.1.10/admin'), /禁止访问本机或内网地址/)
  assert.equal(
    validateNavigationUrl('http://127.0.0.1:8080/test', { allowPrivate: true }),
    'http://127.0.0.1:8080/test',
  )

  const scratch = mkdtempSync(join(tmpdir(), 'dshbot-scratch-'))
  try {
    assert.ok(resolveScratchPath(scratch, 'report.png').startsWith(scratch))
    assert.throws(() => resolveScratchPath(scratch, '../outside.txt'), /超出浏览器临时目录/)
    assert.throws(() => resolveScratchPath(scratch, '.env'), /敏感文件/)
    assert.equal(isSensitivePath(join(scratch, 'Cookies.sqlite'), scratch), true)
    assert.equal(isSensitivePath(join(scratch, '.env.example'), scratch), false)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }

  assert.equal(annotateMcpTool('take_snapshot').readOnlyHint, true)
  assert.equal(annotateMcpTool('list_auth_profiles').readOnlyHint, true)
  assert.equal(annotateMcpTool('use_auth_profile').destructiveHint, false)
  assert.equal(annotateMcpTool('click').destructiveHint, true)
})

test('server integrates multi-profiles, takeover, sandboxed run_js, browser_use, live view, and MCP', async () => {
  const driver = createMockDriver()
  let step = 0
  const llm = {
    async chat({ tools }) {
      const hasBrowserTool = tools.some((t) => t.function.name === 'browser_use')
      if (step === 0) {
        step += 1
        assert.equal(hasBrowserTool, true)
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc-browser-1',
              type: 'function',
              function: {
                name: 'browser_use',
                arguments: JSON.stringify({
                  action: 'run_js',
                  code: `
                    await goto('https://example.com');
                    const snap = await snapshot();
                    await fill('@1', 'hello');
                    await click('@2');
                    return { url: url(), title: title(), refCount: snap.refs.length };
                  `,
                }),
              },
            },
          ],
        }
      }
      return { content: '已完成浏览器操作', toolCalls: [] }
    },
  }

  const app = createV4Server({
    dbPath: ':memory:',
    apiToken: 'tok-test',
    llm,
    tickMs: 60000,
    browserDriver: driver,
    browserEnv: { DSHBOT_HUMAN_IDLE_MS: '120' },
  })
  const { host, port } = await app.listen({ port: 0 })
  const base = `http://${host}:${port}`
  const auth = { authorization: 'Bearer tok-test', 'content-type': 'application/json' }

  try {
    // Enable browser on dot
    const dotRes = await fetch(`${base}/api/v4/dot`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({ browserEnabled: true }),
    }).then((r) => r.json())
    assert.equal(dotRes.dot.browserEnabled, true)

    // Create multi-account profile + verify storage secrets never leak
    const created = await fetch(`${base}/api/v4/browser/profiles`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name: 'GitHub-A', description: 'Main account', url: 'https://example.org' }),
    })
    assert.equal(created.status, 201)
    const { profile } = await created.json()
    assert.equal(profile.name, 'GitHub-A')
    app.db.browserProfiles.update(profile.id, {
      storageStateJson: JSON.stringify({ cookies: [{ name: 'sid', value: 'super-secret' }], origins: [] }),
    })

    const profList = await fetch(`${base}/api/v4/browser/profiles`, { headers: auth }).then((r) => r.json())
    assert.equal(profList.profiles[0].cookieCount, 1)
    assert.equal(JSON.stringify(profList).includes('super-secret'), false)

    // Switch active profile via API
    const useRes = await fetch(`${base}/api/v4/browser/profiles/use`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ authProfileId: profile.id, navigate: true }),
    }).then((r) => r.json())
    assert.equal(useRes.ok, true)
    assert.equal(useRes.activeProfile.name, 'GitHub-A')
    assert.equal(driver.stats().activeProfile, 'GitHub-A')
    assert.equal(driver.stats().currentUrl, 'https://example.org/')

    // Run agent turn using browser_use run_js
    const msgRes = await fetch(`${base}/api/v4/messages`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ content: '用浏览器打开 example.com 搜索 hello' }),
    })
    assert.equal(msgRes.status, 202)
    let run
    for (let i = 0; i < 40; i++) {
      const list = await fetch(`${base}/api/v4/runs`, { headers: auth }).then((r) => r.json())
      run = list.runs[0]
      if (run?.status === 'completed' || run?.status === 'error') break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(run.status, 'completed')
    assert.equal(driver.stats().fills.length, 1)
    assert.equal(driver.stats().clicks.length, 1)

    // Sandbox blocks access to process / require
    const badScript = await fetch(`${base}/api/v4/browser/script`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ code: 'return typeof process + ":" + typeof require' }),
    }).then((r) => r.json())
    assert.equal(badScript.result, 'undefined:undefined')

    // Human takeover blocks agent action with 409, then auto-hands back after idleMs
    const takeRes = await fetch(`${base}/api/v4/browser/takeover`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ active: true }),
    }).then((r) => r.json())
    assert.equal(takeRes.session.takeoverActive, true)

    const blocked = await fetch(`${base}/api/v4/browser/action`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ action: 'goto', url: 'https://example.com', actor: 'agent' }),
    })
    assert.equal(blocked.status, 409)

    await new Promise((r) => setTimeout(r, 200))
    const statusAfterIdle = await fetch(`${base}/api/v4/browser/status`, { headers: auth }).then((r) => r.json())
    assert.equal(statusAfterIdle.liveSession.takeoverActive, false)

    // Live View HTML token gating
    const liveUrl = statusAfterIdle.liveSession.liveUrl
    const badLive = await fetch(`${base}/live/browser/wrong-token`)
    assert.equal(badLive.status, 403)
    const okLive = await fetch(`${base}${liveUrl}`)
    assert.equal(okLive.status, 200)
    const html = await okLive.text()
    assert.ok(html.includes('DshbOT'))
    assert.ok(html.includes('GitHub-A'))

    // Streamable HTTP MCP endpoint
    const mcpGet = await fetch(`${base}/api/v4/mcp/browser`, { headers: auth })
    assert.equal(mcpGet.status, 405)

    const mcpInit = await fetch(`${base}/api/v4/mcp/browser`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    }).then((r) => r.json())
    assert.equal(mcpInit.result.serverInfo.name, 'dshbot-browser-mcp')

    const mcpList = await fetch(`${base}/api/v4/mcp/browser`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    }).then((r) => r.json())
    const snapTool = mcpList.result.tools.find((t) => t.name === 'take_snapshot')
    assert.equal(snapTool.annotations.readOnlyHint, true)
    assert.ok(snapTool.description.includes('untrusted web content'))
    assert.ok(mcpList.result.tools.some((t) => t.name === 'run_script'))
    assert.ok(mcpList.result.tools.some((t) => t.name === 'list_auth_profiles'))

    const mcpCall = await fetch(`${base}/api/v4/mcp/browser`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_auth_profiles', arguments: {} },
      }),
    }).then((r) => r.json())
    assert.equal(mcpCall.result.isError, false)
    const parsedCall = JSON.parse(mcpCall.result.content[0].text)
    assert.equal(parsedCall.profiles[0].name, 'GitHub-A')
  } finally {
    await app.close()
  }
})
