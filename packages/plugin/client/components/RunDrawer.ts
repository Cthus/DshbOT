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

function CloseIcon(): unknown {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('line', { x1: 18, y1: 6, x2: 6, y2: 18 }),
    h('line', { x1: 6, y1: 6, x2: 18, y2: 18 }))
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

export interface RunDrawerProps {
  runs: Run[]
  topics: Topic[]
  onClose: () => void
  markdownRenderer?: MarkdownRenderer
  labels?: MarkdownLabels
}

export function RunDrawer({ runs, topics, onClose, markdownRenderer, labels }: RunDrawerProps): unknown {
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const selected = runs.find((r) => r.id === selectedId) || null
  const topicName = (id: string | null): string => (id ? (topics.find((t) => t.id === id)?.title || '') : '')

  return h('aside', { className: 'v4-drawer', 'aria-label': '运行记录' },
    h('div', { className: 'v4-drawer-head' },
      selected && h('button', {
        type: 'button',
        className: 'v4-drawer-back',
        onClick: () => setSelectedId(null),
      }, h(BackIcon), h('span', null, '返回')),
      h('strong', null, selected ? '运行详情' : '运行记录'),
      !selected && runs.length > 0 && h('span', { className: 'v4-tab-badge' }, runs.length),
      h('button', {
        type: 'button',
        className: 'v4-drawer-icon-btn',
        title: '关闭侧边栏',
        'aria-label': '关闭',
        onClick: onClose,
      }, h(CloseIcon))),
    selected
      ? h('div', { className: 'v4-run-detail' },
        h('div', { className: 'v4-drawer-card' },
          h('div', { className: 'v4-run-meta' },
            h('span', { className: `v4-badge is-${selected.status}` },
              h('span', { className: 'v4-badge-dot' }),
              STATUS_LABEL[selected.status] || selected.status),
            topicName(selected.topicId) && h('span', { className: 'v4-topic-tag' }, `# ${topicName(selected.topicId)}`),
            h('time', null, new Date(selected.startedAt).toLocaleString('zh-CN'))),
          selected.endedAt && h('div', { className: 'v4-muted' }, `耗时 ${formatDuration(selected.startedAt, selected.endedAt)}`)),
        selected.triggerContent && h('section', { className: 'v4-drawer-card v4-run-sec' },
          h('h4', null, '输入'),
          h('div', { className: 'v4-plain' }, selected.triggerContent)),
        selected.plan?.length > 0 && h('section', { className: 'v4-drawer-card v4-run-sec' },
          h('h4', null, `步骤计划 (${selected.plan.length})`),
          h('ol', { className: 'v4-step-list' }, selected.plan.map((p, i) =>
            h('li', { key: i, className: 'v4-step-row' },
              h('span', null, p.status === 'completed' ? '✓' : p.status === 'in_progress' ? '●' : '○'),
              h('span', null, p.content))))),
        selected.steps?.length > 0 && h('section', { className: 'v4-drawer-card v4-run-sec' },
          h('h4', null, `工具调用 (${selected.steps.length})`),
          h('ol', { className: 'v4-step-list' }, selected.steps.map((s, i) =>
            h('li', { key: i, className: 'v4-step-row' },
              h('span', null, s.status === 'error' ? '✗' : s.status === 'running' ? '›_' : '✓'),
              h('span', null, s.name))))),
        selected.replyContent && h('section', { className: 'v4-drawer-card v4-run-sec' },
          h('h4', null, '完整回复'),
          h('div', { className: 'v4-run-reply' },
            h(SafeMarkdown, { text: selected.replyContent, renderer: markdownRenderer, labels }))),
        selected.error && h('div', { className: 'v4-drawer-card v4-error' }, selected.error))
      : h('div', { className: 'v4-run-list' },
        runs.length === 0 && h('div', { className: 'v4-drawer-empty' },
          h('div', { className: 'v4-drawer-empty-icon' }, h(ActivityIcon)),
          h('div', { className: 'v4-drawer-empty-title' }, '暂无运行记录'),
          h('div', { className: 'v4-muted' }, '发送消息后，每次对话的执行轨迹与工具调用会显示在这里')),
        runs.map((r) => {
          const dur = formatDuration(r.startedAt, r.endedAt)
          return h('button', {
            key: r.id,
            type: 'button',
            className: 'v4-run-card',
            onClick: () => setSelectedId(r.id),
          },
            h('div', { className: 'v4-run-card-top' },
              h('span', { className: `v4-badge is-${r.status}` },
                h('span', { className: 'v4-badge-dot' }),
                STATUS_LABEL[r.status] || r.status),
              h('time', null, new Date(r.startedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }))),
            h('div', { className: 'v4-run-card-title' }, (r.triggerContent || '任务').slice(0, 80)),
            r.replyContent && h('div', { className: 'v4-run-card-sub' }, r.replyContent.slice(0, 90)),
            (r.steps?.length > 0 || dur) && h('div', { className: 'v4-run-card-foot' },
              r.steps?.length > 0 && h('span', null, `${r.steps.length} 个工具步骤`),
              dur && h('span', null, dur)))
        })))
}
