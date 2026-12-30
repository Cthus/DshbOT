import React from 'react'
import type { Message, Run } from '@dshbot/protocol'
import type { MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import { SafeMarkdown, type MarkdownRenderer } from './Markdown.ts'

const h = React.createElement
const COLLAPSE_THRESHOLD = 1800

function formatTime(ts: number | undefined): string {
  if (!ts) return ''
  try {
    const d = new Date(ts)
    const month = d.getMonth() + 1
    const day = d.getDate()
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return `${month}月${day}日 ${hh}:${mm}`
  } catch {
    return ''
  }
}

function TerminalPromptIcon(): unknown {
  return h('svg', {
    width: 14,
    height: 14,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  },
    h('polyline', { points: '3.5 4.5 7 8 3.5 11.5' }),
    h('line', { x1: 8.5, y1: 11.5, x2: 12.5, y2: 11.5 }))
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
    ? `执行了命令并已调用 ${steps.length} 个工具`
    : `已完成 ${plan.length} 项分析`

  return h('div', { className: 'v4-activity' },
    h('button', {
      type: 'button',
      className: 'v4-step-inline-toggle',
      onClick: () => setOpen((v) => !v),
    },
      h(TerminalPromptIcon),
      h('span', null, summary),
      h('span', { className: 'v4-step-chevron' }, open ? '▴' : '▾')),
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
    'data-msg-id': message.id,
    className: `v4-msg-row is-${message.role}`,
  },
    h('div', { className: 'v4-msg-col' },
      topicTitle && h('button', {
        type: 'button',
        className: 'v4-topic-tag',
        title: `只看「${topicTitle}」`,
        onClick: () => onSelectTopic?.(message.topicId),
      }, `# ${topicTitle}`),
      // DSH Session 风格：用户附件独立成行显示在气泡上方
      message.role === 'user' && message.attachments?.length > 0 && h('div', { className: 'v4-images is-user-row' },
        message.attachments.map((img, i) => h('img', {
          key: i,
          alt: '图片',
          loading: 'lazy',
          src: `data:${img.mime};base64,${img.data}`,
        }))),
      // DSH Session 风格：助手工具执行轨迹折叠区
      message.role === 'assistant' && run && h(RunActivity, { run }),
      (message.content || message.replyExcerpt || message.role !== 'user' || !message.attachments?.length) && h('div', { className: `v4-msg is-${message.role}` },
        message.role === 'scheduled' && h('div', { className: 'v4-role-badge' }, '定时任务'),
        message.role === 'email' && h('div', { className: 'v4-role-badge' }, '邮件消息'),
        message.replyExcerpt && h('button', {
          type: 'button',
          className: 'v4-quote',
          title: '跳到原消息',
          onClick: () => message.replyToId && onJumpTo?.(message.replyToId),
        }, `回复：${message.replyExcerpt}`),
        message.role !== 'user' && message.attachments?.length > 0 && h('div', { className: 'v4-images' },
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
        }, expanded ? '收起长回复' : `展开全文（共 ${message.content.length} 字）`)),
      // DSH Session 风格：回合中断提示分割线
      message.role === 'assistant' && run?.status === 'interrupted' && h('div', { className: 'v4-turn-stopped' },
        h('span', null, '已停止')),
      // DSH Session 风格：回合失败内联提示行
      message.role === 'assistant' && run?.status === 'error' && run.error && h('div', { className: 'v4-turn-error' },
        h('span', { className: 'v4-turn-error-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'v4-turn-error-copy' },
          h('span', { className: 'v4-turn-error-title' }, '执行失败'),
          h('span', { className: 'v4-turn-error-msg' }, run.error)))),
    h('div', { className: `v4-msg-meta is-${message.role}` },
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
