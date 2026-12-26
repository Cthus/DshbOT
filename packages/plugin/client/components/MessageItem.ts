import React from 'react'
import type { Message, Run } from '@dshbot/protocol'
import type { MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import { SafeMarkdown, type MarkdownRenderer } from './Markdown.ts'

const h = React.createElement
const COLLAPSE_THRESHOLD = 1800

function formatTime(ts: number | undefined): string {
  if (!ts) return ''
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  } catch {
    return ''
  }
}

function CopyIcon(): unknown {
  return h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('rect', { x: 9, y: 9, width: 13, height: 13, rx: 2, ry: 2 }),
    h('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }))
}

function ReplyIcon(): unknown {
  return h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('polyline', { points: '9 17 4 12 9 7' }),
    h('path', { d: 'M20 18v-2a4 4 0 0 0-4-4H4' }))
}

function RunActivity({ run }: { run: Run }): unknown {
  const [open, setOpen] = React.useState(false)
  const steps = run.steps || []
  const plan = run.plan || []
  if (steps.length === 0 && plan.length === 0) return null

  const summary = steps.length > 0
    ? `已执行 ${steps.length} 个工具步骤`
    : `已完成 ${plan.length} 项计划`

  return h('div', { className: 'v4-activity' },
    h('button', {
      type: 'button',
      className: 'v4-activity-toggle',
      onClick: () => setOpen((v) => !v),
    },
      h('span', null, run.status === 'error' ? '!' : '✓'),
      h('span', null, summary),
      h('span', null, open ? '▴' : '▾')),
    open && h('div', { className: 'v4-activity-list' },
      steps.map((s, i) => h('div', { key: `s-${i}`, className: 'v4-activity-item' },
        h('span', null, s.status === 'error' ? '✗' : s.status === 'running' ? '…' : '✓'),
        h('span', null, s.name))),
      plan.map((p, i) => h('div', { key: `p-${i}`, className: 'v4-activity-item' },
        h('span', null, p.status === 'completed' ? '✓' : '·'),
        h('span', null, p.content)))))
}

export interface MessageItemProps {
  message: Message
  run: Run | null
  topicTitle?: string
  onSelectTopic?: (topicId: string | null) => void
  onReply?: (message: Message) => void
  onJumpTo?: (messageId: string) => void
  markdownRenderer?: MarkdownRenderer
  labels?: MarkdownLabels
}

export function MessageItem({
  message,
  run,
  topicTitle,
  onSelectTopic,
  onReply,
  onJumpTo,
  markdownRenderer,
  labels,
}: MessageItemProps): unknown {
  const [expanded, setExpanded] = React.useState(false)
  const [copied, setCopied] = React.useState(false)
  const isLong = message.role === 'assistant' && message.content.length > COLLAPSE_THRESHOLD
  const displayContent = isLong && !expanded
    ? message.content.slice(0, COLLAPSE_THRESHOLD) + '\n\n…'
    : message.content

  const copyContent = (): void => {
    if (!message.content) return
    navigator.clipboard?.writeText(message.content).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    }).catch(() => {})
  }

  return h('div', {
    id: `v4-msg-${message.id}`,
    className: `v4-msg-row is-${message.role}`,
  },
    h('div', { className: 'v4-msg-col' },
      topicTitle && h('button', {
        type: 'button',
        className: 'v4-topic-tag',
        title: `只看「${topicTitle}」`,
        onClick: () => onSelectTopic?.(message.topicId),
      }, `# ${topicTitle}`),
      message.role === 'assistant' && run && h(RunActivity, { run }),
      h('div', { className: `v4-msg is-${message.role}` },
        message.role === 'scheduled' && h('div', { className: 'v4-role-badge' }, '定时任务'),
        message.role === 'email' && h('div', { className: 'v4-role-badge' }, '邮件消息'),
        message.replyExcerpt && h('button', {
          type: 'button',
          className: 'v4-quote',
          title: '跳到原消息',
          onClick: () => message.replyToId && onJumpTo?.(message.replyToId),
        }, `回复：${message.replyExcerpt}`),
        message.attachments?.length > 0 && h('div', { className: 'v4-images' },
          message.attachments.map((img, i) => h('img', {
            key: i,
            alt: '图片',
            loading: 'lazy',
            src: `data:${img.mime};base64,${img.data}`,
          }))),
        message.role === 'assistant'
          ? h(SafeMarkdown, { text: displayContent, renderer: markdownRenderer, labels })
          : h('div', { className: 'v4-plain' }, message.content),
        isLong && h('button', {
          type: 'button',
          className: 'v4-expand-btn',
          onClick: () => setExpanded((v) => !v),
        }, expanded ? '收起长回复' : `展开全文（共 ${message.content.length} 字）`))),
    h('div', { className: 'v4-msg-meta' },
      message.createdAt && h('time', null, formatTime(message.createdAt)),
      message.content && h('button', {
        type: 'button',
        className: 'v4-meta-btn',
        title: '复制内容',
        onClick: copyContent,
      }, h(CopyIcon), h('span', null, copied ? '已复制' : '复制')),
      message.role !== 'scheduled' && h('button', {
        type: 'button',
        className: 'v4-meta-btn',
        title: '引用回复',
        onClick: () => onReply?.(message),
      }, h(ReplyIcon), h('span', null, '回复'))))
}
