import React, { type ChangeEvent, type ClipboardEvent, type KeyboardEvent } from 'react'
import type { Attachment, Topic } from '@dshbot/protocol'

const h = React.createElement

function PlusIcon(): unknown {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('line', { x1: 12, y1: 5, x2: 12, y2: 19 }),
    h('line', { x1: 5, y1: 12, x2: 19, y2: 12 }))
}

function SendIcon(): unknown {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('line', { x1: 12, y1: 19, x2: 12, y2: 5 }),
    h('polyline', { points: '5 12 12 5 19 12' }))
}

function StopIcon(): unknown {
  return h('svg', { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true' },
    h('rect', { x: 4, y: 4, width: 16, height: 16, rx: 3 }))
}

function readFilesAsAttachments(files: FileList | File[] | null | undefined): Promise<Attachment[]> {
  const imageFiles = Array.from(files || []).filter((f) => f.type?.startsWith('image/')).slice(0, 4)
  return Promise.all(imageFiles.map((file) => new Promise<Attachment | null>((resolve) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result || '')
      const comma = result.indexOf(',')
      resolve({
        mime: file.type || 'image/png',
        data: comma >= 0 ? result.slice(comma + 1) : result,
      })
    }
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  }))).then((list) => list.filter((item): item is Attachment => item !== null))
}

export interface ReplyTarget {
  id: string
  excerpt: string
}

export interface ComposerProps {
  draft: string
  onDraft: (next: string) => void
  attachments?: Attachment[]
  onAttachments?: (updater: Attachment[] | ((prev: Attachment[]) => Attachment[])) => void
  replyTo: ReplyTarget | null
  onClearReply: () => void
  topics: Topic[]
  targetTopicId: string | null
  onTargetTopic: (topicId: string | null) => void
  running: boolean
  sending: boolean
  connected: boolean
  dotName: string
  messageCount: number
  onSend: () => void
  onStop: () => void
}

export function Composer({
  draft,
  onDraft,
  attachments = [],
  onAttachments,
  replyTo,
  onClearReply,
  topics,
  targetTopicId,
  onTargetTopic,
  running,
  sending,
  connected,
  dotName,
  messageCount,
  onSend,
  onStop,
}: ComposerProps): unknown {
  const fileRef = React.useRef<HTMLInputElement>(null)
  const textareaRef = React.useRef<HTMLTextAreaElement>(null)

  React.useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`
  }, [draft])

  const canSend = (draft.trim().length > 0 || attachments.length > 0) && !sending && !running

  const submit = (e: { preventDefault(): void }): void => {
    e.preventDefault()
    if (!canSend) return
    onSend()
  }

  const handleFiles = async (files: FileList | File[] | null | undefined): Promise<void> => {
    if (!onAttachments) return
    const next = await readFilesAsAttachments(files)
    if (next.length > 0) {
      onAttachments((prev) => [...prev, ...next].slice(0, 4))
    }
  }

  return h('div', { className: 'v4-composer-wrap' },
    h('form', {
      className: 'v4-composer',
      onSubmit: submit,
    },
      replyTo && h('div', { className: 'v4-reply-bar', role: 'group', 'aria-label': '引用回复' },
        h('div', { className: 'v4-reply-text' },
          h('strong', null, '回复'),
          h('span', null, replyTo.excerpt)),
        h('button', {
          type: 'button',
          className: 'v4-icon-btn',
          'aria-label': '取消引用',
          onClick: onClearReply,
        }, '×')),
      attachments.length > 0 && h('div', { className: 'v4-attach-strip' },
        attachments.map((img, i) => h('div', { key: i, className: 'v4-attach-thumb' },
          h('img', { src: `data:${img.mime};base64,${img.data}`, alt: '附件预览' }),
          h('button', {
            type: 'button',
            className: 'v4-attach-rm',
            'aria-label': '移除图片',
            onClick: () => onAttachments?.((prev) => prev.filter((_, idx) => idx !== i)),
          }, '×')))),
      h('textarea', {
        ref: textareaRef,
        className: 'v4-input',
        rows: 1,
        value: draft,
        placeholder: running ? `${dotName || 'Dot'} 正在回复…` : `发消息给 ${dotName || 'Dot'}，Enter 发送，Shift+Enter 换行`,
        onChange: (e: ChangeEvent<HTMLTextAreaElement>) => onDraft(e.target.value),
        onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => {
          const files = e.clipboardData?.files
          if (files && files.length > 0) {
            const hasImage = Array.from(files).some((f: File) => f.type?.startsWith('image/'))
            if (hasImage) {
              e.preventDefault()
              void handleFiles(files)
            }
          }
        },
        onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
            e.preventDefault()
            submit(e)
          }
        },
      }),
      h('div', { className: 'v4-composer-toolbar' },
        h('div', { className: 'v4-toolbar-left' },
          h('input', {
            ref: fileRef,
            type: 'file',
            accept: 'image/*',
            multiple: true,
            hidden: true,
            onChange: (e: ChangeEvent<HTMLInputElement>) => {
              void handleFiles(e.target.files)
              e.target.value = ''
            },
          }),
          h('button', {
            type: 'button',
            className: 'v4-tool-btn',
            title: '添加图片',
            'aria-label': '添加图片',
            onClick: () => fileRef.current?.click(),
          }, h(PlusIcon)),
          topics.length > 0 && h('select', {
            className: 'v4-reply-topic',
            'aria-label': '归入话题',
            value: targetTopicId || '',
            onChange: (e: ChangeEvent<HTMLSelectElement>) => onTargetTopic(e.target.value || null),
          },
            h('option', { value: '' }, '# 未分类'),
            topics.map((t) => h('option', { key: t.id, value: t.id }, `# ${t.title}`)))),
        h('div', { className: 'v4-toolbar-right' },
          running
            ? h('button', {
              type: 'button',
              className: 'v4-circle-stop',
              title: '停止生成',
              'aria-label': '停止生成',
              onClick: onStop,
            }, h(StopIcon))
            : h('button', {
              type: 'submit',
              className: 'v4-circle-send',
              title: '发送 (Enter)',
              'aria-label': '发送',
              disabled: !canSend,
            }, h(SendIcon))))),
    h('div', { className: 'v4-telemetry' },
      h('span', null, connected ? '● 已连接' : '○ 重连中'),
      h('span', null, `${messageCount} 条消息`),
      topics.length > 0 && h('span', null, `${topics.length} 个话题`)))
}
