import { EventEmitter } from 'node:events'

/**
 * Deterministic stand-in for Playwright's persistent context used by the
 * dshbot-server core/agent tests. It implements the small surface
 * BrowserManager touches: pages, CDP sessions, mouse/keyboard and navigation.
 */
export class FakeCdp extends EventEmitter {
  constructor(context, page) {
    super()
    this.context = context
    this.page = page
    this.detached = false
    this.methods = []
    this.acked = []
    this.screencasting = false
    this.screencastOptions = null
    this.screenshots = 0
  }

  async send(method, params = {}) {
    this.methods.push([method, params])
    switch (method) {
      case 'Page.enable':
        return {}
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: `frame-${this.page.id}` } } }
      case 'Page.startScreencast':
        this.screencasting = true
        this.screencastOptions = params
        return {}
      case 'Page.stopScreencast':
        this.screencasting = false
        return {}
      case 'Page.captureScreenshot':
        this.screenshots += 1
        return { data: this.context.nextScreenshot().toString('base64') }
      case 'Page.screencastFrameAck':
        this.acked.push(params.sessionId)
        return {}
      default:
        return {}
    }
  }

  async detach() {
    this.detached = true
  }

  emitFrame(data = Buffer.from('fake-cast-frame'), sessionId = 'cast-1') {
    this.emit('Page.screencastFrame', {
      data: Buffer.isBuffer(data) ? data.toString('base64') : data,
      sessionId,
    })
  }

  emitCommit(url, loaderId) {
    this.emit('Page.frameNavigated', {
      frame: { id: `frame-${this.page.id}`, url, loaderId: loaderId ?? this.context.nextLoaderId() },
    })
  }
}

export class FakePage extends EventEmitter {
  constructor(context, { url = 'about:blank', title = '', text = '', controls = [] } = {}) {
    super()
    this.id = context.nextPageId()
    this.context = context
    this._url = url
    this._title = title
    this._text = text
    this._controls = controls
    this._closed = false
    this.navigations = []
    this.evaluateError = null
    this.mouse = makeMouseRecorder()
    this.keyboard = makeKeyboardRecorder()
  }

  url() {
    return this._url
  }

  title() {
    return this._title
  }

  isClosed() {
    return this._closed
  }

  context() {
    return this.context
  }

  async evaluate() {
    if (this.evaluateError) {
      const error = this.evaluateError
      if (this.evaluateErrorOnce) this.evaluateError = null
      throw error
    }
    return { title: this._title, text: this._text, controls: this._controls }
  }

  async waitForLoadState() {}

  async goBack(options) {
    return this._navigate('back', null, options)
  }

  async goForward(options) {
    return this._navigate('forward', null, options)
  }

  async reload(options) {
    return this._navigate('reload', null, options)
  }

  async goto(url, options) {
    if (this.navError) {
      const error = this.navError
      this.navError = null
      throw error
    }
    return this._navigate('goto', url, options)
  }

  async _navigate(kind, url, options = {}) {
    this.navigations.push({ kind, url: url ?? this._url, options })
    if (options.waitUntil === 'commit') {
      const target = kind === 'goto' ? url : this._url
      this._url = target
      const cdp = this.context.cdpFor(this)
      const loaderId = this.context.nextLoaderId()
      if (cdp) cdp.emitCommit(target, loaderId)
      this.emit('domcontentloaded')
      return null
    }
    this._url = kind === 'goto' ? url : this._url
    this.emit('domcontentloaded')
    return null
  }

  async close() {
    if (this._closed) return
    this._closed = true
    const index = this.context._pages.indexOf(this)
    if (index >= 0) this.context._pages.splice(index, 1)
    this.emit('close')
  }
}

function makeMouseRecorder() {
  const events = []
  return {
    events,
    async move(x, y) { events.push({ type: 'move', x, y }) },
    async down(options = {}) { events.push({ type: 'down', button: options.button ?? 'left' }) },
    async up(options = {}) { events.push({ type: 'up', button: options.button ?? 'left' }) },
    async click(x, y, options = {}) { events.push({ type: 'click', x, y, button: options.button ?? 'left' }) },
    async wheel(dx, dy) { events.push({ type: 'wheel', dx, dy }) },
  }
}

function makeKeyboardRecorder() {
  const events = []
  return {
    events,
    async insertText(text) { events.push({ type: 'text', text }) },
    async press(key) { events.push({ type: 'press', key }) },
    async down(key) { events.push({ type: 'down', key }) },
    async up(key) { events.push({ type: 'up', key }) },
  }
}

export class FakeContext extends EventEmitter {
  constructor(options = {}) {
    super()
    this._pages = []
    this._cdps = new Map()
    this._pageCounter = 0
    this._screenshotCounter = 0
    this._loaderCounter = 0
    this.closed = false
    this.options = options
    const initial = Math.max(1, options.initialPages ?? 1)
    for (let index = 0; index < initial; index += 1) this._pages.push(new FakePage(this))
    if (typeof options.setupContext === 'function') options.setupContext(this)
  }

  nextPageId() {
    this._pageCounter += 1
    return this._pageCounter
  }

  nextScreenshot() {
    this._screenshotCounter += 1
    return Buffer.from(`fake-jpeg-${this._screenshotCounter}`)
  }

  nextLoaderId() {
    this._loaderCounter += 1
    return `loader-${this._loaderCounter}`
  }

  pages() {
    return this._pages.filter((page) => !page.isClosed())
  }

  async newPage() {
    const page = new FakePage(this)
    this._pages.push(page)
    this.emit('page', page)
    return page
  }

  async newCDPSession(page) {
    const cdp = new FakeCdp(this, page)
    this._cdps.set(page, cdp)
    return cdp
  }

  cdpFor(page) {
    return this._cdps.get(page)
  }

  async close() {
    if (this.closed) return
    this.closed = true
    for (const page of this._pages) page._closed = true
    this.emit('close')
  }
}

/** Build a BrowserManager `launch` override that counts launches. */
export function createFakeLaunch(options = {}) {
  const contexts = []
  const launches = []
  const launch = async (dotId, profile) => {
    launches.push({ dotId, profile })
    const context = new FakeContext(options)
    contexts.push(context)
    if (typeof options.onLaunch === 'function') await options.onLaunch(context, dotId)
    return context
  }
  return { launch, contexts, launches }
}
