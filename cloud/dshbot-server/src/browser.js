import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { VIEWPORT } from './config.js'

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
export function isPublicUrl(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
  if (!url.hostname || BLOCKED_NAMES.test(url.hostname)) return false
  if (privateAddress(url.hostname)) return false
  return true
}

function pickExecutable(candidates, log) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  log?.('没有找到 Chromium，请设置 DSHBOT_CHROMIUM 指向浏览器可执行文件')
  return ''
}

function send(ws, payload) {
  if (ws.readyState !== 1) return
  try {
    ws.send(payload)
  } catch {}
}

export class BrowserManager {
  constructor({ profilesDir, idleMs, chromiumPath, candidates = [], sandbox = true, log = () => {} }) {
    this.profilesDir = profilesDir
    this.idleMs = idleMs
    this.sandbox = sandbox
    this.log = log
    this.candidates = chromiumPath ? [chromiumPath, ...candidates] : candidates
    this.executablePath = ''
    this.sessions = new Map()
    this.timer = setInterval(() => this.sweep(), 30_000)
    this.timer.unref?.()
  }

  session(dotId) {
    return this.sessions.get(dotId) ?? null
  }

  broadcast(session, payload) {
    for (const viewer of session.viewers) send(viewer, payload)
  }

  emit(session, event) {
    this.broadcast(session, JSON.stringify(event))
  }

