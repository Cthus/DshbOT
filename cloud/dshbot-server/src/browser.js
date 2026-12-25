import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'

import { VIEWPORT, dotListIncludes, normalizeDotList } from './config.js'
import {
  ERROR_TEXT,
  FRAME_HIGH_WATER,
  inViewport,
  isFiniteNumber,
  messageForCode,
  sanitizeUrl,
  statusForCode,
  validKey,
} from './protocol.js'

const BLOCKED_NAMES = /(^|\.)(localhost|local|internal|home\.arpa)$/i

function privateAddress(hostname) {
  const bare = hostname.replace(/^\[|\]$/g, '')
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(bare)) {
    const [a, b] = bare.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224
  }
  return /^::1$/.test(bare) || /^f[cd][0-9a-f]{2}:/i.test(bare) || /^fe80:/i.test(bare)
}

/**
 * Websites the remote browser may open. IPv4 and LAN targets are refused so a
 * compromised page cannot pivot into the host network. DNS rebinding is not
 * covered here: the container's egress policy is the real boundary.
 */
export function isPublicUrl(raw, { allowLocal = false } = {}) {
  let url
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
  if (!url.hostname) return false
  if (allowLocal) return true
  if (BLOCKED_NAMES.test(url.hostname)) return false
  if (privateAddress(url.hostname)) return false
  return true
}

const ACTION_KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'ArrowDown', 'ArrowUp', 'Control+a']
export const BAD_URL_TEXT = '只允许打开公网 http(s) 地址'

/** Coded error shared by the browser service HTTP routes and the v2 stream. */
export class BrowserError extends Error {
  constructor(code, message, { state, status, cause } = {}) {
    super(message || messageForCode(code))
    this.name = 'BrowserError'
    this.code = code ?? 'bad-input'
    this.status = Number.isInteger(status) ? status : statusForCode(this.code)
    if (state !== undefined) this.state = state
    if (cause !== undefined) this.cause = cause
  }
}

function actionError(message, code) {
  return new BrowserError(code ?? 'bad-action', message)
}

function numberValue(value) {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim() !== '') return Number(value)
  return NaN
}

/**
 * Validate an agent page action before the browser is touched. Keeping this
 * pure lets the HTTP route reject bad requests without launching Chromium and
 * gives tests a fast, deterministic contract.
 */
export function validatePageAction(body, { allowLocal = false } = {}) {
  if (!body || typeof body !== 'object') throw actionError('请求体必须是 JSON 对象', 'bad-action')
  const action = typeof body.action === 'string' ? body.action : ''
  if (!['view', 'goto', 'click', 'type', 'key', 'scroll', 'back', 'forward', 'reload'].includes(action)) {
    throw actionError('不支持的操作', 'bad-action')
  }
  if (action === 'view') return { action }
  if (action === 'goto') {
    const target = typeof body.text === 'string' ? body.text : ''
    if (!isPublicUrl(target, { allowLocal })) throw actionError(BAD_URL_TEXT, 'bad-url')
    return { action, text: target }
  }
  if (action === 'click') {
    const x = numberValue(body.x)
    const y = numberValue(body.y)
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= VIEWPORT.width || y >= VIEWPORT.height) {
      throw actionError('坐标无效', 'bad-action')
    }
    return { action, x, y }
  }
  if (action === 'type') {
    if (typeof body.text !== 'string' || body.text.length > 4096) throw actionError('输入文字无效', 'bad-action')
    return { action, text: body.text }
  }
  if (action === 'key') {
    if (!ACTION_KEYS.includes(body.text)) throw actionError('不支持的按键', 'bad-action')
    return { action, text: body.text }
  }
  if (action === 'scroll') {
    const y = numberValue(body.y)
    if (!Number.isFinite(y)) throw actionError('滚动距离无效', 'bad-action')
    return { action, y: Math.max(-1200, Math.min(1200, y)) }
  }
  return { action }
}

/** Validate a human input event. Events are untrusted; coordinates are bounded. */
export function validateInputEvent(event, { allowLocal = false } = {}) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw new BrowserError('bad-input', '输入事件必须是对象')
  const type = typeof event.type === 'string' ? event.type : ''
  const buttonOf = (raw) => (raw === 'right' ? 'right' : raw === 'middle' ? 'middle' : 'left')
  if (type === 'mouse') {
    if (!['move', 'down', 'up'].includes(event.action)) throw new BrowserError('bad-input', '鼠标动作无效')
    const x = numberValue(event.x)
    const y = numberValue(event.y)
    if (!inViewport(x, y)) throw new BrowserError('bad-input', '鼠标坐标无效')
    return { type, action: event.action, x, y, button: buttonOf(event.button) }
  }
  if (type === 'wheel') {
    const x = numberValue(event.x)
    const y = numberValue(event.y)
    if (!inViewport(x, y)) throw new BrowserError('bad-input', '滚动坐标无效')
    const dx = numberValue(event.deltaX)
    const dy = numberValue(event.deltaY)
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw new BrowserError('bad-input', '滚动距离无效')
    return { type, x, y, deltaX: Math.max(-1200, Math.min(1200, dx)), deltaY: Math.max(-1200, Math.min(1200, dy)) }
  }
  if (type === 'click') {
    const x = numberValue(event.x)
    const y = numberValue(event.y)
    if (!inViewport(x, y)) throw new BrowserError('bad-input', '点击坐标无效')
    return { type, x, y, button: buttonOf(event.button) }
  }
  if (type === 'key') {
    if (!['down', 'up'].includes(event.action)) throw new BrowserError('bad-input', '按键动作无效')
    if (!validKey(event.key, { combo: false })) throw new BrowserError('bad-input', '不支持的按键')
    return { type, action: event.action, key: event.key }
  }
  if (type === 'text') {
    if (typeof event.text !== 'string' || event.text.length > 4000) throw new BrowserError('bad-input', '输入文字无效')
    return { type, text: event.text }
  }
  if (type === 'navigate') {
    const target = typeof event.text === 'string' ? event.text : (typeof event.url === 'string' ? event.url : '')
    if (!isPublicUrl(target, { allowLocal })) throw new BrowserError('bad-url', BAD_URL_TEXT)
    return { type, text: target }
  }
  if (type === 'back' || type === 'forward' || type === 'reload') return { type }
  throw new BrowserError('bad-input', '不支持的输入事件')
}

function pickExecutable(candidates, log) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  log?.('没有找到 Chromium，请设置 DSHBOT_CHROMIUM 指向浏览器可执行文件')
  return ''
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function takeoverView(takeover) {
  if (!takeover) return null
  return { id: takeover.id, reason: takeover.reason, at: takeover.at }
}

function settlementView(settlement) {
  if (!settlement) return null
  return { id: settlement.id, outcome: settlement.outcome, at: settlement.at }
}

function safeUrl(page) {
  try {
    return page.url() ?? 'about:blank'
  } catch {
    return 'about:blank'
  }
}

function isClosedPage(page) {
  if (!page) return true
  try {
    return page.isClosed()
  } catch {
    return false
  }
}

export class BrowserManager {
  constructor({
    profilesDir,
    idleMs,
    humanIdleMs = 5 * 60_000,
    chromiumPath,
    candidates = [],
    sandbox = true,
    allowLocal = false,
    log = () => {},
    launch = null,
    streamV2Dots = '',
    highWaterBytes = FRAME_HIGH_WATER,
    slowViewerMs = 2_000,
    maxViewers = 8,
    inputRatePerSecond = 300,
    navCommitTimeoutMs = 10_000,
    navLoadTimeoutMs = 5_000,
    inputWaitTimeoutMs = 1_000,
  }) {
    this.profilesDir = profilesDir
    this.idleMs = idleMs
    this.humanIdleMs = Number(humanIdleMs) > 0 ? Number(humanIdleMs) : 0
    this.sandbox = sandbox
    this.allowLocal = allowLocal
    this.log = log
    this.candidates = chromiumPath ? [chromiumPath, ...candidates] : candidates
    this.executablePath = ''
    this.launchImpl = typeof launch === 'function' ? launch : null
    this.streamV2Dots = normalizeDotList(streamV2Dots)
    this.highWaterBytes = highWaterBytes
    this.slowViewerMs = slowViewerMs
    this.maxViewers = maxViewers
    this.inputRatePerSecond = inputRatePerSecond
    this.navCommitTimeoutMs = navCommitTimeoutMs
    this.navLoadTimeoutMs = navLoadTimeoutMs
    this.inputWaitTimeoutMs = inputWaitTimeoutMs
    this.sessions = new Map()
    this.pendingStarts = new Map()
    this.closing = new Map()
    this.timer = setInterval(() => this.sweep(), 30_000)
    this.timer.unref?.()
  }

