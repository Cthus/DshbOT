import React from 'react'
import { SafeMarkdown } from './Markdown.js'

const h = React.createElement

const STATUS_LABEL = {
  running: '进行中',
  completed: '已完成',
  error: '失败',
  interrupted: '已中断',
}

export function RunDrawer({ runs, topics, onClose, markdownRenderer, labels }) {
  const [selectedId, setSelectedId] = React.useState(null)
  const selected = runs.find((r) => r.id === selectedId) || null
  const topicName = (id) => id ? (topics.find((t) => t.id === id)?.title || '') : ''

  return h('aside', { className: 'v4-drawer', 'aria-label': '运行记录' },
    h('div', { className: 'v4-drawer-head' },
      h('strong', null, selected ? '运行详情' : '运行记录'),
      selected
        ? h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => setSelectedId(null) }, '返回列表')
        : null,
      h('button', { type: 'button', className: 'v4-icon-btn', 'aria-label': '关闭', onClick: onClose }, '×')),
    selected
      ? h('div', { className: 'v4-run-detail' },
        h('div', { className: 'v4-run-meta' },
          h('span', { className: `v4-badge is-${selected.status}` }, STATUS_LABEL[selected.status] || selected.status),
          topicName(selected.topicId) && h('span', { className: 'v4-topic-pill' }, topicName(selected.topicId)),
          h('time', null, new Date(selected.startedAt).toLocaleString('zh-CN'))),
        selected.triggerContent && h('section', { className: 'v4-run-sec' },
          h('h4', null, '输入'),
          h('div', { className: 'v4-plain' }, selected.triggerContent)),
        selected.replyContent && h('section', { className: 'v4-run-sec' },
          h('h4', null, '完整回复'),
          h('div', { className: 'v4-run-reply' },
            h(SafeMarkdown, { text: selected.replyContent, renderer: markdownRenderer, labels }))),
        selected.error && h('div', { className: 'v4-error' }, selected.error),
        selected.plan?.length > 0 && h('section', { className: 'v4-run-sec' },
          h('h4', null, '步骤计划'),
          h('ol', null, selected.plan.map((p, i) => h('li', { key: i }, `${p.content} (${p.status})`)))),
        selected.steps?.length > 0 && h('section', { className: 'v4-run-sec' },
          h('h4', null, '工具调用'),
          h('ol', null, selected.steps.map((s, i) => h('li', { key: i }, `${s.name} · ${s.status}`)))))
      : h('div', { className: 'v4-run-list' },
        runs.length === 0 && h('p', { className: 'v4-muted' }, '暂无运行记录'),
        runs.map((r) => h('button', {
          key: r.id,
          type: 'button',
          className: 'v4-run-card',
          onClick: () => setSelectedId(r.id),
        },
          h('div', { className: 'v4-run-card-top' },
            h('span', { className: `v4-badge is-${r.status}` }, STATUS_LABEL[r.status] || r.status),
            h('time', null, new Date(r.startedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }))),
          h('div', { className: 'v4-run-card-title' }, (r.triggerContent || '任务').slice(0, 60)),
          r.replyContent && h('div', { className: 'v4-run-card-sub' }, r.replyContent.slice(0, 80))))))
}
