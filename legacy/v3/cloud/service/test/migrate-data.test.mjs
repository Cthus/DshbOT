import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { migrateData } from '../../deploy/migrate-data.mjs'
import { startStandalone } from '../standalone.js'

const quiet = { info() {}, log() {}, warn() {}, error() {} }
const TOKEN = 'migration-test-token'
const OLD_SESSION = 'dshbot-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

async function startModel() {
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push(body)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-migration',
      object: 'chat.completion',
      created: Date.now(),
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: '迁移后已收到。' }, finish_reason: 'stop' }],
      usage: {},
    }))
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise(resolveClose => { server.close(resolveClose); server.closeAllConnections?.() }),
  }
}

function bootOptions(dataDir, model) {
  return {
    dataDir, token: TOKEN, port: 0, logger: quiet, routineTickMs: 25,
    llmOptions: { baseUrl: model?.url ?? 'http://127.0.0.1:9/v1', apiKey: 'local-test', model: 'local-test' },
  }
}

async function api(host, path, body) {
  const response = await fetch(host.origin + '/dshbot-api' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let data = text
  try { data = text === '' ? null : JSON.parse(text) } catch { /* keep text */ }
  return { status: response.status, data }
}

async function waitTask(host, marker, dotId) {
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    const tasks = await api(host, '/tasks?dotId=' + encodeURIComponent(dotId))
    const task = (tasks.data.tasks ?? []).find(item => item.title.includes(marker))
    if (task && task.status !== 'running') return task
    await sleep(30)
  }
  assert.fail('任务没有结束：' + marker)
}

function legacyState({ memory = '不吃辣', oldPreview = '旧预览', oldCacheText = '旧缓存' } = {}) {
  return {
    version: 3,
    dots: [{
      id: 'dot-old',
      name: '旧助手',
      emoji: '🔥',
      greet: false,
      chat: false,
      memory: {
        entries: [{ id: 'mem-1', kind: 'preference', text: memory, tags: ['饮食'], pinned: true, source: 'manual', createdAt: 1, updatedAt: 1 }],
      },
      mailbox: {
        enabled: true,
        mode: 'local',
        localpart: 'assistant',
        name: '旧助手',
        autoReply: true,
        address: 'assistant@dshbot.local',
        lastUid: 7,
        uidValidity: 42,
        unread: 1,
        recent: [{
          id: 'mail-1', direction: 'out', from: 'assistant@dshbot.local', to: 'me@example.com',
          subject: '旧汇总', text: '旧邮件正文', messageId: '', at: 10,
        }],
        lastInbound: null,
        imap: { host: '', port: 993, secure: true, user: '', password: '' },
        smtp: { host: '', port: 465, secure: true, user: '', password: '' },
      },
      schedules: [{
        id: 'sch-1', title: '日报', prompt: '汇总今日工作', time: '09:00', weekdays: [], enabled: false,
        lastFiredDay: '2026-01-02', source: '',
      }],
      browser: true,
      conversation: { dotId: 'dot-old', sessionId: OLD_SESSION },
      cache: {
        sessionId: OLD_SESSION,
        seq: 3,
        at: 20,
        rows: [{ id: '1', status: 'completed', steps: 0, reply: '', title: '', at: 20, messages: [{ role: 'assistant', text: oldCacheText }] }],
      },
      transcript: [{ role: 'assistant', text: oldPreview, at: 30 }],
      tasks: [{
        id: '1', title: '旧任务', prompt: '旧任务内容', status: 'completed', source: 'user', at: 1, endedAt: 2,
        reply: '', error: '', steps: 0, tool: '', toolSteps: [], plan: [],
      }],
      createdAt: 1,
    }],
    archivedDots: [],
    detachedConversations: [],
  }
}