  isV2(dotId) {
    return dotListIncludes(this.streamV2Dots, dotId)
  }

  session(dotId) {
    return this.sessions.get(dotId) ?? null
  }

  touch(session) {
    if (session) session.lastEventAt = Date.now()
  }

  _touch(session) {
    if (session) session.lastEventAt = Date.now()
  }

  // ---------------------------------------------------------------------------
  // Session lifecycle

  async ensure(dot) {
    const existing = this.sessions.get(dot.id)
    if (existing && !existing.closed) {
      if (!isClosedPage(existing.page)) return existing
      await this.close(dot.id)
    }
    const closing = this.closing.get(dot.id)
    if (closing) await closing.catch(() => {})
    const pending = this.pendingStarts.get(dot.id)
    if (pending) return pending
    const start = (async () => {
      const again = this.sessions.get(dot.id)
      if (again && !again.closed) return again
      return this._start(dot)
    })()
    this.pendingStarts.set(dot.id, start)
    try {
      return await start
    } finally {
      if (this.pendingStarts.get(dot.id) === start) this.pendingStarts.delete(dot.id)
    }
  }

  async _start(dot) {
    if (!this.launchImpl && !this.executablePath) {
      this.executablePath = pickExecutable(this.candidates, this.log)
      if (!this.executablePath) throw new Error('服务端没有可用的 Chromium，请设置 DSHBOT_CHROMIUM')
    }
    const profile = join(this.profilesDir, dot.id)
    await mkdir(profile, { recursive: true, mode: 0o700 })
    let context
    if (this.launchImpl) {
      context = await this.launchImpl(dot.id, profile)
    } else {
      const { chromium } = await import('playwright-core')
      context = await chromium.launchPersistentContext(profile, {
        viewport: VIEWPORT,
        executablePath: this.executablePath,
        headless: true,
        chromiumSandbox: this.sandbox,
        acceptDownloads: false,
        args: this.sandbox ? [] : ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
      })
    }
    const raced = this.sessions.get(dot.id)
    if (raced && !raced.closed) {
      await context.close?.().catch(() => {})
      return raced
    }
    const pages = context.pages?.() ?? []
    const page = pages[0] ?? (await context.newPage())
    const session = this._createSession(dot, context, page, this.isV2(dot.id))
    this.sessions.set(dot.id, session)
    this._bindContext(session)
    for (const entry of pages) this._trackPage(session, entry)
    this._trackPage(session, page)
    this._touch(session)
    this._activatePage(session, page, { initial: true })
    // Wait for the active page's CDP binding and screenshot so the first
    // viewer or agent request sees a usable page.
    await (session.pageChain ?? Promise.resolve()).catch(() => {})
    this.log(`dot ${dot.id} 浏览器已启动（profile ${dot.id}）`)
    return session
  }

  _createSession(dot, context, page, v2) {
    return {
      dotId: dot.id,
      dotInfo: { id: dot.id, name: dot.name ?? '', emoji: dot.emoji ?? '' },
      v2,
      context,
      sessionId: randomUUID(),
      mode: 'agent',
      controllerId: null,
      epoch: 1,
      document: 1,
      revision: 0,
      url: safeUrl(page),
      title: '',
      takeover: null,
      lastSettlement: null,
      settled: new Map(),
      intent: null,
      pendingClaimViewer: null,
      viewers: new Map(),
      frame: null,
      frameSeq: 0,
      appliedInputSeq: 0,
      pressedKeys: new Set(),
      pressedButtons: new Set(),
      castBinding: null,
      casting: false,
      cdp: null,
      cdpPage: null,
      cdpCleanup: [],
      mainFrameId: null,
      loaderId: null,
      page: null,
      pageStack: [],
      pageChain: Promise.resolve(),
      trackedPages: new WeakSet(),
      chain: Promise.resolve(),
      contextCleanup: [],
      closed: false,
      destroyed: false,
      finalSnapshot: null,
      lastEventAt: Date.now(),
      lastHumanInputAt: null,
      humanIdleTimer: null,
      awaitingSince: null,
      metrics: { framesCaptured: 0, framesSent: 0, droppedFrames: 0, slowDisconnects: 0 },
    }
  }

  _bindContext(session) {
    const context = session.context
    const onPage = (page) => {
      if (session.closed || !page) return
      this._trackPage(session, page)
      const index = session.pageStack.indexOf(page)
      if (index >= 0) session.pageStack.splice(index, 1)
      if (session.page !== page && !isClosedPage(page)) this._activatePage(session, page)
    }
    const onClose = () => this.forget(session.dotId, context)
    try {
      context.on?.('page', onPage)
      context.on?.('close', onClose)
      session.contextCleanup.push(() => context.off?.('page', onPage), () => context.off?.('close', onClose))
    } catch {}
  }

  _trackPage(session, page) {
    if (!page || session.trackedPages.has(page)) return
    session.trackedPages.add(page)
    try {
      page.on?.('close', () => { void this._handlePageClose(session, page) })
      page.on?.('domcontentloaded', () => { if (session.page === page) void this._refreshTitle(session, page) })
      page.on?.('load', () => { if (session.page === page) void this._refreshTitle(session, page) })
    } catch {}
  }

  _activatePage(session, page, { initial = false } = {}) {
    if (session.closed || !page) return
    const previous = session.page
    if (previous === page && !initial) return
    if (previous && previous !== page && !isClosedPage(previous)) {
      if (!session.pageStack.includes(previous)) session.pageStack.push(previous)
    }
    if (session.pageStack.includes(page)) session.pageStack.splice(session.pageStack.indexOf(page), 1)
    session.page = page
    session.loaderId = null
    session.mainFrameId = null
    session.frame = null
    if (!initial) session.document += 1
    session.url = safeUrl(page)
    session.title = ''
    if (!initial) {
      this._touch(session)
      if (session.v2) this._broadcastState(session)
      void this._releasePressed(session, previous)
      if (!session.v2) this._emitV1Nav(session)
    }
    session.pageChain = (session.pageChain ?? Promise.resolve())
      .then(async () => {
        await this._teardownCdp(session)
        if (session.closed || session.page !== page) return
        await this._bindPageCdp(session, page)
        if (session.closed || session.page !== page) return
        await this.ensureCast(session)
        await this._sendInitialFrame(session)
        await this._refreshTitle(session, page)
      })
      .catch((error) => this.log(`dot ${session.dotId} 页面绑定失败`, error))
  }

  async _handlePageClose(session, page) {
    if (session.closed) return
    const index = session.pageStack.indexOf(page)
    if (index >= 0) session.pageStack.splice(index, 1)
    if (session.page !== page) return
    const remaining = (session.context.pages?.() ?? []).filter((entry) => entry !== page && !isClosedPage(entry))
    let next = null
    while (session.pageStack.length > 0) {
      const candidate = session.pageStack.pop()
      if (remaining.includes(candidate) && !isClosedPage(candidate)) {
        next = candidate
        break
      }
    }
    if (!next) next = remaining[remaining.length - 1] ?? null
    if (!next) {
      try {
        next = await session.context.newPage()
      } catch (error) {
        this.log(`dot ${session.dotId} 无法创建空白页`, error)
        await this.close(session.dotId).catch(() => {})
        return
      }
    }
    if (session.closed) return
    if (next && session.page !== next) this._activatePage(session, next)
  }

  forget(dotId, context) {
    const session = this.sessions.get(dotId)
    if (!session || session.context !== context) return
    this.sessions.delete(dotId)
    void this._destroySession(session).catch(() => {})
  }

  _clearHumanIdle(session) {
    if (session.humanIdleTimer) {
      clearTimeout(session.humanIdleTimer)
      session.humanIdleTimer = null
    }
    session.lastHumanInputAt = null
  }

  _scheduleHumanIdle(session) {
    if (session.humanIdleTimer) {
      clearTimeout(session.humanIdleTimer)
      session.humanIdleTimer = null
    }
    if (!this.humanIdleMs || session.closed || session.mode !== 'human') {
      session.lastHumanInputAt = null
      return
    }
    const base = session.lastHumanInputAt ?? Date.now()
    session.lastHumanInputAt = base
    const remaining = Math.max(25, this.humanIdleMs - (Date.now() - base))
    session.humanIdleTimer = setTimeout(() => {
      session.humanIdleTimer = null
      void this._expireHumanIdle(session)
    }, remaining)
    session.humanIdleTimer.unref?.()
  }

  _touchHuman(session) {
    if (!session || session.closed || session.mode !== 'human') return
    session.lastHumanInputAt = Date.now()
    this._scheduleHumanIdle(session)
  }

