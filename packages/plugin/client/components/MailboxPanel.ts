import React, { type ChangeEvent, type FormEvent } from 'react'
import { api } from '../api.ts'
import { ErrorBanner } from './ErrorBanner.ts'

const h = React.createElement

interface MailboxStatus {
  enabled: boolean
  mode: string
  address?: string
}

interface MailItem {
  id: string
  direction: 'in' | 'out'
  subject: string
  from_addr: string
  to_addr: string
  created_at: number
}

interface MailboxResponse {
  mailbox?: MailboxStatus
  messages?: MailItem[]
}

function CloseIcon(): unknown {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('line', { x1: 18, y1: 6, x2: 6, y2: 18 }),
    h('line', { x1: 6, y1: 6, x2: 18, y2: 18 }))
}

function RefreshIcon(): unknown {
  return h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('polyline', { points: '23 4 23 10 17 10' }),
    h('path', { d: 'M20.49 15a9 9 0 1 1-2.12-9.36L23 10' }))
}

function MailIcon(): unknown {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('rect', { x: 2, y: 4, width: 20, height: 16, rx: 2 }),
    h('polyline', { points: '22 6 12 13 2 6' }))
}

export function MailboxPanel({ onClose }: { onClose: () => void }): unknown {
  const [mailbox, setMailbox] = React.useState<MailboxStatus | null>(null)
  const [items, setItems] = React.useState<MailItem[]>([])
  const [to, setTo] = React.useState('')
  const [subject, setSubject] = React.useState('')
  const [text, setText] = React.useState('')
  const [note, setNote] = React.useState('')
  const [error, setError] = React.useState<unknown>(null)
  const [busy, setBusy] = React.useState(false)

  const refresh = React.useCallback(async () => {
    try {
      const { data } = await api<MailboxResponse>('/mailbox')
      setMailbox(data.mailbox || null)
      setItems(data.messages || [])
      setError(null)
    } catch (err) {
      setError(err)
    }
  }, [])

  React.useEffect(() => { void refresh() }, [refresh])

  const send = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (!to.trim() || !text.trim() || busy) return
    setBusy(true); setError(null); setNote('')
    try {
      await api('/mailbox/send', { method: 'POST', body: { to: to.trim(), subject: subject.trim(), text: text.trim() } })
      setNote('已发送'); setSubject(''); setText('')
      await refresh()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  return h('aside', { className: 'v4-drawer', 'aria-label': '独立邮箱' },
    h('div', { className: 'v4-drawer-head' },
      h('strong', null, '独立邮箱'),
      h('button', {
        type: 'button',
        className: 'v4-drawer-icon-btn',
        title: '刷新',
        'aria-label': '刷新',
        onClick: () => void refresh(),
      }, h(RefreshIcon)),
      h('button', {
        type: 'button',
        className: 'v4-drawer-icon-btn',
        title: '关闭侧边栏',
        'aria-label': '关闭',
        onClick: onClose,
      }, h(CloseIcon))),
    h('div', { className: 'v4-run-detail' },
      mailbox && h('div', { className: 'v4-drawer-card' },
        h('div', { className: 'v4-drawer-card-label' }, '邮箱状态'),
        h('div', { className: 'v4-run-card-top' },
          h('span', { className: `v4-badge${mailbox.enabled ? ' is-completed' : ''}` },
            h('span', { className: 'v4-badge-dot' }),
            mailbox.enabled ? '已启用' : '未启用'),
          h('span', { className: 'v4-muted' }, mailbox.enabled ? `${mailbox.mode} · ${mailbox.address || '未设置地址'}` : '尚未配置邮箱'))),
      error && h(ErrorBanner, { error, fallbackLayer: 'mailbox', compact: true, onDismiss: () => setError(null) }),
      note && h('div', { className: 'v4-drawer-card v4-muted' }, note),
      h('form', { className: 'v4-drawer-card v4-form-stack', onSubmit: send },
        h('div', { className: 'v4-drawer-card-label' }, '撰写邮件'),
        h('input', { value: to, placeholder: '收件人邮箱', onChange: (e: ChangeEvent<HTMLInputElement>) => setTo(e.target.value) }),
        h('input', { value: subject, placeholder: '主题', onChange: (e: ChangeEvent<HTMLInputElement>) => setSubject(e.target.value) }),
        h('textarea', { value: text, rows: 3, placeholder: '正文…', onChange: (e: ChangeEvent<HTMLTextAreaElement>) => setText(e.target.value) }),
        h('button', { type: 'submit', className: 'v4-primary-btn', disabled: busy || !to.trim() || !text.trim() }, busy ? '发送中…' : '发送')),
      h('div', { className: 'v4-run-sec' },
        h('h4', null, `最近记录 (${items.length})`),
        items.length === 0 && h('div', { className: 'v4-drawer-empty' },
          h('div', { className: 'v4-drawer-empty-icon' }, h(MailIcon)),
          h('div', { className: 'v4-drawer-empty-title' }, '暂无邮件'),
          h('div', { className: 'v4-muted' }, '收发记录会显示在这里')),
        items.map((m) => h('div', { key: m.id, className: 'v4-run-card' },
          h('div', { className: 'v4-run-card-top' },
            h('span', { className: `v4-badge${m.direction === 'in' ? ' is-running' : ''}` }, m.direction === 'in' ? '收信' : '发信'),
            h('time', null, new Date(m.created_at).toLocaleString('zh-CN'))),
          h('div', { className: 'v4-run-card-title' }, m.subject || '(无主题)'),
          h('div', { className: 'v4-run-card-sub' }, `${m.from_addr} → ${m.to_addr}`))))))
}
