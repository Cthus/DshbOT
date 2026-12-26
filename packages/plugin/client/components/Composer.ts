/**
 * 底部输入框组件（照抄 DSH Session Composer：+ 菜单、/ 指令菜单、拖拽上传、图片附件、引用回复、话题选择）
 * 说明：按 DSH Session 完整功能实现，后续不需要的菜单项或快捷功能可直接按注释块删减。
 */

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

interface SlashCommand {
  cmd: string
  label: string
  desc: string
  template: string
}

const SLASH_COMMANDS: SlashCommand[] = [
  { cmd: '/plan', label: '规划任务', desc: '先拆解步骤再执行', template: '/plan ' },
  { cmd: '/memory', label: '记住信息', desc: '保存一条长期记忆', template: '请记住：' },
  { cmd: '/schedule', label: '定时任务', desc: '创建一个定时提醒或任务', template: '帮我设置定时任务：' },
  { cmd: '/clear', label: '清空输入', desc: '清除当前草稿与附件', template: '' },
]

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
  }))).then((list) => list.filter((x): x is Attachment => Boolean(x?.data)))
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
  dotName,
  onSend,
  onStop,
}: ComposerProps): unknown {
  const fileRef = React.useRef<HTMLInputElement>(null)
  const textareaRef = React.useRef<HTMLTextAreaElement>(null)
  const menuWrapRef = React.useRef<HTMLDivElement>(null)

  const [plusMenuOpen, setPlusMenuOpen] = React.useState(false)
  const [slashOpen, setSlashOpen] = React.useState(false)
  const [dragging, setDragging] = React.useState(false)

  const canSend = !running && !sending && (Boolean(draft.trim()) || attachments.length > 0)

  // 自动调整输入框高度（上限由 CSS --dsh-composer-text-max-height 控制）
  React.useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 336)}px`
  }, [draft])

  // 点击外部关闭 + 菜单 / / 命令菜单
  React.useEffect(() => {
    if (!plusMenuOpen && !slashOpen) return
    const onDown = (e: MouseEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) {
        setPlusMenuOpen(false)
        setSlashOpen(false)
      }
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [plusMenuOpen, slashOpen])

  const handleFiles = async (files: FileList | File[] | null | undefined): Promise<void> => {
    const next = await readFilesAsAttachments(files)
    if (next.length > 0) {
      onAttachments?.((prev) => [...prev, ...next].slice(0, 4))
    }
  }

  const applySlashCommand = (item: SlashCommand): void => {
    setSlashOpen(false)
    setPlusMenuOpen(false)
    if (item.cmd === '/clear') {
      onDraft('')
      onAttachments?.([])
      onClearReply()
      return
    }
    onDraft(item.template)
    textareaRef.current?.focus()
  }

  const handleDraftChange = (val: string): void => {
    onDraft(val)
    setSlashOpen(val.startsWith('/'))
  }

  const submit = (e: { preventDefault(): void }): void => {
    e.preventDefault()
    if (!canSend) return
    setPlusMenuOpen(false)
    setSlashOpen(false)
    onSend()
  }

  const filteredCommands = draft.startsWith('/')
    ? SLASH_COMMANDS.filter((c) => c.cmd.startsWith(draft.trim().toLowerCase()))
    : SLASH_COMMANDS

  return h('div', { className: 'v4-composer-wrap', ref: menuWrapRef },
    // [DSH Session] / 斜杠命令弹出菜单
    slashOpen && filteredCommands.length > 0 && h('div', { className: 'v4-composer-popover', role: 'menu', 'aria-label': '斜杠指令' },
      filteredCommands.map((item) => h('button', {
        key: item.cmd,
        type: 'button',
        className: 'v4-popover-item',
        onClick: () => applySlashCommand(item),
      },
        h('span', { className: 'v4-popover-cmd' }, item.cmd),
        h('span', { className: 'v4-popover-label' }, item.label),
        h('span', { className: 'v4-popover-desc' }, item.desc)))),

    // [DSH Session] + 号弹出菜单（添加文件或调用指令）
    plusMenuOpen && h('div', { className: 'v4-composer-popover is-plus', role: 'menu', 'aria-label': '添加文件或调用指令' },
      h('button', {
        type: 'button',
        className: 'v4-popover-item',
        onClick: () => {
          setPlusMenuOpen(false)
          fileRef.current?.click()
        },
      },
        h('span', { className: 'v4-popover-label' }, '添加图片 / 文件'),
        h('span', { className: 'v4-popover-desc' }, '最多 4 张图片')),
      h('button', {
        type: 'button',
        className: 'v4-popover-item',
        onClick: () => {
          setPlusMenuOpen(false)
          onDraft('/')
          setSlashOpen(true)
          textareaRef.current?.focus()
        },
      },
        h('span', { className: 'v4-popover-label' }, '调用指令'),
        h('span', { className: 'v4-popover-desc' }, '/plan · /memory · /schedule'))),

    h('form', {
      className: `v4-composer${dragging ? ' is-dragging' : ''}`,
      onSubmit: submit,
      onDragOver: (e: { preventDefault(): void }) => {
        e.preventDefault()
        if (!dragging) setDragging(true)
      },
      onDragLeave: (e: { currentTarget: HTMLElement; relatedTarget: EventTarget | null }) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false)
      },
      onDrop: (e: { preventDefault(): void; dataTransfer?: DataTransfer | null }) => {
        e.preventDefault()
        setDragging(false)
        void handleFiles(e.dataTransfer?.files)
      },
    },
      dragging && h('div', { className: 'v4-drop-hint' }, '文件或图片拖动到此处即可添加'),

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
        placeholder: running ? `${dotName || 'Dot'} 正在回复…` : '发消息或创建任务, / 调用指令, @ 文件或对话',
        onChange: (e: ChangeEvent<HTMLTextAreaElement>) => handleDraftChange(e.target.value),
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
          if (e.key === 'Escape') {
            setPlusMenuOpen(false)
            setSlashOpen(false)
            return
          }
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
            className: `v4-tool-btn${plusMenuOpen ? ' is-active' : ''}`,
            title: '添加文件或调用指令',
            'aria-label': '添加文件或调用指令',
            'aria-expanded': plusMenuOpen,
            onClick: () => {
              setSlashOpen(false)
              setPlusMenuOpen((v) => !v)
            },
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
              title: '发送消息 (Enter)',
              'aria-label': '发送消息',
              disabled: !canSend,
            }, h(SendIcon))))))
}