  async _expireHumanIdle(session) {
    if (!this.humanIdleMs || session.closed || session.mode !== 'human') return
    if (this.sessions.get(session.dotId) !== session) return
    if (Date.now() - (session.lastHumanInputAt ?? Date.now()) < this.humanIdleMs) {
      this._scheduleHumanIdle(session)
      return
    }
    try {
      await this._enqueue(session, async () => {
        if (session.closed || session.mode !== 'human') return
        if (Date.now() - (session.lastHumanInputAt ?? Date.now()) < this.humanIdleMs) {
          this._scheduleHumanIdle(session)
          return
        }
        await this._releasePressed(session)
        const pending = session.takeover
        if (pending) {
          this._rememberSettlement(session, pending.id, 'given')
          session.takeover = null
        }
        this._enterAgent(session)
        this.log(`dot ${session.dotId} 用户接管超过 ${Math.round(this.humanIdleMs / 1000)} 秒无操作，已自动交还控制权`)
      })
    } catch (error) {
      this.log(`dot ${session.dotId} 无操作自动交还失败`, error)
    }
  }

  async _destroySession(session) {
    if (session.destroyed) return
    this._clearHumanIdle(session)
    session.destroyed = true
    session.closed = true
    if (!session.finalSnapshot) {
      try { session.finalSnapshot = this._stateSnapshot(session) } catch { session.finalSnapshot = null }
    }
    session.intent = null
    for (const viewer of [...session.viewers.values()]) {
      try {
        viewer.json?.({
          type: 'error',
          code: 'browser-closed',
          message: messageForCode('browser-closed'),
          state: session.finalSnapshot,
        })
      } catch {}
      viewer.closed = true
      viewer.session = null
      viewer.pendingFrame = null
      if (viewer.frameTimer) {
        clearTimeout(viewer.frameTimer)
        viewer.frameTimer = null
      }
      if (viewer.heartbeat) {
        clearInterval(viewer.heartbeat)
        viewer.heartbeat = null
      }
      try { viewer.close?.(1011, 'browser-closed') } catch {}
    }
    session.viewers.clear()
    await this._teardownCdp(session).catch(() => {})
    for (const cleanup of session.contextCleanup.splice(0)) {
      try { cleanup() } catch {}
    }
  }

  async close(dotId) {
    const active = this.closing.get(dotId)
    if (active) return active
    const session = this.sessions.get(dotId)
    if (!session) return
    this.sessions.delete(dotId)
    const work = (async () => {
      await this._destroySession(session)
      try { await session.context.close?.() } catch {}
    })()
    this.closing.set(dotId, work)
    try {
      await work
    } finally {
      if (this.closing.get(dotId) === work) this.closing.delete(dotId)
    }
  }

  sweep() {
    const now = Date.now()
    for (const [dotId, session] of this.sessions) {
      if (session.viewers.size > 0 || session.mode !== 'agent' || session.intent || session.takeover) continue
      if (now - session.lastEventAt < this.idleMs) continue
      this.log(`dot ${dotId} 空闲超时，关闭浏览器`)
      void this.close(dotId).catch(() => {})
    }
  }

  async dispose() {
    clearInterval(this.timer)
    await Promise.all([...this.sessions.keys()].map((dotId) => this.close(dotId)))
  }

  // ---------------------------------------------------------------------------
  // Page binding, navigation and frames

  async _bindPageCdp(session, page) {
    if (session.closed || session.page !== page || isClosedPage(page)) return
    let cdp
    try {
      cdp = await session.context.newCDPSession(page)
    } catch (error) {
      this.log(`dot ${session.dotId} 无法创建 CDP 会话`, error)
      return
    }
    if (session.closed || session.page !== page || isClosedPage(page)) {
      await cdp.detach?.().catch(() => {})
      return
    }
    session.cdp = cdp
    session.cdpPage = page
    session.cdpCleanup = []
    const listen = (event, handler) => {
      try {
        cdp.on(event, handler)
        session.cdpCleanup.push(() => {
          try { cdp.off?.(event, handler) } catch {}
        })
      } catch {}
    }
    listen('Page.frameNavigated', ({ frame } = {}) => {
      if (frame && !frame.parentId) this._handleMainFrameCommit(session, page, cdp, frame)
    })
    listen('Page.navigatedWithinDocument', (params = {}) => {
      if (params.frameId && session.mainFrameId && params.frameId !== session.mainFrameId) return
      this._handleSameDocNav(session, page, cdp, params.url)
    })
    try { await cdp.send('Page.enable') } catch {}
    try {
      const tree = await cdp.send('Page.getFrameTree')
      if (!session.mainFrameId) session.mainFrameId = tree?.frameTree?.frame?.id ?? null
    } catch {}
    if (session.closed || session.page !== page || session.cdp !== cdp) return
    await this.ensureCast(session)
    await this._refreshTitle(session, page)
  }

  async _teardownCdp(session) {
    await this.stopCast(session)
    for (const cleanup of session.cdpCleanup.splice(0)) {
      try { cleanup() } catch {}
    }
    const cdp = session.cdp
    session.cdp = null
    session.cdpPage = null
    session.mainFrameId = null
    if (cdp) await cdp.detach?.().catch(() => {})
  }

  _handleMainFrameCommit(session, page, cdp, frame) {
    if (session.closed || session.page !== page || session.cdp !== cdp) return
    const rawUrl = typeof frame.url === 'string' && frame.url !== '' ? frame.url : safeUrl(page)
    const loaderId = typeof frame.loaderId === 'string' && frame.loaderId !== '' ? frame.loaderId : null
    let bump = false
    if (loaderId) {
      if (session.loaderId !== loaderId) {
        session.loaderId = loaderId
        bump = true
      }
    } else if (rawUrl !== session.url) {
      bump = true
    }
    let changed = false
    if (rawUrl && rawUrl !== session.url) {
      session.url = rawUrl
      changed = true
    }
    if (bump) {
      session.document += 1
      session.frame = null
      session.title = ''
      changed = true
      this._touch(session)
      if (session.v2) this._broadcastState(session)
      else this._emitV1Nav(session)
      void this._releasePressed(session)
      void this._sendInitialFrame(session)
      void this._refreshTitle(session, page)
      return
    }
    if (changed) {
      this._touch(session)
      if (session.v2) this._broadcastState(session)
      else this._emitV1Nav(session)
      void this._refreshTitle(session, page)
    }
  }

  _handleSameDocNav(session, page, cdp, url) {
    if (session.closed || session.page !== page || session.cdp !== cdp) return
    if (typeof url !== 'string' || url === '' || url === session.url) return
    session.url = url
    this._touch(session)
    if (session.v2) this._broadcastState(session)
    else this._emitV1Nav(session)
    void this._refreshTitle(session, page)
  }

  async _refreshTitle(session, page) {
    if (session.closed || session.page !== page || isClosedPage(page)) return
    let title = ''
    let url = null
    try { title = await page.title() } catch {}
    try { url = page.url() } catch {}
    if (session.closed || session.page !== page) return
    let changed = false
    if (typeof title === 'string' && title !== session.title) {
      session.title = title.slice(0, 200)
      changed = true
    }
    if (typeof url === 'string' && url !== session.url) {
      session.url = url
      changed = true
    }
    if (!changed) return
    this._touch(session)
    if (session.v2) this._broadcastState(session)
    else this._emitV1Nav(session)
  }

  _emitV1Nav(session) {
    for (const viewer of session.viewers.values()) {
      if (viewer.kind !== 'v1' || viewer.closed) continue
      viewer.json?.({ type: 'nav', url: session.url, title: session.title })
    }
  }

  _emitV1Controller(session) {
    const controller = session.controllerId ? { id: session.controllerId, name: this.viewerName(session, session.controllerId) } : null
    for (const viewer of session.viewers.values()) {
      if (viewer.kind !== 'v1' || viewer.closed) continue
      viewer.json?.({ type: 'controller', id: controller?.id ?? null, name: controller?.name ?? null })
    }
  }

  viewerName(session, viewerId) {
    if (!session || !viewerId) return ''
    return String(session.viewers.get(viewerId)?.name ?? '')
  }

  _controllerInfo(session) {
    if (!session.controllerId) return null
    return { id: session.controllerId, name: this.viewerName(session, session.controllerId) }
  }

  _hasSubscribedViewer(session) {
    for (const viewer of session.viewers.values()) {
      if (!viewer.closed && viewer.subscribed) return true
    }
    return false
  }

  ensureCast(session) {
    if (session.closed || session.casting || !session.cdp || session.cdpPage !== session.page) return Promise.resolve()
    if (!this._hasSubscribedViewer(session)) return Promise.resolve()
    if (session.castStarting) return session.castStarting
    session.castStarting = this.startCast(session).finally(() => { session.castStarting = null })
    return session.castStarting
  }

