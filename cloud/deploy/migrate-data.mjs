#!/usr/bin/env node
/**
 * Offline data migration for cloud-only Dot.
 *
 *   node migrate-data.mjs --source <old DSH storage> --target <DSHBOT_DATA_DIR> [--check] [--prefer source|target]
 *
 * Sources:
 *   - An old DSH-hosted storage directory (`$DSH_HOME/storages/dshbot`) with
 *     `state.json` (and possibly schedule-import.json / session-hub.json /
 *     browsers/). DSH's own Session storage is NOT converted: the old binding,
 *     preview/cache, tasks and history are archived in `detachedConversations`
 *     and the Dot gets an explicit new standalone session (`allowNewSession`),
 *     with the context break reported. Profile settings, memory, mailbox with
 *     UID dedupe cursor, schedules and last-fired markers are copied.
 *   - Another standalone data directory (it has `sessions/<sessionId>.json` for
 *     its bound session): state and sessions are copied as-is so the same
 *     binding resumes with the full history.
 *
 * Safety:
 *   - Never overwrites an existing target profile with history unless the
 *     authoritative source is chosen explicitly (`--prefer source`); with both
 *     histories and no choice it prints a content-free difference summary and
 *     exits non-zero. `--prefer target` keeps the target untouched.
 *   - Repeating the migration with the same source is a no-op: a digest marker
 *     in the target state identifies already-staged / already-migrated data.
 *   - Existing target `state.json` + `sessions/` are backed up before any
 *     overwrite. The source is only read.
 *   - Diagnostics contain counts and flags only: never mailbox passwords,
 *     memory text, message bodies, tokens or cookies.
 *
 * Stop the old writer (old DSH scheduler/mail process and any old service)
 * before running this and before starting the new service. Run as the service
 * user so the resulting data directory has the right ownership.
 */
import { createHash, randomUUID } from 'node:crypto'
import { access, constants, cp, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sessionIdOf } from '../service/dot-session.js'

const STATE_VERSION = 3
const MIGRATION_VERSION = 1

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const digestOf = (text) => createHash('sha256').update(text).digest('hex')
const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
const countOf = (value) => Array.isArray(value) ? value.length : 0

async function readTextFile(file) {
  try {
    return { exists: true, text: await readFile(file, 'utf8') }
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false }
    return { exists: true, error: `无法读取 ${file}：${String(error?.message ?? error)}` }
  }
}

async function readJsonState(file) {
  const read = await readTextFile(file)
  if (!read.exists) return { exists: false }
  if (read.error) return { exists: true, error: read.error }
  let raw
  try {
    raw = JSON.parse(read.text)
  } catch (error) {
    return { exists: true, error: `${file} 不是合法 JSON：${String(error?.message ?? error)}` }
  }
  if (!isObject(raw)) return { exists: true, error: `${file} 必须是 JSON 对象` }
  return { exists: true, text: read.text, raw }
}

function savedDots(raw) {
  return Array.isArray(raw?.dots) ? raw.dots.filter(dot => isObject(dot)) : []
}

function bindingOf(raw, dot) {
  if (!dot) return null
  if (raw.version >= 3 || Object.hasOwn(dot, 'conversation')) return sessionIdOf(dot)
  return sessionIdOf({ id: dot.id, conversation: { dotId: dot.id, sessionId: dot.sessionId } })
}

function selectDot(raw) {
  const saved = savedDots(raw)
  const selected = saved.find(dot => bindingOf(raw, dot)) ?? saved[0] ?? null
  return { selected, archived: saved.filter(dot => dot !== selected) }
}

async function readRuntimeSession(directory, sessionId) {
  if (!sessionId) return { exists: false, valid: false }
  const file = join(directory, 'sessions', `${encodeURIComponent(sessionId)}.json`)
  const read = await readTextFile(file)
  if (!read.exists) return { exists: false, valid: false }
  if (read.error) return { exists: true, valid: false, error: read.error }
  try {
    const parsed = JSON.parse(read.text)
    if (!isObject(parsed) || parsed.id !== sessionId) return { exists: true, valid: false, error: '会话文件 id 与绑定不符' }
    return {
      exists: true,
      valid: true,
      events: countOf(parsed.events),
      modelMessages: countOf(parsed.modelMessages),
      seq: Number.isInteger(parsed.seq) ? parsed.seq : null,
      updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null,
    }
  } catch (error) {
    return { exists: true, valid: false, error: `会话文件损坏：${String(error?.message ?? error)}` }
  }
}

