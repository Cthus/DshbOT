// Launch a disposable DSH Web profile. Never reuse the user's state or sign-in link.
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'

const require = createRequire(new URL('../dsh-dots/package.json', import.meta.url))
const { chromium } = require('playwright-core')
const manifest = require('./package.json')
const cli = resolve(process.env.DSH_REPO || '../../deepseek-harness', 'apps/cli/lib/bin.js')
const home = await mkdtemp(join(tmpdir(), 'dots-web-'))
const profile = join(home, 'profiles', 'web')
await mkdir(join(profile, 'node_modules'), { recursive: true })
const storage = join(home, 'storages', 'dsh-dots')
await mkdir(storage, { recursive: true })
await writeFile(join(storage, 'state.json'), JSON.stringify({
  version: 2, dots: [{ id: 'fixture', name: 'Fixture', notes: [
    { id: 'note-1', text: '我偏好先看结论', pending: true, title: 'Fixture task' },
  ], browser: true, manual: true }],
  schedules: [{
    id: 'fixture-schedule', name: 'Due during restart', enabled: true, review: true,
    revision: 1, nextAt: Math.floor(Date.now() / 60000) * 60000, days: [0,1,2,3,4,5,6],
    time: new Date().toTimeString().slice(0, 5),
    steps: [{ dotId: 'fixture', prompt: 'step one' }, { dotId: 'fixture', prompt: 'step two' }],
  }],
  flows: [{ id: 'flow-fixture', name: 'Test workflow', createdAt: Date.now(), index: 0, revision: 2,
    status: 'review', review: true, steps: [
      { dotId: 'fixture', name: 'Fixture', taskId: 'task-fixture', prompt: 'first', status: 'done', attempts: 1, output: 'Ready for review' },
      { dotId: 'fixture', name: 'Fixture', prompt: 'second', status: 'waiting', attempts: 0 },
    ] }],
  tasks: [{ id: 'task-fixture', dotId: 'fixture', sessionId: 'dots-fixture', status: 'done',
    title: 'Fixture task', dotName: 'Fixture', result: '测试交接结果', seen: true, activity: {
      timeline: [{ kind: 'tool', seq: 5, time: 1000, end: 2000, name: 'present', status: 'done' }],
      total: 1, fileCount: 1, files: [{ path: 'fixture.md', description: 'Test delivery' }],
    } }],
}))
await symlink(resolve('dsh-dots'), join(profile, 'node_modules', 'dsh-dots'), 'junction')
await writeFile(join(profile, 'package.json'), JSON.stringify({
  name: 'dsh-profile-web', private: true, dependencies: { 'dsh-dots': 'link:' + resolve('dsh-dots') },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-dots'] } },
}))
const child = spawn(process.execPath, [cli, 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
  cwd: home, windowsHide: true, env: { ...process.env, DSH_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'],
})
let browser
try {
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('DSH Web did not start')), 45000)
    let log = ''
    const capture = chunk => {
      log += chunk
      const match = log.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)\s/)
      if (match) { clearTimeout(timer); resolve(new URL(match[1])) }
    }
    child.stdout.on('data', capture)
    child.stderr.on('data', capture)
    child.once('exit', code => {
      clearTimeout(timer)
      reject(Error('Web exited ' + code + ' ' + log.replace(/http\S+/g, '[redacted]').slice(-450)))
    })
  })
  const health = await (await fetch(new URL('/dots-health', url))).json()
  assert.equal(health.version, manifest.version)
  console.log('DSH Web plugin loaded:', health.version)
  browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true })
  const context = await browser.newContext({ hasTouch: true })
  const page = await context.newPage()
  const failures = []
  page.on('pageerror', e => failures.push(e.message.slice(0, 230)))
  page.on('response', response => {
    const path = new URL(response.url()).pathname
    if (response.status() >= 400 && path.includes('dots')) failures.push(path + ' ' + response.status())
  })
  const response = await page.goto(url.href)
  assert.ok(response.ok(), 'DSH page status ' + response.status())
  // A fresh profile raises the blocking, versioned preview notice at some
  // point during the first load; acknowledge it whenever it appears.
  await page.addLocatorHandler(page.getByRole('dialog').filter({ hasText: '预览版说明' }), async dialog => {
    await dialog.getByRole('button', { name: '继续' }).click()
  })
  // The next first-run step offers sign-in; the profile is unconfigured, so
  // close it instead of leaving a modal over the shell.
  await page.addLocatorHandler(page.getByRole('dialog').filter({ hasText: '开始使用' }), async dialog => {
    await dialog.getByRole('button').first().click().catch(() => {})
  })
  await page.locator('.dots-glyph').click({ timeout: 15000 })
  await page.locator('.dots-page').waitFor({ timeout: 5000 })
  console.log('DSH Web sidebar entry and page: OK')
  page.setDefaultTimeout(6000)
  const panel = page.locator('.dots-page')
  const click = name => panel.getByRole('button', { name, exact: true }).click()
  await click('工作流 · 1 待处理')
  const pendingRun = panel.locator('.dots-run').filter({ hasText: '等待用户交还云浏览器' })
  await pendingRun.waitFor()
  const [stopped] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/dots-api/workflow' &&
      r.request().postDataJSON()?.action === 'cancel', { timeout: 25000 }),
    pendingRun.getByRole('button', { name: '停止工作流' }).click(),
  ])
  assert.equal(stopped.status(), 200)
  await pendingRun.waitFor({ state: 'detached' })
  page.once('dialog', dialog => dialog.accept())
  await click('删除计划')
  await panel.getByText('删除计划', { exact: true }).waitFor({ state: 'detached' })
  console.log('DSH Web due schedule recovery and manual takeover queue: OK')
  await panel.getByText('Ready for review').waitFor()
  const copyFixture = () => panel.locator('.dots-run').filter({ hasText: 'Ready for review' })
    .getByRole('button', { name: '复制为草稿' }).click()
  await copyFixture()
  const share = panel.getByLabel('共享到 Telegram 私聊')
  assert.ok(await share.isDisabled())
  assert.ok(!await share.isChecked())
  assert.equal(await panel.locator('.dots-flow-form textarea').nth(1).inputValue(), 'second')
  await click('＋ 添加步骤')
  assert.equal(await panel.locator('.dots-flow-form textarea').count(), 3)
  assert.equal(await panel.getByRole('button', { name: '启动工作流' }).isDisabled(), true)
  await click('放弃草稿')
  await copyFixture()
  await panel.getByLabel('定时运行').check()
  await click('每天')
  await panel.getByLabel('计划时间').fill('07:45')
  await click('保存计划')
  await panel.getByText('每天 07:45').waitFor()
  await click('暂停计划')
  await panel.getByText('已暂停', { exact: true }).waitFor()
  await click('编辑计划')
  await click('工作日')
  await panel.getByLabel('计划时间').fill('18:25')
  await click('保存计划')
  await panel.getByText('工作日 18:25').waitFor()
  await click('恢复计划')
  await panel.getByText(/下次运行/).waitFor()
  page.once('dialog', dialog => dialog.accept())
  await click('删除计划')
  await panel.getByText('工作日 18:25').waitFor({ state: 'detached' })
  console.log('DSH Web schedule create, pause, edit, resume and delete: OK')
  await click('停止工作流')
  await panel.locator('.dots-run .is-cancelled').nth(1).waitFor()
  await click('收起工作流')
  console.log('DSH Web workflow review, copy, validation and stop: OK')
  await click('展开')
  await panel.getByText('Test delivery').waitFor()
  await panel.getByText('执行记录', { exact: false }).click()
  await panel.getByText('present', { exact: true }).waitFor()
  console.log('DSH Web restored activity and delivery: OK')
  await click('设置 · 1 条记忆待确认')
  await panel.getByText('Telegram 私聊 · 未授权').click()
  await panel.getByText('连接状态 · 未配置').waitFor()
  await writeFile(join(storage, 'telegram.json'), JSON.stringify({ token: '123456:FAKE_UI_TEST_TOKEN_NEVER_SENT', userId: '987654' }))
  await click('重新读取配置')
  await panel.getByText(/账号 …7654/).waitFor()
  assert.equal(await panel.getByRole('button', { name: '授权此 Dot' }).count(), 1)
  assert.ok(!(await panel.innerText()).includes('FAKE_UI_TEST_TOKEN'))
  console.log('DSH Web Telegram config reload and masked account, polling disabled: OK')
  await click('确认记住')
  await panel.getByText('已记住 · Fixture task').waitFor()
  await click('编辑')
  await panel.locator('.dots-note textarea').fill('用中文写结论')
  await click('保存修改')
  await panel.getByText('用中文写结论').waitFor()
  await click('忘记')
  await panel.locator('.dots-note').waitFor({ state: 'detached' })
  await click('收起设置')
  const search = panel.getByPlaceholder('搜索任务、结果和文件名')
  await search.fill('absent')
  await panel.getByText('没有匹配的任务。').waitFor()
  await search.fill('FIXTURE.md 测试')
  await panel.getByLabel('筛选任务').selectOption('files')
  await panel.locator('.dots-task').waitFor()
  console.log('DSH Web confirm, edit and forget notes, task search and filters: OK')
  await click('＋ 新建 dot')
  await panel.locator('.dots-form input').first().fill('Test Dot')
  await panel.locator('.dots-form').getByRole('checkbox').check()
  await click('保存')
  await panel.getByRole('heading', { name: /Test Dot/ }).waitFor()
  const composer = panel.locator('.dots-composer textarea')
  await composer.fill('保留已有草稿')
  await panel.getByLabel('所有 Dot').check()
  await click('展开')
  await panel.getByLabel('选择接手的 Dot').selectOption({ label: 'Test Dot' })
  assert.match(await composer.inputValue(), /^保留已有草稿[\s\S]*> 测试交接结果/)
  await panel.locator('.dots-row-main').filter({ hasText: 'Fixture' }).click()
  assert.equal(await composer.inputValue(), '')
  await panel.locator('.dots-row-main').filter({ hasText: 'Test Dot' }).click()
  assert.match(await composer.inputValue(), /测试交接结果/)
  console.log('DSH Web handoff and per-Dot drafts: OK')
  await click('云浏览器')
  await panel.locator('.dots-screen').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await click('大屏')
  await click('我要接管')
  await panel.getByText('你正在接管', { exact: false }).waitFor()
  const inputEvents = []
  page.on('request', req => {
    if (new URL(req.url()).pathname !== '/dots-api/browser') return
    const body = req.postDataJSON()
    if (['click','scroll'].includes(body.action)) inputEvents.push(body)
  })
  const screen = panel.locator('.dots-screen')
  const viewport = panel.locator('.dots-viewport')
  const finger = await context.newCDPSession(page)
  const swipe = async (x, y, dx, dy) => {
    for (let i = 0; i <= 6; i++) await finger.send('Input.dispatchTouchEvent', {
      type: i === 0 ? 'touchStart' : 'touchMove', touchPoints: [{ x: x + dx * i / 6, y: y + dy * i / 6 }] })
    await finger.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }
  const fit = await screen.boundingBox()
  const scrolled = page.waitForResponse(r => new URL(r.url()).pathname === '/dots-api/browser' &&
    r.request().postDataJSON().action === 'scroll')
  await swipe(fit.x + 150, fit.y + 155, 0, -90)
  assert.equal((await scrolled).status(), 200)
  assert.equal(inputEvents.length, 1)
  assert.ok(Math.abs(inputEvents[0].y - 90 * 800 / fit.height) < 3)
  await click('3×')
  await viewport.evaluate(el => el.scrollIntoView({ block: 'center' }))
  const box = await viewport.boundingBox()
  const left = await viewport.evaluate(el => el.scrollLeft)
  assert.ok(left > 0 && box.width <= 390)
  await swipe(box.x + 195, box.y + 100, -90, 0)
  await page.waitForFunction(() => document.querySelector('.dots-viewport').scrollLeft > 0)
  await viewport.evaluate(el => new Promise(resolve => {
    let old = -1
    function settled() {
      if (old === el.scrollLeft) return resolve()
      old = el.scrollLeft
      requestAnimationFrame(settled)
    }
    requestAnimationFrame(settled)
  }))
  assert.ok(await viewport.evaluate(el => el.scrollLeft) > left)
  assert.equal(inputEvents.length, 1)
  const enlarged = await screen.boundingBox()
  assert.ok(Math.abs(enlarged.width / fit.width - 3) < 0.02)
  const px = Math.round(box.x + 114), py = Math.round(box.y + 105)
  const tapped = page.waitForResponse(r => new URL(r.url()).pathname === '/dots-api/browser' &&
    r.request().postDataJSON().action === 'click')
  await page.touchscreen.tap(px, py)
  assert.equal((await tapped).status(), 200)
  assert.equal(inputEvents.length, 2)
  assert.ok(Math.abs(inputEvents[1].x - (px - enlarged.x) * 1280 / enlarged.width) < 2)
  assert.ok(Math.abs(inputEvents[1].y - (py - enlarged.y) * 800 / enlarged.height) < 2)
  await click('适应屏幕')
  assert.equal(await viewport.evaluate(el => el.scrollLeft), 0)
  console.log('Mobile swipe, zoom, local pan and accurate remote tap: OK')
  const tabs = panel.getByLabel('切换标签页')
  const typed = panel.getByPlaceholder('点选网页输入框后在这里输入')
  await typed.fill('draft')
  await click('新建标签页')
  await tabs.locator('option').nth(1).waitFor({ state: 'attached' })
  assert.equal(await typed.inputValue(), '')
  await tabs.selectOption({ index: 0 })
  await click('关闭当前页')
  await tabs.locator('option').nth(1).waitFor({ state: 'detached' })
  assert.equal(await tabs.locator('option').count(), 1)
  await click('交还给 Dot')
  await click('退出大屏')
  await click('休眠')
  await panel.getByText('浏览器已休眠', { exact: false }).waitFor()
  console.log('DSH Web create Dot, open browser, take, release and sleep: OK')
  await click('← 返回对话')
  const href = new URL(page.url())
  href.hash = 'dots-takeover=11111111-2222-4333-8444-555555555555'
  await page.goto(href.href)
  await panel.getByText(/这条接管请求已结束/).waitFor()
  assert.equal(await panel.locator('.dots-screen').count(), 0)
  assert.equal(new URL(page.url()).hash, '')
  console.log('DSH Web expired mobile takeover link: OK')
  const mobile = await page.context().newPage()
  await mobile.setViewportSize({ width: 390, height: 844 })
  const actions = []
  // Only the pending request is a fixture. Let DSH handle auth, page load and browser frames.
  await mobile.route('**/dots-api/state', async route => {
    const response = await route.fetch()
    const json = await response.json()
    json.dots.find(d => d.name === 'Test Dot').takeover = {
      id: 'local-only', viewId: href.hash.split('=')[1], reason: 'Please inspect',
    }
    await route.fulfill({ response, json })
  })
  mobile.on('request', request => {
    if (new URL(request.url()).pathname === '/dots-api/browser') actions.push(request.postDataJSON().action)
  })
  await mobile.goto(href.href)
  await mobile.locator('.dots-screen').waitFor({ timeout: 18000 }).catch(async error => {
    console.error('Mobile entry, panel, browser, hash, actions, errors',
      await mobile.locator('.dots-glyph').count(), await mobile.locator('.dots-page').count(),
      await mobile.locator('.dots-browser').count(), Boolean(new URL(mobile.url()).hash), actions,
      (await mobile.locator('.dots-error').allTextContents()).map(text => text.slice(0, 90)))
    throw error
  })
  assert.ok(await mobile.getByRole('button', { name: '我要接管', exact: true }).isVisible())
  assert.equal(new URL(mobile.url()).hash, '')
  assert.ok(actions.includes('open') && actions.every(a => ['open','frame'].includes(a)))
  await mobile.close()
  console.log('DSH Web new mobile tab opens linked Dot without taking control: OK')
  assert.deepEqual(failures, [])
} finally {
  await browser?.close()
  if (child.exitCode === null && child.signalCode === null) {
    const exit = once(child, 'exit')
    child.kill()
    await exit
  }
}
