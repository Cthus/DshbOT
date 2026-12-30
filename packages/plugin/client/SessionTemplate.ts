/**
 * DshbOT v4 — DSH Session 布局模板（供自定义修改与替换 App.ts 使用）
 *
 * 结构 1:1 仿照 DSH 宿主 Session 视图的插槽层级：
 *   1. Session Shell（.v4-shell）：横向 flex 容器，占满主视图高度
 *   2. Main Column（.v4-main）：左侧主对话区（Header -> Error -> Thread -> Composer）
 *      - [Slot: session.header] 40px 顶部栏：标题、在线状态、话题筛选、设置、右侧栏开关
 *      - [Slot: session.banner] 可选错误横幅（ErrorBanner）
 *      - [Slot: session.thread] 消息列表（MessageItem）+ 流式输出区（SafeMarkdown）
 *      - [Slot: session.composer] 底部输入框（Composer：附件、引用回复、话题选择、发送/停止）
 *   3. Right Sidebar（.v4-right-sidebar）：模仿 DSH 宿主 `sidebar.right` / `dockkit`
 *      - 左侧拖拽调宽分隔条（.v4-rs-divider）
 *      - 40px 标签栏（.v4-rs-tabstrip）：运行记录 / 邮箱 / 浏览器 + 收起按钮
 *      - 面板内容区（.v4-rs-body）：嵌入 RunDrawer / MailboxPanel / BrowserPanel
 *   4. Modal Layer：设置弹窗（SettingsModal：Dot 配置、长期记忆、定时任务、话题管理）
 *
 * 使用方式：
 *   - 本文件当前为「模板骨架」，所有现有组件均已塞入对应插槽并标注注释。
 *   - 你可以直接修改本文件中的布局结构、插槽顺序或样式类名，
 *     确认无误后在 `entry.ts` 中将 `App` 替换为 `SessionTemplate`（或把改动合回 `App.ts`）。
 */

import React, { type ChangeEvent } from 'react'
import type { Attachment, DotProfile, Memory, Message, Run, Schedule, Topic } from '@dshbot/protocol'
import type { MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MarkdownRenderer } from './components/Markdown.ts'
import { ConversationThread } from './components/ConversationThread.ts'
import { Composer, type ReplyTarget } from './components/Composer.ts'
import { ErrorBanner } from './components/ErrorBanner.ts'
import { RunDrawer } from './components/RunDrawer.ts'
import { SessionPanel } from './components/SessionPanel.ts'
import { MailboxPanel } from './components/MailboxPanel.ts'
import { BrowserPanel } from './components/BrowserPanel.ts'
import { SettingsModal } from './components/SettingsModal.ts'
import { ProfileEditModal, type AvatarFrameId } from './components/ProfileEditModal.ts'

const h = React.createElement

/** 右侧栏支持的 Tab 标识（对应 DSH sidebar.right.pane.tab） */
export type SessionSideTab = 'session' | 'runs' | 'mail' | 'browser'

/** 模板外部注入的数据与回调（可按需精简或直接接入 App.ts 的状态 hook） */
export interface SessionTemplateProps {
  // --- 基础状态 ---
  dot: Pick<DotProfile, 'id' | 'name'> & Partial<DotProfile>
  showHeader?: boolean
  connected: boolean
  running: boolean
  sending: boolean
  error: unknown
  onDismissError: () => void

  // --- 对话与话题 ---
  topics: Topic[]
  topicFilter: string
  onChangeTopicFilter: (topicId: string) => void
  messages: Message[]
  hasMore: boolean
  onLoadOlder: () => void
  streamText: string
  activeRun: Run | null
  elapsedText: string

  // --- 输入框（Composer）---
  draft: string
  onDraft: (value: string) => void
  attachments: Attachment[]
  onAttachments: (updater: Attachment[] | ((prev: Attachment[]) => Attachment[])) => void
  replyTo: ReplyTarget | null
  onReply: (message: Message) => void
  onClearReply: () => void
  targetTopicId: string | null
  onTargetTopic: (topicId: string | null) => void
  onSend: () => void
  onStop: () => void
  threadRef?: { current: HTMLDivElement | null }
  onJumpTo?: (id: string) => void

