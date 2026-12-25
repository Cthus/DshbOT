import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import test from 'node:test'
import { startStandalone } from '../../../cloud/service/standalone.js'
import { startFakeBrowserV2 } from './helpers/fake-browser-v2.mjs'

const enabled = process.env.DSH_UI === '1'
const shots = resolve(process.env.DSHBOT_SHOTS ?? '../../.tmp')
const SERVICE_TOKEN = 'ui-smoke-token'

/**
 * 真界面烟雾测试：起一个一次性的独立 Dot 服务（云服务 + 模拟 OpenAI 模型），
 * 再起 DSH Web 只装本地插件并通过桥接访问云端服务，用 Chrome 打开 DshbOT 页。
 * 默认跳过，因为它需要一个可用的 DSH 源码检出（DSH_REPO）和本机 Chrome。
 */
test('the DshbOT page renders a conversation stream', { skip: !enabled && 'DSH_UI!=1' }, async (t) => {
  const require = createRequire(resolve('../../cloud/dshbot-server/package.json'))
  const { chromium } = require('playwright-core')
  const cli = resolve(process.env.DSH_REPO ?? 'D:/deepseek-harness', 'apps/cli/lib/bin.js')
  const home = await mkdtemp(join(tmpdir(), 'dshbot-ui-'))
  const profile = join(home, 'profiles', 'web')
  await mkdir(join(profile, 'node_modules'), { recursive: true })
  await mkdir(shots, { recursive: true })
  await symlink(resolve('.'), join(profile, 'node_modules', 'dshbot'), 'junction')
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: { 'dshbot': `link:${resolve('.')}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dshbot'] } },
  }))

  const serviceData = join(home, 'service-data')
  await mkdir(serviceData, { recursive: true })
  const stamp = Date.now()
  // Migrated DSH-hosted profile: memory/profile keep working, the old DSH
  // binding and preview path are detached and the service binds a new session.
  await writeFile(join(serviceData, 'state.json'), JSON.stringify({
    version: 3,
    allowNewSession: true,
    dots: [
      {
        id: 'dot-fixture',
        name: '调研助手',
        emoji: '🔎',
        brief: '先给结论再给来源。', style: { voice: 'warm', length: 'short' },
        routine: { enabled: false, time: '09:00', prompt: '整理今天的行业新闻', lastFiredDay: '' },
        createdAt: stamp,
        sessionId: 'dots-267c58fd-1966-45ac-b5ef-5631c6e12cdc',
        transcript: [{ role: 'assistant', text: 'Github daily 旧任务内容' }],
      },
      { id: 'dot-idle', name: '生活助理', emoji: '🌤', transcript: [] },
    ],
  }))

  // Local OpenAI-compatible model for the standalone service (and an Anthropic
  // SSE fallback for any DSH-side model call, though DSH does not run Dot turns).
  const requests = []
  const model = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    let request = {}
    try { request = JSON.parse(body) } catch { /* Anthropic SSE */ }
    if (req.url?.startsWith('/v1/')) {
      const messages = Array.isArray(request.messages) ? request.messages : []
      const lastUser = String(messages.findLast(message => message.role === 'user')?.content ?? '')
      const text = lastUser.includes('本地记录验证 4') ? '最后一轮已完成'
        : lastUser.includes('追问晨报') ? '晨报补充内容'
        : lastUser.includes('汇总今日进展') ? '晨报已完成'
        : lastUser.includes('继续第二轮') ? '第二轮已收到'
        : lastUser.includes('周报目录') ? '已收到周报请求\n\n' + '长回复滚动测试。\n\n'.repeat(60)
        : lastUser.includes('用户刚回来') ? '你好呀，我在这里。'
        : '其他请求'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-ui', object: 'chat.completion', created: Date.now(), model: request.model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }))
      return
    }
    const usage = { input_tokens: 10, output_tokens: 5 }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    emit('message_start', { message: { id: 'msg_test', role: 'assistant', type: 'message', model: request.model, content: [], usage } })
    emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    const text = body.includes('本地记录验证 4') ? '最后一轮已完成'
      : body.includes('追问晨报') ? '晨报补充内容'
      : body.includes('汇总今日进展') ? '晨报已完成'
      : body.includes('继续第二轮') ? '第二轮已收到'
      : body.includes('周报目录') ? '已收到周报请求\n\n' + '长回复滚动测试。\n\n'.repeat(60) : '其他请求'
    emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
    emit('content_block_stop', { index: 0 })
    emit('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage })
    emit('message_stop', {})
    res.end()
  })
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve))
  const modelBase = `http://127.0.0.1:${model.address().port}`

  let host
  host = await startStandalone({
    dataDir: serviceData, token: SERVICE_TOKEN, port: 0,
    logger: { info() {}, log() {}, warn() {}, error() {} },
    llmOptions: { baseUrl: modelBase + '/v1', apiKey: 'local-test', model: 'ui-test' },
  })
  for (let i = 0; i < 100; i++) {
    const response = await fetch(host.origin + '/dshbot-api/state', { headers: { authorization: `Bearer ${SERVICE_TOKEN}` } })
    if (response.status === 200) {
      const state = await response.json()
      if (state.ready === true && state.dots?.[0]?.attached === true) break
    }
    if (i === 99) assert.fail('独立服务没有就绪')
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
  }

  const childEnv = {
    ...process.env,
    DSHBOT_CLOUD_URL: host.origin,
    DSHBOT_CLOUD_TOKEN: SERVICE_TOKEN,
    DSH_HOME: home,
    DEEPSEEK_API_KEY: 'local-test',
    DEEPSEEK_BASE_URL: modelBase + '/anthropic',
  }
  delete childEnv.DSHBOT_SERVER_MODE
  const child = spawn(process.execPath, [cli, 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: home,
    windowsHide: true,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let browser
  t.after(async () => {
    await browser?.close().catch(() => {})
    child.kill()
    if (host) await host.close().catch(() => {})
    await new Promise(resolveClose => { model.close(resolveClose); model.closeAllConnections?.() })
    await rm(home, { recursive: true, force: true }).catch(() => {})
  })

  const url = await new Promise((resolveUrl, reject) => {
    const timer = setTimeout(() => reject(new Error('DSH Web 没有启动')), 60_000)
    let log = ''
    const capture = (chunk) => {
      log += chunk
      const match = log.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)\s/)
      if (match) { clearTimeout(timer); resolveUrl(new URL(match[1])) }
    }
    child.stdout.on('data', capture)
    child.stderr.on('data', capture)
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`DSH Web 退出 ${code} ${log.slice(-400)}`)) })
  })

  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 1380, height: 900 } })
  const failures = []
  page.on('pageerror', (error) => failures.push(error.message.slice(0, 240)))
  await page.goto(url.href)
  await page.waitForTimeout(2200)

  const settle = async () => {
    for (let round = 0; round < 24; round += 1) {
      const dialogs = page.locator('[role="dialog"]:visible')
      if ((await dialogs.count()) === 0) {
        await page.waitForTimeout(300)
        if ((await page.locator('[role="dialog"]:visible').count()) === 0) return
        continue
      }
      const buttons = dialogs.first().locator('button')
      const labels = await buttons.allInnerTexts().catch(() => [])
      const target = labels.includes('继续') ? buttons.filter({ hasText: '继续' }) : buttons.first()
      await target.first().click({ timeout: 4000 }).catch(() => {})
      await page.waitForTimeout(400)
    }
  }
  await page.getByRole('button', { name: '继续', exact: true }).first().click({ timeout: 15000 })
  await page.waitForTimeout(700)
  await settle()

  // The activity panel is turn-based. Wait for a turn to end before sending the
  // next instruction so it starts a new task instead of steering the old one.
  const waitForIdle = async () => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const ready = await page.evaluate(async () => {
        const [state, taskData] = await Promise.all([
          (await fetch('/dshbot-api/state')).json(),
          (await fetch('/dshbot-api/tasks')).json(),
        ])
        return !state.dots[0].running && taskData.tasks.every(task => task.status !== 'running')
      })
      if (ready) return
      await page.waitForTimeout(150)
    }
    assert.fail('Dot 一直未空闲')
  }

  const startup = await page.evaluate(async () => (await fetch('/dshbot-api/state')).json())
  assert.equal(startup.dots[0].attached, true, startup.recoveryError || '常驻会话未启动')
  assert.match(startup.dots[0].sessionId, /^dshbot-/)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  // A proactive reply lands in the conversation; there is no toast to click.
  let greeting = ''
  for (let attempt = 0; attempt < 100 && greeting.length === 0; attempt += 1) {
    const state = await page.evaluate(async () => (await fetch('/dshbot-api/state')).json())
    if (state.dots[0].messageCount > 0) greeting = String(state.dots[0].preview ?? '').trim()
    if (greeting.length === 0) await page.waitForTimeout(200)
  }
  assert.ok(greeting.length > 0, '没有收到主动问候')
  await page.locator('.dshbot-glyph').click({ timeout: 8000 })
  await page.locator('.dshbot-page').waitFor({ timeout: 15_000 })
  await page.locator('.dshbot-chat-head').waitFor({ timeout: 15_000 })
  await page.waitForTimeout(800)
  await settle()
  await waitForIdle()

  assert.match(await page.locator('.dshbot-chat-head').innerText(), /调研助手/)
  const verifyHeader = async () => {
    const header = await page.locator('.dshbot-chat-head').boundingBox()
    const profile = await page.locator('.dshbot-profile').boundingBox()
    const history = await page.locator('.dshbot-history').boundingBox()
    assert.ok(profile.x >= header.x && profile.x < header.x + header.width / 2,
      '头像不在左侧 ' + JSON.stringify({ header, profile, history }))
    assert.ok(profile.y >= header.y && profile.y + profile.height <= header.y + header.height, '头像超出标题栏')
    assert.ok(history.x > profile.x + profile.width, '头像与活动按钮重叠')
    assert.ok(header.height <= 64, '标题栏过高')
  }
  await verifyHeader()
  assert.equal(await page.locator('.dshbot-rail, .dshbot-item, [title="新建 dot"]').count(), 0)
  const state = await page.evaluate(async () => (await fetch('/dshbot-api/state')).json())
  assert.deepEqual(state.dots.map(dot => dot.id), ['dot-fixture'])
  const input = page.locator('.dshbot-input').first()
  await input.waitFor({ timeout: 12000 }).catch(async () => assert.fail(JSON.stringify([failures, await page.locator('body').innerText()] ).slice(-1100)))
  await input.fill('顺便列一下周报目录')
  await input.press('Enter')
  await page.getByText('已收到周报请求', { exact: true }).first().waitFor({ timeout: 15000 })
    .catch(async () => assert.fail(await page.locator('.dshbot-page').innerText()))
  await page.screenshot({ path: join(shots, 'dshbot-chat.png') })
  await waitForIdle()
  await input.fill('继续第二轮')
  await input.press('Enter')
  const second = page.locator('.dshbot-thread').getByText('第二轮已收到', { exact: true }).first()
  await second.waitFor({ timeout: 15000 })
  await waitForIdle()
  await page.waitForTimeout(900)
  const verifyLatest = async () => {
    const thread = page.locator('.dshbot-thread')
    for (const text of ['继续第二轮', '第二轮已收到']) {
      const node = thread.getByText(text, { exact: true }).first()
      await node.waitFor({ timeout: 5000 })
      const rect = await node.boundingBox()
      const composer = await page.locator('.dshbot-composer').boundingBox()
      assert.ok(rect.y >= 0 && rect.y + rect.height <= composer.y + 36, '最新消息被遮挡')
    }
  }
  await verifyLatest()
  await page.locator('.dshbot-glyph').click()
  await page.locator('.dshbot-page').waitFor({ state: 'hidden', timeout: 5000 })
  await page.locator('.dshbot-glyph').click()
  await input.waitFor({ timeout: 10000 })
  await page.waitForTimeout(1200)
  await verifyLatest()
  await page.screenshot({ path: join(shots, 'dshbot-reopened.png') })
  await second.waitFor({ timeout: 5000 })
  // After a full reload neither the React tree nor an in-memory cache survives.
  // Hold back the network history until the browser has displayed both turns.
  const historyRoutes = /\/dshbot-api\/(recent|conversation)(\?|$)/
  let releaseHistory
  const held = new Promise(resolve => { releaseHistory = resolve })
  const reads = []
  await page.route(historyRoutes, async route => {
    reads.push(new URL(route.request().url()))
    await held
    await route.continue().catch(() => {})
  })
  await page.reload()
  await page.waitForTimeout(2200)
  await settle()
  if ((await page.locator('.dshbot-chat-head').count()) === 0) {
    await page.locator('.dshbot-glyph').click({ timeout: 8000 })
  }
  await page.locator('.dshbot-chat-head').waitFor({ timeout: 15000 })
  await page.locator('.dshbot-thread').getByText('第二轮已收到', { exact: true }).first()
    .waitFor({ timeout: 3000 })
  await verifyLatest()
  releaseHistory()
  await page.unroute(historyRoutes)
  assert.ok(reads.some(url => url.searchParams.has('seq') && url.searchParams.has('through')
    && url.searchParams.get('sessionId') === startup.dots[0].sessionId))
  assert.ok(reads.every(url => !url.pathname.endsWith('/conversation')))
  await page.waitForTimeout(900)
  await verifyLatest()
  assert.ok(requests.some(body => body.includes('继续第二轮') && body.includes('已收到周报请求')), '缺少上轮历史')
  assert.ok(requests.every(body => !body.includes('先给结论再给来源')), '不应应用旧角色')
  assert.ok(requests.every(body => !body.includes('Github daily 旧任务内容')), '旧任务混入 Dot 上下文')
  assert.ok(requests.some(body => body.includes('继续第二轮') && body.includes('闲聊时一句能说清就停')), '缺少 Dot 对话规则')
  assert.ok(requests.some(body => body.includes('周报目录') && body.includes(greeting)), '对话缺少主动问候上下文')
  assert.ok(requests.some(body => body.includes('继续第二轮') && body.includes('接着上文补充')), '输入没有触发追问策略')
  assert.equal(await page.locator('.dshbot-tools button').count(), 3)
  const fontProbe = page.locator('.dshbot-thread .dshbot-msg.is-assistant p').first()
  const baseFont = await fontProbe.evaluate(el => Number.parseFloat(getComputedStyle(el).fontSize))
  const hostFont = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.body).getPropertyValue('--dsh-content-font-size')))
  const smallerFont = Math.max(10, Math.min(22, (Number.isFinite(hostFont) ? hostFont : 14) - 1))
  await page.locator('.dshbot-font button[aria-label="减小字号"]').click()
  await page.waitForFunction(expected => {
    const el = document.querySelector('.dshbot-thread .dshbot-msg.is-assistant p')
    return el && Number.parseFloat(getComputedStyle(el).fontSize) === expected
  }, smallerFont)
  const fontState = await page.evaluate(async () => (await fetch('/dshbot-api/state')).json())
  assert.equal(fontState.dots[0].fontSize, smallerFont)
  await page.locator('.dshbot-font button[aria-label="增大字号"]').click()
  await page.waitForFunction(expected => {
    const el = document.querySelector('.dshbot-thread .dshbot-msg.is-assistant p')
    return el && Number.parseFloat(getComputedStyle(el).fontSize) === expected
  }, baseFont)
  await page.locator('.dshbot-settings').click()
  const config = page.locator('.dshbot-config')
  await config.getByText('运行状态').waitFor()
  assert.equal(await config.locator('input[aria-label="名字"]').inputValue(), '调研助手')
  await config.locator('.dshbot-schedule input[role=switch]').first().click()
  await config.locator('.dshbot-schedule input[type=time]').first().waitFor()
  await config.locator('.dshbot-dialog-actions .dshbot-ghost').click()
  await page.locator('.dshbot-scrim').waitFor({ state: 'detached' })
  await page.locator('.dshbot-history').click()
  await page.locator('.dshbot-activity summary').filter({ hasText: '继续第二轮' }).first().waitFor({ timeout: 8000 })
  const card = await page.locator('.dshbot-composer').boundingBox()
  const side = await page.locator('.dshbot-side').boundingBox()
  assert.ok(card.x + card.width <= side.x)
  await page.locator('.dshbot-activity summary').first().click()
  await page.locator('.dshbot-detail').first().waitFor()
  await page.locator('.dshbot-filters button').last().click()
  assert.equal(await page.locator('.dshbot-activity summary').count(), 0)
  await page.locator('.dshbot-filters button').first().click()
  await page.waitForTimeout(240)
  await page.screenshot({ path: join(shots, 'dshbot-activity.png') })
  await page.keyboard.press('Escape')
  await page.locator('.dshbot-side').waitFor({ state: 'detached', timeout: 3000 })
  assert.ok(await page.locator('.dshbot-history').evaluate(el => el === document.activeElement))
  const ask = async text => {
    await waitForIdle()
    const before = requests.length
    await input.fill(text)
    await input.press('Enter')
    for (let n = 0; n < 100; n++) {
      const request = requests.slice(before).find(body => body.includes(text))
      if (request) {
        await page.waitForTimeout(450)
        return JSON.stringify(JSON.parse(request).messages.at(-1))
      }
      await page.waitForTimeout(150)
    }
    assert.fail('模型未收到消息 ' + text)
  }
  assert.match(await ask('记住我不吃辣'), /已记入偏好/)
  const vent = await ask('今天开会累死了')
  assert.match(vent, /对方在倾诉/)
  assert.match(vent, /我不吃辣/)
  assert.match(await ask('帮我安排明天的午餐'), /按当前请求办事/)
  const viewport = page.viewportSize()
  await page.setViewportSize({ width: 360, height: 560 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.waitForTimeout(200)
  await verifyHeader()
  await page.locator('.dshbot-history').click()
  await page.locator('.dshbot-activity summary').first().waitFor()
  await page.locator('[title="关闭活动"]').click()
  await page.locator('.dshbot-profile').click()
  assert.ok(await page.locator('.dshbot-dialog').evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth))
  await page.locator('.dshbot-dialog-actions .dshbot-ghost').click()
  await page.locator('.dshbot-scrim').waitFor({ state: 'detached' })
  await page.setViewportSize(viewport)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.locator('.dshbot-profile').click()
  await page.locator('.dshbot-dialog input[aria-label="名字"]').fill('云端助手')
  assert.equal(await page.locator('.dshbot-dialog input[type=checkbox]').count(), 5)
  assert.doesNotMatch(await config.textContent(), /角色定位|说话风格|回复长短/)
  assert.match(await config.textContent(), /长期记忆[\s\S]*我不吃辣/)
  assert.equal(await config.locator('textarea:not([aria-label="任务内容"])').count(), 0)
  assert.equal(await config.locator('.dshbot-schedules select').count(), 1)
  assert.equal(await config.locator('details[open]').count(), 0)
  assert.equal(await config.getByRole('switch').count(), 4)
  await config.screenshot({ path: join(shots, 'dshbot-dialogue.png'), animations: 'disabled' })
  const saveButton = await config.locator('.dshbot-primary').boundingBox()
  assert.ok(saveButton.y >= 0 && saveButton.y + saveButton.height <= viewport.height, '保存按钮应在弹窗内可见')
  await config.locator('summary').filter({ hasText: '独立邮箱' }).click()
  assert.match(await page.locator('.dshbot-dialog').innerText(), /独立邮箱/)
  await page.locator('.dshbot-faces button').first().click()
  await page.locator('.dshbot-dialog').waitFor({ timeout: 5000 })
  await config.getByRole('switch', { name: '启用独立邮箱' }).click()
  await config.getByText('邮箱类型').waitFor()
  await config.getByLabel('邮箱类型').selectOption('local')
  await config.getByText('允许 Dot 直接回信').waitFor()
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(shots, 'dshbot-settings.png') })
  assert.match(await page.locator('.dshbot-dialog').innerText(),
    /上线问候[\s\S]*空闲闲聊[\s\S]*定时任务[\s\S]*独立邮箱[\s\S]*运行状态/)
  await config.getByRole('switch', { name: '启用独立邮箱' }).click()
  await config.getByText('邮箱类型').waitFor({ state: 'detached' })

  await config.locator('summary').filter({ hasText: '长期记忆' }).click()
  assert.equal(await config.locator('.dshbot-memory-row').count(), 1)
  await config.locator('.dshbot-memory-add select').selectOption('fact')
  await config.locator('.dshbot-memory-add input').fill('对花生过敏')
  await config.locator('.dshbot-memory-add button').click()
  await config.locator('.dshbot-memory-row').filter({ hasText: '对花生过敏' }).waitFor()
  assert.equal(await config.locator('.dshbot-memory-row').count(), 2)
  await page.screenshot({ path: join(shots, 'dshbot-memory.png') })

  assert.doesNotMatch(await page.locator('.dshbot-dialog').innerText(), /删除 Dot|新建 dot/)
  await page.locator('.dshbot-dialog .dshbot-primary').click()
  await config.waitFor({ state: 'detached' })
  const changed = await ask('周末去哪玩？')
  assert.match(changed, /像熟悉的搭档/)
  assert.match(changed, /我不吃辣/)
  assert.match(changed, /对花生过敏/)
  assert.match(await ask('忘掉我不吃辣'), /已从长期记忆移除/)
  await page.locator('.dshbot-profile .dshbot-bot').waitFor({ timeout: 5000 })
  await page.locator('.dshbot-mail').click()
  await page.locator('.dshbot-mail-panel').waitFor({ timeout: 5000 })
  assert.match(await page.locator('.dshbot-mail-panel').innerText(), /独立邮箱[\s\S]*Dot 设置里启用独立邮箱/)
  await page.screenshot({ path: join(shots, 'dshbot-mail.png') })
  await page.keyboard.press('Escape')
  await page.locator('.dshbot-mail-panel').waitFor({ state: 'detached', timeout: 3000 })
  await page.keyboard.press('Control+Alt+Comma')
  await page.getByRole('button', { name: 'Dot 管理', exact: true }).click({ timeout: 5000 })
  const panel = page.locator('.dshbot-management')
  await panel.getByText('云端连接').waitFor({ timeout: 5000 })
  assert.equal(await panel.locator('.dshbot-dialog,input,textarea').count(), 0)
  const updated = await page.evaluate(async () => (await fetch('/dshbot-api/state')).json())
  assert.equal(updated.dots[0].greet, true)
  assert.equal(updated.dots[0].chat, true)
  for (const key of ['brief', 'style', 'notes', 'notesRevision']) assert.ok(!(key in updated.dots[0]))
  assert.deepEqual(updated.dots[0].routine, startup.dots[0].routine)
  await page.screenshot({ path: join(shots, 'dshbot-management.png') })
  assert.match(await page.locator('.dshbot-chat-head').innerText(), /云端助手/)
  const health = await (await fetch(new URL('/dshbot-health', host.origin))).json()
  assert.equal(health.plugin, 'dshbot')
  assert.equal(typeof health.version, 'string')
  assert.equal((await fetch(new URL('/dshbot-api/state', url))).status, 401)
  assert.equal((await fetch(new URL('/dshbot-api/state', host.origin))).status, 401)
  // Cover either side of the minute boundary at the next real 30s tick.
  await page.keyboard.press('Escape')
  await waitForIdle()
  const setSchedules = async schedules => page.evaluate(async body => {
    const response = await fetch('/dshbot-api/dot/save', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    return response.status
  }, { id: updated.dots[0].id, name: updated.dots[0].name, schedules })
  const now = Date.now()
  const schedules = [now, now + 60_000].map(stamp => ({
    title: '晨报', prompt: '汇总今日进展', enabled: true, time: new Date(stamp).toTimeString().slice(0, 5),
  }))
  assert.equal(await setSchedules(schedules), 200)
  const scheduled = page.locator('.dshbot-thread .dshbot-msg.is-scheduled').filter({ hasText: '晨报' })
  await scheduled.waitFor({ timeout: 45_000 })
  assert.match(await scheduled.innerText(), /汇总今日进展/)
  assert.equal(await setSchedules([]), 200)
  await page.locator('.dshbot-thread .dshbot-msg.is-assistant').filter({ hasText: '晨报已完成' }).waitFor()
  assert.ok(requests.some(body => body.includes('汇总今日进展') && body.includes('这是 Dot 的定时任务')))
  await ask('追问晨报')
  assert.ok(requests.some(body => body.includes('追问晨报') && body.includes('晨报已完成')))
  const finalState = await page.evaluate(async () => (await fetch('/dshbot-api/state')).json())
  assert.equal(finalState.dots[0].sessionId, startup.dots[0].sessionId)
  // Cross the server's 12-turn window, then reopen with history requests
  // unavailable. The scheduled turn and its follow-up thread must survive
  // inside the activity the scheduled task created, without mixing in the
  // earlier conversation from another activity.
  for (let i = 0; i < 5; i++) await ask('本地记录验证 ' + i)
  await waitForIdle()
  const thread = page.locator('.dshbot-thread')
  await thread.locator('.dshbot-msg.is-assistant:not([data-streaming])').filter({ hasText: '最后一轮已完成' }).first().waitFor()
  await thread.locator('.dshbot-earlier').waitFor()
  await page.locator('.dshbot-glyph').click()
  await page.locator('.dshbot-page').waitFor({ state: 'hidden' })
  await page.route(historyRoutes, route => route.abort())
  await page.locator('.dshbot-glyph').click()
  await thread.locator('.dshbot-earlier').click({ timeout: 4000 })
  await thread.getByText('晨报已完成', { exact: true }).waitFor({ timeout: 3000 })
  assert.equal(await scheduled.count(), 1)
  assert.equal(await thread.getByText('顺便列一下周报目录', { exact: true }).count(), 0)
  assert.equal(await thread.getByText('本地记录验证 4', { exact: true }).count(), 1)
  assert.equal(await thread.getByText('最后一轮已完成', { exact: true }).count(), 1)

  // Seed the former 240-turn snapshot. Append more turns, restart the host
  // turn counter, then read back the whole single timeline without a server.
  await page.locator('.dshbot-glyph').click()
  await page.locator('.dshbot-page').waitFor({ state: 'hidden' })
  const longDot = {
    ...startup.dots[0], id: 'long-dot', sessionId: 'dshbot-11111111-1111-4111-8111-111111111111',
    activities: [{ id: 'activity-default', title: '历史对话', createdAt: Date.now(), updatedAt: Date.now() }],
    activeActivityId: 'activity-default',
  }
  const rows = Array.from({ length: 251 }, (_, i) => ({
    id: 251 - i, status: 'completed', messages: [{ role: 'user', text: '历史消息 ' + (251 - i) }],
  }))
  await page.evaluate(({ dot, rows }) => new Promise((resolve, reject) => {
    const request = indexedDB.open('dshbot-chat')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const tx = request.result.transaction('history', 'readwrite')
      tx.objectStore('history').put({ seq: 960, rows, more: false }, [dot.id, dot.sessionId])
      tx.oncomplete = () => { request.result.close(); resolve() }
      tx.onabort = () => reject(tx.error)
    }
  }), { dot: longDot, rows: rows.slice(11) })
  await page.route('**/dshbot-api/state', route => route.fulfill({ json: { ...startup, dots: [longDot] } }))
  const original = longDot.sessionId
  const simulated = async route => {
    const query = new URL(route.request().url()).searchParams
    const sessionId = query.get('sessionId')
    const first = sessionId === original
    const seq = first ? 1004 : 4
    const body = { sessionId, seq, running: false }
    if (query.get('seq') !== String(seq)) {
      if (first) {
        body.delta = query.get('through') === '240'
        body.rows = rows.slice(0, 12)
      } else {
        body.rows = [{ id: 1, messages: [{ role: 'user', text: '新执行环境的第一轮' }] }]
      }
    }
    await route.fulfill({ json: body })
  }
  await page.route(historyRoutes, simulated)
  const reopen = async () => {
    await page.reload()
    await settle()
    if (!await thread.count()) await page.locator('.dshbot-glyph').click({ timeout: 10000 })
  }
  await reopen()
  await thread.getByText('历史消息 251', { exact: true }).waitFor({ timeout: 8000 })
  longDot.sessionId = 'dshbot-22222222-2222-4222-8222-222222222222'
  await reopen()
  await thread.getByText('新执行环境的第一轮').waitFor({ timeout: 8000 })
  await page.unroute(historyRoutes, simulated)
  await reopen()
  await thread.getByText('新执行环境的第一轮').waitFor({ timeout: 8000 })
  for (let i = 0; i < 20; i++) {
    await thread.locator('.dshbot-earlier').click({ timeout: 3000 })
    await thread.getByText('历史消息 ' + (252 - (i + 2) * 12 + 1), { exact: true }).waitFor({ timeout: 3000 })
  }
  assert.equal(await thread.locator('.dshbot-msg').count(), 252)
  assert.equal(await thread.locator('.dshbot-earlier').count(), 0)
  assert.deepEqual(failures, [])
})

