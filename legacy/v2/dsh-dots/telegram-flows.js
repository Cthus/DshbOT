import { createHash, createHmac } from 'node:crypto'

const statuses = { running: '执行中', queued: '排队中', review: '等待确认交接', done: '已完成',
  error: '失败，请在 Dots 中检查并重试', cancelled: '已停止' }

// Revoking and later granting access must not revive an old subscription.
export function grantStamp(steps, dots) {
  if (!Array.isArray(steps) || !steps.length) return
  const grants = steps.map(step => dots.find(dot => dot.id === step?.dotId)?.telegram?.grant)
  if (grants.some(value => !value)) return
  return createHash('sha256').update(JSON.stringify(grants)).digest('hex')
}

export function flowCards({ state, allowed, command, secret }) {
  function shared(flow) {
    return !!flow.telegramStamp && flow.telegramStamp === grantStamp(flow.steps, allowed())
  }
  function callback(flow, action, number) {
    const ref = createHmac('sha256', secret()).update(JSON.stringify([
      flow.id, flow.revision, flow.telegramStamp, action, number,
    ])).digest('base64url').slice(0, 22)
    return 'wf:' + action + ':' + number + ':' + ref
  }
  function button(flow, text, action, number = 1) {
    return { text, callback_data: callback(flow, action, number) }
  }
  function card(flow, number = 1) {
    const current = flow.steps[flow.index]
    const review = flow.status === 'review'
    const result = flow.status === 'done' ? state().tasks.find(t => t.id === current.taskId && t.flowId === flow.id)?.result : ''
    const chars = Array.from(review ? current.output || '' : result || '')
    const total = Math.max(1, Math.ceil(chars.length / 1600))
    const parts = [flow.name + ' · ' + statuses[flow.status],
      '第 ' + (flow.index + 1) + '/' + flow.steps.length + ' 步 · ' + current.name.slice(0, 80)]
    if (review) parts.push('交给 ' + flow.steps[flow.index + 1].name.slice(0, 80) + ' 前请核对以下内容')
    if (chars.length) parts.push('第 ' + number + '/' + total + ' 页\n' + chars.slice((number - 1) * 1600, number * 1600).join(''))
    const rows = []
    const nav = []
    if (number > 1) nav.push(button(flow, '上一页', 'view', number - 1))
    if (number < total) nav.push(button(flow, '下一页', 'view', number + 1))
    if (nav.length) rows.push(nav)
    if (review && current.output && number === total) rows.push([button(flow, '确认交接', 'continue', number)])
    if (['queued', 'running', 'review'].includes(flow.status)) rows.push([button(flow, '停止工作流', 'cancel')])
    return { text: parts.join('\n'), rows }
  }
  function list() {
    const entries = state().flows.filter(shared).slice(0, 10)
    return { text: entries.length ? '最近共享的工作流' : '没有已授权的工作流',
      rows: entries.map(flow => [button(flow, flow.name.slice(0, 32) + ' · ' + statuses[flow.status], 'view')]) }
  }
  function handle(data) {
    const match = /^wf:(view|continue|cancel):(\d{1,6}):[\w-]{22}$/.exec(data)
    if (!match) return null
    const [, action, raw] = match
    const number = Number(raw)
    const flow = state().flows.find(f => shared(f) && callback(f, action, number) === data)
    if (!flow) return null
    if (action === 'view') return { message: card(flow, number), flow }
    if (action === 'continue' && flow.status !== 'review') return null
    const revision = flow.revision
    return { execute: () => command({ id: flow.id, revision, action }), flow }
  }
  return { shared, list, card, handle }
}
