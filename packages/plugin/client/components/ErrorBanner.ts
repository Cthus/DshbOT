import React from 'react'
import type { ErrorLayer } from '@dshbot/protocol'
import { normalizeClientError } from '../api.ts'

const h = React.createElement

const LAYER_LABELS: Record<string, string> = {
  client: '前端面板',
  bridge: '本地桥接',
  server: '云端服务',
  db: '数据库',
  llm: '模型接口',
  tool: '工具调用',
  mailbox: '独立邮箱',
  browser: '云浏览器',
  scheduler: '定时调度',
}

export interface ErrorBannerProps {
  error: unknown
  fallbackLayer?: ErrorLayer
  onDismiss?: () => void
  compact?: boolean
}

export function ErrorBanner({ error, fallbackLayer = 'client', onDismiss, compact = false }: ErrorBannerProps): unknown {
  const [expanded, setExpanded] = React.useState(false)
  const [copied, setCopied] = React.useState(false)
  const env = normalizeClientError(error, fallbackLayer)
  if (!env) return null

  const layerLabel = LAYER_LABELS[env.layer] || env.layer || '未知模块'
  const copyText = (): void => {
    const payload = {
      layer: env.layer,
      layerLabel,
      code: env.code,
      status: env.status,
      requestId: env.requestId || undefined,
      message: env.error,
      hint: env.hint || undefined,
      time: new Date(env.timestamp).toISOString(),
      details: env.details || undefined,
    }
    const text = JSON.stringify(payload, null, 2)
    navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    }).catch(() => {})
  }

  return h('div', { className: `v4-err-card${compact ? ' is-compact' : ''}`, role: 'alert' },
    h('div', { className: 'v4-err-head' },
      h('span', { className: `v4-err-layer is-${env.layer}` }, layerLabel),
      h('span', { className: 'v4-err-code' }, `${env.code}${env.status ? ` · HTTP ${env.status}` : ''}`),
      env.requestId && h('span', { className: 'v4-err-reqid' }, env.requestId),
      h('span', { className: 'v4-err-spacer' }),
      h('button', { type: 'button', className: 'v4-err-action', onClick: () => setExpanded((v) => !v) },
        expanded ? '收起' : '详情'),
      h('button', { type: 'button', className: 'v4-err-action', onClick: copyText },
        copied ? '已复制' : '复制诊断'),
      onDismiss && h('button', { type: 'button', className: 'v4-err-close', 'aria-label': '关闭提示', onClick: onDismiss }, '×')),
    h('div', { className: 'v4-err-msg' }, env.error),
    env.hint && h('div', { className: 'v4-err-hint' }, `排查建议：${env.hint}`),
    expanded && h('pre', { className: 'v4-err-details' }, JSON.stringify({
      layer: `${layerLabel} (${env.layer})`,
      code: env.code,
      status: env.status,
      requestId: env.requestId || '无',
      time: new Date(env.timestamp).toLocaleString('zh-CN'),
      ...(env.details ? { details: env.details } : {}),
    }, null, 2)))
}
