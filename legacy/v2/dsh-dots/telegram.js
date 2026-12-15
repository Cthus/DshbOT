import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { flowCards, grantStamp } from './telegram-flows.js'
import { exportTickets } from './telegram-files.js'
import { isAbsolute, parse, resolve } from 'node:path'

const short = id => id.replace(/^dot-(task-)?/, '').slice(0, 8)
const label = { running: '进行中', done: '已完成', cancelled: '已停止', error: '失败' }
const help = [
  '/dots 查看已授权的 Dot',
  '/use 编号 切换默认 Dot，之后直接发送任务',
  '/run 编号 任务内容',
  '/tasks 查看最近的私聊任务',
  '/flows 查看已共享的工作流',
  '/takeovers 查看等待接管的云浏览器',
  '/reply 任务编号 补充要求',
  '也可直接回复一条任务回执以继续同一会话',
  '/result 任务编号 [页码]',
  '/files 任务编号 查看交付物，/file 取件码 下载',
  '/stop 任务编号',
].join('\n')

function binding(token, user) {
  return createHash('sha256').update(token.split(':')[0] + '/' + user).digest('hex')
}

function page(task, number = 1) {
  const result = Array.from(task.result || '（没有文本结果）')
  const total = Math.max(1, Math.ceil(result.length / 1800))
  if (!Number.isInteger(number) || number < 1 || number > total) return '页码范围 1–' + total
  const id = short(task.id)
  const header = '#' + id + ' · ' + label[task.status]
  if (task.status !== 'done') return header + (task.status === 'error' ? '，请在 Dots 内查看详情。' : '')
  return header + ' · ' + number + '/' + total + '\n' + result.slice(1800 * (number - 1), 1800 * number).join('') +
    (number < total ? '\n下一页 /result ' + id + ' ' + (number + 1) : '')
}

function unique(list, code) {
  const matches = list.filter(item => short(item.id) === code)
  return matches.length === 1 ? matches[0] : undefined
}

function webOrigin(value) {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(value)) return
  try { return new URL(value).origin } catch { return }
}

