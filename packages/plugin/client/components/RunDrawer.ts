import React from 'react'
import type { Run, Topic } from '@dshbot/protocol'
import type { MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import { SafeMarkdown, type MarkdownRenderer } from './Markdown.ts'

const h = React.createElement

const STATUS_LABEL: Record<string, string> = {
  running: '进行中',
  completed: '已完成',
  error: '失败',
  interrupted: '已中断',
}

function BackIcon(): unknown {
  return h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('polyline', { points: '15 18 9 12 15 6' }))
}

function ActivityIcon(): unknown {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('polyline', { points: '22 12 18 12 15 21 9 3 6 12 2 12' }))
}

function formatDuration(start: number, end: number | null): string {
  if (!start || !end || end < start) return ''
  const sec = (end - start) / 1000
  return sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m${Math.round(sec % 60)}s`
}

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  const min = Math.floor(diffSec / 60)
  if (min < 60) return `${min}分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}小时前`
  return `${Math.floor(hr / 24)}天前`
}

export interface RunDrawerProps {
  runs: Run[]
  topics: Topic[]
  markdownRenderer?: MarkdownRenderer
  labels?: MarkdownLabels
}

export function RunDrawer({ runs, topics, markdownRenderer, labels }: RunDrawerProps): unknown {
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const [listOpen, setListOpen] = React.useState(true)
  const selected = runs.find((r) => r.id === selectedId) || null
  const topicName = (id: string | null): string => (id ? (topics.find((t) => t.id === id)?.title || '') : '')

  return h('div', { className: 'v4-rs-pane' },
    selected && h('div', { className: 'v4-rs-subhead' },
      h('button', {
        type: 'button',
        className: 'v4-drawer-back',
        onClick: () => setSelectedId(null),
      }, h(BackIcon), h('span', null, '返回')),
      h('span', { className: 'v4-rs-subtitle' }, '运行详情')),
    selected
      ? h('div', { className: 'v4-run-detail' },
        h('div', { className: 'v4-sp-section' },
          h('div', { className: 'v4-run-meta' },
            h('span', { className: `v4-badge is-${selected.status}` },
              h('span', { className: 'v4-badge-dot' }),
              STATUS_LABEL[selected.status] || selected.status),
            topicName(selected.topicId) && h('span', { className: 'v4-topic-tag' }, `# ${topicName(selected.topicId)}`),
            h('time', null, new Date(selected.startedAt).toLocaleString('zh-CN'))),
          selected.endedAt && h('div', { className: 'v4-muted' }, `耗时 ${formatDuration(selected.startedAt, selected.endedAt)}`)),
        selected.triggerContent && h('section', { className: 'v4-sp-section' },
          h('div', { className: 'v4-sp-head' }, h('span', { className: 'v4-sp-title' }, '输入')),
          h('div', { className: 'v4-plain' }, selected.triggerContent)),
        selected.plan?.length > 0 && h('section', { className: 'v4-sp-section' },
          h('div', { className: 'v4-sp-head' },
            h('span', { className: 'v4-sp-title' }, '步骤计划'),
            h('span', { className: 'v4-sp-badge' }, selected.plan.length)),
          h('ol', { className: 'v4-step-list' }, selected.plan.map((p, i) =>
            h('li', { key: i, className: 'v4-step-row' },
              h('span', null, p.status === 'completed' ? '✓' : p.status === 'in_progress' ? '●' : '○'),
              h('span', null, p.content))))),
        selected.steps?.length > 0 && h('section', { className: 'v4-sp-section' },
          h('div', { className: 'v4-sp-head' },
            h('span', { className: 'v4-sp-title' }, '工具调用'),
            h('span', { className: 'v4-sp-badge' }, selected.steps.length)),
          h('ol', { className: 'v4-step-list' }, selected.steps.map((s, i) =>
            h('li', { key: i, className: 'v4-step-row' },
              h('span', null, s.status === 'error' ? '✗' : s.status === 'running' ? '›_' : '✓'),
              h('span', null, s.name))))),
        selected.replyContent && h('section', { className: 'v4-sp-section' },
          h('div', { className: 'v4-sp-head' }, h('span', { className: 'v4-sp-title' }, '完整回复')),
          h('div', { className: 'v4-run-reply' },
            h(SafeMarkdown, { text: selected.replyContent, renderer: markdownRenderer, labels }))),
        selected.error && h('div', { className: 'v4-sp-section v4-error' }, selected.error))
      : h('div', { className: 'v4-run-list' },
        runs.length === 0
          ? h('div', { className: 'v4-drawer-empty' },
            h('div', { className: 'v4-drawer-empty-icon' }, h(ActivityIcon)),
            h('div', { className: 'v4-drawer-empty-title' }, '暂无运行记录'),
            h('div', { className: 'v4-muted' }, '发送消息后，每次对话的执行轨迹与工具调用会显示在这里'))
          : h('section', { className: 'v4-sp-section' },
            h('div', { className: 'v4-sp-head' },
              h('button', {
                type: 'button',
                className: 'v4-sp-head-toggle',
                onClick: () => setListOpen((v) => !v),
              },
                h('span', { className: 'v4-sp-fold' }, listOpen ? '▾' : '▸'),
                h('span', { className: 'v4-sp-title' }, '会话任务'),
                h('span', { className: 'v4-sp-badge' }, runs.length))),
            listOpen && runs.map((r) => {
              const dur = formatDuration(r.startedAt, r.endedAt)
              return h('button', {
                key: r.id,
                type: 'button',
                className: 'v4-sp-row',
                onClick: () => setSelectedId(r.id),
              },
                h('div', { className: 'v4-sp-row-top' },
                  h('span', { className: 'v4-sp-row-title' }, (r.triggerContent || '任务').slice(0, 80)),
                  h('span', { className: `v4-badge is-${r.status}` },
                    h('span', { className: 'v4-badge-dot' }),
                    STATUS_LABEL[r.status] || r.status)),
                r.replyContent && h('div', { className: 'v4-sp-row-sub' }, r.replyContent.slice(0, 90)),
                h('div', { className: 'v4-sp-row-facts' },
                  h('time', null, formatRelativeTime(r.startedAt)),
                  r.steps?.length > 0 && h('span', null, `${r.steps.length} 个工具步骤`),
                  dur && h('span', null, dur)))
            }))))
}