  async ensure(dot) {
    const existing = this.sessions.get(dot.id)
    if (existing) {
      if (!existing.page.isClosed()) return existing
      await this.close(dot.id)
    }
    if (!this.executablePath) this.executablePath = pickExecutable(this.candidates, this.log)
    if (!this.executablePath) throw new Error('服务端没有可用的 Chromium，请设置 DSHBOT_CHROMIUM')

    const { chromium } = await import('playwright-core')
    const profile = join(this.profilesDir, dot.id)
    await mkdir(profile, { recursive: true, mode: 0o700 })
    const context = await chromium.launchPersistentContext(profile, {
      viewport: VIEWPORT,
      executablePath: this.executablePath,
      headless: true,
      chromiumSandbox: this.sandbox,
      acceptDownloads: false,
      args: this.sandbox ? [] : ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    })
    const page = context.pages()[0] ?? (await context.newPage())
    const session = {
      dotId: dot.id,
      context,
      page,
      cdp: null,
      casting: false,
      viewers: new Set(),
      controller: null,
      lastEventAt: Date.now(),
      url: 'about:blank',
      title: '',
    }
    this.sessions.set(dot.id, session)
    context.on('close', () => this.forget(dot.id, context))
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return
      session.url = frame.url()
      session.lastEventAt = Date.now()
      this.emit(session, { type: 'nav', url: session.url, title: session.title })
    })
    page.on('domcontentloaded', async () => {
      session.url = page.url()
      session.title = await page.title().catch(() => '')
      this.emit(session, { type: 'nav', url: session.url, title: session.title })
    })
    this.log(`dot ${dot.id} 浏览器已启动（profile ${dot.id}）`)
    return session
  }

  forget(dotId, context) {
    const session = this.sessions.get(dotId)
    if (!session || session.context !== context) return
    this.sessions.delete(dotId)
    for (const viewer of session.viewers) {
      send(viewer, JSON.stringify({ type: 'error', code: 'browser-closed', message: '远端浏览器已关闭' }))
    }
    session.viewers.clear()
  }

  async attach(viewer, dot) {
    const session = await this.ensure(dot)
    session.viewers.add(viewer)
    session.lastEventAt = Date.now()
    send(viewer, JSON.stringify({
      type: 'hello',
      viewer: viewer.clientId,
      dot: { id: dot.id, name: dot.name, emoji: dot.emoji ?? '' },
      viewport: VIEWPORT,
      url: session.url,
      title: session.title,
      controller: session.controller ? { id: session.controller.id, name: session.controller.name } : null,
    }))
    await this.startCast(session)
    return session
  }

  detach(dotId, viewer) {
    const session = this.sessions.get(dotId)
    if (!session) return
    session.viewers.delete(viewer)
    if (session.controller?.id === viewer.clientId) session.controller = null
    if (session.viewers.size === 0) {
      session.controller = null
      this.stopCast(session).catch(() => {})
    }
  }

  async startCast(session) {
    if (session.casting || session.page.isClosed()) return
    session.casting = true
    try {
      const cdp = session.cdp ?? (await session.context.newCDPSession(session.page))
      session.cdp = cdp
      cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
        session.lastEventAt = Date.now()
        const frame = Buffer.from(data, 'base64')
        for (const viewer of session.viewers) send(viewer, frame)
        cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
      })
      await cdp.send('Page.enable')
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 62,
        maxWidth: VIEWPORT.width,
        maxHeight: VIEWPORT.height,
        everyNthFrame: 1,
      })
      await this.primeFrame(session)
    } catch (error) {
      session.casting = false
      throw error
    }
  }

  /** 截一张图先铺上去，页面没变化时客户端也不会空白。 */
  async primeFrame(session) {
    try {
      const shot = await session.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 62 })
      const frame = Buffer.from(shot.data, 'base64')
      for (const viewer of session.viewers) send(viewer, frame)
    } catch {}
  }

  async stopCast(session) {
    if (!session.casting || !session.cdp) return
    session.casting = false
    await session.cdp.send('Page.stopScreencast').catch(() => {})
  }

  touch(session) {
    session.lastEventAt = Date.now()
  }

  takeOver(session, clientId, name) {
    session.controller = { id: clientId, name, at: Date.now() }
    this.emit(session, { type: 'controller', id: clientId, name })
  }

  release(session, clientId) {
    if (session.controller?.id !== clientId) return false
    session.controller = null
    this.emit(session, { type: 'controller', id: null, name: null })
    return true
  }

  async navigate(dotId, rawUrl) {
    const session = this.sessions.get(dotId)
    if (!session) throw new Error('浏览器还没启动')
    if (!isPublicUrl(rawUrl)) throw new Error('只允许打开公网 http(s) 地址')
    await session.page.goto(rawUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    return session.page.url()
  }

  /** Text and pointer input, accepted only from whoever holds control. */
  async input(session, clientId, message) {
    if (session.page.isClosed()) return false
    if (session.controller?.id !== clientId) return false
    const { page } = session
    this.touch(session)
    switch (message.type) {
      case 'mouse': {
        const x = Number(message.x)
        const y = Number(message.y)
        if (!Number.isFinite(x) || !Number.isFinite(y)) return
        if (message.action === 'move') await page.mouse.move(x, y)
        if (message.action === 'down') await page.mouse.down({ button: message.button === 'right' ? 'right' : 'left' })
        if (message.action === 'up') await page.mouse.up({ button: message.button === 'right' ? 'right' : 'left' })
        return
      }
      case 'wheel': {
        const dx = Number(message.deltaX) || 0
        const dy = Number(message.deltaY) || 0
        await page.mouse.wheel(dx, dy)
        return
      }
      case 'key': {
        const key = typeof message.key === 'string' ? message.key : ''
        if (!key) return
        if (message.action === 'down') await page.keyboard.down(key)
        if (message.action === 'up') await page.keyboard.up(key)
        return
      }
      case 'text': {
        const text = typeof message.text === 'string' ? message.text.slice(0, 4000) : ''
        if (text) await page.keyboard.insertText(text)
        return
      }
      default:
    }
  }

  async close(dotId) {
    const session = this.sessions.get(dotId)
    if (!session) return
    this.sessions.delete(dotId)
    await this.stopCast(session).catch(() => {})
    await session.context.close().catch(() => {})
  }

  sweep() {
    const now = Date.now()
    for (const [dotId, session] of this.sessions) {
      if (session.viewers.size > 0 || session.controller) continue
      if (now - session.lastEventAt < this.idleMs) continue
      this.log(`dot ${dotId} 空闲超时，关闭浏览器`)
      this.close(dotId).catch(() => {})
    }
  }

  async dispose() {
    clearInterval(this.timer)
    await Promise.all([...this.sessions.keys()].map((dotId) => this.close(dotId)))
  }
}