export function telegramBridge({ configPath, state, persist, dispatch, reply, cancel, workflow, takeover = () => null, request = fetch }) {
  let config
  let controller
  let loop
  let disposed = false
  let health = { status: 'off' }
  const enabled = dot => !!config && dot?.telegram?.binding === config.binding
  const allowed = () => state().dots.filter(enabled)
  const cards = flowCards({ state, allowed, command: workflow, secret: () => config.token })
  function subscription(body) {
    if (body.notifyTelegram !== true) return undefined
    const stamp = grantStamp(body.steps, allowed())
    if (!stamp) throw Error('请先为工作流中的所有 Dot 授权 Telegram 私聊')
    return stamp
  }
  const authorized = task => task.telegram && allowed().some(dot =>
    dot.id === task.dotId && dot.telegram.grant === task.telegram.grant)
  const inbox = () => state().telegram
  const tickets = exportTickets()
  const info = () => ({ ...health, configured: !!config, account: config ? '…' + config.user.slice(-4) : null, dotIds: allowed().map(dot => dot.id),
    fileReturn: !!config?.root, takeoverLinks: !!config?.web, pending: inbox()?.outbox?.length ?? 0 })

  // A link can locate a live request. Only the authenticated DSH owner can control it.
  const notified = new WeakSet()
  function waitingFor(dot) {
    const wait = takeover(dot.id)
    if (!wait || !enabled(dot)) return
    const task = state().tasks.find(t => t.id === wait.taskId && t.dotId === dot.id && t.status === 'running')
    if (!task?.browser) return
    let label = '私聊任务 #' + short(task.id)
    if (task.flowId) {
      const flow = state().flows.find(f => f.id === task.flowId)
      if (!flow || flow.status !== 'running' || flow.steps[flow.index]?.taskId !== task.id || !cards.shared(flow)) return
      label = '共享工作流 · 第 ' + (flow.index + 1) + ' 步'
    } else if (!authorized(task)) return
    return { wait, label: 'Dot ' + short(dot.id) + ' · ' + label }
  }
  async function sendWaiting(items, signal) {
    if (!items.length) return send('当前没有已授权的云浏览器等待接管。', signal)
    const rows = config.web ? items.map(({ wait, label }) => [
      { text: '查看 ' + label, url: config.web + '/#dots-takeover=' + wait.viewId },
    ]) : []
    const text = '云浏览器等待接管\n' + items.map(item => item.label).join('\n') +
      '\n请登录 DSH，核对网址后接管。请勿在聊天中发送密码或验证码。'
    try { await send(text, signal, rows) }
    catch (error) {
      // A rejected link must not stall the bot's entire receive loop.
      if (!rows.length || error.code !== 400 || signal.aborted) throw error
      await send(text, signal)
    }
    for (const { wait } of items) notified.add(wait)
  }

  async function api(method, payload, signal) {
    const response = await request('https://api.telegram.org/bot' + config.token + '/' + method, {
      method: 'POST', ...(payload instanceof FormData ? { body: payload } :
        { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }),
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(35000)]),
    })
    const data = await response.json()
    if (!response.ok || !data.ok) {
      // Telegram error text and fetch exceptions can contain sensitive URLs.
      const error = Error('Telegram API')
      error.code = data.error_code ?? response.status
      error.delay = data.parameters?.retry_after
      throw error
    }
    return data.result
  }

  async function interpret(text) {
    const match = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text)
    const op = match?.[1]?.toLowerCase()
    const [, code, input = ''] = /^(\S*)(?:\s+([\s\S]*))?$/.exec(match?.[2] ?? '')
    const dots = allowed()
    const tasks = state().tasks.filter(authorized)
    if (op === 'start' || op === 'help') return help
    if (op === 'takeovers') return { listWaiting: true }
    if (op === 'dots') return dots.map(dot => short(dot.id) + ' ' + dot.name.slice(0, 60) +
      (dot.id === inbox().selected ? ' ✓' : '')).join('\n')
    if (op === 'tasks') return tasks.slice(0, 10).map(t =>
      '#' + short(t.id) + ' · ' + label[t.status] + ' · ' + t.title.slice(0, 60)).join('\n') || '暂无私聊任务'
    if (op === 'use' || op === 'run' || !text.startsWith('/')) {
      const dot = op ? unique(dots, code) : dots.find(d => d.id === inbox().selected) ?? (dots.length === 1 ? dots[0] : null)
      if (!dot) return '请先用 /dots 查看编号，再用 /use 编号 选择 Dot。'
      if (op === 'use') {
        inbox().selected = dot.id
        return '已选择 ' + dot.name
      }
      const prompt = op ? input.trim() : text
      if (!prompt) return '用法 /run 编号 任务内容'
      const task = await dispatch(dot, prompt, dot.telegram.grant)
      return '#' + short(task.id) + ' · 已交给 ' + dot.name
    }
    if (op === 'file') return /^[a-f0-9]{12}$/.test(code) && !input ? { pickup: code } : '用法 /file 取件码'
    if (!['reply', 'result', 'stop', 'files'].includes(op)) return help
    const task = unique(tasks, code.replace(/^#/, ''))
    if (!task) return '未找到已授权的私聊任务。请用 /tasks 查看任务编号。'
    if (op === 'result') return page(task, input ? Number(input) : 1)
    if (op === 'files') return { listFiles: task.id, generation: task.generation }
    if (op === 'stop') {
      if (task.status !== 'running') return '任务已经结束。'
      await cancel(task)
      return '#' + short(task.id) + ' · 已停止'
    }
    if (!input.trim()) return '用法 /reply 任务编号 补充要求'
    await reply(task, input.trim())
    return '#' + short(task.id) + ' · 已追加消息'
  }

  async function callback(query, signal) {
    const msg = query.message
    if (query.from?.is_bot || String(query.from?.id) !== config.user ||
        msg?.chat?.type !== 'private' || String(msg.chat.id) !== config.user ||
        !msg.from?.is_bot || String(msg.from.id) !== config.token.split(':')[0] ||
        typeof query.data !== 'string' || !query.id) return
    const result = cards.handle(query.data)
    const answer = result ? '已收到' : '该按钮已失效，请发送 /flows 查看最新状态'
    try {
      await api('answerCallbackQuery', { callback_query_id: query.id, text: answer }, signal)
    } catch {
      // Never execute a confirmation if Telegram no longer accepts the callback.
      return
    }
    if (!result || signal.aborted || !cards.shared(result.flow)) return
    if (result.message) {
      await send(result.message.text, signal, result.message.rows)
      return
    }
    try { await result.execute() }
    catch { await send('当前步骤已变化或无法执行，请用 /flows 核对。', signal) }
  }

  async function processUpdate(update, signal) {
    const box = inbox()
    if (!Number.isSafeInteger(update.update_id) || update.update_id < box.offset) return
    // Commit receipt first. A restart after dispatch must not repeat side effects.
    const previous = { offset: box.offset, lastUpdate: box.lastUpdate }
    box.offset = update.update_id + 1
    box.lastUpdate = Date.now()
    try { await persist() }
    catch (error) { Object.assign(box, previous); throw error }
    if (signal.aborted) return
    if (update.callback_query) return callback(update.callback_query, signal)
    const message = update.message
    if (!allowed().length || message?.chat?.type !== 'private' || message.from?.is_bot ||
        String(message.from?.id) !== config.user || String(message.chat.id) !== config.user ||
        message.forward_origin || message.via_bot || typeof message.text !== 'string' ||
        !Number.isSafeInteger(message.date) || message.date < box.since || Date.now() / 1000 - message.date > 300) return
    let text = message.text.trim()
    if (!text) return
    if (text.toLowerCase() === '/flows') {
      box.outbox.push({ listFlows: true, revision: box.revision })
      await persist()
      return
    }
    const original = message.reply_to_message
    if (original && !text.startsWith('/')) {
      const ref = /^#([a-f0-9]{8}) · (?:已交给|已追加消息|已完成|已停止|进行中|失败)/.exec(original.text ?? '')
      if (!ref || !original.from?.is_bot || String(original.from.id) !== config.token.split(':')[0]) {
        text = '/help'
      } else text = '/reply ' + ref[1] + ' ' + text
    }
    const revision = box.revision
    let response
    try { response = await interpret(text) }
    catch { response = '操作未完成，请在 Dots 检查任务状态、模型配置或浏览器占用情况。' }
    if (box.revision === revision) box.outbox.push({ ...(typeof response === 'string' ? { text: response.slice(0, 4000) } : response), revision })
    await persist()
  }

  async function deliver(entry, signal) {
    const tasks = state().tasks.filter(authorized)
    if (entry.listFiles) {
      const task = tasks.find(t => t.id === entry.listFiles && t.generation === entry.generation)
      const text = task && await tickets.list(task, config.root, signal)
      return send(task && authorized(task) && task.generation === entry.generation ? text : '任务已更新，请重新查询。', signal)
    }
    const item = await tickets.take(entry.pickup, config.root, tasks)
    if (!item || !authorized(item.task) || !state().tasks.includes(item.task)) {
      return send('取件码失效或文件已更改，请重新使用 /files 查询。', signal)
    }
    const form = new FormData()
    form.set('chat_id', config.user)
    form.set('document', new Blob([item.file.bytes]), item.file.name)
    try { await api('sendDocument', form, signal) }
    catch {
      if (!signal.aborted) await send('未确认文件送达。如未收到，请用 /files 重新取件。', signal)
    }
  }

  async function cycle(signal) {
    const box = inbox()
    while (box.outbox.length && !signal.aborted) {
      const entry = box.outbox[0]
      if (entry.revision === box.revision) {
        if (entry.listWaiting) await sendWaiting(allowed().map(waitingFor).filter(Boolean), signal)
        else if (entry.listFiles || entry.pickup) await deliver(entry, signal)
        else {
          const response = entry.listFlows ? cards.list() : entry
          await send(response.text, signal, response.rows)
        }
      }
      if (box.outbox[0] === entry) box.outbox.shift()
      await persist()
    }
    for (const dot of allowed()) {
      if (signal.aborted) return
      const item = waitingFor(dot)
      if (item && !notified.has(item.wait)) await sendWaiting([item], signal)
    }
    for (const task of state().tasks) {
      if (signal.aborted || !authorized(task) || task.status === 'running' ||
          task.telegram.pending !== task.generation) continue
      const generation = task.generation
      await send(page(task), signal)
      if (generation === task.generation) task.telegram.pending = null
      await persist()
    }
    for (const flow of state().flows) {
      if (signal.aborted) return
      if (!cards.shared(flow) || flow.telegramSent === flow.revision ||
          !['review', 'done', 'error', 'cancelled'].includes(flow.status)) continue
      const revision = flow.revision
      const message = cards.card(flow)
      await send(message.text, signal, message.rows)
      flow.telegramSent = revision
      await persist()
    }
    if (signal.aborted) return
    // Telegram can pick a lower, random update_id after a week without traffic.
    if (box.lastUpdate && Date.now() - box.lastUpdate > 6 * 86400000) box.offset = 0
    const updates = await api('getUpdates', { offset: box.offset, timeout: 5, limit: 10, allowed_updates: ['message', 'callback_query'] }, signal)
    health = { status: 'online', lastPoll: Date.now() }
    for (const update of updates) {
      if (signal.aborted) break
      await processUpdate(update, signal)
    }
  }

  async function send(text, signal, rows) {
    await api('sendMessage', { chat_id: config.user, text, link_preview_options: { is_disabled: true },
      ...(rows?.length ? { reply_markup: { inline_keyboard: rows } } : {}) }, signal)
  }

  async function run(signal) {
    let delay = 1000
    while (!signal.aborted && allowed().length) {
      try {
        await cycle(signal)
        delay = 1000
      } catch (error) {
        if (signal.aborted) break
        health = { status: 'retry', code: Number(error.code) || 0 }
        delay = Math.max(Math.min(delay * 2, 60000), (Number(error.delay) || 0) * 1000)
        await sleep(delay, null, { signal, ref: false }).catch(() => {})
      }
    }
  }
  function activate() {
    if (disposed || !config || !allowed().length) return
    health = { status: 'connecting' }
    controller = new AbortController()
    loop = run(controller.signal)
  }
  async function stop() {
    controller?.abort()
    await loop
    loop = controller = undefined
  }
  let changes = Promise.resolve()
  function configure(body) {
    const change = changes.then(async () => {
      if (disposed) return
      if (body.action === 'reload') {
        await stop()
        config = undefined
        try {
          const { token, userId, exportDir, webOrigin: origin } = JSON.parse(await readFile(configPath, 'utf8'))
          if (typeof token !== 'string' || !/^\d+:[\w-]{20,}$/.test(token) ||
              !(typeof userId === 'string' || Number.isSafeInteger(userId)) || !/^[1-9]\d{0,15}$/.test(String(userId))) throw Error()
          const root = typeof exportDir === 'string' && isAbsolute(exportDir) ? resolve(exportDir) : null
          config = { token, user: String(userId), binding: binding(token, userId), web: webOrigin(origin),
            root: root && root !== parse(root).root ? root : null }
        } catch (error) {
          health = { status: error.code === 'ENOENT' ? 'off' : 'invalid' }
          return
        }
        if (inbox()?.binding !== config.binding) {
          state().telegram = { binding: config.binding, offset: 0, revision: 0, since: Math.floor(Date.now() / 1000), outbox: [] }
        }
      } else {
        const dot = state().dots.find(d => d.id === body.id)
        if (!dot || !config || typeof body.enabled !== 'boolean' || body.action !== 'grant') throw Error('请检查 Telegram 配置和 Dot')
        await stop()
        dot.telegram = body.enabled ? { binding: config.binding, grant: randomUUID() } : undefined
        inbox().revision++
        inbox().since = Math.floor(Date.now() / 1000)
        inbox().outbox = []
        if (!body.enabled && inbox().selected === dot.id) delete inbox().selected
      }
      tickets.clear()
      health = { status: 'ready' }
      await persist()
      activate()
    })
    changes = change.catch(() => { health = { status: 'error' } })
    return change
  }
  return { configure, info, subscription, shared: cards.shared, async dispose() { disposed = true; await changes; await stop() } }
}
