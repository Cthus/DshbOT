// Opt-in live check. Use only the private tunnel and a fresh local browser profile.
import { createRequire } from 'node:module'
import { spawn, execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
const { chromium } = createRequire(new URL('../dsh-dots/package.json', import.meta.url))('playwright-core')
const host = process.argv[2]
assert.match(host ?? '', /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/)
const options = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12']
const origin = 'http://127.0.0.1:13080'
const tunnel = spawn('ssh', [...options, '-o', 'ExitOnForwardFailure=yes', '-N', '-L', '127.0.0.1:13080:127.0.0.1:13080', host],
  { windowsHide: true, stdio: 'ignore' })
let browser
try {
  const line = execFileSync('ssh', [...options, host, 'grep -m1 ^dsh.web:.http://127.0.0.1:13080/ /run/dsh-dots/web.log'],
    { encoding: 'utf8', windowsHide: true, timeout: 20000 })
  const link = line.match(/^dsh web: (http:\/\/127\.0\.0\.1:13080\/\?token=[\w.~%=-]+)$/m)?.[1]
  assert.ok(link)
  await sleep(1700)
  assert.equal(tunnel.exitCode, null)
  browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true })
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } })
    const errors = []
    const scrub = value => value.replace(/(?:https?|wss?):\S+|[\w=-]{35,}/g, '[redacted]').slice(0, 220)
    page.on('pageerror', e => { errors.push(e.name); console.log(scrub(e.message)) })
    page.on('console', msg => {
      if (['warning','error'].includes(msg.type()) && /dots|module|failed|undefined/i.test(msg.text())) console.log(scrub(msg.text()))
    })
    page.on('response', r => {
      if (r.status() >= 400 || r.url().includes('dsh-dots')) console.log(r.status(), scrub(new URL(r.url()).pathname))
    })
    assert.equal((await page.request.get(origin + '/dots-api/state')).status(), 401)
    assert.equal(tunnel.exitCode, null)
    const response = await page.goto(link, { timeout: 90000, waitUntil: 'domcontentloaded' }).catch(() => null)
    assert.ok(response?.ok())
    assert.equal(new URL(page.url()).search, '')
    console.log('DSH index returned', response.status())
    if (width === 390) {
      const opener = page.locator('[data-sidebar-opener]')
      await page.locator('.dots-glyph').waitFor({ state: 'attached', timeout: 60000 })
      if (await opener.isVisible()) await opener.click()
      else if (await page.locator('[data-sidebar-toggle]').isVisible()) await page.locator('[data-sidebar-toggle]').click()
    }
    await page.locator('.dots-glyph').click({ timeout: width === 390 ? 10000 : 60000 })
    await page.locator('.dots-row-main').filter({ hasText: '云端助手' }).waitFor()
    assert.ok(await page.getByRole('button', { name: '云浏览器', exact: true }).isVisible())
    console.log('DSH Web authenticated via SSH, Dots and cloud browser entry visible at', width, 'px. Client errors:', errors.length)
    await page.close()
  }
} finally {
  await browser?.close()
  tunnel.kill()
}
