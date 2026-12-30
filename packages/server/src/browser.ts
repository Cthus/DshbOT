/**
 * DshbOT v4 Cloud Browser service.
 *
 * Combines:
 * - Multi-account isolated auth profiles & Live View / Human Take Over
 *   (adapted from Yuikij/browsewright, MIT License).
 * - Compact semantic @ref snapshots & sandboxed JS code-driven execution
 *   (adapted from citrolabs/ego-lite, MIT License).
 * - Existing remote dshbot-server HTTP/WS transport compatibility.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { createContext, Script } from 'node:vm'
import {
  API_PREFIX,
  ERROR_CODES,
  LIMITS,
  ProtocolError,
  SSE_EVENTS,
  badRequest,
  notFound,
  validateBrowserProfileInput,
} from '@dshbot/protocol'
import type {
  BrowserActionEntry,
  BrowserAuthProfile,
  BrowserControlOwner,
  BrowserLiveSessionInfo,
  BrowserPageInfo,
  BrowserSnapshotResult,
  BrowserStatus,
  BrowserTransport,
  SseEventName,
} from '@dshbot/protocol'
import type { AppDatabase } from './db/database.ts'
import { RefMap, formatCompactDomSnapshot, parseRef } from './browser/snapshot.ts'
import { UNTRUSTED_WEB_CONTENT_NOTE, validateNavigationUrl } from './browser/policy.ts'

export * from './browser/snapshot.ts'
export * from './browser/policy.ts'

export type BrowserActor = BrowserControlOwner | 'mcp'

export interface BrowserActionInput {
  action:
    | 'status'
    | 'open'
    | 'goto'
    | 'snapshot'
    | 'click'
    | 'fill'
    | 'type'
    | 'key'
    | 'scroll'
    | 'back'
    | 'forward'
    | 'reload'
    | 'wait'
    | 'screenshot'
    | 'close'
  url?: string
  ref?: string
  selector?: string
  x?: number
  y?: number
  text?: string
  key?: string
  ms?: number
  actor?: BrowserActor
}

export interface BrowserDriver {
  kind: 'remote' | 'local' | 'custom'
  navigate(url: string, opts?: { profileId?: string | null }): Promise<BrowserSnapshotResult>
  snapshot(opts?: { profileId?: string | null }): Promise<BrowserSnapshotResult>
  action(
    input: BrowserActionInput,
    opts?: { profileId?: string | null; refTarget?: { role?: string; name?: string; loc?: string } },
  ): Promise<BrowserSnapshotResult | Record<string, unknown>>
  screenshot?(opts?: { profileId?: string | null }): Promise<{ mime: string; data: string; url?: string; title?: string }>
  switchProfile?(profile: BrowserAuthProfile | null): Promise<void>
  sleep?(): Promise<{ ok: boolean; status?: number; note?: string }>
  health?(): Promise<boolean>
}

const ALLOWED_KEYS = new Set([
  'Enter',
  'Tab',
  'Escape',
  'Backspace',
  'ArrowDown',
  'ArrowUp',
  'Control+a',
])

const DEFAULT_HUMAN_IDLE_MS = 5 * 60 * 1000
const VIEWPORT = { width: 1280, height: 800 }

interface RemotePagePayload {
  url?: string
  title?: string
  text?: string
  controls?: Array<{ role?: string; tag?: string; name?: string; text?: string; href?: string; selector?: string; x?: number; y?: number }>
  frame?: string
  mime?: string
}

function createRemoteHttpDriver({
  remoteUrl,
  remoteKey,
  remoteDotId,
  fetchImpl,
}: {
  remoteUrl: string
  remoteKey: string
  remoteDotId: string
  fetchImpl: typeof globalThis.fetch
}): BrowserDriver {
  const headers = (json = false): Record<string, string> => ({
    ...(remoteKey ? { authorization: `Bearer ${remoteKey}` } : {}),
    ...(json ? { 'content-type': 'application/json' } : {}),
  })
  const dotBase = `${remoteUrl}/api/dots/${encodeURIComponent(remoteDotId)}`

  const toSnapshot = (data: RemotePagePayload): BrowserSnapshotResult =>
    formatCompactDomSnapshot({
      url: String(data.url ?? ''),
      title: String(data.title ?? ''),
      text: String(data.text ?? ''),
      controls: Array.isArray(data.controls) ? data.controls : [],
      maxChars: LIMITS.MAX_SNAPSHOT_CHARS,
    })

  return {
    kind: 'remote',
    async health() {
      try {
        const res = await fetchImpl(`${remoteUrl}/healthz`, { signal: AbortSignal.timeout(4000) })
        return res.ok
      } catch {
        return false
      }
    },
    async navigate(url) {
      const res = await fetchImpl(`${dotBase}/action`, {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify({ action: 'goto', text: url }),
        signal: AbortSignal.timeout(25000),
      })
      if (!res.ok) {
        const err = await res.text().catch(() => '')
        throw new ProtocolError(ERROR_CODES.BROWSER_ERROR, `远端浏览器导航失败（${res.status}）${err ? `: ${err.slice(0, 160)}` : ''}`, 502, { layer: 'browser' })
      }
      return toSnapshot((await res.json()) as RemotePagePayload)
    },
    async snapshot() {
      const res = await fetchImpl(`${dotBase}/page`, {
        method: 'GET',
        headers: headers(false),
        signal: AbortSignal.timeout(15000),
      })
      if (!res.ok) {
        throw new ProtocolError(ERROR_CODES.BROWSER_ERROR, `读取远端页面快照失败（${res.status}）`, 502, { layer: 'browser' })
      }
      return toSnapshot((await res.json()) as RemotePagePayload)
    },
    async action(input, opts) {
      const remoteAction = input.action === 'snapshot' ? 'view' : (input.action === 'fill' ? 'type' : input.action)
      const body: Record<string, unknown> = {
        action: remoteAction,
        ...(input.x !== undefined ? { x: input.x } : {}),
        ...(input.y !== undefined ? { y: input.y } : {}),
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.key !== undefined ? { text: input.key } : {}),
        ...(input.url !== undefined ? { text: input.url } : {}),
        ...(opts?.refTarget?.loc ? { selector: opts.refTarget.loc } : {}),
      }
      const res = await fetchImpl(`${dotBase}/action`, {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(25000),
      })
      if (res.status === 409) {
        throw new ProtocolError(ERROR_CODES.CONFLICT, '当前有人正在人工接管浏览器（controller-busy）', 409, { layer: 'browser' })
      }
      if (!res.ok) {
        throw new ProtocolError(ERROR_CODES.BROWSER_ERROR, `远端浏览器动作 ${input.action} 失败（${res.status}）`, 502, { layer: 'browser' })
      }
      return toSnapshot((await res.json()) as RemotePagePayload)
    },
    async screenshot() {
      const res = await fetchImpl(`${dotBase}/frame`, {
        method: 'GET',
        headers: headers(false),
        signal: AbortSignal.timeout(10000),
      })
      if (!res.ok) {
        throw new ProtocolError(ERROR_CODES.BROWSER_ERROR, `获取远端画面失败（${res.status}）`, 502, { layer: 'browser' })
      }
      const mime = res.headers.get('content-type') || 'image/jpeg'
      const buf = Buffer.from(await res.arrayBuffer())
      return { mime, data: buf.toString('base64') }
    },
    async sleep() {
      const res = await fetchImpl(`${dotBase}/sleep`, {
        method: 'POST',
        headers: headers(false),
        signal: AbortSignal.timeout(8000),
      })
      return { ok: res.ok, status: res.status }
    },
  }
}

export function createBrowserService({
  db,
  env = process.env,
  fetchImpl = globalThis.fetch,
  emit,
  driver: injectedDriver,
}: {
  db: AppDatabase
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof globalThis.fetch
  emit?: (event: SseEventName, data: unknown) => void
  driver?: BrowserDriver
}) {
  const remoteUrl = String(env.DSHBOT_BROWSER_URL ?? '').trim().replace(/\/+$/, '')
  const streamEnabled = env.DSHBOT_BROWSER_STREAM === '1'
  const remoteKey = String(env.DSHBOT_BROWSER_KEY ?? '').trim()
  const remoteDotId = String(env.DSHBOT_BROWSER_DOT_ID ?? '').trim() || 'default'
  const allowPrivate = env.DSHBOT_BROWSER_ALLOW_PRIVATE === '1'
  const rawIdle = Number(env.DSHBOT_HUMAN_IDLE_MS ?? DEFAULT_HUMAN_IDLE_MS)
  const humanIdleMs = Number.isFinite(rawIdle) && rawIdle >= 0 ? rawIdle : DEFAULT_HUMAN_IDLE_MS
  const allowTakeover = env.DSHBOT_BROWSER_ALLOW_TAKEOVER !== '0'

  const driver: BrowserDriver | null = injectedDriver
    ?? (remoteUrl
      ? createRemoteHttpDriver({ remoteUrl, remoteKey, remoteDotId, fetchImpl })
      : null)

  const refMap = new RefMap()
  const sessionId = `bs-${randomUUID().slice(0, 8)}`
  const liveToken = randomBytes(18).toString('base64url')
  const startedAt = Date.now()

  let activeProfileId: string | null = null
  let controlOwner: BrowserControlOwner = 'agent'
  let humanIdleExpiresAt: number | null = null
  let humanIdleTimer: ReturnType<typeof setTimeout> | null = null
  let lastActivityAt = startedAt
  let activeUrl = ''
  let activeTitle = ''
  let lastSnapshot: BrowserSnapshotResult | null = null
  let lastFrame: { mime: string; data: string; capturedAt: number } | null = null
  let sessionStatus: BrowserLiveSessionInfo['status'] = 'idle'
  let viewerCount = 0
  let lastError = ''
  const pages: BrowserPageInfo[] = []
  const recentActions: BrowserActionEntry[] = []

  function clearIdleTimer(): void {
    if (humanIdleTimer) {
      clearTimeout(humanIdleTimer)
      humanIdleTimer = null
    }
  }

  function scheduleIdleHandback(): void {
    clearIdleTimer()
    if (controlOwner !== 'human' || humanIdleMs <= 0) {
      humanIdleExpiresAt = null
      return
    }
    humanIdleExpiresAt = Date.now() + humanIdleMs
    humanIdleTimer = setTimeout(() => {
      humanIdleTimer = null
      if (controlOwner === 'human') {
        controlOwner = 'agent'
        humanIdleExpiresAt = null
        emitBrowserUpdated()
      }
    }, humanIdleMs)
    if (typeof humanIdleTimer.unref === 'function') humanIdleTimer.unref()
  }

  function syncActivePage(url: string, title: string): void {
    activeUrl = url
    activeTitle = title
    if (pages.length === 0) {
      pages.push({ id: 'page-1', index: 0, url, title, active: true })
    } else {
      pages[0] = { ...pages[0], url, title, active: true }
    }
  }

  function recordAction(entry: BrowserActionEntry): void {
    recentActions.unshift(entry)
    if (recentActions.length > LIMITS.MAX_BROWSER_ACTIONS) {
      recentActions.length = LIMITS.MAX_BROWSER_ACTIONS
    }
  }

  function activeProfile(): BrowserAuthProfile | null {
    if (!activeProfileId) return null
    const found = db.browserProfiles.get(activeProfileId)
    if (!found) activeProfileId = null
    return found
  }

  function liveSession(): BrowserLiveSessionInfo {
    const profile = activeProfile()
    return {
      sessionId,
      liveUrl: `/live/browser/${liveToken}`,
      status: sessionStatus,
      activeUrl,
      activeTitle,
      viewport: VIEWPORT,
      pages: [...pages],
      allowTakeover,
      controlOwner,
      takeoverActive: controlOwner === 'human',
      humanIdleMs,
      humanIdleExpiresAt,
      viewerCount,
      activeProfile: profile ? { id: profile.id, name: profile.name } : null,
      recentActions: [...recentActions],
      startedAt,
      lastActivityAt,
      hasFrame: Boolean(lastFrame),
      ...(lastError ? { error: lastError } : {}),
    }
  }

  function transport(): BrowserTransport {
    const dot = db.dot.get()
    if (!dot?.browserEnabled) return 'off'
    if (remoteUrl && streamEnabled) return 'ws-v2'
    if (remoteUrl) return 'http-v1'
    if (driver) return 'local'
    return 'off'
  }

  function emitBrowserUpdated(): void {
    emit?.(SSE_EVENTS.BROWSER_UPDATED, {
      transport: transport(),
      activeProfile: activeProfile(),
      liveSession: liveSession(),
    })
  }

  function requireDriver(): BrowserDriver {
    if (!driver) {
      throw new ProtocolError(
        ERROR_CODES.NOT_CONFIGURED,
        '尚未配置云浏览器后端（请设置 DSHBOT_BROWSER_URL 或挂载浏览器驱动）',
        503,
        { layer: 'browser', hint: '在服务端环境变量中配置 DSHBOT_BROWSER_URL 后重试' },
      )
    }
    return driver
  }

  function assertCanControl(actor: BrowserActor): void {
    if (controlOwner === 'human' && actor !== 'human') {
      throw new ProtocolError(
        ERROR_CODES.CONFLICT,
        '当前由人工接管浏览器（controller-busy），请先交还控制权',
        409,
        { layer: 'browser', hint: '在浏览器面板点击「交还给 Dot」或等待 5 分钟无操作自动交还' },
      )
    }
  }

  function applySnapshot(snap: BrowserSnapshotResult): BrowserSnapshotResult {
    lastSnapshot = snap
    refMap.clear()
    for (const ref of snap.refs) {
      refMap.add({
        refId: ref.refId,
        role: ref.role,
        name: ref.name,
        loc: ref.loc,
        frameId: ref.frameId,
        frameProvenance: ref.frameProvenance,
        backendNodeId: ref.backendNodeId,
      })
    }
    syncActivePage(snap.url, snap.title)
    sessionStatus = 'live'
    lastError = ''
    lastActivityAt = Date.now()
    return snap
  }

  async function status(): Promise<BrowserStatus> {
    const current = transport()
    const profiles = db.browserProfiles.list()
    const enabled = current !== 'off'
    let remoteHealthy: boolean | null = null
    if (enabled && driver?.health) {
      remoteHealthy = await driver.health()
    }
    return {
      enabled,
      transport: current,
      remoteConfigured: Boolean(remoteUrl),
      remoteHealthy,
      localAvailable: Boolean(injectedDriver),
      ...(remoteUrl ? { dotId: remoteDotId } : {}),
      activeProfile: activeProfile(),
      profilesCount: profiles.length,
      liveSession: liveSession(),
      mcpEndpoint: `${API_PREFIX}/mcp/browser`,
    }
  }

  function listProfiles(): { activeProfileId: string | null; profiles: BrowserAuthProfile[] } {
    return {
      activeProfileId: activeProfile()?.id ?? null,
      profiles: db.browserProfiles.list(),
    }
  }

  function createProfile(body: unknown): BrowserAuthProfile {
    const existing = db.browserProfiles.list()
    if (existing.length >= LIMITS.MAX_BROWSER_PROFILES) {
      throw badRequest(`账号配置数量已达上限（${LIMITS.MAX_BROWSER_PROFILES}）`)
    }
    const input = validateBrowserProfileInput(body, { requireName: true })
    if (db.browserProfiles.getByName(input.name!)) {
      throw new ProtocolError(ERROR_CODES.CONFLICT, `已存在同名账号配置：${input.name}`, 409, { layer: 'browser' })
    }
    const profile = db.browserProfiles.create({
      name: input.name!,
      description: input.description,
      url: input.url,
      stealth: input.stealth,
      persistent: input.persistent,
    })
    emitBrowserUpdated()
    return profile
  }

  function updateProfile(id: string, body: unknown): BrowserAuthProfile {
    const patch = validateBrowserProfileInput(body, { requireName: false })
    if (patch.name) {
      const clash = db.browserProfiles.getByName(patch.name)
      if (clash && clash.id !== id) {
        throw new ProtocolError(ERROR_CODES.CONFLICT, `已存在同名账号配置：${patch.name}`, 409, { layer: 'browser' })
      }
    }
    const updated = db.browserProfiles.update(id, patch)
    if (!updated) throw notFound('账号配置不存在')
    emitBrowserUpdated()
    return updated
  }

  function deleteProfile(id: string): boolean {
    const ok = db.browserProfiles.delete(id)
    if (ok && activeProfileId === id) activeProfileId = null
    if (ok) emitBrowserUpdated()
    return ok
  }

  async function useProfile({
    id,
    name,
    navigate = true,
    actor = 'agent',
  }: {
    id?: string | null
    name?: string
    navigate?: boolean
    actor?: BrowserActor
  }) {
    assertCanControl(actor)
    let next: BrowserAuthProfile | null = null
    if (id === null) {
      next = null
    } else if (id) {
      next = db.browserProfiles.get(id)
      if (!next) throw notFound(`找不到账号配置：${id}`)
    } else if (name) {
      next = db.browserProfiles.getByName(name)
      if (!next) throw notFound(`找不到名为「${name}」的账号配置`)
    } else {
      throw badRequest('请提供 authProfileId（或 null）或 name')
    }

    activeProfileId = next?.id ?? null
    refMap.clear()
    const actionEntry: BrowserActionEntry = {
      id: `act-${randomUUID().slice(0, 8)}`,
      tool: 'use_auth_profile',
      target: next ? next.name : 'default',
      actor,
      status: 'running',
      startedAt: Date.now(),
    }
    recordAction(actionEntry)

    try {
      if (driver?.switchProfile) {
        await driver.switchProfile(next)
      }
      let snap: BrowserSnapshotResult | null = null
      if (navigate && next?.url && driver) {
        const safeUrl = validateNavigationUrl(next.url, { allowPrivate })
        snap = applySnapshot(await driver.navigate(safeUrl, { profileId: activeProfileId }))
      }
      actionEntry.status = 'ok'
      actionEntry.durationMs = Date.now() - actionEntry.startedAt
      lastActivityAt = Date.now()
      emitBrowserUpdated()
      return {
        ok: true,
        activeProfile: next,
        liveUrl: `/live/browser/${liveToken}`,
        activeUrl,
        ...(snap ? { snapshot: snap } : {}),
        note: '切换账号配置后，旧 @ref 已失效，请重新获取 snapshot。',
      }
    } catch (err) {
      actionEntry.status = 'error'
      actionEntry.durationMs = Date.now() - actionEntry.startedAt
      actionEntry.error = (err as Error)?.message ?? String(err)
      lastError = actionEntry.error
      emitBrowserUpdated()
      throw err
    }
  }

  function setTakeover({ active }: { active: boolean }): BrowserLiveSessionInfo {
    if (!allowTakeover && active) {
      throw new ProtocolError(ERROR_CODES.FORBIDDEN, '当前配置不允许人工接管', 403, { layer: 'browser' })
    }
    controlOwner = active ? 'human' : 'agent'
    lastActivityAt = Date.now()
    scheduleIdleHandback()
    recordAction({
      id: `act-${randomUUID().slice(0, 8)}`,
      tool: active ? 'takeover' : 'handback',
      actor: 'human',
      status: 'ok',
      startedAt: lastActivityAt,
      durationMs: 0,
    })
    emitBrowserUpdated()
    return liveSession()
  }

  function liveView() {
    return {
      ok: true,
      liveUrl: `/live/browser/${liveToken}`,
      session: liveSession(),
      untrustedNote: UNTRUSTED_WEB_CONTENT_NOTE,
    }
  }

  function verifyLiveToken(token: string): boolean {
    return Boolean(token) && token === liveToken
  }

  function getFrame() {
    return lastFrame
  }

  function getLastSnapshot() {
    return lastSnapshot
  }

  async function execute(rawInput: BrowserActionInput): Promise<Record<string, unknown>> {
    const actor: BrowserActor = rawInput.actor ?? 'agent'
    const action = rawInput.action

    if (action === 'status') {
      return { ok: true, status: await status() }
    }
    if (action === 'snapshot' || action === 'open') {
      const drv = requireDriver()
      const entry: BrowserActionEntry = {
        id: `act-${randomUUID().slice(0, 8)}`,
        tool: action,
        actor,
        status: 'running',
        startedAt: Date.now(),
      }
      recordAction(entry)
      try {
        const snap = applySnapshot(await drv.snapshot({ profileId: activeProfileId }))
        entry.status = 'ok'
        entry.durationMs = Date.now() - entry.startedAt
        emitBrowserUpdated()
        return { ok: true, snapshot: snap, untrusted: true }
      } catch (err) {
        entry.status = 'error'
        entry.durationMs = Date.now() - entry.startedAt
        entry.error = (err as Error)?.message ?? String(err)
        lastError = entry.error
        emitBrowserUpdated()
        throw err
      }
    }

    if (action === 'screenshot') {
      const drv = requireDriver()
      if (!drv.screenshot) {
        return { ok: true, frame: lastFrame, note: '当前驱动未提供 screenshot 接口' }
      }
      const frame = await drv.screenshot({ profileId: activeProfileId })
      lastFrame = { mime: frame.mime, data: frame.data, capturedAt: Date.now() }
      lastActivityAt = lastFrame.capturedAt
      emitBrowserUpdated()
      return { ok: true, mime: frame.mime, sizeBytes: Math.floor((frame.data.length * 3) / 4), capturedAt: lastFrame.capturedAt }
    }

    if (action === 'wait') {
      const ms = Math.max(0, Math.min(10_000, Number(rawInput.ms ?? 500) || 500))
      await new Promise((r) => setTimeout(r, ms))
      return { ok: true, waitedMs: ms }
    }

    if (action === 'close') {
      const sleepRes = await sleep()
      sessionStatus = 'stopped'
      refMap.clear()
      emitBrowserUpdated()
      return { ok: true, closed: true, sleep: sleepRes }
    }

    assertCanControl(actor)
    if (actor === 'human' && controlOwner === 'human') {
      scheduleIdleHandback()
    }

    const drv = requireDriver()
    const entry: BrowserActionEntry = {
      id: `act-${randomUUID().slice(0, 8)}`,
      tool: action,
      target: rawInput.url || rawInput.ref || rawInput.selector || rawInput.key || '',
      actor,
      status: 'running',
      startedAt: Date.now(),
    }
    recordAction(entry)

    try {
      let result: unknown
      if (action === 'goto') {
        const safeUrl = validateNavigationUrl(rawInput.url ?? rawInput.text, { allowPrivate })
        entry.target = safeUrl
        result = applySnapshot(await drv.navigate(safeUrl, { profileId: activeProfileId }))
      } else if (action === 'key') {
        const key = String(rawInput.key ?? rawInput.text ?? '').trim()
        if (!ALLOWED_KEYS.has(key)) {
          throw badRequest(`不支持的按键：${key}（允许：${[...ALLOWED_KEYS].join(', ')}）`)
        }
        result = await drv.action({ ...rawInput, key }, { profileId: activeProfileId })
      } else if (action === 'scroll') {
        const clampedY = Math.max(-1200, Math.min(1200, Number(rawInput.y ?? 400) || 400))
        result = await drv.action({ ...rawInput, y: clampedY }, { profileId: activeProfileId })
      } else if (action === 'click' || action === 'fill') {
        let refTarget: { role?: string; name?: string; loc?: string } | undefined
        if (rawInput.ref) {
          const parsed = parseRef(rawInput.ref)
          const found = parsed ? refMap.get(parsed) : undefined
          if (!found) {
            throw badRequest(`未找到元素引用 ${rawInput.ref}，请先调用 snapshot 获取最新 @ref`)
          }
          refTarget = { role: found.role, name: found.name, loc: found.loc }
          entry.target = `@${found.refId}`
        }
        result = await drv.action(rawInput, { profileId: activeProfileId, refTarget })
      } else {
        result = await drv.action(rawInput, { profileId: activeProfileId })
      }

      if (result && typeof result === 'object' && 'content' in result && 'refs' in result) {
        result = applySnapshot(result as BrowserSnapshotResult)
      }

      entry.status = 'ok'
      entry.durationMs = Date.now() - entry.startedAt
      lastActivityAt = Date.now()
      emitBrowserUpdated()
      return { ok: true, result, untrusted: true }
    } catch (err) {
      entry.status = 'error'
      entry.durationMs = Date.now() - entry.startedAt
      entry.error = (err as Error)?.message ?? String(err)
      lastError = entry.error
      emitBrowserUpdated()
      throw err
    }
  }

  /**
   * ego-lite-inspired JS code-driven multi-step execution inside an isolated
   * `node:vm` context. No access to `process`, `require`, `fs`, or network.
   */
  async function runScript({
    code,
    timeoutMs = 10_000,
    actor = 'agent',
  }: {
    code: string
    timeoutMs?: number
    actor?: BrowserActor
  }): Promise<Record<string, unknown>> {
    assertCanControl(actor)
    const src = String(code ?? '').trim()
    if (!src) throw badRequest('JS 脚本内容不能为空')
    if (src.length > LIMITS.MAX_BROWSER_JS_CHARS) {
      throw badRequest(`JS 脚本超过长度限制（${LIMITS.MAX_BROWSER_JS_CHARS} 字符）`)
    }
    const maxTimeout = Math.max(500, Math.min(20_000, Number(timeoutMs) || 10_000))
    const logs: string[] = []
    const steps: string[] = []

    const pushStep = (name: string) => {
      steps.push(name)
      if (steps.length > 40) throw new Error('单次脚本浏览器操作步数超过上限（40）')
    }

    const sandbox = {
      console: Object.freeze({
        log: (...args: unknown[]) => logs.push(args.map(String).join(' ').slice(0, 500)),
      }),
      goto: async (url: string) => {
        pushStep(`goto(${url})`)
        return execute({ action: 'goto', url, actor })
      },
      snapshot: async () => {
        pushStep('snapshot')
        const out = await execute({ action: 'snapshot', actor })
        return out.snapshot
      },
      click: async (target: string | { ref?: string; x?: number; y?: number }) => {
        pushStep(`click(${typeof target === 'string' ? target : JSON.stringify(target)})`)
        return typeof target === 'string'
          ? execute({ action: 'click', ref: target, actor })
          : execute({ action: 'click', ref: target.ref, x: target.x, y: target.y, actor })
      },
      fill: async (ref: string, text: string) => {
        pushStep(`fill(${ref})`)
        return execute({ action: 'fill', ref, text, actor })
      },
      type: async (text: string) => {
        pushStep('type')
        return execute({ action: 'type', text, actor })
      },
      pressKey: async (key: string) => {
        pushStep(`key(${key})`)
        return execute({ action: 'key', key, actor })
      },
      scroll: async (y: number) => {
        pushStep(`scroll(${y})`)
        return execute({ action: 'scroll', y, actor })
      },
      back: async () => { pushStep('back'); return execute({ action: 'back', actor }) },
      forward: async () => { pushStep('forward'); return execute({ action: 'forward', actor }) },
      reload: async () => { pushStep('reload'); return execute({ action: 'reload', actor }) },
      wait: async (ms: number) => { pushStep(`wait(${ms})`); return execute({ action: 'wait', ms, actor }) },
      screenshot: async () => { pushStep('screenshot'); return execute({ action: 'screenshot', actor }) },
      url: () => activeUrl,
      title: () => activeTitle,
    }

    const wrapped = `(async () => {\n${src}\n})()`
    const ctx = createContext(sandbox, { codeGeneration: { strings: false, wasm: false } })
    const script = new Script(wrapped, { filename: 'browser-use-script.js' })
    const started = Date.now()
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const value = await Promise.race([
        Promise.resolve(script.runInContext(ctx, { timeout: maxTimeout })),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`脚本执行超时（${maxTimeout}ms）`)), maxTimeout)
          if (typeof timer.unref === 'function') timer.unref()
        }),
      ])
      return {
        ok: true,
        result: value ?? null,
        steps,
        logs,
        durationMs: Date.now() - started,
        activeUrl,
        activeTitle,
        untrusted: true,
      }
    } catch (err) {
      throw new ProtocolError(
        ERROR_CODES.BAD_REQUEST,
        `浏览器脚本执行失败：${(err as Error)?.message ?? String(err)}`,
        400,
        { layer: 'browser', details: { steps, logs } },
      )
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async function sleep() {
    clearIdleTimer()
    controlOwner = 'agent'
    humanIdleExpiresAt = null
    if (!driver?.sleep) return { ok: true, transport: transport(), note: 'no-remote-browser' }
    const res = await driver.sleep()
    sessionStatus = 'stopped'
    emitBrowserUpdated()
    return res
  }

  function renderLiveViewHtml(): string {
    const info = liveSession()
    const snap = lastSnapshot?.content ?? '（尚无页面快照）'
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const actionsHtml = info.recentActions.slice(0, 15).map((a) =>
      `<li><span class="badge ${esc(a.status)}">${esc(a.status)}</span> <strong>${esc(a.tool)}</strong> ${esc(a.target ?? '')} <span class="muted">(${esc(a.actor)})</span></li>`,
    ).join('')
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>DshbOT Live View</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0f1115; color: #e5e7eb; }
  header { display: flex; align-items: center; gap: 12px; padding: 12px 16px; border-bottom: 1px solid #262b36; background: #151922; }
  .pill { padding: 2px 10px; border-radius: 999px; font-size: 12px; background: #263042; color: #93c5fd; }
  .pill.human { background: #3f2d14; color: #fbbf24; }
  main { display: grid; grid-template-columns: 1fr 340px; gap: 16px; padding: 16px; }
  .card { background: #151922; border: 1px solid #262b36; border-radius: 12px; padding: 14px; }
  pre { white-space: pre-wrap; word-break: break-word; font-size: 12px; line-height: 1.5; max-height: 70vh; overflow: auto; margin: 0; color: #d1d5db; }
  ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; font-size: 12px; }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 4px; background: #1f2937; text-transform: uppercase; font-size: 10px; }
  .badge.ok { background: #064e3b; color: #6ee7b7; }
  .badge.error { background: #7f1d1d; color: #fca5a5; }
  .muted { color: #9ca3af; font-size: 12px; }
</style>
</head>
<body>
<header>
  <strong>DshbOT 云浏览器 · Live View</strong>
  <span class="pill ${info.controlOwner === 'human' ? 'human' : ''}">${info.controlOwner === 'human' ? '人工接管中' : 'Dot 控制中'}</span>
  <span class="muted">账号：${esc(info.activeProfile?.name ?? '默认匿名')}</span>
  <span class="muted">${esc(info.activeUrl || '未打开页面')}</span>
</header>
<main>
  <section class="card">
    <div class="muted" style="margin-bottom:8px;">紧凑语义快照（@ref） · ${esc(info.activeTitle || 'Untitled')}</div>
    <pre>${esc(snap)}</pre>
  </section>
  <aside class="card">
    <div class="muted" style="margin-bottom:8px;">最近操作</div>
    <ul>${actionsHtml || '<li class="muted">暂无操作记录</li>'}</ul>
  </aside>
</main>
</body>
</html>`
  }

  function close(): void {
    clearIdleTimer()
  }

  return {
    transport,
    status,
    sleep,
    listProfiles,
    createProfile,
    updateProfile,
    deleteProfile,
    useProfile,
    setTakeover,
    liveView,
    verifyLiveToken,
    getFrame,
    getLastSnapshot,
    execute,
    runScript,
    renderLiveViewHtml,
    close,
    remoteUrl,
    remoteKey,
    remoteDotId,
  }
}

export type BrowserService = ReturnType<typeof createBrowserService>