async function inspectDirectory(directory) {
  const stateFile = join(directory, 'state.json')
  const state = await readJsonState(stateFile)
  if (!state.exists) return { stateFile, exists: false, state }
  if (state.error) return { stateFile, exists: true, error: state.error, state }
  const { selected, archived } = selectDot(state.raw)
  if (!selected) return { stateFile, exists: true, error: `${stateFile} 中没有可用的 Dot`, state }
  const bindingSessionId = bindingOf(state.raw, selected)
  const session = await readRuntimeSession(directory, bindingSessionId)
  return {
    stateFile,
    exists: true,
    state,
    raw: state.raw,
    text: state.text,
    digest: digestOf(state.text),
    selected,
    archived,
    bindingSessionId,
    session,
    standalone: Boolean(bindingSessionId && session.exists && session.valid),
  }
}

async function countFiles(directory) {
  let total = 0
  async function walk(current) {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (entry.isDirectory()) await walk(join(current, entry.name))
      else total += 1
    }
  }
  await walk(directory)
  return total
}

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    return false
  }
}

async function nearestWritable(directory) {
  let current = resolve(directory)
  for (;;) {
    try {
      const info = await stat(current)
      if (!info.isDirectory()) return false
      await access(current, constants.W_OK)
      return true
    } catch (error) {
      if (error?.code !== 'ENOENT') return false
      const parent = dirname(current)
      if (parent === current) return false
      current = parent
    }
  }
}

function memoryCount(dot) {
  if (Array.isArray(dot?.memory?.entries)) return dot.memory.entries.length
  if (Array.isArray(dot?.memory)) return dot.memory.length
  if (isObject(dot?.memory)) {
    return ['preference', 'background', 'todo'].reduce((sum, key) => sum + countOf(dot.memory[key]), 0)
  }
  return 0
}

function scheduleCount(dot) {
  if (Array.isArray(dot?.schedules)) return dot.schedules.length
  return isObject(dot?.routine) ? 1 : 0
}

/** Content-free summary used for the both-histories decision and reports. */
function summarize(info) {
  const raw = info.raw ?? {}
  const dot = info.selected ?? {}
  const mailbox = isObject(dot.mailbox) ? dot.mailbox : {}
  const errors = {
    imap: isObject(mailbox.imap) ? mailbox.imap.password !== '' : false,
    smtp: isObject(mailbox.smtp) ? mailbox.smtp.password !== '' : false,
  }
  return {
    dotId: typeof dot.id === 'string' ? dot.id : null,
    memoryEntries: memoryCount(dot),
    schedules: scheduleCount(dot),
    mailbox: {
      enabled: mailbox.enabled === true,
      mode: typeof mailbox.mode === 'string' ? mailbox.mode : 'unknown',
      recentMessages: countOf(mailbox.recent),
      unread: Number.isInteger(mailbox.unread) ? mailbox.unread : 0,
      lastUid: Number.isInteger(mailbox.lastUid) ? mailbox.lastUid : 0,
      hasUidValidity: mailbox.uidValidity !== undefined && mailbox.uidValidity !== '',
      passwordSaved: { imap: errors.imap, smtp: errors.smtp },
    },
    browserEnabled: dot.browser === true,
    transcriptPreviewMessages: countOf(dot.transcript),
    tasks: countOf(dot.tasks),
    archivedSourceDots: countOf(raw.archivedDots) + countOf(info.archived),
    detachedConversations: countOf(raw.detachedConversations),
    session: {
      bound: Boolean(info.bindingSessionId),
      runtimeSessionFile: Boolean(info.session?.exists),
      runtimeSessionValid: Boolean(info.session?.valid),
      runtimeEvents: info.session?.valid ? info.session.events : null,
      runtimeModelMessages: info.session?.valid ? info.session.modelMessages : null,
    },
  }
}