test('DSH-hosted data migrates to a fresh target, archives legacy records, repeats safely and boots without /open', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dshbot-migrate-dsh-'))
  const source = join(root, 'old-storage')
  const target = join(root, 'new-data')
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(root, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel()
  await mkdir(source, { recursive: true })
  const sourceStateText = JSON.stringify(legacyState(), null, 2)
  await writeFile(join(source, 'state.json'), sourceStateText)
  await mkdir(join(source, 'browsers', 'profile-a'), { recursive: true })
  await writeFile(join(source, 'browsers', 'profile-a', 'Preferences'), '{"profile":true}')
  await writeFile(join(source, 'session-hub.json'), JSON.stringify({ version: 1, channels: [{ id: 'c-1' }] }))
  await writeFile(join(source, 'schedule-import.json'), JSON.stringify({
    version: 1,
    tasks: [{ id: 'plain-1', title: '导入任务', prompt: '导入内容', time: '08:00', weekdays: [], enabled: false }],
  }))

  const fixedNow = 1_700_000_000_000
  const first = await migrateData({ source, target, clock: () => fixedNow })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.exitCode, 0)
  assert.equal(first.action, 'migrated')
  assert.equal(first.report.precheck.sourceStandalone, false)
  assert.equal(first.report.precheck.sourceSessionValid, false)
  assert.ok(first.report.precheck.sourceHasMailboxPassword === false)
  assert.equal(first.report.migration.contextBreak, true)
  assert.equal(first.report.migration.sourceDigest, sha256(sourceStateText))
  assert.equal(first.report.precheck.sourceDigest, sha256(sourceStateText))

  const disk = JSON.parse(await readFile(join(target, 'state.json'), 'utf8'))
  assert.equal(disk.version, 3)
  assert.equal(disk.dots.length, 1)
  assert.equal(disk.dots[0].id, 'dot-old')
  assert.equal(disk.dots[0].name, '旧助手')
  assert.equal(disk.dots[0].conversation, null)
  assert.equal(disk.dots[0].transcript.length, 0)
  assert.equal(disk.dots[0].tasks.length, 0)
  assert.equal(disk.dots[0].cache, null)
  assert.equal(disk.allowNewSession, true)
  assert.equal(disk.migration.sourceDigest, sha256(sourceStateText))
  assert.equal(disk.memory?.entries?.[0]?.text, undefined)
  assert.equal(disk.dots[0].memory.entries[0].text, '不吃辣')
  assert.equal(disk.dots[0].mailbox.lastUid, 7)
  assert.equal(disk.dots[0].mailbox.recent.length, 1)
  assert.equal(disk.dots[0].schedules[0].id, 'sch-1')
  assert.equal(disk.dots[0].schedules[0].lastFiredDay, '2026-01-02')
  assert.equal(disk.dots[0].browser, true)
  assert.equal(disk.detachedConversations.length, 1)
  const detached = disk.detachedConversations[0]
  assert.equal(detached.sessionId, OLD_SESSION)
  assert.equal(detached.legacyPreview, true)
  assert.equal(detached.transcript[0].text, '旧预览')
  assert.equal(detached.cache.rows[0].messages[0].text, '旧缓存')
  assert.equal(detached.tasks[0].title, '旧任务')
  assert.ok(detached.note.includes('不是完整的模型历史'))
  assert.equal(await readFile(join(source, 'state.json'), 'utf8'), sourceStateText, 'source must not be modified')
  assert.equal(JSON.parse(await readFile(join(target, 'session-hub.json'), 'utf8')).channels[0].id, 'c-1')
  assert.equal(await readFile(join(target, 'browsers', 'profile-a', 'Preferences'), 'utf8'), '{"profile":true}')
  assert.ok(await readFile(join(target, 'schedule-import.json'), 'utf8'))

  const targetText = await readFile(join(target, 'state.json'), 'utf8')
  const second = await migrateData({ source, target, clock: () => fixedNow })
  assert.equal(second.ok, true)
  assert.equal(second.action, 'already-staged')
  assert.equal(await readFile(join(target, 'state.json'), 'utf8'), targetText, 'repeat migration must not rewrite the staged state')

  host = await startStandalone(bootOptions(target, model))
  const state = await api(host, '/state')
  assert.equal(state.data.ready, true, JSON.stringify(state.data))
  const dot = state.data.dots[0]
  assert.equal(dot.id, 'dot-old')
  assert.equal(dot.name, '旧助手')
  assert.match(dot.sessionId, /^dshbot-/)
  assert.notEqual(dot.sessionId, OLD_SESSION)
  assert.equal(dot.greet, false)
  assert.equal(dot.attached, true)
  const memory = await api(host, '/memory?dotId=dot-old')
  assert.ok(memory.data.memory.entries.some(entry => entry.text === '不吃辣'))
  const conversation = await api(host, '/conversation?dotId=dot-old')
  assert.ok(conversation.status === 404 || !conversation.data.messages.some(message => String(message.text).includes('旧预览')), 'legacy preview must not look like live model history')
  assert.ok(dot.schedules.some(task => task.id === 'sch-1'))
  assert.ok(dot.schedules.some(task => task.id === 'plain-1'), 'copied plain schedule-import should be imported once')
  await host.close()
  host = undefined

  const migratedDisk = JSON.parse(await readFile(join(target, 'state.json'), 'utf8'))
  assert.equal(migratedDisk.dots[0].conversation.sessionId, dot.sessionId)
  assert.equal(migratedDisk.allowNewSession, undefined)
  assert.equal(migratedDisk.migration.sourceDigest, sha256(sourceStateText))
  assert.equal(migratedDisk.detachedConversations[0].transcript[0].text, '旧预览')
  assert.equal(migratedDisk.dots[0].mailbox.lastUid, 7)
  const migratedText = await readFile(join(target, 'state.json'), 'utf8')
  const third = await migrateData({ source, target, clock: () => fixedNow })
  assert.equal(third.ok, true)
  assert.equal(third.action, 'already-migrated')
  assert.equal(await readFile(join(target, 'state.json'), 'utf8'), migratedText, 'repeat migration after boot must be a no-op')
})

