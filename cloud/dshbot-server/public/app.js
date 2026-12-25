const $ = (id) => document.getElementById(id)

const state = {
  key: '',
  me: null,
  dots: [],
  active: null,
  ws: null,
  controller: null,
  viewport: { width: 1280, height: 800 },
  clientId: null,
  ping: null,
  retry: null,
}

function show(view) {
  $('login').hidden = view !== 'login'
  $('app').hidden = view !== 'app'
}

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(path, {
    method,
    headers: {
      authorization: `Bearer ${state.key}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`)
  return data
}

function setStatus(text, live = false) {
  const node = $('status')
  node.textContent = text
  node.classList.toggle('live', live)
}

function setHint(text) {
  $('hint').textContent = text
}

function renderDshbot() {
  const list = $('dot-list')
  list.replaceChildren()
  for (const dot of state.dots) {
    const item = document.createElement('li')
    const button = document.createElement('button')
    button.className = 'dot-item'
    button.type = 'button'
    button.setAttribute('aria-current', String(state.active?.id === dot.id))
    const emoji = document.createElement('span')
    emoji.className = 'dot-emoji'
    emoji.textContent = dot.emoji || '●'
    const label = document.createElement('span')
    label.textContent = dot.name
    button.append(emoji, label)
    button.addEventListener('click', () => selectDot(dot).catch((error) => setHint(error.message)))
    item.append(button)
    list.append(item)
  }
}

function setController(controller) {
  state.controller = controller
  const mine = Boolean(controller && controller.id === state.clientId)
  $('takeover').disabled = !state.active || mine
  $('release').hidden = !mine
  $('screen').classList.toggle('live', mine)
  if (!state.active) return
  if (mine) setHint('你正在接管：点击和输入会直接作用在远端浏览器上。做完点「交还」，5 分钟无操作也会自动交还。')
  else if (controller) setHint(`另一台设备（${controller.name || '未命名'}）正在控制这个浏览器，你只能看。`)
  else setHint('查看模式：画面实时，操作需要先接管。')
}

function canvasPoint(event) {
  const canvas = $('screen')
  const rect = canvas.getBoundingClientRect()
  return {
    x: Math.round((event.clientX - rect.left) * (state.viewport.width / rect.width)),
    y: Math.round((event.clientY - rect.top) * (state.viewport.height / rect.height)),
  }
}

function send(message) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return false
  state.ws.send(JSON.stringify(message))
  return true
}

let pendingFrame = null
let drawing = false

async function drawFrame(buffer) {
  pendingFrame = buffer
  if (drawing) return
  drawing = true
  try {
    while (pendingFrame) {
      const current = pendingFrame
      pendingFrame = null
      const bitmap = await createImageBitmap(new Blob([current], { type: 'image/jpeg' }))
      const canvas = $('screen')
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width
        canvas.height = bitmap.height
      }
      canvas.getContext('2d').drawImage(bitmap, 0, 0)
      bitmap.close?.()
    }
  } catch {
    // 单帧解码失败就丢掉，下一帧会补上
  } finally {
    drawing = false
  }
}

function handleEvent(event) {
  if (event.type === 'hello') {
    state.viewport = event.viewport ?? state.viewport
    state.clientId = event.viewer
    $('empty').hidden = true
    $('url-input').value = event.url === 'about:blank' ? '' : event.url
    $('dot-name').textContent = event.dot.name
    $('dot-emoji').textContent = event.dot.emoji || '●'
    setController(event.controller)
    setStatus('已连接', true)
  } else if (event.type === 'nav') {
    if (event.url && event.url !== 'about:blank') $('url-input').value = event.url
  } else if (event.type === 'controller') {
    setController(event.id ? { id: event.id, name: event.name } : null)
  } else if (event.type === 'error') {
    setHint(event.message ?? event.code)
  }
}

function disconnect() {
  clearInterval(state.ping)
  state.ping = null
  clearTimeout(state.retry)
  state.retry = null
  if (state.ws) {
    state.ws.onclose = null
    state.ws.close()
    state.ws = null
  }
  setStatus('未连接')
}

async function connect(dot) {
  disconnect()
  setStatus('启动中…')
  await api(`/api/dots/${dot.id}/start`, { method: 'POST' })
  const { ticket } = await api(`/api/dots/${dot.id}/ticket`, { method: 'POST' })
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws'
  const ws = new WebSocket(`${protocol}://${location.host}/ws?ticket=${encodeURIComponent(ticket)}`)
  ws.binaryType = 'arraybuffer'
  state.ws = ws

  ws.addEventListener('message', (message) => {
    if (typeof message.data === 'string') {
      try {
        handleEvent(JSON.parse(message.data))
      } catch {}
      return
    }
    drawFrame(message.data)
  })
  ws.addEventListener('close', () => {
    if (state.ws !== ws) return
    setStatus('已断开')
    state.retry = setTimeout(() => {
      if (state.active?.id === dot.id) connect(dot).catch(() => {})
    }, 3000)
  })
  state.ping = setInterval(() => send({ type: 'ping' }), 20_000)
}