function diffSummaries(left, right) {
  const differences = []
  const walk = (a, b, prefix) => {
    const keys = new Set([...Object.keys(isObject(a) ? a : {}), ...Object.keys(isObject(b) ? b : {})])
    for (const key of keys) {
      const path = prefix === '' ? key : `${prefix}.${key}`
      const av = isObject(a) ? a[key] : undefined
      const bv = isObject(b) ? b[key] : undefined
      if (isObject(av) && isObject(bv)) walk(av, bv, path)
      else if (JSON.stringify(av) !== JSON.stringify(bv)) differences.push({ field: path, source: av ?? null, target: bv ?? null })
    }
  }
  walk(left, right, '')
  return differences
}

async function copySupport(source, target, { force = true } = {}) {
  const moved = {
    sessionsCopied: 0,
    browsersCopied: 0,
    sessionHubCopied: false,
    scheduleImportCopied: false,
    remoteBrowserMapCopied: false,
  }
  const sessions = join(source, 'sessions')
  if (await pathExists(sessions)) {
    moved.sessionsCopied = await countFiles(sessions)
    await cp(sessions, join(target, 'sessions'), { recursive: true, force, errorOnExist: false })
  }
  const browsers = join(source, 'browsers')
  if (await pathExists(browsers)) {
    moved.browsersCopied = await countFiles(browsers)
    await cp(browsers, join(target, 'browsers'), { recursive: true, force, errorOnExist: false })
  }
  for (const [name, key] of [
    ['session-hub.json', 'sessionHubCopied'],
    ['schedule-import.json', 'scheduleImportCopied'],
    ['browser-remote.json', 'remoteBrowserMapCopied'],
  ]) {
    if (await pathExists(join(source, name))) {
      await cp(join(source, name), join(target, name), { force, errorOnExist: false })
      moved[key] = true
    }
  }
  return moved
}

function buildTargetState(sourceInfo, { preserveSession, now, copied = {} }) {
  const raw = sourceInfo.raw
  const selected = clone(sourceInfo.selected)
  const previousDetached = Array.isArray(raw.detachedConversations) ? clone(raw.detachedConversations) : []
  const archivedDots = [...(Array.isArray(raw.archivedDots) ? clone(raw.archivedDots) : []), ...clone(sourceInfo.archived)]
  let detached = previousDetached
  let targetDot = selected

  if (preserveSession) {
    targetDot.conversation = { dotId: targetDot.id, sessionId: sourceInfo.bindingSessionId }
    delete targetDot.sessionId
    targetDot.running = false
    targetDot.error = ''
  } else {
    const legacy = {
      dotId: targetDot.id,
      sessionId: sourceInfo.bindingSessionId,
      binding: targetDot.conversation ?? null,
      cache: targetDot.cache ?? null,
      transcript: Array.isArray(targetDot.transcript) ? targetDot.transcript : [],
      tasks: Array.isArray(targetDot.tasks) ? targetDot.tasks : [],
      notice: targetDot.social?.notice ?? null,
      legacyPreview: true,
      reason: 'dsh-hosted-migration',
      archivedAt: now,
      note: '旧 DSH 托管档案的预览、缓存和任务记录，仅用于查阅；它不是完整的模型历史。完整 DSH 会话历史留在旧 DSH 存储中。',
    }
    detached = [...previousDetached, legacy]
    targetDot = {
      ...targetDot,
      conversation: null,
      cache: null,
      transcript: [],
      tasks: [],
      running: false,
      error: '',
    }
    delete targetDot.sessionId
    if (isObject(targetDot.social)) {
      targetDot.social = { ...targetDot.social }
      delete targetDot.social.notice
    }
  }

  const stats = {
    mode: preserveSession ? 'copied-session' : 'new-session-required',
    contextBreak: preserveSession !== true,
    memoryEntries: memoryCount(targetDot),
    schedules: scheduleCount(targetDot),
    mailboxRecentMessages: countOf(targetDot.mailbox?.recent),
    mailboxLastUid: Number.isInteger(targetDot.mailbox?.lastUid) ? targetDot.mailbox.lastUid : 0,
    detachedConversations: detached.length,
    archivedDots: archivedDots.length,
    ...copied,
  }
  const migration = {
    version: MIGRATION_VERSION,
    at: now,
    sourceName: basename(sourceInfo.sourceDir ?? ''),
    sourceDigest: sourceInfo.digest,
    mode: preserveSession ? 'copied-session' : 'new-session-required',
    contextBreak: preserveSession !== true,
    previousSessionId: sourceInfo.bindingSessionId ?? null,
    stats,
  }
  const state = {
    version: STATE_VERSION,
    dots: [targetDot],
    archivedDots,
    detachedConversations: detached,
    ...(preserveSession ? {} : { allowNewSession: true }),
    migration,
  }
  return { state, stats, migration }
}

