import React from 'react'
import { api } from '../api.ts'
import { ErrorBanner } from './ErrorBanner.ts'

const h = React.createElement

interface BrowserStatus {
  enabled: boolean
  transport: string
  remoteConfigured: boolean
  remoteHealthy: boolean | null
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

export function BrowserPanel({ onClose }: { onClose: () => void }): unknown {
  const [status, setStatus] = React.useState<BrowserStatus | null>(null)
  const [note, setNote] = React.useState('')
  const [error, setError] = React.useState<unknown>(null)

  const refresh = React.useCallback(async () => {
    try {
      const { data } = await api<BrowserStatus>('/browser/status')
      setStatus(data)
      setError(null)
    } catch (err) {
      setError(err)
    }
  }, [])

  React.useEffect(() => { void refresh() }, [refresh])

  const sleep = async (): Promise<void> => {
    try {
      await api('/browser/sleep', { method: 'POST' })
      setNote('已请求休眠远端浏览器')
      await refresh()
    } catch (err) {
      setError(err)
    }
  }

  return h('aside', { className: 'v4-drawer', 'aria-label': '云浏览器' },
    h('div', { className: 'v4-drawer-head' },
      h('strong', null, '云浏览器'),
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
      error && h(ErrorBanner, { error, fallbackLayer: 'browser', compact: true, onDismiss: () => setError(null) }),
      note && h('div', { className: 'v4-drawer-card v4-muted' }, note),
      !status && !error && h('div', { className: 'v4-drawer-card v4-muted' }, '正在检查浏览器状态…'),
      status && h('div', { className: 'v4-drawer-card' },
        h('div', { className: 'v4-drawer-card-label' }, '运行环境'),
        h('div', { className: 'v4-list-row' }, h('span', null, '传输模式'), h('strong', null, status.transport)),
        h('div', { className: 'v4-list-row' }, h('span', null, '已配置远端'), h('strong', null, status.remoteConfigured ? '是' : '否')),
        status.remoteConfigured && h('div', { className: 'v4-list-row' },
          h('span', null, '远端健康'),
          h('strong', null, status.remoteHealthy === null ? '未知' : (status.remoteHealthy ? '正常' : '不可达'))),
        status.remoteConfigured && h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => void sleep() }, '休眠浏览器')),
      status && !status.enabled && h('div', { className: 'v4-drawer-card v4-muted' },
        '在设置中开启云浏览器并配置 DSHBOT_BROWSER_URL / DSHBOT_BROWSER_STREAM=1 后可启用 ws-v2 实时画面。')))
}