  // --- 右侧栏（Right Sidebar）---
  runs: Run[]
  defaultSideTab?: SessionSideTab

  // --- 设置弹窗（SettingsModal）---
  memories: Memory[]
  schedules: Schedule[]
  onSaveDot: (patch: Partial<DotProfile>) => Promise<void>
  onAddMemory: (body: { content: string; category?: string }) => void
  onDeleteMemory: (id: string) => void
  onAddSchedule: (body: Record<string, unknown>) => void
  onDeleteSchedule: (id: string) => void

  // --- 宿主 Markdown 渲染器 ---
  markdownRenderer?: MarkdownRenderer
  labels?: MarkdownLabels
}

/** DSH 右侧栏展开/收起图标（对应 RwosdG_button / acoR2W_iconButton） */
function MoreDotsIcon(): unknown {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': 'true' },
    h('circle', { cx: 3.5, cy: 8, r: 1.2 }),
    h('circle', { cx: 8, cy: 8, r: 1.2 }),
    h('circle', { cx: 12.5, cy: 8, r: 1.2 }))
}

function MailSmallIcon(): unknown {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('rect', { x: 2, y: 4, width: 20, height: 16, rx: 3 }),
    h('polyline', { points: '22 6 12 13 2 6' }))
}

function BrowserSmallIcon(): unknown {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('circle', { cx: 12, cy: 12, r: 9 }),
    h('line', { x1: 3.6, y1: 9, x2: 20.4, y2: 9 }),
    h('line', { x1: 3.6, y1: 15, x2: 20.4, y2: 15 }),
    h('path', { d: 'M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18' }))
}

function RunsSmallIcon(): unknown {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('line', { x1: 8, y1: 6, x2: 20, y2: 6 }),
    h('line', { x1: 8, y1: 12, x2: 20, y2: 12 }),
    h('line', { x1: 8, y1: 18, x2: 20, y2: 18 }),
    h('circle', { cx: 4, cy: 6, r: 1, fill: 'currentColor' }),
    h('circle', { cx: 4, cy: 12, r: 1, fill: 'currentColor' }),
    h('circle', { cx: 4, cy: 18, r: 1, fill: 'currentColor' }))
}

function SidebarRightIcon({ open }: { open: boolean }): unknown {
  return h('svg', {
    width: 16,
    height: 16,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  },
    h('rect', { x: 1.75, y: 2.5, width: 12.5, height: 11, rx: 2 }),
    h('line', { x1: 10.25, y1: 2.5, x2: 10.25, y2: 13.5 }),
    open && h('rect', { x: 10.75, y: 3.25, width: 2.75, height: 9.5, rx: 0.75, fill: 'currentColor', stroke: 'none', opacity: 0.25 }))
}