async function writeStateAtomic(file, state) {
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, file)
}

async function backupTarget(targetDir) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = join(targetDir, 'backups', stamp)
  await mkdir(backup, { recursive: true, mode: 0o700 })
  for (const name of ['state.json', 'sessions', 'browser-remote.json', 'session-hub.json', 'schedule-import.json']) {
    const from = join(targetDir, name)
    if (await pathExists(from)) await cp(from, join(backup, name), { recursive: true, force: true })
  }
  return backup
}

/**
 * Run prechecks and migrate data. Returns a result object (never prints
 * secrets): { ok, exitCode, action, report, error }.
 */
export async function migrateData(options = {}) {
  const sourceDir = resolve(String(options.source ?? ''))
  const targetDir = resolve(String(options.target ?? ''))
  const prefer = options.prefer ?? null
  const now = typeof options.clock === 'function' ? Number(options.clock()) : Date.now()
  if (options.source === undefined || String(options.source).trim() === '') {
    return { ok: false, exitCode: 2, action: 'precheck-failed', error: '缺少源目录 --source（旧 DSH 存储目录，例如 $DSH_HOME/storages/dshbot）', report: { precheck: {} } }
  }
  if (options.target === undefined || String(options.target).trim() === '') {
    return { ok: false, exitCode: 2, action: 'precheck-failed', error: '缺少目标目录 --target（独立服务的 DSHBOT_DATA_DIR）', report: { precheck: {} } }
  }
  if (prefer !== null && prefer !== 'source' && prefer !== 'target') {
    return { ok: false, exitCode: 2, action: 'precheck-failed', error: '--prefer 只能是 source 或 target', report: { precheck: {} } }
  }
  if (sourceDir === targetDir) {
    return {
      ok: true,
      exitCode: 0,
      action: 'same-directory',
      report: {
        source: sourceDir,
        target: targetDir,
        precheck: { sameDirectory: true },
        message: '源目录与目标目录相同：独立服务会原地恢复当前数据，无需迁移。',
      },
    }
  }

  const sourceInfo = await inspectDirectory(sourceDir)
  sourceInfo.sourceDir = sourceDir
  if (!sourceInfo.exists) {
    return { ok: false, exitCode: 2, action: 'precheck-failed', error: `源目录没有 state.json：${join(sourceDir, 'state.json')}`, report: { source: sourceDir, target: targetDir, precheck: { sourceState: false } } }
  }
  if (sourceInfo.error) {
    return { ok: false, exitCode: 2, action: 'precheck-failed', error: `源数据预检失败：${sourceInfo.error}`, report: { source: sourceDir, target: targetDir, precheck: { sourceState: false } } }
  }

  const targetInfo = await inspectDirectory(targetDir)
  const targetWritable = await nearestWritable(targetDir)
  let targetEmpty = false
  if (!targetInfo.exists) {
    try {
      targetEmpty = (await readdir(targetDir)).length === 0
    } catch (error) {
      targetEmpty = error?.code === 'ENOENT'
    }
    if (!targetEmpty) {
      return {
        ok: false, exitCode: 2, action: 'precheck-failed',
        error: `目标目录已存在内容但没有 state.json：${targetDir}；请先清空或指定新的数据目录，避免覆盖未知数据。`,
        report: { source: sourceDir, target: targetDir, precheck: { targetState: 'non-empty-without-state' } },
      }
    }
  } else if (targetInfo.error) {
    return {
      ok: false, exitCode: 2, action: 'precheck-failed',
      error: `目标数据预检失败：${targetInfo.error}`,
      report: { source: sourceDir, target: targetDir, precheck: { targetState: 'invalid' } },
    }
  }
  if (!targetWritable) {
    return { ok: false, exitCode: 2, action: 'precheck-failed', error: `目标数据目录不可写：${targetDir}`, report: { source: sourceDir, target: targetDir, precheck: { targetWritable: false } } }
  }

  const targetStandalone = Boolean(targetInfo.exists && targetInfo.standalone)
  const targetStaged = Boolean(targetInfo.exists && targetInfo.raw?.allowNewSession === true && !targetInfo.bindingSessionId)
  const sourceSummary = summarize(sourceInfo)
  const targetSummary = targetInfo.exists ? summarize(targetInfo) : null
  const sourceSessionOk = Boolean(sourceInfo.standalone)
  const precheck = {
    sourceState: true,
    sourceVersion: sourceInfo.raw.version ?? null,
    sourceDigest: sourceInfo.digest,
    sourceStandalone: sourceSessionOk,
    sourceSessionFile: sourceInfo.session?.exists === true,
    sourceSessionValid: sourceInfo.session?.valid === true,
    sourceBindingSessionId: sourceInfo.bindingSessionId ?? null,
    sourceHasMailboxPassword: sourceSummary.mailbox.passwordSaved.imap || sourceSummary.mailbox.passwordSaved.smtp,
    sourceBrowserProfilePresent: await pathExists(join(sourceDir, 'browsers')),
    sourceBrowserEnabled: sourceSummary.browserEnabled,
    targetState: targetInfo.exists ? (targetInfo.error ? 'invalid' : 'existing') : 'missing',
    targetStandalone,
    targetStaged,
    targetSessionFile: targetInfo.session?.exists === true,
    targetWritable,
    sourceSessionsPresent: await pathExists(join(sourceDir, 'sessions')),
    reminders: [
      '确认旧 DSH 的定时任务、收信和旧服务都已停止，再启动新服务。',
      '旧 DSH Session 的完整历史不会转换成独立 runtime 会话；无法直接恢复时会归档旧绑定并明确创建新会话。',
    ],
  }
  const report = { source: sourceDir, target: targetDir, precheck, sourceSummary, targetSummary }

  // Repeated migration of the same source: the target already carries the
  // source digest marker. Keep the target untouched (staged or already bound).
  const targetMigration = targetInfo.exists && isObject(targetInfo.raw?.migration) ? targetInfo.raw.migration : null
  if (targetInfo.exists && targetMigration?.sourceDigest === sourceInfo.digest && sourceInfo.sourceDir) {
    return {
      ok: true,
      exitCode: 0,
      action: targetStandalone ? 'already-migrated' : 'already-staged',
      report: {
        ...report,
        message: targetStandalone
          ? '目标已是该源迁移出的独立数据（会话已绑定）；重复执行不会再次修改。'
          : '目标已按该源完成迁移预置（等待新会话）；重复执行不会再次修改。启动服务即可。',
      },
    }
  }

  // Both sides carry data (or an existing target profile): never merge or
  // overwrite without an explicit authoritative choice.
  if (targetInfo.exists) {
    const targetSummaryNow = summarize(targetInfo)
    const differences = diffSummaries(sourceSummary, targetSummaryNow)
    report.diff = { source: sourceSummary, target: targetSummaryNow, differences }
    if (prefer === 'target') {
      return { ok: true, exitCode: 0, action: 'kept-target', report: { ...report, message: '已按 --prefer target 保留目标数据，未作修改。' } }
    }
    if (prefer !== 'source') {
      return {
        ok: false,
        exitCode: 1,
        action: 'diff-required',
        error: '目标目录已有独立数据，且不是本次迁移的重复执行。不会自动合并或覆盖；请根据差异摘要选择 --prefer source 或 --prefer target。',
        report,
      }
    }
    // prefer === 'source': target is backed up before replacement below.
  }

  const preserveSession = sourceSessionOk
  const plannedStats = {
    mode: preserveSession ? 'copied-session' : 'new-session-required',
    contextBreak: !preserveSession,
    memoryEntries: memoryCount(sourceInfo.selected),
    schedules: scheduleCount(sourceInfo.selected),
    detachedConversations: countOf(sourceInfo.raw.detachedConversations) + (preserveSession ? 0 : 1),
    archivedDots: countOf(sourceInfo.raw.archivedDots) + sourceInfo.archived.length,
  }
  if (options.check === true) {
    return { ok: true, exitCode: 0, action: 'check', report: { ...report, planned: plannedStats, message: '预检通过；未写入任何数据。' } }
  }

  let backup = null
  if (targetInfo.exists) backup = await backupTarget(targetDir)
  await mkdir(targetDir, { recursive: true, mode: 0o700 })
  // Copy sessions/browser data BEFORE writing the binding state, so a crash
  // never leaves a bound Dot whose session file was not copied yet.
  const copied = await copySupport(sourceDir, targetDir, { force: true })
  const { state, stats, migration } = buildTargetState(sourceInfo, { preserveSession, now, copied })
  await writeStateAtomic(join(targetDir, 'state.json'), state)

  const resultReport = {
    ...report,
    backup,
    stats,
    migration,
    message: preserveSession
      ? '已复制独立数据目录（保留原会话绑定和完整历史）；启动目标服务即可继续。'
      : '已迁移档案并归档旧绑定/预览/缓存/历史；服务首次启动会创建并绑定新会话（上下文断点已记录）。',
  }
  return { ok: true, exitCode: 0, action: 'migrated', report: resultReport }
}