async function selectDot(dot) {
  state.active = dot
  $('empty').hidden = false
  $('empty').textContent = '正在启动云端浏览器…'
  renderDshbot()
  $('go').disabled = false
  await connect(dot)
}

async function refreshDshbot() {
  const { dots } = await api('/api/dots')
  state.dots = dots
  renderDshbot()
  if (state.active) {
    state.active = dots.find((dot) => dot.id === state.active.id) ?? null
    if (!state.active) {
      disconnect()
      $('empty').hidden = false
      $('empty').textContent = '选一个 dot，它的云端浏览器会在这里出现。'
      $('dot-name').textContent = '选择一个 dot'
      $('dot-emoji').textContent = ''
    }
  }
}

async function login(key) {
  state.key = key
  state.me = await api('/api/me')
  $('key-label').textContent = `${state.me.key.name} · ${state.me.key.scope === 'admin' ? '管理员' : '设备'}`
  sessionStorage.setItem('dshbot-key', key)
  await refreshDshbot()
  show('app')
}

function wire() {
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    const key = $('key-input').value.trim()
    $('login-error').hidden = true
    try {
      await login(key)
    } catch (error) {
      $('login-error').textContent = error.message
      $('login-error').hidden = false
    }
  })

  $('logout').addEventListener('click', () => {
    sessionStorage.removeItem('dshbot-key')
    location.reload()
  })

  $('new-dot').addEventListener('click', async () => {
    const name = prompt('给这个 dot 起个名字')
    if (!name) return
    try {
      await api('/api/dots', { method: 'POST', body: { name } })
      await refreshDshbot()
    } catch (error) {
      setHint(error.message)
    }
  })

  $('takeover').addEventListener('click', () => {
    if (!state.active || state.clientId === state.controller?.id) return
    send({ type: 'takeover', name: state.me?.key?.name ?? '' })
  })

  $('release').addEventListener('click', () => send({ type: 'release' }))

  $('go').addEventListener('click', () => {
    const url = $('url-input').value.trim()
    if (!url) return
    send({ type: 'navigate', url })
  })

  $('url-input').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    $('go').click()
  })

  const canvas = $('screen')
  let lastMove = 0
  canvas.addEventListener('pointermove', (event) => {
    if (state.clientId !== state.controller?.id) return
    const now = performance.now()
    if (now - lastMove < 33) return
    lastMove = now
    const { x, y } = canvasPoint(event)
    send({ type: 'mouse', action: 'move', x, y })
  })
  canvas.addEventListener('pointerdown', (event) => {
    canvas.focus()
    const { x, y } = canvasPoint(event)
    send({ type: 'mouse', action: 'down', x, y, button: event.button === 2 ? 'right' : 'left' })
  })
  canvas.addEventListener('pointerup', (event) => {
    const { x, y } = canvasPoint(event)
    send({ type: 'mouse', action: 'up', x, y, button: event.button === 2 ? 'right' : 'left' })
  })
  canvas.addEventListener('contextmenu', (event) => event.preventDefault())
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault()
    const { x, y } = canvasPoint(event)
    send({ type: 'wheel', x, y, deltaX: Math.round(event.deltaX), deltaY: Math.round(event.deltaY) })
  }, { passive: false })
  canvas.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key === 'Tab' || event.key === 'Escape') return
    event.preventDefault()
    if (event.key.length === 1) send({ type: 'text', text: event.key })
    else send({ type: 'key', action: 'down', key: event.key })
  })
  canvas.addEventListener('keyup', (event) => {
    if (event.key.length === 1) return
    send({ type: 'key', action: 'up', key: event.key })
  })
  canvas.addEventListener('paste', (event) => {
    event.preventDefault()
    const text = event.clipboardData?.getData('text/plain')
    if (text) send({ type: 'text', text })
  })
}

async function boot() {
  wire()
  $('empty').hidden = false
  const saved = sessionStorage.getItem('dshbot-key')
  if (!saved) return show('login')
  try {
    await login(saved)
  } catch {
    sessionStorage.removeItem('dshbot-key')
    show('login')
  }
}

boot()
