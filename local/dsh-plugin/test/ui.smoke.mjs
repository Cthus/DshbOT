import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import test from 'node:test'

const enabled = process.env.DSH_UI === '1'
const shots = resolve(process.env.DSHBOT_SHOTS ?? '../../.tmp')

/**
 * 真界面烟雾测试：起一个一次性的 DSH Web，装本地插件，用 Chrome 打开 DshbOT 页。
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

  const storage = join(home, 'storages', 'dshbot')
  await mkdir(storage, { recursive: true })
  const stamp = Date.now()
  await writeFile(join(storage, 'state.json'), JSON.stringify({
    version: 1,
    dots: [
      {
        id: 'dot-fixture',
        name: '调研助手',
        emoji: '🔎',
        brief: '先给结论再给来源。', style: { voice: 'warm', length: 'short' },
        routine: { enabled: false, time: '09:00', prompt: '整理今天的行业新闻', lastFiredDay: '' },
        createdAt: stamp,
        transcript: [],
      },
      { id: 'dot-idle', name: '生活助理', emoji: '🌤', transcript: [] },
    ],
  }))

  // Use a local Messages endpoint so sending exercises DSH without an account.
  const requests = []
  const model = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    const usage = { input_tokens: 10, output_tokens: 5 }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    emit('message_start', { message: { id: 'msg_test', role: 'assistant', type: 'message', model: JSON.parse(body).model, content: [], usage } })
    emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    const text = body.includes('继续第二轮') ? '第二轮已收到' : body.includes('周报目录') ? '已收到周报请求\n\n' + '长回复滚动测试。\n\n'.repeat(60) : '其他请求'
    emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
    emit('content_block_stop', { index: 0 })
    emit('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage })
    emit('message_stop', {})
    res.end()
  })
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve))
  t.after(() => model.close())
  const child = spawn(process.execPath, [cli, 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: home,
    windowsHide: true,
    env: { ...process.env, DSHBOT_SERVER_MODE: '1', DSH_HOME: home, DEEPSEEK_API_KEY: 'local-test', DEEPSEEK_BASE_URL: `http://127.0.0.1:${model.address().port}/anthropic` },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let browser
  t.after(async () => {
    await browser?.close().catch(() => {})
    child.kill()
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
  // Reloading must rebuild the Dot chat from the plugin's own cache and live
  // poll; the page no longer depends on the client's selected DSH Session.
  await page.reload()
  await page.waitForTimeout(2200)
  await settle()
  if ((await page.locator('.dshbot-chat-head').count()) === 0) {
    await page.locator('.dshbot-glyph').click({ timeout: 8000 })
  }
  await page.locator('.dshbot-chat-head').waitFor({ timeout: 15000 })
  await page.locator('.dshbot-thread').getByText('第二轮已收到', { exact: true }).first()
    .waitFor({ timeout: 15000 })
  await page.waitForTimeout(900)
  await verifyLatest()
  assert.ok(requests.some(body => body.includes('继续第二轮') && body.includes('已收到周报请求')), '缺少上轮历史')
  assert.ok(requests.every(body => !body.includes('先给结论再给来源')), '不应应用旧角色')
  assert.ok(requests.some(body => body.includes('继续第二轮') && body.includes('闲聊时一句能说清就停')), '缺少 Dot 对话规则')
  assert.ok(requests.some(body => body.includes('周报目录') && body.includes(greeting)), '对话缺少主动问候上下文')
  assert.ok(requests.some(body => body.includes('继续第二轮') && body.includes('接着上文补充')), '输入没有触发追问策略')
  assert.equal(await page.locator('.dshbot-tools button').count(), 3)
  await page.locator('.dshbot-settings').click()
  const config = page.locator('.dshbot-config')
  await config.getByText('运行状态').waitFor()
  assert.equal(await config.locator('input[aria-label="名字"]').inputValue(), '调研助手')
  await config.getByRole('switch', { name: '每日定时任务' }).click()
  await config.locator('input[type=time]').waitFor()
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
  assert.equal(await config.locator('textarea').count(), 0)
  assert.equal(await config.locator('select').count(), 1)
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
    /上线问候[\s\S]*空闲闲聊[\s\S]*每日定时任务[\s\S]*独立邮箱[\s\S]*运行状态/)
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

  assert.doesNotMatch(await page.locator('.dshbot-dialog').innerText(), /删除|新建 dot/)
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
  await panel.getByText('服务器常驻').waitFor({ timeout: 5000 })
  assert.equal(await panel.locator('.dshbot-dialog,input,textarea').count(), 0)
  const updated = await page.evaluate(async () => (await fetch('/dshbot-api/state')).json())
  assert.equal(updated.dots[0].greet, true)
  assert.equal(updated.dots[0].chat, true)
  for (const key of ['brief', 'style', 'notes', 'notesRevision']) assert.ok(!(key in updated.dots[0]))
  assert.deepEqual(updated.dots[0].routine, startup.dots[0].routine)
  await page.screenshot({ path: join(shots, 'dshbot-management.png') })
  assert.match(await page.locator('.dshbot-chat-head').innerText(), /云端助手/)
  const health = await (await fetch(new URL('/dshbot-health', url))).json()
  assert.equal(typeof health.version, 'string')
  assert.equal((await fetch(new URL('/dshbot-api/state', url))).status, 401)
  assert.deepEqual(failures, [])
})