function parseCli(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') { options.help = true; continue }
    if (arg === '--check') { options.check = true; continue }
    const [key, inline] = arg.split('=', 2)
    const take = () => {
      if (inline !== undefined) return inline
      i += 1
      return argv[i]
    }
    if (key === '--source') options.source = take()
    else if (key === '--target') options.target = take()
    else if (key === '--prefer') options.prefer = take()
    else throw new Error(`未知参数：${arg}`)
  }
  return options
}

const HELP = `用法：node migrate-data.mjs --source <旧数据目录> --target <DSHBOT_DATA_DIR> [--check] [--prefer source|target]

默认从环境变量取路径：--source 可取 DSHBOT_MIGRATE_SOURCE 或 $DSH_HOME/storages/dshbot，--target 可取 DSHBOT_DATA_DIR。
--check            只做预检和结果统计，不写目标。
--prefer source    两边都有历史时，明确以源为权威并覆盖目标（覆盖前会备份目标 state.json 与 sessions/）。
--prefer target    两边都有历史时，明确保留目标，不做修改。
重复执行同一源的迁移是安全的 no-op（目标 state 中记录源内容摘要）。

流程：停止旧写入方 → 备份旧存储 → 运行本脚本 → 用独立服务启动目标目录（首次启动自动创建/恢复会话）→ 验证后停用旧 DSH 配置。
本脚本只输出计数与标记，不打印邮箱密码、记忆正文、令牌或 Cookie。`