test('both histories are never merged automatically; diff summary is content-free and an explicit preference is required', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dshbot-migrate-both-'))
  const source = join(root, 'source')
  const target = join(root, 'target')
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(root, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel()
  await mkdir(source, { recursive: true })
  const sourceState = legacyState({ memory: '源记忆内容', oldPreview: '源预览内容' })
  await writeFile(join(source, 'state.json'), JSON.stringify(sourceState, null, 2))

  // Build a real standalone target with its own bound session and memory.
  host = await startStandalone(bootOptions(target, model))
  const targetDot = (await api(host, '/state')).data.dots[0].id
  const saved = await api(host, '/memory/save', { dotId: targetDot, kind: 'fact', text: '目标记忆内容' })
  assert.equal(saved.status, 200, JSON.stringify(saved.data))
  await host.close()
  host = undefined
  const targetBefore = await readFile(join(target, 'state.json'), 'utf8')

  const blocked = await migrateData({ source, target })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.exitCode, 1)
  assert.equal(blocked.action, 'diff-required')
  assert.equal(await readFile(join(target, 'state.json'), 'utf8'), targetBefore, 'must not modify target without a choice')
  assert.ok(Array.isArray(blocked.report.diff.differences) && blocked.report.diff.differences.length > 0)
  const serialized = JSON.stringify(blocked.report)
  for (const secret of ['源记忆内容', '目标记忆内容', '源预览内容', '旧邮件正文']) {
    assert.ok(!serialized.includes(secret), 'diff report must be content-free: ' + secret)
  }
  assert.equal(blocked.report.targetSummary.memoryEntries, 1)
  assert.equal(blocked.report.targetSummary.session.runtimeSessionValid, true)
  assert.equal(blocked.report.sourceSummary.session.runtimeSessionValid, false)

  const kept = await migrateData({ source, target, prefer: 'target' })
  assert.equal(kept.ok, true)
  assert.equal(kept.action, 'kept-target')
  assert.equal(await readFile(join(target, 'state.json'), 'utf8'), targetBefore)

  const overwritten = await migrateData({ source, target, prefer: 'source' })
  assert.equal(overwritten.ok, true, JSON.stringify(overwritten))
  assert.equal(overwritten.action, 'migrated')
  assert.ok(overwritten.report.backup, 'target must be backed up before overwrite')
  const backup = overwritten.report.backup
  assert.equal(await readFile(join(backup, 'state.json'), 'utf8'), targetBefore)
  assert.ok((await readdir(join(backup, 'sessions'))).length >= 1)
  const disk = JSON.parse(await readFile(join(target, 'state.json'), 'utf8'))
  assert.equal(disk.allowNewSession, true)
  assert.equal(disk.migration.contextBreak, true)
  assert.ok(disk.dots[0].memory.entries.some(entry => entry.text === '源记忆内容'))
  // The overwritten target's old records are still in the backup and its old
  // session remains on disk; the live Dot never inherits them as its transcript.
  assert.ok(disk.detachedConversations.some(record => record.legacyPreview === true))
})

