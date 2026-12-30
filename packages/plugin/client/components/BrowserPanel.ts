import React from 'react'
import { api } from '../api.ts'
import { ErrorBanner } from './ErrorBanner.ts'

const h = React.createElement

interface BrowserProfile {
  id: string
  name: string
  description: string
  url: string
  cookieCount: number
  originCount: number
}

interface BrowserActionEntry {
  id: string
  tool: string
  target?: string
  actor: string
  status: 'running' | 'ok' | 'error'
  durationMs?: number
}

interface BrowserLiveSession {
  sessionId: string
  liveUrl: string
  status: string
  activeUrl: string
  activeTitle: string
  controlOwner: 'agent' | 'human'
  takeoverActive: boolean
  activeProfile: { id: string; name: string } | null
  recentActions: BrowserActionEntry[]
}

interface BrowserStatus {
  enabled: boolean
  transport: string
  remoteConfigured: boolean
  remoteHealthy: boolean | null
  localAvailable?: boolean
  activeProfile?: BrowserProfile | null
  profilesCount?: number
  liveSession?: BrowserLiveSession | null
  mcpEndpoint?: string
}

function RefreshIcon(): unknown {
  return h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('polyline', { points: '23 4 23 10 17 10' }),
    h('path', { d: 'M20.49 15a9 9 0 1 1-2.12-9.36L23 10' }))
}