test('a takeover asked before the browser panel opens uses the ws-v2 stream panel', {
  skip: !enabled && 'DSH_UI!=1', timeout: 150_000,
}, async (t) => {
  const require = createRequire(resolve('../../cloud/dshbot-server/package.json'))
  const { chromium } = require('playwright-core')
  const cli = resolve(process.env.DSH_REPO ?? 'D:/deepseek-harness', 'apps/cli/lib/bin.js')
  const jpeg = await readFile(resolve('test/fixtures/ui-browser.jpg'))
  const fake = await startFakeBrowserV2({ jpeg })
  const home = await mkdtemp(join(tmpdir(), 'dshbot-ui-stream-'))
  const profile = join(home, 'profiles', 'web')
  const serviceData = join(home, 'service-data')
  await mkdir(join(profile, 'node_modules'), { recursive: true })
  await mkdir(serviceData, { recursive: true })
  await mkdir(shots, { recursive: true })
  await symlink(resolve('.'), join(profile, 'node_modules', 'dshbot'), 'junction')
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true,
    dependencies: { dshbot: `link:${resolve('.')}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dshbot'] } },
  }))
  await writeFile(join(serviceData, 'state.json'), JSON.stringify({
    version: 3,
    allowNewSession: true,
    dots: [{
      id: 'dot-stream-fixture', name: '浏览器助手', emoji: '🌐', greet: false, chat: false, browser: true,
      routine: { enabled: false, time: '09:00', prompt: '', lastFiredDay: '' },
      createdAt: Date.now(), transcript: [],
    }],
  }))

  const requests = []
  const model = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    let request = {}
    try { request = JSON.parse(body) } catch { /* Anthropic SSE */ }
    if (!req.url?.startsWith('/v1/')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n')
      return
    }
    const messages = Array.isArray(request.messages) ? request.messages : []
    const lastUserIndex = messages.findLastIndex(message => message.role === 'user')
    const userText = String(messages[lastUserIndex]?.content ?? '')
    let message
    if (userText.includes('浏览器求助测试')) {
      const assistantCalls = messages.slice(lastUserIndex + 1)
        .filter(item => item.role === 'assistant' && Array.isArray(item.tool_calls) && item.tool_calls.length > 0)
      message = assistantCalls.length === 0
        ? { role: 'assistant', content: null, tool_calls: [{
          id: 'call_takeover_ui', type: 'function',
          function: { name: 'browser_use', arguments: JSON.stringify({ action: 'requestTakeover', text: '请确认页面' }) },
        }] }
        : { role: 'assistant', content: '已确认，继续完成' }
    } else {
      message = { role: 'assistant', content: '其他请求' }
    }
    const finish = message.tool_calls ? 'tool_calls' : 'stop'
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-ui-stream', object: 'chat.completion', created: Date.now(), model: request.model,
      choices: [{ index: 0, message, finish_reason: finish }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }))
  })
  await new Promise(resolveListen => model.listen(0, '127.0.0.1', resolveListen))
  const modelBase = `http://127.0.0.1:${model.address().port}`

  const savedBrowserEnv = Object.fromEntries(
    ['DSHBOT_BROWSER_URL', 'DSHBOT_BROWSER_KEY', 'DSHBOT_BROWSER_ADMIN_KEY', 'DSHBOT_BROWSER_DOT_ID', 'DSHBOT_BROWSER_STREAM']
      .map(key => [key, process.env[key]]))
  process.env.DSHBOT_BROWSER_URL = fake.url
  process.env.DSHBOT_BROWSER_KEY = fake.adminKey
  process.env.DSHBOT_BROWSER_ADMIN_KEY = fake.adminKey
  process.env.DSHBOT_BROWSER_DOT_ID = fake.dotId
  process.env.DSHBOT_BROWSER_STREAM = '1'
  let host
  let child
  let browser
  const waitFor = async (predicate, label, timeout = 12_000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (await predicate()) return true
      await new Promise(resolveWait => setTimeout(resolveWait, 100))
    }
    assert.fail('等待超时：' + label)
  }
  t.after(async () => {
    await browser?.close().catch(() => {})
    child?.kill()
    if (host) await host.close().catch(() => {})
    await new Promise(resolveClose => { model.close(resolveClose); model.closeAllConnections?.() })
    await fake.close().catch(() => {})
    await rm(home, { recursive: true, force: true }).catch(() => {})
    for (const [key, value] of Object.entries(savedBrowserEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  host = await startStandalone({
    dataDir: serviceData, token: SERVICE_TOKEN, port: 0, browserStream: true,
    logger: { info() {}, log() {}, warn() {}, error() {} },
    llmOptions: { baseUrl: modelBase + '/v1', apiKey: 'local-test', model: 'ui-stream-test' },
  })
  await waitFor(async () => {
    const response = await fetch(host.origin + '/dshbot-api/state', { headers: { authorization: `Bearer ${SERVICE_TOKEN}` } })
    if (response.status !== 200) return false
    const state = await response.json()
    return state.ready === true && state.dots?.[0]?.attached === true && state.dots?.[0]?.browserTransport === 'ws-v2'
  }, '独立服务就绪且 browserTransport=ws-v2', 15_000)

  const childEnv = {
    ...process.env,
    DSHBOT_CLOUD_URL: host.origin,
    DSHBOT_CLOUD_TOKEN: SERVICE_TOKEN,
    DSH_HOME: home,
    DEEPSEEK_API_KEY: 'local-test',
    DEEPSEEK_BASE_URL: modelBase + '/anthropic',
  }
  delete childEnv.DSHBOT_SERVER_MODE
  child = spawn(process.execPath, [cli, 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: home, windowsHide: true, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const url = await new Promise((resolveUrl, reject) => {
    const timer = setTimeout(() => reject(new Error('DSH Web 没有启动')), 60_000)
    let log = ''
    const capture = (chunk) => {
      log += chunk
      const match = log.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)\s/)
      if (match) { clearTimeout(timer); resolveUrl(new URL(match[1])) }
    }
    child.stdout.on('data', capture)
    child.stderr.on('data', capture)
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`DSH Web 退出 ${code} ${log.slice(-400)}`)) })
  })
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 1380, height: 900 } })
  const failures = []
  const browserPosts = []
  page.on('pageerror', (error) => failures.push(error.message.slice(0, 240)))
  page.on('request', (request) => {
    try {
      const parsed = new URL(request.url())
      if (request.method() === 'POST' && parsed.pathname === '/dshbot-api/browser') browserPosts.push(parsed.pathname)
    } catch { /* ignore */ }
  })
  await page.goto(url.href)
  await page.waitForTimeout(2200)
  const settle = async () => {
    for (let round = 0; round < 24; round += 1) {
      const dialogs = page.locator('[role="dialog"]:visible')
      if ((await dialogs.count()) === 0) {
        await page.waitForTimeout(300)
        if ((await page.locator('[role="dialog"]:visible').count()) === 0) return
        continue
      }
      const buttons = dialogs.first().locator('button')
      const labels = await buttons.allInnerTexts().catch(() => [])
      const target = labels.includes('继续') ? buttons.filter({ hasText: '继续' }) : buttons.first()
      await target.first().click({ timeout: 4000 }).catch(() => {})
      await page.waitForTimeout(400)
    }
  }
  await page.getByRole('button', { name: '继续', exact: true }).first().click({ timeout: 15_000 }).catch(() => {})
  await page.waitForTimeout(700)
  await settle()
  await settle()
  await page.locator('.dshbot-glyph').click({ timeout: 10_000 })
  await page.locator('.dshbot-chat-head').waitFor({ timeout: 15_000 })
  const input = page.locator('.dshbot-input').first()
  await input.waitFor({ timeout: 12_000 })
  await input.fill('浏览器求助测试')
  await input.press('Enter')

  const card = page.locator('.dshbot-takeover-card')
  await card.waitFor({ timeout: 20_000 }).catch(async () => assert.fail((await page.locator('body').innerText()).slice(-1200)))
  const cardText = await card.innerText()
  assert.match(cardText, /Dot 需要你操作浏览器/)
  assert.match(cardText, /请确认页面/)
  assert.match(cardText, /查看浏览器/)
  await settle()
  await card.locator('button').click()

  await page.locator('.dshbot-browser-side').waitFor({ timeout: 10_000 })
  await page.locator('.dshbot-browser-canvas').waitFor({ timeout: 10_000 })
  await page.locator('.dshbot-browser-overlay').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
  assert.equal(await page.locator('.dshbot-browser-overlay').count(), 0, '首帧没有绘制到 canvas')
  const asideBox = await page.locator('.dshbot-browser-side').boundingBox()
  const chatBox = await page.locator('.dshbot-chat').boundingBox()
  assert.ok(asideBox.width > 500, '宽屏浏览器分栏太窄 ' + asideBox.width)
  assert.ok(chatBox.width >= 360, '聊天区被压缩到 360px 以下 ' + chatBox.width)
  const enlargeButton = page.locator('.dshbot-browser-head-actions button', { hasText: '放大' })
  await enlargeButton.click()
  await waitFor(async () => (await page.locator('.dshbot-browser-side').boundingBox()).width > asideBox.width + 50, '放大后分栏变宽', 5000)
  const enlargedWidth = (await page.locator('.dshbot-browser-side').boundingBox()).width
  await page.locator('.dshbot-browser-head-actions button', { hasText: '还原' }).click()
  await waitFor(async () => Math.abs((await page.locator('.dshbot-browser-side').boundingBox()).width - asideBox.width) < 8, '还原分栏宽度', 5000)
  const resizer = page.locator('.dshbot-browser-resizer')
  const resizerBox = await resizer.boundingBox()
  await page.mouse.move(resizerBox.x + resizerBox.width / 2, resizerBox.y + 160)
  await page.mouse.down()
  await page.mouse.move(resizerBox.x + resizerBox.width / 2 - 100, resizerBox.y + 160, { steps: 5 })
  await page.mouse.up()
  await waitFor(async () => (await page.locator('.dshbot-browser-side').boundingBox()).width > asideBox.width + 40, '拖动后分栏变宽', 5000)
  assert.ok((await page.locator('.dshbot-chat').boundingBox()).width >= 360, '拖动后聊天区小于 360px')
  await page.setViewportSize({ width: 900, height: 900 })
  await page.waitForTimeout(400)
  const narrowAside = await page.locator('.dshbot-browser-side').boundingBox()
  assert.ok(narrowAside.width > 700, '窄屏浏览器面板未占满 ' + narrowAside.width)
  assert.equal(await page.locator('.dshbot-chat').isVisible(), false, '窄屏聊天区应隐藏但保持挂载')
  assert.equal(await page.locator('.dshbot-chat').count(), 1)
  await page.setViewportSize({ width: 1380, height: 900 })
  await page.waitForTimeout(400)
  assert.ok(await page.locator('.dshbot-browser-canvas').isVisible())
  await page.waitForFunction(() => document.querySelector('.dshbot-browser-pill')?.getAttribute('data-mode') === 'waiting')
  await page.screenshot({ path: join(shots, 'dshbot-browser-waiting.png') })

  const takeButton = page.locator('.dshbot-browser-control-actions .dshbot-primary')
  assert.match(await takeButton.innerText(), /接管并处理/)
  await takeButton.click()
  await waitFor(() => fake.transitions.some(item => item.mode === 'human'), 'fake 进入人工控制', 10_000)
  await page.waitForFunction(() => document.querySelector('.dshbot-browser-pill')?.getAttribute('data-mode') === 'human')
  await page.locator('.dshbot-browser-overlay').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
  await page.waitForFunction(() => [...document.querySelectorAll('.dshbot-browser-control-actions button')]
    .some(button => button.textContent.includes('交还并继续任务')))
  assert.match(await takeButton.innerText(), /交还并继续任务/)

  const canvas = page.locator('.dshbot-browser-canvas')
  const clickCountBefore = fake.inputs.filter(item => item.type === 'click').length
  await canvas.click({ position: { x: 5, y: 5 } })
  await page.waitForTimeout(350)
  assert.equal(fake.inputs.filter(item => item.type === 'click').length, clickCountBefore, '画布黑边不应映射为页面点击')
  await canvas.click()
  await waitFor(() => fake.inputs.some(item => item.type === 'click'), '点击到达远端', 8000)
  const click = fake.inputs.find(item => item.type === 'click')
  assert.ok(click.x >= 0 && click.x <= 1280 && click.y >= 0 && click.y <= 800, '点击坐标超出 1280x800: ' + JSON.stringify(click))

  // Chat text entry is local and must not become remote browser input.
  await page.locator('.dshbot-input').first().click()
  await page.keyboard.type('x')
  await page.waitForTimeout(350)
  assert.ok(!fake.inputs.some(item => item.type === 'text' && String(item.text ?? '').includes('x')), '聊天输入被错误发到远端浏览器')
  await page.locator('.dshbot-input').first().fill('')

  await page.evaluate(() => {
    const element = document.querySelector('.dshbot-browser-keys')
    element.focus()
    element.value = '你好'
    element.dispatchEvent(new InputEvent('input', { bubbles: true, data: '你好', inputType: 'insertText' }))
  })
  await waitFor(() => fake.inputs.some(item => item.type === 'text' && item.text === '你好'), '中文输入经 text 到达远端', 8000)

  await page.getByRole('button', { name: '关闭云浏览器' }).click()
  const dialog = page.locator('.dshbot-browser-dialog')
  await dialog.waitFor({ timeout: 5000 })
  const dialogText = await dialog.innerText()
  assert.match(dialogText, /交还并关闭/)
  assert.match(dialogText, /暂停并关闭/)
  await dialog.getByRole('button', { name: '取消' }).click()
  await dialog.waitFor({ state: 'hidden', timeout: 5000 })
  assert.ok(await page.locator('.dshbot-browser-canvas').isVisible(), '取消后浏览器面板不应关闭')

  await page.locator('.dshbot-browser-control-actions .dshbot-primary').click()
  await waitFor(() => fake.transitions.some(item => item.mode === 'agent'), 'fake 交还后回到 agent', 10_000)
  await page.locator('.dshbot-thread').getByText('已确认，继续完成', { exact: true }).first().waitFor({ timeout: 20_000 })
  await page.waitForFunction(() => document.querySelector('.dshbot-browser-pill')?.getAttribute('data-mode') === 'agent')
  assert.equal(await page.locator('.dshbot-browser-side').count(), 1)
  assert.deepEqual(browserPosts, [], '实时面板不应调用旧 POST /browser')
  assert.ok(requests.some(body => body.includes('browser_use') && body.includes('requestTakeover')))
  assert.deepEqual(failures, [])
})