test('prechecks fail clearly and leave data untouched; same directory and --check write nothing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dshbot-migrate-precheck-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const target = join(root, 'target')
  const missing = await migrateData({ source: join(root, 'nope'), target })
  assert.equal(missing.ok, false)
  assert.equal(missing.exitCode, 2)
  assert.equal(missing.action, 'precheck-failed')
  assert.match(missing.error, /state\.json/)

  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'state.json'), '{"version":3,"dots":[{"id":"x"')
  const corrupt = await migrateData({ source, target })
  assert.equal(corrupt.ok, false)
  assert.equal(corrupt.exitCode, 2)
  assert.match(corrupt.error, /不是合法 JSON/)
  assert.equal(await stat(target).catch(() => null), null)

  await writeFile(join(source, 'state.json'), JSON.stringify(legacyState(), null, 2))
  const nonEmpty = join(root, 'non-empty')
  await mkdir(nonEmpty, { recursive: true })
  await writeFile(join(nonEmpty, 'stray.txt'), 'x')
  const blockedTarget = await migrateData({ source, target: nonEmpty })
  assert.equal(blockedTarget.ok, false)
  assert.equal(blockedTarget.exitCode, 2)
  assert.match(blockedTarget.error, /已存在内容但没有 state\.json/)

  const check = await migrateData({ source, target, check: true })
  assert.equal(check.ok, true)
  assert.equal(check.action, 'check')
  assert.equal(check.report.planned.mode, 'new-session-required')
  assert.equal(await stat(target).catch(() => null), null, '--check must not create target data')

  const same = await migrateData({ source, target: source })
  assert.equal(same.ok, true)
  assert.equal(same.action, 'same-directory')
})

test('a standalone source directory is copied with its binding and full history, idempotently', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dshbot-migrate-standalone-'))
  const source = join(root, 'source')
  const target = join(root, 'target')
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(root, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel()
  host = await startStandalone(bootOptions(source, model))
  const sourceDot = (await api(host, '/state')).data.dots[0]
  const sent = await api(host, '/message', { dotId: sourceDot.id, text: '【工具】请记录待办' })
  assert.equal(sent.status, 200)
  const task = await waitTask(host, '【工具】', sourceDot.id)
  assert.equal(task.status, 'completed')
  const sessionId = (await api(host, '/state')).data.dots[0].sessionId
  const before = model.requests.length
  await host.close()
  host = undefined
  const sourceText = await readFile(join(source, 'state.json'), 'utf8')

  const moved = await migrateData({ source, target })
  assert.equal(moved.ok, true, JSON.stringify(moved))
  assert.equal(moved.action, 'migrated')
  assert.equal(moved.report.precheck.sourceStandalone, true)
  assert.equal(moved.report.migration.contextBreak, false)
  assert.equal(moved.report.migration.mode, 'copied-session')
  assert.ok(moved.report.stats.sessionsCopied >= 1)
  assert.equal(moved.report.stats.contextBreak, false)
  assert.equal(await readFile(join(source, 'state.json'), 'utf8'), sourceText, 'source stays intact')
  const disk = JSON.parse(await readFile(join(target, 'state.json'), 'utf8'))
  assert.equal(disk.allowNewSession, undefined)
  assert.equal(disk.dots[0].conversation.sessionId, sessionId)
  assert.equal(disk.migration.sourceDigest, sha256(sourceText))
  assert.equal(disk.detachedConversations.length, 0)
  assert.ok((await readdir(join(target, 'sessions'))).length >= 1)

  const targetText = await readFile(join(target, 'state.json'), 'utf8')
  const again = await migrateData({ source, target })
  assert.equal(again.ok, true)
  assert.equal(again.action, 'already-migrated')
  assert.equal(await readFile(join(target, 'state.json'), 'utf8'), targetText)

  host = await startStandalone(bootOptions(target, model))
  const state = await api(host, '/state')
  assert.equal(state.data.ready, true, JSON.stringify(state.data))
  assert.equal(state.data.dots[0].sessionId, sessionId)
  assert.equal(state.data.dots[0].attached, true)
  const conversation = await api(host, '/conversation?dotId=' + encodeURIComponent(sourceDot.id))
  assert.ok(conversation.data.messages.some(message => String(message.text).includes('【工具】')))
  const tasks = await api(host, '/tasks?dotId=' + encodeURIComponent(sourceDot.id))
  assert.ok((tasks.data.tasks ?? []).some(item => item.title.includes('【工具】') && item.status === 'completed'))
  assert.equal(model.requests.length, before, 'boot must not replay the old turn')
})
