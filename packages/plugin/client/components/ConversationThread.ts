/**
 * 主对话区组件（模仿 DSH Session 对话流：消息列表 + 工具步骤轨迹 + 流式输出 + 空状态）
 */

import React from 'react'
import type { Message, Run, Topic } from '@dshbot/protocol'
import type { MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import { SafeMarkdown, type MarkdownRenderer } from './Markdown.ts'
import { MessageItem } from './MessageItem.ts'
import { renderPresetAvatarIcon, type AvatarFrameId } from './ProfileEditModal.ts'

const h = React.createElement

export interface ConversationThreadProps {
  dotName: string
  dotAvatar?: string
  connected?: boolean
  avatarFrame?: AvatarFrameId
  profileOpen?: boolean
  onEditProfile?: () => void
  messages: Message[]
  runs: Run[]
  topics: Topic[]
  topicFilter: string
  hasMore: boolean
  running: boolean
  streamText: string
  activeRun: Run | null
  elapsedText: string
  threadRef?: { current: HTMLDivElement | null }
  onLoadOlder: () => void
  onSelectTopic: (topicId: string | null) => void
  onReply: (message: Message) => void
  onJumpTo: (messageId: string) => void
  markdownRenderer?: MarkdownRenderer
  labels?: MarkdownLabels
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

function formatDividerTime(ts: number | undefined): string {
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

export function ConversationThread({
  dotName,
  dotAvatar,
  connected = true,
  avatarFrame = 'default',
  profileOpen = false,
  onEditProfile,
  messages,
  runs,
  topics,
  topicFilter,
  hasMore,
  running,
  streamText,
  activeRun,
  elapsedText,
  threadRef,
  onLoadOlder,
  onSelectTopic,
  onReply,
  onJumpTo,
  markdownRenderer,
  labels,
}: ConversationThreadProps): unknown {
  const topicMap = React.useMemo(() => new Map(topics.map((t) => [t.id, t.title])), [topics])
  const runMap = React.useMemo(() => new Map(runs.map((r) => [r.id, r])), [runs])

  const isImageAvatar = Boolean(dotAvatar && (/^(https?:|data:image\/|\/)/i.test(dotAvatar.trim())))

  return h('div', { className: 'v4-thread', ref: threadRef, role: 'log' },
    // 顶部居中悬浮头像 + 名称（滚动时消息从下方渐隐穿过）
    h('div', { className: `v4-hero-sticky${profileOpen ? ' is-dimmed' : ''}` },
      h('div', { className: 'v4-hero-header' },
        h('button', {
          type: 'button',
          className: `v4-hero-avatar is-clickable is-frame-${avatarFrame}`,
          title: '点击修改头像与名称',
          'aria-label': '修改头像与名称',
          'aria-expanded': profileOpen,
          onClick: onEditProfile,
        },
          isImageAvatar
            ? h('img', { src: dotAvatar, alt: dotName })
            : renderPresetAvatarIcon(dotAvatar, 26)),
        h('button', {
          type: 'button',
          className: 'v4-hero-name-btn',
          onClick: onEditProfile,
        },
          h('span', { className: 'v4-hero-name' }, dotName),
          h('span', { className: 'v4-hero-chevron', 'aria-hidden': 'true' }, '›')),
        h('div', { className: 'v4-hero-status' },
          h('span', { className: `v4-dot${connected ? ' is-live' : ''}` }),
          h('span', null, connected ? '在线' : '重连中')))),

    h('div', { className: 'v4-thread-inner' },
      hasMore && h('button', {
        type: 'button',
        className: 'v4-ghost-btn v4-center',
        onClick: onLoadOlder,
      }, '加载更早的消息'),

      messages.length === 0 && !running && h('div', { className: 'v4-empty' },
        h('div', { className: 'v4-empty-glyph' }, '•••'),
        h('div', { className: 'v4-empty-title' }, `和 ${dotName} 开始对话`),
        h('div', { className: 'v4-muted' }, '支持话题归类、长期记忆、定时任务与图片附件')),

      messages.map((msg, idx) => {
        const prev = idx > 0 ? messages[idx - 1] : null
        const showDivider = Boolean(msg.createdAt) && (!prev?.createdAt || (msg.createdAt - prev.createdAt > 10 * 60 * 1000))
        return h(React.Fragment, { key: msg.id },
          showDivider && h('div', { className: 'v4-time-divider', role: 'separator' },
            h('span', null, formatDividerTime(msg.createdAt))),
          h(MessageItem, {
            message: msg,
            run: msg.runId ? (runMap.get(msg.runId) || null) : null,
            topicTitle: topicFilter === 'all' && msg.topicId ? (topicMap.get(msg.topicId) || '') : '',
            onSelectTopic,
            onReply,
            onJumpTo,
            markdownRenderer,
            labels,
          }))
      }),

      // 进行中的流式回合（对齐 DSH Session：>_ 命令行轨迹 + 思考状态 + 流式正文）
      running && h('div', { className: 'v4-stream-wrap' },
        activeRun?.steps?.length && activeRun.steps.length > 0 && h('div', { className: 'v4-step-inline-list' },
          activeRun.steps.slice(-4).map((s, i) => h('div', { key: i, className: 'v4-step-inline-row' },
            h(TerminalPromptIcon),
            h('span', { className: 'v4-step-inline-text' }, s.name),
            s.status === 'running' && h('span', { className: 'v4-step-inline-state' }, '…'),
            s.status === 'error' && h('span', { className: 'v4-step-inline-state is-error' }, '失败')))),
        h('div', { className: 'v4-thinking-line' },
          h('span', { className: 'v4-pulse' }),
          h('span', null, elapsedText ? `正在处理，用时 ${elapsedText} …` : '正在思考…')),
        streamText && h('div', { className: 'v4-msg is-assistant v4-stream' },
          h(SafeMarkdown, { text: streamText, renderer: markdownRenderer, labels })))))
}
