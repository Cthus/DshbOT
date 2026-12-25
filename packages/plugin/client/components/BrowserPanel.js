import React from 'react'
import { api } from '../api.js'
import { ErrorBanner } from './ErrorBanner.js'

const h = React.createElement

export function BrowserPanel({ onClose }) {
  const [status, setStatus] = React.useState(null)
  const [note, setNote] = React.useState('')
  const [error, setError] = React.useState(null)

  const refresh = React.useCallback(async () => {
    try {
      const { data } = await api('/browser/status')
      setStatus(data)
      setError(null)
    } catch (err) {
      setError(err)
    }
  }, [])

  React.useEffect(() => { void refresh() }, [refresh])

  const sleep = async () => {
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
      h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => void refresh() }, '刷新'),
      h('button', { type: 'button', className: 'v4-icon-btn', 'aria-label': '关闭', onClick: onClose }, '×')),
    h('div', { className: 'v4-run-detail' },
      error && h(ErrorBanner, { error, fallbackLayer: 'browser', compact: true, onDismiss: () => setError(null) }),
      note && h('div', { className: 'v4-muted' }, note),
      !status && !error && h('p', { className: 'v4-muted' }, '正在检查浏览器状态…'),
      status && h('div', { className: 'v4-form-stack' },
        h('div', { className: 'v4-list-row' }, h('span', null, '传输模式'), h('strong', null, status.transport)),
        h('div', { className: 'v4-list-row' }, h('span', null, '已配置远端'), h('strong', null, status.remoteConfigured ? '是' : '否')),
        status.remoteConfigured && h('div', { className: 'v4-list-row' },
          h('span', null, '远端健康'),
          h('strong', null, status.remoteHealthy === null ? '未知' : (status.remoteHealthy ? '正常' : '不可达'))),
        status.remoteConfigured && h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => void sleep() }, '休眠浏览器'),
        !status.enabled && h('p', { className: 'v4-muted' }, '在设置中开启云浏览器并配置 DSHBOT_BROWSER_URL / DSHBOT_BROWSER_STREAM=1 后可启用 ws-v2 实时画面。'))))
}