export function SessionTemplate(props: SessionTemplateProps): unknown {
  const {
    dot,
    showHeader = false,
    connected,
    running,
    sending,
    error,
    onDismissError,
    topics,
    topicFilter,
    onChangeTopicFilter,
    messages,
    hasMore,
    onLoadOlder,
    streamText,
    activeRun,
    elapsedText,
    draft,
    onDraft,
    attachments,
    onAttachments,
    replyTo,
    onReply,
    onClearReply,
    targetTopicId,
    onTargetTopic,
    onSend,
    onStop,
    threadRef: externalThreadRef,
    onJumpTo,
    runs,
    defaultSideTab = 'session',
    memories,
    schedules,
    onSaveDot,
    onAddMemory,
    onDeleteMemory,
    onAddSchedule,
    onDeleteSchedule,
    markdownRenderer,
    labels,
  } = props

  // 右侧栏开关、顶部角标浮层（非右侧栏弹出）、当前 Tab、记住上次打开的 Tab、拖拽宽度
  const [sidePanel, setSidePanel] = React.useState<'' | SessionSideTab>('')
  const [cornerPopover, setCornerPopover] = React.useState<'' | SessionSideTab>('')
  const [lastTab, setLastTab] = React.useState<SessionSideTab>(defaultSideTab)
  const [sidebarWidth, setSidebarWidth] = React.useState<number | null>(null)
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const [profileOpen, setProfileOpen] = React.useState(false)
  const [avatarFrame, setAvatarFrame] = React.useState<AvatarFrameId>(() => {
    try {
      const saved = localStorage.getItem('dshbot.avatarFrame')
      return (saved === 'ring' || saved === 'glow' || saved === 'gradient' || saved === 'dashed') ? saved : 'default'
    } catch {
      return 'default'
    }
  })

  const internalThreadRef = React.useRef<HTMLDivElement | null>(null)
  const cornerRef = React.useRef<HTMLDivElement | null>(null)
  const threadRef = externalThreadRef ?? internalThreadRef

  React.useEffect(() => {
    if (!cornerPopover) return
    const onDown = (e: MouseEvent) => {
      if (cornerRef.current && !cornerRef.current.contains(e.target as Node)) {
        setCornerPopover('')
      }
    }
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setCornerPopover('')
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [cornerPopover])
  const topicMap = React.useMemo(() => new Map(topics.map((t) => [t.id, t.title])), [topics])
  const activeTopicTitle = topicFilter !== 'all' ? (topicMap.get(topicFilter) || '') : ''

  const openTab = (tab: SessionSideTab): void => {
    setLastTab(tab)
    setSidePanel(tab)
  }

  const toggleSidebar = (): void => {
    setSidePanel((prev) => (prev ? '' : lastTab))
  }

  // 右侧栏左边缘拖拽调宽（模仿 DSH dockkit tabLayoutDivider）
  const startResize = (e: { preventDefault(): void; clientX: number; currentTarget: HTMLElement | null }): void => {
    e.preventDefault()
    const startX = e.clientX
    const aside = (e.currentTarget?.parentElement as HTMLElement | null) ?? null
    const startWidth = aside ? aside.getBoundingClientRect().width : 360
    const onMove = (ev: PointerEvent) => {
      const next = Math.min(560, Math.max(280, Math.round(startWidth + (startX - ev.clientX))))
      setSidebarWidth(next)
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  // 消息锚点跳转（用于引用回复点击定位）
  const jumpTo = onJumpTo ?? ((messageId: string): void => {
    const el = document.getElementById(`v4-msg-${messageId}`)
      ?? (threadRef.current?.querySelector(`[data-msg-id="${CSS.escape(messageId)}"]`) as HTMLElement | null)
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  })

  return h('div', { className: 'v4-shell' },
    // =========================================================================
    // 1. 左侧主会话列（对应 DSH Session 主视图：Header + Error + Thread + Composer）
    // =========================================================================
    h('main', { className: 'v4-main' },
      // [Slot: session.header] 40px 单行顶栏（当前按需隐藏，可通过 showHeader=true 开启）
      showHeader && h('header', { className: 'v4-header-wrap' },
        h('div', { className: 'v4-head' },
          // 左侧：标题 + 连接状态 + 当前话题筛选胶囊
          h('div', { className: 'v4-brand' },
            h('span', { className: 'v4-title' }, dot.name),
            h('span', { className: 'v4-status-pill' },
              h('span', { className: `v4-dot${connected ? ' is-live' : ''}` }),
              connected ? '在线' : '重连中'),
            activeTopicTitle && h('button', {
              type: 'button',
              className: 'v4-filter-chip',
              title: '清除话题筛选',
              onClick: () => onChangeTopicFilter('all'),
            }, `# ${activeTopicTitle} ×`)),
          h('span', { className: 'v4-head-spacer' }),
          // 右侧工具区：话题下拉 + 设置按钮 + right-sidebar 开关
          h('div', { className: 'v4-head-actions' },
            topics.length > 0 && h('select', {
              className: 'v4-topic-select',
              'aria-label': '筛选话题',
              value: topicFilter,
              onChange: (e: ChangeEvent<HTMLSelectElement>) => onChangeTopicFilter(e.target.value),
            },
              h('option', { value: 'all' }, '全部话题'),
              topics.map((t) => h('option', { key: t.id, value: t.id }, `# ${t.title}`))),
            h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => setSettingsOpen(true) }, '设置'),
            h('button', {
              type: 'button',
              className: `v4-head-icon-btn${sidePanel ? ' is-active' : ''}`,
              title: sidePanel ? '收起右侧栏' : '展开右侧栏',
              'aria-label': sidePanel ? '收起右侧栏' : '展开右侧栏',
              'aria-pressed': Boolean(sidePanel),
              onClick: toggleSidebar,
            }, h(SidebarRightIcon, { open: Boolean(sidePanel) }))))),

      // [Slot: session.cornerActions] 右上角按钮组：前几个按钮在下方直接弹出浮层，最右侧 [◫] 开关 right-sidebar
      !showHeader && h('div', { className: 'v4-top-corner-wrap', ref: cornerRef },
        h('div', { className: 'v4-top-corner-actions' },
          h('button', {
            type: 'button',
            className: 'v4-head-icon-btn',
            title: '设置',
            'aria-label': '设置',
            onClick: () => {
              setCornerPopover('')
              setSettingsOpen(true)
            },
          }, h(MoreDotsIcon)),
          h('button', {
            type: 'button',
            className: `v4-head-icon-btn${cornerPopover === 'mail' ? ' is-active' : ''}`,
            title: '邮箱',
            'aria-label': '邮箱',
            onClick: () => setCornerPopover((p) => (p === 'mail' ? '' : 'mail')),
          }, h(MailSmallIcon)),
          h('button', {
            type: 'button',
            className: `v4-head-icon-btn${cornerPopover === 'browser' ? ' is-active' : ''}`,
            title: '浏览器',
            'aria-label': '浏览器',
            onClick: () => setCornerPopover((p) => (p === 'browser' ? '' : 'browser')),
          }, h(BrowserSmallIcon)),
          h('button', {
            type: 'button',
            className: `v4-head-icon-btn${cornerPopover === 'runs' ? ' is-active' : ''}`,
            title: '运行记录',
            'aria-label': '运行记录',
            onClick: () => setCornerPopover((p) => (p === 'runs' ? '' : 'runs')),
          }, h(RunsSmallIcon)),
          h('button', {
            type: 'button',
            className: `v4-head-icon-btn${sidePanel ? ' is-active' : ''}`,
            title: sidePanel ? '收起右侧栏' : '展开右侧栏',
            'aria-label': sidePanel ? '收起右侧栏' : '展开右侧栏',
            'aria-pressed': Boolean(sidePanel),
            onClick: () => {
              setCornerPopover('')
              toggleSidebar()
            },
          }, h(SidebarRightIcon, { open: Boolean(sidePanel) }))),

        // 顶部按钮正下方弹出的独立浮层（不占用右侧栏）
        cornerPopover && h('div', {
          className: 'v4-corner-popover',
          role: 'dialog',
          'aria-label': cornerPopover === 'mail' ? '邮箱' : cornerPopover === 'browser' ? '浏览器' : '运行记录',
        },
          cornerPopover === 'runs' && h(RunDrawer, {
            runs,
            topics,
            markdownRenderer,
            labels,
          }),
          cornerPopover === 'mail' && h(MailboxPanel),
          cornerPopover === 'browser' && h(BrowserPanel))),

      // [Slot: session.banner] 错误提示横幅
      error && h('div', { className: 'v4-err-wrap' },
        h(ErrorBanner, { error, onDismiss: onDismissError })),

      // [Slot: session.thread] 主对话区组件（ConversationThread）
      h(ConversationThread, {
        dotName: dot.name,
        dotAvatar: dot.avatar,
        connected,
        avatarFrame,
        profileOpen,
        onEditProfile: () => setProfileOpen(true),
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
        onSelectTopic: (id) => { if (id) onChangeTopicFilter(id) },
        onReply,
        onJumpTo: jumpTo,
        markdownRenderer,
        labels,
      }),

      // [Slot: session.composer] 底部输入区
      h(Composer, {
        draft,
        onDraft,
        attachments,
        onAttachments,
        replyTo,
        onClearReply,
        topics,
        targetTopicId,
        onTargetTopic,
        running,
        sending,
        connected,
        dotName: dot.name,
        messageCount: messages.length,
        onSend,
        onStop,
      }),

      // [Slot: session.profileOverlay] 独立悬浮在主会话区上的修改页（不遮挡 DSH left-sidebar，且相对主会话区居中）
      profileOpen && h(ProfileEditModal, {
        dot,
        avatarFrame,
        onSave: async ({ name, avatar, avatarFrame: nextFrame }) => {
          await onSaveDot({ name, avatar })
          setAvatarFrame(nextFrame)
          try { localStorage.setItem('dshbot.avatarFrame', nextFrame) } catch { /* ignore */ }
          setProfileOpen(false)
        },
        onClose: () => setProfileOpen(false),
      })),

    // =========================================================================
    // 2. 右侧栏（模仿 DSH 宿主 sidebar.right 插槽 + dockkit 标签栏）
    // =========================================================================
    sidePanel && h('aside', {
      className: 'v4-right-sidebar',
      'aria-label': '右侧栏',
      style: sidebarWidth ? { width: `${sidebarWidth}px` } : undefined,
    },
      // 左侧拖拽调宽线
      h('div', {
        className: 'v4-rs-divider',
        role: 'separator',
        'aria-orientation': 'vertical',
        title: '拖拽调整宽度',
        onPointerDown: startResize,
      }),
      // [Slot: sidebar.right.tabStrip] 40px 顶部标签栏 + 收起按钮（1:1 对齐 DSH「🧭 开始」栏）
      h('div', { className: 'v4-rs-tabstrip', role: 'tablist', 'aria-label': '右侧面板切换' },
        h('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': sidePanel === 'session',
          className: `v4-rs-tab${sidePanel === 'session' ? ' is-active' : ''}`,
          onClick: () => openTab('session'),
        }, h('span', { className: 'v4-rs-tab-label' }, '🧭 开始')),
        sidePanel !== 'session' && h('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': true,
          className: 'v4-rs-tab is-active',
          onClick: () => openTab(sidePanel),
        },
          h('span', { className: 'v4-rs-tab-label' },
            sidePanel === 'runs' ? '运行记录' : sidePanel === 'mail' ? '邮箱' : '浏览器'),
          sidePanel === 'runs' && runs.length > 0 && h('span', { className: 'v4-tab-badge' }, runs.length)),
        h('span', { className: 'v4-rs-spacer' }),
        h('button', {
          type: 'button',
          className: 'v4-rs-icon-btn',
          title: '收起右侧栏',
          'aria-label': '收起右侧栏',
          onClick: () => setSidePanel(''),
        }, h(SidebarRightIcon, { open: true }))),
      // [Slot: sidebar.right.pane.tab] 各面板主体
      h('div', { className: 'v4-rs-body' },
        sidePanel === 'session' && h(SessionPanel, {
          onOpenSettings: () => setSettingsOpen(true),
          onOpenTab: (t) => openTab(t),
        }),
        sidePanel === 'runs' && h(RunDrawer, {
          runs,
          topics,
          markdownRenderer,
          labels,
        }),
        sidePanel === 'mail' && h(MailboxPanel),
        sidePanel === 'browser' && h(BrowserPanel))),

    // =========================================================================
    // 3. 设置弹窗（Dot 配置、长期记忆、定时任务、话题管理）
    // =========================================================================
    settingsOpen && h(SettingsModal, {
      dot,
      memories,
      schedules,
      topics,
      onSaveDot: async (patch) => {
        await onSaveDot(patch)
        setSettingsOpen(false)
      },
      onAddMemory,
      onDeleteMemory,
      onAddSchedule,
      onDeleteSchedule,
      onClose: () => setSettingsOpen(false),
    }))
}