  async startCast(session) {
    if (session.closed || session.casting || !session.cdp || session.cdpPage !== session.page) return
    if (isClosedPage(session.page)) return
    const page = session.page
    const cdp = session.cdp
    session.casting = true
    const binding = { cdp, handler: (params) => this._onScreencastFrame(session, page, cdp, params) }
    session.castBinding = binding
    try {
      cdp.on('Page.screencastFrame', binding.handler)
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 62,
        maxWidth: VIEWPORT.width,
        maxHeight: VIEWPORT.height,
        everyNthFrame: 1,
      })
      if (!session.casting || session.cdp !== cdp || session.page !== page) {
        try { await cdp.send('Page.stopScreencast') } catch {}
      }
    } catch (error) {
      session.casting = false
      if (session.castBinding === binding) session.castBinding = null
      try { cdp.off?.('Page.screencastFrame', binding.handler) } catch {}
      this.log(`dot ${session.dotId} 投屏启动失败`, error)
    }
  }

  async stopCast(session) {
    const binding = session.castBinding
    const wasCasting = session.casting
    session.casting = false
    session.castBinding = null
    if (!binding) return
    try { binding.cdp.off?.('Page.screencastFrame', binding.handler) } catch {}
    if (wasCasting) {
      try { await binding.cdp.send('Page.stopScreencast') } catch {}
    }
  }

  _makeFrame(session, jpeg) {
    session.metrics.framesCaptured += 1
    return {
      jpeg,
      document: session.document,
      epoch: session.epoch,
      frameSeq: ++session.frameSeq,
      appliedInputSeq: session.appliedInputSeq,
    }
  }

  _onScreencastFrame(session, page, cdp, params) {
    if (!params || typeof params.data !== 'string') return
    // Ack immediately: a slow viewer must never block CDP capture.
    try { cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {}) } catch {}
    if (session.closed || !session.casting || session.page !== page || session.cdp !== cdp) return
    if (session.castBinding?.cdp !== cdp) return
    const jpeg = Buffer.from(params.data, 'base64')
    const frame = this._makeFrame(session, jpeg)
    session.frame = frame
    this._touch(session)
    this._broadcastFrame(session, frame)
  }

  async _sendInitialFrame(session, target = null) {
    if (session.closed) return
    const targets = target ? [target] : [...session.viewers.values()]
    const eligible = targets.filter((viewer) => viewer && !viewer.closed && viewer.subscribed)
    if (eligible.length === 0) return
    const current = session.frame
    if (current && current.document === session.document && current.epoch === session.epoch) {
      for (const viewer of eligible) this._offerFrame(session, viewer, current, { force: true })
      return
    }
    const page = session.page
    const cdp = session.cdp
    if (!page || isClosedPage(page) || !cdp || session.cdpPage !== page) return
    const documentAtStart = session.document
    const epochAtStart = session.epoch
    let shot
    try {
      shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 62 })
    } catch {
      return
    }
    if (session.closed || session.page !== page || session.cdp !== cdp) return
    if (session.document !== documentAtStart || session.epoch !== epochAtStart) return
    if (!shot?.data) return
    const frame = this._makeFrame(session, Buffer.from(shot.data, 'base64'))
    session.frame = frame
    for (const viewer of eligible) {
      if (viewer.closed || !viewer.subscribed) continue
      this._offerFrame(session, viewer, frame, { force: true })
    }
  }

  _broadcastFrame(session, frame) {
    for (const viewer of session.viewers.values()) {
      if (viewer.closed || !viewer.subscribed) continue
      this._offerFrame(session, viewer, frame)
    }
  }

  _offerFrame(session, viewer, frame, { force = false } = {}) {
    if (!viewer || viewer.closed || !viewer.subscribed) return
    if (!force && (frame.document !== session.document || frame.epoch !== session.epoch)) return
    if (viewer.pendingFrame) {
      viewer.pendingFrame = frame
      session.metrics.droppedFrames += 1
      return
    }
    if (viewer.bufferedAmount() > this.highWaterBytes) {
      viewer.pendingFrame = frame
      if (!viewer.blockedSince) viewer.blockedSince = Date.now()
      this._scheduleFrameCheck(session, viewer)
      return
    }
    this._writeFrame(session, viewer, frame)
  }

  _writeFrame(session, viewer, frame) {
    if (!viewer || viewer.closed || !viewer.subscribed) return
    if (frame.document !== session.document || frame.epoch !== session.epoch) return
    const payload = viewer.kind === 'v2'
      ? encodeV2Frame(frame)
      : frame.jpeg
    session.metrics.framesSent += 1
    viewer.binary(payload, () => this._flushFrames(viewer))
    if (viewer.pendingFrame) this._scheduleFrameCheck(session, viewer)
  }

  _scheduleFrameCheck(session, viewer) {
    if (!viewer || viewer.closed || viewer.frameTimer) return
    viewer.frameTimer = setTimeout(() => {
      viewer.frameTimer = null
      this._flushFrames(viewer)
    }, 30)
    viewer.frameTimer.unref?.()
  }

  _flushFrames(viewer) {
    if (!viewer || viewer.closed) return
    const session = viewer.session
    if (!session || session.closed || !viewer.subscribed) {
      viewer.pendingFrame = null
      viewer.blockedSince = 0
      return
    }
    if (!viewer.pendingFrame) {
      viewer.blockedSince = 0
      return
    }
    if (viewer.bufferedAmount() > this.highWaterBytes) {
      if (!viewer.blockedSince) viewer.blockedSince = Date.now()
      if (Date.now() - viewer.blockedSince > this.slowViewerMs) {
        session.metrics.slowDisconnects += 1
        session.metrics.droppedFrames += 1
        this.log(`dot ${session.dotId} 慢速观看者 ${viewer.id} 积压超过 ${this.slowViewerMs}ms，断开重连`)
        try {
          viewer.json?.({
            type: 'error',
            code: 'slow-viewer',
            message: messageForCode('slow-viewer'),
            state: this._stateSnapshot(session),
          })
        } catch {}
        viewer.pendingFrame = null
        try { viewer.close?.(1013, 'slow-viewer') } catch {}
        this.detachViewer(session, viewer)
        return
      }
      this._scheduleFrameCheck(session, viewer)
      return
    }
    const frame = viewer.pendingFrame
    viewer.pendingFrame = null
    viewer.blockedSince = 0
    if (frame.document !== session.document || frame.epoch !== session.epoch) {
      session.metrics.droppedFrames += 1
      return
    }
    this._writeFrame(session, viewer, frame)
  }

  // ---------------------------------------------------------------------------
  // State snapshots and transitions

  _stateSnapshot(session) {
    return { type: 'state', ...this._controlView(session) }
  }

  _controlView(session) {
    return {
      sessionId: session.sessionId,
      mode: session.mode,
      controllerId: session.controllerId,
      epoch: session.epoch,
      document: session.document,
      revision: session.revision,
      url: session.url,
      title: session.title,
      viewport: { ...VIEWPORT },
      takeover: takeoverView(session.takeover),
      lastSettlement: settlementView(session.lastSettlement),
    }
  }

  stateSnapshot(dotId) {
    const session = this.sessions.get(dotId)
    if (!session || session.closed) return session?.finalSnapshot ?? null
    return this._stateSnapshot(session)
  }

  controlView(dotId) {
    const session = this.sessions.get(dotId)
    if (!session || session.closed) return null
    return this._controlView(session)
  }

  describe(dotId) {
    const session = this.sessions.get(dotId)
    if (!session || session.closed) return null
    const controller = this._controllerInfo(session)
    const base = {
      url: session.url,
      title: session.title,
      viewers: session.viewers.size,
      controller,
      protocol: session.v2 ? 'ws-v2' : 'http-v1',
    }
    if (!session.v2) return base
    return { ...base, ...this._controlView(session) }
  }

  _broadcastState(session) {
    session.revision += 1
    if (!session.v2) return
    const snapshot = this._stateSnapshot(session)
    for (const viewer of session.viewers.values()) {
      if (viewer.kind !== 'v2' || viewer.closed) continue
      viewer.json?.(snapshot)
    }
  }

  _resetInputSequences(session) {
    for (const viewer of session.viewers.values()) {
      viewer.inputEpoch = null
      viewer.inputSeq = 0
    }
    session.appliedInputSeq = 0
  }

  _enterHuman(session, viewerId) {
    session.mode = 'human'
    session.controllerId = viewerId
    session.pendingClaimViewer = null
    session.epoch += 1
    this._resetInputSequences(session)
    session.awaitingSince = Date.now()
    this._touchHuman(session)
    this._touch(session)
    this._broadcastState(session)
    if (!session.v2) this._emitV1Controller(session)
  }

  _enterWaiting(session) {
    this._clearHumanIdle(session)
    session.mode = 'waiting'
    session.controllerId = null
    session.pendingClaimViewer = null
    session.epoch += 1
    this._resetInputSequences(session)
    session.awaitingSince = Date.now()
    this._touch(session)
    this._broadcastState(session)
  }

  _enterAgent(session) {
    this._clearHumanIdle(session)
    session.mode = 'agent'
    session.controllerId = null
    session.pendingClaimViewer = null
    session.epoch += 1
    this._resetInputSequences(session)
    session.awaitingSince = null
    this._touch(session)
    this._broadcastState(session)
    if (!session.v2) this._emitV1Controller(session)
  }

  _rememberSettlement(session, id, outcome) {
    session.lastSettlement = { id, outcome, at: Date.now() }
    if (id) {
      session.settled.set(id, outcome)
      if (session.settled.size > 64) session.settled.delete(session.settled.keys().next().value)
    }
  }

  _fail(code, session, message) {
    const state = session && !session.closed ? this._stateSnapshot(session) : session?.finalSnapshot ?? undefined
    return new BrowserError(code, message, { state })
  }

  _closedError(session) {
    return new BrowserError('browser-closed', messageForCode('browser-closed'), {
      state: session?.closed ? session.finalSnapshot ?? undefined : session ? this._stateSnapshot(session) : undefined,
    })
  }

  _withState(error, session) {
    if (error instanceof BrowserError && error.state === undefined && session && !session.closed) {
      error.state = this._stateSnapshot(session)
    }
    return error
  }

  _requireVersionFields(session, expected) {
    const ok = expected && typeof expected === 'object' &&
      typeof expected.sessionId === 'string' && expected.sessionId !== '' &&
      Number.isInteger(expected.epoch) && Number.isInteger(expected.document)
    if (!ok) throw this._fail('version-required', session)
  }

  _matchVersion(session, expected) {
    if (expected.sessionId !== session.sessionId) throw this._fail('stale-session', session)
    if (expected.epoch !== session.epoch) throw this._fail('stale-epoch', session)
    if (expected.document !== session.document) throw this._fail('stale-document', session)
  }

  _assertAgentAccess(session, expected) {
    if (session.closed) throw this._closedError(session)
    this._requireVersionFields(session, expected)
    if (session.mode !== 'agent') throw this._fail('paused', session)
    this._matchVersion(session, expected)
  }

  _validViewer(session, viewer) {
    return Boolean(session && !session.closed && viewer && !viewer.closed &&
      viewer.session === session && session.viewers.get(viewer.id) === viewer)
  }

  _enqueue(session, task) {
    const run = session.chain.then(task)
    session.chain = run.then(() => {}, () => {})
    return run
  }

  _beginIntent(session, { origin, viewerId = null, requestId = null, reason = '' }) {
    this._clearHumanIdle(session)
    session.mode = 'pausing'
    session.controllerId = null
    session.pendingClaimViewer = null
    if (origin === 'model') {
      session.takeover = { id: requestId, reason, at: Date.now() }
    }
    const intent = {
      origin,
      viewerId,
      requestId,
      claimViewerId: origin === 'model' ? null : viewerId,
      cancelled: false,
      startedAt: Date.now(),
      drain: session.chain,
    }
    session.intent = intent
    this._touch(session)
    this._broadcastState(session)
    intent.done = (async () => {
      try {
        await intent.drain.catch(() => {})
        if (session.closed) throw new BrowserError('browser-closed', messageForCode('browser-closed'), { state: session.finalSnapshot ?? undefined })
        if (session.intent !== intent) throw new BrowserError('request-changed', messageForCode('request-changed'), { state: this._stateSnapshot(session) })
        if (session.mode !== 'pausing') throw new BrowserError('request-changed', messageForCode('request-changed'), { state: this._stateSnapshot(session) })
        session.intent = null
        session.pendingClaimViewer = null
        if (intent.origin === 'model') {
          if (intent.claimViewerId && session.viewers.has(intent.claimViewerId)) this._enterHuman(session, intent.claimViewerId)
          else if (!intent.cancelled) this._enterWaiting(session)
          if (intent.cancelled) {
            throw new BrowserError('request-changed', '接管请求已取消，请重新观察。', { state: this._stateSnapshot(session) })
          }
          return this._stateSnapshot(session)
        }
        if (!session.viewers.has(intent.viewerId)) {
          session.mode = 'agent'
          session.pendingClaimViewer = null
          this._broadcastState(session)
          throw new BrowserError('request-changed', '接管者已断开连接。', { state: this._stateSnapshot(session) })
        }
        this._enterHuman(session, intent.viewerId)
        return this._stateSnapshot(session)
      } catch (error) {
        if (session.intent === intent) session.intent = null
        if (error instanceof BrowserError && error.state === undefined && !session.closed) {
          error.state = this._stateSnapshot(session)
        }
        throw error
      }
    })()
    intent.done.catch(() => {})
    return intent
  }

  // ---------------------------------------------------------------------------
  // Viewer registration

  _hello(session, viewer) {
    return {
      type: 'hello',
      v: 2,
      viewerId: viewer.id,
      sessionId: session.sessionId,
      viewport: { ...VIEWPORT },
      document: session.document,
      epoch: session.epoch,
      mode: session.mode,
      controllerId: session.controllerId,
      url: session.url,
      title: session.title,
      takeover: takeoverView(session.takeover),
      revision: session.revision,
      lastSettlement: settlementView(session.lastSettlement),
    }
  }

  async attachViewer(dot, viewer) {
    const session = await this.ensure(dot)
    if (session.closed || this.sessions.get(dot.id) !== session) {
      throw new BrowserError('browser-closed', messageForCode('browser-closed'))
    }
    if (session.v2 && viewer.kind !== 'v2') {
      throw new BrowserError('upgrade-required', messageForCode('upgrade-required'))
    }
    if (!session.v2 && viewer.kind === 'v2') {
      throw new BrowserError('v2-not-enabled', messageForCode('v2-not-enabled'))
    }
    if (session.viewers.size >= this.maxViewers) {
      throw new BrowserError('too-many-viewers', messageForCode('too-many-viewers'), { state: this._stateSnapshot(session) })
    }
    viewer.session = session
    viewer.closed = false
    viewer.subscribed = viewer.subscribed !== false
    viewer.pendingFrame = null
    viewer.blockedSince = 0
    viewer.inputEpoch = null
    viewer.inputSeq = 0
    if (!viewer.ops) viewer.ops = new Map()
    session.viewers.set(viewer.id, viewer)
    this._touch(session)
    if (session.v2) {
      viewer.json(this._hello(session, viewer))
      viewer.json(this._stateSnapshot(session))
      await this.ensureCast(session)
      await this._sendInitialFrame(session, viewer)
    } else {
      viewer.json({
        type: 'hello',
        viewer: viewer.id,
        dot: session.dotInfo,
        viewport: { ...VIEWPORT },
        url: session.url,
        title: session.title,
        controller: this._controllerInfo(session),
      })
      await this.ensureCast(session)
      await this._sendInitialFrame(session, viewer)
    }
    return session
  }

  detachViewer(session, viewer) {
    if (!session || !viewer) return
    if (session.closed) {
      viewer.closed = true
      return
    }
    if (session.viewers.get(viewer.id) !== viewer) return
    session.viewers.delete(viewer.id)
    viewer.closed = true
    viewer.pendingFrame = null
    if (viewer.frameTimer) {
      clearTimeout(viewer.frameTimer)
      viewer.frameTimer = null
    }
    if (viewer.heartbeat) {
      clearInterval(viewer.heartbeat)
      viewer.heartbeat = null
    }
    const intent = session.intent
    if (intent && session.mode === 'pausing') {
      if (intent.origin === 'viewer' && intent.viewerId === viewer.id) {
        session.intent = null
        session.mode = 'agent'
        session.pendingClaimViewer = null
        this._touch(session)
        this._broadcastState(session)
        return
      }
      if (intent.origin === 'model' && intent.claimViewerId === viewer.id) {
        intent.claimViewerId = null
      }
    }
    if (session.mode === 'human' && session.controllerId === viewer.id) {
      this._clearHumanIdle(session)
      session.controllerId = null
      session.mode = 'paused'
      session.epoch += 1
      this._resetInputSequences(session)
      session.pendingClaimViewer = null
      session.awaitingSince = Date.now()
      this._touch(session)
      if (session.v2) this._broadcastState(session)
      else this._emitV1Controller(session)
      void this._releasePressed(session)
    }
    if (!this._hasSubscribedViewer(session)) void this.stopCast(session)
  }

  // ---------------------------------------------------------------------------
  // v2 viewer protocol operations (dedupe, epoch/document checks, arbitration)

  _requireOpId(message, session) {
    if (typeof message.opId !== 'string' || message.opId === '' || message.opId.length > 128) {
      throw this._fail('bad-input', session, '缺少 opId')
    }
    return message.opId
  }

  _requireEpochDocument(message, session) {
    if (!Number.isInteger(message.epoch) || !Number.isInteger(message.document)) {
      throw this._fail('bad-input', session, '缺少 epoch 或 document')
    }
  }

  async _dedupeOp(viewer, opId, task) {
    if (!viewer.ops) viewer.ops = new Map()
    if (viewer.ops.has(opId)) {
      const previous = viewer.ops.get(opId)
      return previous
    }
    const promise = task()
    promise.catch(() => {})
    viewer.ops.set(opId, promise)
    if (viewer.ops.size > 256) viewer.ops.delete(viewer.ops.keys().next().value)
    return promise
  }

  _ackFromSnapshot(opId, snapshot) {
    return {
      type: 'ack',
      opId,
      epoch: snapshot.epoch,
      mode: snapshot.mode,
      controllerId: snapshot.controllerId,
      document: snapshot.document,
      revision: snapshot.revision,
      takeover: snapshot.takeover ?? null,
      lastSettlement: snapshot.lastSettlement ?? null,
    }
  }

  async viewerTake(session, viewer, message) {
    if (!this._validViewer(session, viewer)) throw this._closedError(session)
    const opId = this._requireOpId(message, session)
    return this._dedupeOp(viewer, opId, async () => {
      try {
        this._requireEpochDocument(message, session)
        if (message.requestId !== undefined && typeof message.requestId !== 'string') {
          throw this._fail('bad-input', session, 'requestId 无效')
        }
        const mode = session.mode
        if (mode === 'human') {
          // A contending window gets `busy`, not a version lecture, once
          // another window already owns control.
          if (session.controllerId !== viewer.id) throw this._fail('busy', session)
          if (message.epoch !== session.epoch) throw this._fail('stale-epoch', session)
          if (message.document !== session.document) throw this._fail('stale-document', session)
          return this._ackFromSnapshot(opId, this._stateSnapshot(session))
        }
        if (message.epoch !== session.epoch) throw this._fail('stale-epoch', session)
        if (message.document !== session.document) throw this._fail('stale-document', session)
        if (mode === 'agent') {
          const intent = this._beginIntent(session, { origin: 'viewer', viewerId: viewer.id })
          const snapshot = await intent.done
          return this._ackFromSnapshot(opId, snapshot)
        }
        if (mode === 'pausing') {
          const intent = session.intent
          if (!intent) throw this._fail('busy', session)
          if (intent.origin === 'model') {
            if (message.requestId !== intent.requestId) throw this._fail('request-changed', session)
            if (intent.cancelled) throw this._fail('request-changed', session)
            if (intent.claimViewerId && intent.claimViewerId !== viewer.id) throw this._fail('busy', session)
            intent.claimViewerId = viewer.id
            const snapshot = await intent.done
            return this._ackFromSnapshot(opId, snapshot)
          }
          if (intent.viewerId === viewer.id) {
            const snapshot = await intent.done
            return this._ackFromSnapshot(opId, snapshot)
          }
          throw this._fail('busy', session)
        }
        if (mode === 'waiting' || mode === 'paused') {
          const pending = session.takeover
          if (pending && message.requestId !== pending.id) throw this._fail('request-changed', session)
          if (!pending && mode === 'waiting') throw this._fail('busy', session)
          this._enterHuman(session, viewer.id)
          return this._ackFromSnapshot(opId, this._stateSnapshot(session))
        }
        if (mode === 'human') {
          throw this._fail('busy', session)
        }
        throw this._fail('busy', session)
      } catch (error) {
        throw this._withState(error, session)
      }
    })
  }

  _assertGive(session, viewer, message) {
    this._requireEpochDocument(message, session)
    if (message.epoch !== session.epoch) throw this._fail('stale-epoch', session)
    if (message.document !== session.document) throw this._fail('stale-document', session)
    if (session.mode !== 'human') {
      if (session.mode === 'paused') throw this._fail('paused', session)
      throw this._fail('not-controller', session)
    }
    if (session.controllerId !== viewer.id) throw this._fail('not-controller', session)
    const pending = session.takeover
    if (pending && message.requestId !== pending.id) throw this._fail('request-changed', session)
    if (message.requestId !== undefined && typeof message.requestId !== 'string') {
      throw this._fail('bad-input', session, 'requestId 无效')
    }
  }

  async viewerGive(session, viewer, message) {
    if (!this._validViewer(session, viewer)) throw this._closedError(session)
    const opId = this._requireOpId(message, session)
    return this._dedupeOp(viewer, opId, async () => {
      try {
        this._requireEpochDocument(message, session)
        if (!Number.isInteger(message.lastSeq) || message.lastSeq < 0) throw this._fail('bad-input', session, '缺少 lastSeq')
        this._assertGive(session, viewer, message)
        const snapshot = await this._enqueue(session, async () => {
          if (session.closed) throw this._closedError(session)
          this._assertGive(session, viewer, message)
          await this._waitForInputSeq(session, message.lastSeq)
          this._assertGive(session, viewer, message)
          await this._releasePressed(session)
          const pending = session.takeover
          if (pending) {
            this._rememberSettlement(session, pending.id, 'given')
            session.takeover = null
          }
          this._enterAgent(session)
          return this._stateSnapshot(session)
        })
        return this._ackFromSnapshot(opId, snapshot)
      } catch (error) {
        throw this._withState(error, session)
      }
    })
  }

  async _waitForInputSeq(session, lastSeq) {
    if (lastSeq <= session.appliedInputSeq) return
    const deadline = Date.now() + this.inputWaitTimeoutMs
    while (Date.now() < deadline) {
      if (session.closed) throw this._closedError(session)
      if (session.appliedInputSeq >= lastSeq) return
      if (session.mode !== 'human') return
      await delay(10)
    }
    if (session.appliedInputSeq < lastSeq) {
      throw this._fail('bad-input', session, `输入尚未处理完（lastSeq ${lastSeq}，已处理 ${session.appliedInputSeq}）`)
    }
  }

  async viewerInput(session, viewer, message) {
    if (!this._validViewer(session, viewer)) throw this._closedError(session)
    const seq = message.seq
    if (!Number.isInteger(seq) || seq < 1) throw this._fail('bad-input', session, '输入序号无效')
    if (!Number.isInteger(message.epoch)) throw this._fail('bad-input', session, '缺少 epoch')
    if (!Number.isInteger(message.document)) throw this._fail('bad-input', session, '缺少 document')
    if (message.epoch !== session.epoch) throw this._fail('stale-epoch', session)
    if (message.document !== session.document) throw this._fail('stale-document', session)
    if (viewer.inputEpoch !== session.epoch) {
      viewer.inputEpoch = session.epoch
      viewer.inputSeq = 0
    }
    if (seq <= viewer.inputSeq) return { type: 'ack', seq, epoch: session.epoch }
    if (seq !== viewer.inputSeq + 1) {
      throw this._fail('bad-input', session, `输入序号不连续（期望 ${viewer.inputSeq + 1}）`)
    }
    viewer.inputSeq = seq
    try {
      return await this._enqueue(session, async () => {
        if (session.closed) throw this._closedError(session)
        if (message.epoch !== session.epoch) throw this._fail('stale-epoch', session)
        if (message.document !== session.document) throw this._fail('stale-document', session)
        if (session.mode !== 'human') {
          if (session.mode === 'paused') throw this._fail('paused', session)
          throw this._fail('not-controller', session)
        }
        if (session.controllerId !== viewer.id) throw this._fail('not-controller', session)
        const event = validateInputEvent(message.event, { allowLocal: this.allowLocal })
        this._touchHuman(session)
        try {
          await this._applyInputEvent(session, event)
        } catch (error) {
          if (error instanceof BrowserError) throw error
          if (isClosedPage(session.page)) throw this._fail('browser-closed', session)
          throw this._fail('bad-input', session, `输入执行失败：${String(error?.message ?? error).slice(0, 200)}`)
        }
        session.appliedInputSeq = Math.max(session.appliedInputSeq, seq)
        this._touch(session)
        return { type: 'ack', seq, epoch: session.epoch }
      })
    } catch (error) {
      if (error?.code === 'bad-input' && session.mode === 'human' && session.controllerId === viewer.id &&
        message.epoch === session.epoch) {
        session.appliedInputSeq = Math.max(session.appliedInputSeq, seq)
      }
      throw this._withState(error, session)
    }
  }

  async viewerSubscribe(session, viewer, message) {
    if (!this._validViewer(session, viewer)) throw this._closedError(session)
    if (typeof message.frames !== 'boolean') throw this._fail('bad-input', session, 'frames 必须是布尔值')
    viewer.subscribed = message.frames
    if (!message.frames) {
      viewer.pendingFrame = null
      if (viewer.frameTimer) {
        clearTimeout(viewer.frameTimer)
        viewer.frameTimer = null
      }
      if (!this._hasSubscribedViewer(session)) await this.stopCast(session)
    } else {
      await this.ensureCast(session)
      viewer.json?.(this._stateSnapshot(session))
      await this._sendInitialFrame(session, viewer)
    }
    if (message.opId !== undefined) {
      const opId = this._requireOpId(message, session)
      return { type: 'ack', opId }
    }
    return null
  }

  // ---------------------------------------------------------------------------
  // Agent HTTP operations (both v1 and v2)

  _assertLegacyAgentAccess(session) {
    if (session.closed) throw this._closedError(session)
    if (session.mode !== 'agent') {
      throw this._fail('controller-busy', session, '正在被人工接管，请等交还后再操作')
    }
  }

  async agentRead(dot, expected) {
    return this.agentAction(dot, { action: 'view' }, expected)
  }

  async agentAction(dot, input, expected) {
    const session = this.session(dot.id)
    if (!session || session.closed) throw this._closedError(session)
    this._assertAgentAccess(session, expected)
    const args = validatePageAction(input, { allowLocal: this.allowLocal })
    return this._enqueue(session, async () => {
      this._assertAgentAccess(session, expected)
      const page = await this._performAgentAction(session, args)
      return {
        ...page,
        sessionId: session.sessionId,
        epoch: session.epoch,
        document: session.document,
        mode: session.mode,
        viewport: { ...VIEWPORT },
        revision: session.revision,
      }
    })
  }

  async pageInfo(dotId) {
    const session = this.sessions.get(dotId)
    if (!session) throw new Error('浏览器还没启动')
    return this._enqueue(session, async () => {
      this._assertLegacyAgentAccess(session)
      return this.readPage(session)
    })
  }

  async action(dotId, input) {
    const args = validatePageAction(input, { allowLocal: this.allowLocal })
    const session = this.sessions.get(dotId)
    if (!session) throw new Error('浏览器还没启动')
    return this._enqueue(session, async () => {
      this._assertLegacyAgentAccess(session)
      return this._performAgentAction(session, args)
    })
  }

  /** Legacy unversioned navigation entry point; always checks the arbiter. */
  async navigate(dotId, rawUrl) {
    if (!isPublicUrl(rawUrl, { allowLocal: this.allowLocal })) throw new BrowserError('bad-url', BAD_URL_TEXT)
    const session = this.sessions.get(dotId)
    if (!session) throw new Error('浏览器还没启动')
    return this._enqueue(session, async () => {
      this._assertLegacyAgentAccess(session)
      const page = session.page
      if (!page || isClosedPage(page)) throw this._fail('browser-closed', session)
      await this._navigate(session, page, rawUrl, 'goto')
      return page.url()
    })
  }

  async _performAgentAction(session, args) {
    const page = session.page
    if (!page || isClosedPage(page)) throw this._fail('browser-closed', session)
    this._touch(session)
    switch (args.action) {
      case 'view':
        break
      case 'goto':
        await this._navigate(session, page, args.text, 'goto')
        break
      case 'click':
        await page.mouse.move(args.x, args.y)
        await page.mouse.click(args.x, args.y)
        break
      case 'type':
        await page.keyboard.insertText(args.text)
        break
      case 'key':
        await page.keyboard.press(args.text)
        break
      case 'scroll':
        await page.mouse.wheel(0, args.y)
        break
      case 'back':
        await this._navigate(session, page, null, 'back')
        break
      case 'forward':
        await this._navigate(session, page, null, 'forward')
        break
      case 'reload':
        await this._navigate(session, page, null, 'reload')
        break
      default:
        throw actionError('不支持的操作', 'bad-action')
    }
    const data = await this.readPage(session)
    return data
  }

  async _navigate(session, page, url, kind) {
    const options = { waitUntil: 'commit', timeout: this.navCommitTimeoutMs }
    try {
      if (kind === 'goto') await page.goto(url, options)
      else if (kind === 'back') await page.goBack(options)
      else if (kind === 'forward') await page.goForward(options)
      else if (kind === 'reload') await page.reload(options)
    } catch (error) {
      const message = String(error?.message ?? error)
      if (error?.name === 'TimeoutError' || /timeout/i.test(message)) {
        throw new BrowserError('timeout', '页面加载超时', { status: 504, state: session && !session.closed ? this._stateSnapshot(session) : undefined })
      }
      if (isClosedPage(page)) throw this._fail('browser-closed', session)
      throw error
    }
    // Bounded follow-up load observation. A slow page never holds the action
    // queue or a takeover for the full navigation timeout.
    try {
      await page.waitForLoadState?.('domcontentloaded', { timeout: this.navLoadTimeoutMs })
    } catch {}
  }

  async readPage(session) {
    const page = session?.page
    if (!page || isClosedPage(page)) throw this._fail('browser-closed', session)
    let content = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const documentAtStart = session.document
      const epochAtStart = session.epoch
      try {
        content = await page.evaluate(() => {
          const controls = []
          for (const el of document.querySelectorAll('a,button,input,textarea,select,[role=button],[contenteditable=true]')) {
            const rect = el.getBoundingClientRect()
            const x = Math.floor(rect.x + rect.width / 2)
            const y = Math.floor(rect.y + rect.height / 2)
            if (!el.contains(document.elementFromPoint(x, y)) || !rect.width || !rect.height) continue
            controls.push({
              x,
              y,
              tag: el.localName,
              label: (el.getAttribute('aria-label') || el.placeholder || el.innerText || el.type || '').slice(0, 120),
            })
            if (controls.length === 80) break
          }
          return {
            title: document.title.slice(0, 200),
            text: document.body?.innerText.slice(0, 6000) ?? '',
            controls,
          }
        })
      } catch (error) {
        if (isClosedPage(page) || session.page !== page) throw this._fail('browser-closed', session)
        if (attempt >= 2 || !/Execution context was destroyed|Cannot find context|navigation/i.test(String(error?.message ?? error))) {
          throw this._withState(error, session)
        }
        await page.waitForLoadState?.('domcontentloaded', { timeout: this.navLoadTimeoutMs }).catch(() => {})
        continue
      }
      if (session.page !== page) continue
      if (session.document === documentAtStart && session.epoch === epochAtStart) break
      await page.waitForLoadState?.('domcontentloaded', { timeout: this.navLoadTimeoutMs }).catch(() => {})
      content = null
    }
    if (!content) {
      try {
        content = await page.evaluate(() => ({
          title: document.title.slice(0, 200),
          text: document.body?.innerText.slice(0, 6000) ?? '',
          controls: [],
        }))
      } catch (error) {
        throw this._withState(error instanceof BrowserError ? error : this._fail('bad-input', session, `读取页面失败：${String(error?.message ?? error).slice(0, 200)}`), session)
      }
    }
    this._touch(session)
    const url = safeUrl(page)
    return {
      url: sanitizeUrl(url),
      title: content.title,
      text: content.text,
      controls: content.controls,
    }
  }

  // ---------------------------------------------------------------------------
  // Pause / cancel-pause (model requestTakeover and service waiters)

  async requestPause(dot, { requestId, reason, expected }) {
    if (typeof requestId !== 'string' || requestId.trim() === '' || requestId.length > 128) {
      throw new BrowserError('bad-input', '缺少 requestId')
    }
    const session = this.sessions.get(dot.id)
    if (!session || session.closed) throw this._closedError(session)
    const cleanReason = String(reason ?? '').trim().slice(0, 240) || '请检查当前网页'
    if (session.takeover && session.takeover.id === requestId) {
      if (session.intent && session.intent.origin === 'model' && session.intent.requestId === requestId) {
        try {
          return await session.intent.done
        } catch (error) {
          throw this._withState(error, session)
        }
      }
      return this._stateSnapshot(session)
    }
    if (session.settled.has(requestId)) throw this._fail('request-changed', session, '接管请求已失效，请重新观察后再试。')
    if (session.takeover) throw this._fail('request-changed', session, '已有其他接管请求在等待。')
    this._requireVersionFields(session, expected)
    if (session.mode === 'paused') throw this._fail('paused', session)
    if (session.mode !== 'agent') throw this._fail('busy', session)
    this._matchVersion(session, expected)
    const intent = this._beginIntent(session, { origin: 'model', requestId, reason: cleanReason })
    try {
      return await intent.done
    } catch (error) {
      throw this._withState(error, session)
    }
  }

  async cancelPause(dotId, requestId) {
    if (typeof requestId !== 'string' || requestId === '' || requestId.length > 128) {
      throw new BrowserError('bad-input', '缺少 requestId')
    }
    const session = this.sessions.get(dotId)
    if (!session || session.closed) return null
    const pending = session.takeover
    if (!pending) {
      if (session.settled.has(requestId)) return this._controlView(session)
      throw this._fail('request-changed', session, '接管请求已失效。')
    }
    if (pending.id !== requestId) throw this._fail('request-changed', session)
    this._rememberSettlement(session, requestId, 'cancelled')
    session.takeover = null
    const intent = session.intent
    if (intent && intent.origin === 'model' && intent.requestId === requestId) {
      if (intent.claimViewerId && session.viewers.has(intent.claimViewerId)) {
        // A human already claimed control while the in-flight action drains:
        // keep human control, only the waiting model request is cancelled.
        intent.cancelled = true
        this._broadcastState(session)
        return this._controlView(session)
      }
      session.intent = null
      session.pendingClaimViewer = null
      if (session.mode === 'pausing') {
        session.mode = 'agent'
        this._touch(session)
        this._broadcastState(session)
      }
      return this._controlView(session)
    }
    if (session.mode === 'waiting' || session.mode === 'paused') {
      this._enterAgent(session)
      return this._controlView(session)
    }
    // Human still holds control: never take it away on cancel.
    this._touch(session)
    if (session.v2) this._broadcastState(session)
    else this._emitV1Controller(session)
    return this._controlView(session)
  }

  // ---------------------------------------------------------------------------
  // Legacy v1 viewer operations (same arbiter, no version fields)

  v1TakeOver(session, viewer, name) {
    if (!session || session.closed) throw this._closedError(session)
    if (!this._validViewer(session, viewer)) throw this._closedError(session)
    if (session.mode === 'human') {
      if (session.controllerId === viewer.id) return
      throw this._fail('busy', session)
    }
    if (session.mode !== 'agent') throw this._fail('busy', session)
    viewer.name = String(name ?? '').slice(0, 40)
    this._enterHuman(session, viewer.id)
  }

  async v1Release(session, viewer) {
    if (!session || session.closed) throw this._closedError(session)
    if (!this._validViewer(session, viewer)) throw this._closedError(session)
    if (session.mode !== 'human' || session.controllerId !== viewer.id) return false
    const snapshot = await this._enqueue(session, async () => {
      if (session.mode !== 'human' || session.controllerId !== viewer.id) return false
      await this._releasePressed(session)
      this._enterAgent(session)
      return true
    })
    return snapshot
  }

  async v1Navigate(session, viewer, rawUrl) {
    if (!session || session.closed) throw this._closedError(session)
    if (!isPublicUrl(rawUrl, { allowLocal: this.allowLocal })) throw new BrowserError('bad-url', BAD_URL_TEXT)
    return this._enqueue(session, async () => {
      if (!this._validViewer(session, viewer)) throw this._closedError(session)
      if (session.mode !== 'human' || session.controllerId !== viewer.id) throw this._fail('not-controller', session)
      const page = session.page
      if (!page || isClosedPage(page)) throw this._fail('browser-closed', session)
      this._touchHuman(session)
      await this._navigate(session, page, rawUrl, 'goto')
      return page.url()
    })
  }

  async v1Input(session, viewer, message) {
    if (!session || session.closed) throw this._closedError(session)
    return this._enqueue(session, async () => {
      if (!this._validViewer(session, viewer)) throw this._closedError(session)
      if (session.mode !== 'human' || session.controllerId !== viewer.id) throw this._fail('not-controller', session)
      const page = session.page
      if (!page || isClosedPage(page)) throw this._fail('browser-closed', session)
      this._touchHuman(session)
      this._touch(session)
      await this._applyLegacyInput(session, page, message)
    })
  }

  async _applyLegacyInput(session, page, message) {
    const type = typeof message?.type === 'string' ? message.type : ''
    const buttonOf = (raw) => (raw === 'right' ? 'right' : raw === 'middle' ? 'middle' : 'left')
    if (type === 'mouse') {
      const x = numberValue(message.x)
      const y = numberValue(message.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) return
      if (!inViewport(x, y)) return
      await page.mouse.move(x, y)
      const button = buttonOf(message.button)
      if (message.action === 'down') {
        await page.mouse.down({ button })
        session.pressedButtons.add(button)
      }
      if (message.action === 'up') {
        await page.mouse.up({ button })
        session.pressedButtons.delete(button)
      }
      return
    }
    if (type === 'wheel') {
      const x = numberValue(message.x)
      const y = numberValue(message.y)
      if (inViewport(x, y)) await page.mouse.move(x, y)
      const dx = Math.max(-1200, Math.min(1200, Number(message.deltaX) || 0))
      const dy = Math.max(-1200, Math.min(1200, Number(message.deltaY) || 0))
      await page.mouse.wheel(dx, dy)
      return
    }
    if (type === 'key') {
      const key = typeof message.key === 'string' ? message.key : ''
      if (!validKey(key, { combo: false })) return
      if (message.action === 'down') {
        await page.keyboard.down(key)
        session.pressedKeys.add(key)
      }
      if (message.action === 'up') {
        await page.keyboard.up(key)
        session.pressedKeys.delete(key)
      }
      return
    }
    if (type === 'text') {
      const text = typeof message.text === 'string' ? message.text.slice(0, 4000) : ''
      if (text) await page.keyboard.insertText(text)
      return
    }
    if (type === 'click') {
      const x = numberValue(message.x)
      const y = numberValue(message.y)
      if (!inViewport(x, y)) return
      await page.mouse.move(x, y)
      await page.mouse.click(x, y, { button: buttonOf(message.button) })
      return
    }
    if (type === 'keypress') {
      const key = typeof message.text === 'string' ? message.text : ''
      if (!ACTION_KEYS.includes(key)) return
      await page.keyboard.press(key)
      return
    }
    if (type === 'back') { await this._navigate(session, page, null, 'back'); return }
    if (type === 'forward') { await this._navigate(session, page, null, 'forward'); return }
    if (type === 'reload') { await this._navigate(session, page, null, 'reload'); return }
  }

  async _applyInputEvent(session, event) {
    const page = session.page
    if (!page || isClosedPage(page)) throw this._fail('browser-closed', session)
    this._touch(session)
    switch (event.type) {
      case 'mouse': {
        // Move to the event coordinate before pressing or releasing (the v1
        // implementation ignored down/up coordinates).
        await page.mouse.move(event.x, event.y)
        if (event.action === 'down') {
          await page.mouse.down({ button: event.button })
          session.pressedButtons.add(event.button)
        } else if (event.action === 'up') {
          await page.mouse.up({ button: event.button })
          session.pressedButtons.delete(event.button)
        }
        break
      }
      case 'wheel':
        await page.mouse.move(event.x, event.y)
        await page.mouse.wheel(event.deltaX, event.deltaY)
        break
      case 'click':
        await page.mouse.move(event.x, event.y)
        await page.mouse.click(event.x, event.y, { button: event.button })
        break
      case 'key':
        if (event.action === 'down') {
          await page.keyboard.down(event.key)
          session.pressedKeys.add(event.key)
        } else {
          await page.keyboard.up(event.key)
          session.pressedKeys.delete(event.key)
        }
        break
      case 'text':
        if (event.text) await page.keyboard.insertText(event.text)
        break
      case 'navigate':
        await this._navigate(session, page, event.text, 'goto')
        break
      case 'back':
        await this._navigate(session, page, null, 'back')
        break
      case 'forward':
        await this._navigate(session, page, null, 'forward')
        break
      case 'reload':
        await this._navigate(session, page, null, 'reload')
        break
      default:
        throw new BrowserError('bad-input', '不支持的输入事件')
    }
  }

  async _releasePressed(session, page = session.page) {
    const keys = [...session.pressedKeys].reverse()
    const buttons = [...session.pressedButtons]
    session.pressedKeys.clear()
    session.pressedButtons.clear()
    if (!page || isClosedPage(page)) return
    for (const key of keys) {
      try { await page.keyboard.up(key) } catch {}
    }
    for (const button of buttons) {
      try { await page.mouse.up({ button }) } catch {}
    }
  }
}

function encodeV2Frame(frame) {
  const header = Buffer.alloc(16)
  header.writeUInt32BE(frame.document >>> 0, 0)
  header.writeUInt32BE(frame.epoch >>> 0, 4)
  header.writeUInt32BE(frame.frameSeq >>> 0, 8)
  header.writeUInt32BE(frame.appliedInputSeq >>> 0, 12)
  return Buffer.concat([header, frame.jpeg])
}