async function main() {
  let options
  try {
    options = parseCli(process.argv.slice(2))
  } catch (error) {
    console.error('[migrate-data] ' + String(error?.message ?? error))
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(HELP)
    return
  }
  const env = process.env
  if (options.source === undefined) {
    options.source = env.DSHBOT_MIGRATE_SOURCE
      || (env.DSH_HOME ? join(env.DSH_HOME, 'storages', 'dshbot') : undefined)
  }
  if (options.target === undefined) options.target = env.DSHBOT_DATA_DIR
  const result = await migrateData(options)
  const report = result.report ?? {}
  if (report.precheck && Object.keys(report.precheck).length > 0) {
    console.log('[migrate-data] 预检：' + JSON.stringify(report.precheck))
  }
  if (report.sourceSummary) console.log('[migrate-data] 源统计：' + JSON.stringify(report.sourceSummary))
  if (report.targetSummary) console.log('[migrate-data] 目标统计：' + JSON.stringify(report.targetSummary))
  if (report.diff) console.log('[migrate-data] 差异：' + JSON.stringify(report.diff.differences))
  if (report.stats) console.log('[migrate-data] 结果统计：' + JSON.stringify(report.stats))
  if (result.ok) {
    console.log(`[migrate-data] 完成：${result.action}` + (report.message ? `。${report.message}` : ''))
    if (report.backup) console.log(`[migrate-data] 目标原数据已备份到：${report.backup}`)
    if (result.action === 'migrated' && report.precheck?.sourceStandalone === false) {
      console.log('[migrate-data] 下一步：启动独立服务（首次启动会自动创建新会话，无需打开面板或 /open），然后运行 verify-cloud.mjs；旧 DSH 的完整会话历史保留在旧存储中。')
    }
  } else {
    console.error(`[migrate-data] 未完成：${result.action}` + (result.error ? `。${result.error}` : ''))
  }
  process.exitCode = result.exitCode
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
