import React from 'react'

const h = React.createElement

export function Composer({
  draft,
  onDraft,
  replyTo,
  onClearReply,
  topics,
  targetTopicId,
  onTargetTopic,
  running,
  sending,
  onSend,
  onStop,
}) {
  const expanded = Boolean(replyTo)
  const submit = (e) => {
    e.preventDefault()
    if (!draft.trim() || sending || running) return
    onSend()
  }

  return h('form', {
    className: `v4-composer${expanded ? ' is-expanded' : ''}`,
    onSubmit: submit,
  },
    replyTo && h('div', { className: 'v4-reply-bar', role: 'group', 'aria-label': '引用回复' },
      h('div', { className: 'v4-reply-text' },
        h('strong', null, '回复'),
        h('span', null, replyTo.excerpt)),
      topics.length > 0 && h('select', {
        className: 'v4-reply-topic',
        'aria-label': '归入话题',
        value: targetTopicId || '',
        onChange: (e) => onTargetTopic(e.target.value || null),
      },
        h('option', { value: '' }, '未分类'),
        topics.map((t) => h('option', { key: t.id, value: t.id }, t.title))),
      h('button', {
        type: 'button',
        className: 'v4-icon-btn',
        'aria-label': '取消引用',
        onClick: onClearReply,
      }, '×')),
    h('div', { className: 'v4-composer-row' },
      h('textarea', {
        className: 'v4-input',
        rows: 1,
        value: draft,
        placeholder: running ? 'Dot 正在回复…' : '发消息给 Dot（Enter 发送，Shift+Enter 换行）',
        onChange: (e) => onDraft(e.target.value),
        onKeyDown: (e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
            e.preventDefault()
            submit(e)
          }
        },
      }),
      running
        ? h('button', { type: 'button', className: 'v4-stop-btn', onClick: onStop }, '停止')
        : h('button', { type: 'submit', className: 'v4-send-btn', disabled: !draft.trim() || sending }, sending ? '发送中' : '发送')))
}
