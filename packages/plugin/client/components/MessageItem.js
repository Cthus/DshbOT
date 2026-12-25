import React from 'react'
import { SafeMarkdown } from './Markdown.js'

const h = React.createElement
const COLLAPSE_THRESHOLD = 1800

export function MessageItem({ message, topicTitle, onSelectTopic, onReply, onJumpTo, markdownRenderer, labels }) {
  const [expanded, setExpanded] = React.useState(false)
  const isLong = message.role === 'assistant' && message.content.length > COLLAPSE_THRESHOLD
  const displayContent = isLong && !expanded
    ? message.content.slice(0, COLLAPSE_THRESHOLD) + '\n\n…'
    : message.content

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
      }, topicTitle),
      h('div', { className: `v4-msg is-${message.role}` },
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
    message.role !== 'scheduled' && h('button', {
      type: 'button',
      className: 'v4-reply-btn',
      onClick: () => onReply?.(message),
    }, '回复'))
}