export function BrowserPanel(): unknown {
  const [status, setStatus] = React.useState<BrowserStatus | null>(null)
  const [profiles, setProfiles] = React.useState<BrowserProfile[]>([])
  const [activeProfileId, setActiveProfileId] = React.useState<string | null>(null)
  const [newName, setNewName] = React.useState('')
  const [newUrl, setNewUrl] = React.useState('')
  const [note, setNote] = React.useState('')
  const [error, setError] = React.useState<unknown>(null)

  const refresh = React.useCallback(async () => {
    try {
      const [{ data: st }, { data: pf }] = await Promise.all([
        api<BrowserStatus>('/browser/status'),
        api<{ activeProfileId: string | null; profiles: BrowserProfile[] }>('/browser/profiles'),
      ])
      setStatus(st)
      setProfiles(pf.profiles || [])
      setActiveProfileId(pf.activeProfileId ?? null)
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

  const toggleTakeover = async (): Promise<void> => {
    const next = !status?.liveSession?.takeoverActive
    try {
      await api('/browser/takeover', { method: 'POST', body: { active: next } })
      setNote(next ? '已切换为人工接管（5 分钟无操作自动交还）' : '已交还控制权给 Dot')
      await refresh()
    } catch (err) {
      setError(err)
    }
  }

  const useProfile = async (id: string | null): Promise<void> => {
    try {
      await api('/browser/profiles/use', { method: 'POST', body: { authProfileId: id, navigate: true } })
      setNote(id ? '已切换账号配置（旧 @ref 已失效）' : '已切回默认匿名配置')
      await refresh()
    } catch (err) {
      setError(err)
    }
  }

  const createProfile = async (ev: Event): Promise<void> => {
    ev.preventDefault()
    if (!newName.trim()) return
    try {
      await api('/browser/profiles', {
        method: 'POST',
        body: { name: newName.trim(), url: newUrl.trim() },
      })
      setNewName('')
      setNewUrl('')
      setNote('已新增账号配置')
      await refresh()
    } catch (err) {
      setError(err)
    }
  }

  const deleteProfile = async (id: string): Promise<void> => {
    try {
      await api(`/browser/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' })
      setNote('已删除账号配置')
      await refresh()
    } catch (err) {
      setError(err)
    }
  }

  const live = status?.liveSession ?? null

  return h('div', { className: 'v4-rs-pane' },
    h('div', { className: 'v4-rs-subhead' },
      h('span', { className: 'v4-rs-subtitle' }, '云浏览器'),
      h('button', {
        type: 'button',
        className: 'v4-drawer-icon-btn',
        title: '刷新',
        'aria-label': '刷新',
        onClick: () => void refresh(),
      }, h(RefreshIcon))),
    h('div', { className: 'v4-run-detail' },
      error && h(ErrorBanner, { error, fallbackLayer: 'browser', compact: true, onDismiss: () => setError(null) }),
      note && h('div', { className: 'v4-sp-section v4-muted' }, note),
      !status && !error && h('div', { className: 'v4-sp-section v4-muted' }, '正在检查浏览器状态…'),
      status && h('section', { className: 'v4-sp-section' },
        h('div', { className: 'v4-sp-head' }, h('span', { className: 'v4-sp-title' }, '运行环境')),
        h('div', { className: 'v4-list-row' }, h('span', null, '传输模式'), h('strong', null, status.transport)),
        h('div', { className: 'v4-list-row' }, h('span', null, '控制权'), h('strong', null, live?.takeoverActive ? '人工接管' : 'Dot 控制')),
        h('div', { className: 'v4-list-row' }, h('span', null, '已配置远端'), h('strong', null, status.remoteConfigured ? '是' : '否')),
        status.remoteConfigured && h('div', { className: 'v4-list-row' },
          h('span', null, '远端健康'),
          h('strong', null, status.remoteHealthy === null ? '未知' : (status.remoteHealthy ? '正常' : '不可达'))),
        status.mcpEndpoint && h('div', { className: 'v4-list-row' },
          h('span', null, 'MCP 端点'),
          h('strong', null, status.mcpEndpoint)),
        h('div', { className: 'v4-inline-row' },
          h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => void toggleTakeover() },
            live?.takeoverActive ? '交还给 Dot' : '人工接管'),
          status.remoteConfigured && h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => void sleep() }, '休眠浏览器'))),
      status && h('section', { className: 'v4-sp-section' },
        h('div', { className: 'v4-sp-head' }, h('span', { className: 'v4-sp-title' }, `账号配置（${profiles.length}）`)),
        h('div', { className: 'v4-list-row' },
          h('span', null, '默认匿名'),
          activeProfileId === null
            ? h('strong', null, '当前使用')
            : h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => void useProfile(null) }, '切换')),
        ...profiles.map((p) => h('div', { key: p.id, className: 'v4-list-row' },
          h('span', { title: p.url || '' }, `${p.name}${p.cookieCount ? ` (${p.cookieCount} cookies)` : ''}`),
          h('div', { className: 'v4-inline-row' },
            activeProfileId === p.id
              ? h('strong', null, '当前')
              : h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => void useProfile(p.id) }, '切换'),
            h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => void deleteProfile(p.id) }, '删')))),
        h('form', { className: 'v4-form-stack', onSubmit: (ev: Event) => void createProfile(ev) },
          h('input', {
            type: 'text',
            placeholder: '新配置名（如 GitHub-A）',
            value: newName,
            onChange: (ev: Event) => setNewName((ev.target as HTMLInputElement).value),
          }),
          h('input', {
            type: 'url',
            placeholder: '可选初始 URL（https://...）',
            value: newUrl,
            onChange: (ev: Event) => setNewUrl((ev.target as HTMLInputElement).value),
          }),
          h('button', { type: 'submit', className: 'v4-ghost-btn' }, '添加账号配置'))),
      live && live.recentActions.length > 0 && h('section', { className: 'v4-sp-section' },
        h('div', { className: 'v4-sp-head' }, h('span', { className: 'v4-sp-title' }, '最近操作')),
        ...live.recentActions.slice(0, 8).map((a) => h('div', { key: a.id, className: 'v4-list-row' },
          h('span', null, `${a.tool}${a.target ? ` · ${a.target}` : ''}`),
          h('strong', null, `${a.status}`)))),
      status && !status.enabled && h('section', { className: 'v4-sp-section v4-muted' },
        '在设置中开启云浏览器并配置 DSHBOT_BROWSER_URL / DSHBOT_BROWSER_STREAM=1 后可启用 ws-v2 实时画面。')))
}
