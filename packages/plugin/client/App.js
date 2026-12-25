import React from 'react'
import { api, subscribeEvents } from './api.js'
import { SafeMarkdown } from './components/Markdown.js'
import { MessageItem } from './components/MessageItem.js'
import { Composer } from './components/Composer.js'
import { RunDrawer } from './components/RunDrawer.js'
import { MailboxPanel } from './components/MailboxPanel.js'
import { BrowserPanel } from './components/BrowserPanel.js'
import { SettingsModal } from './components/SettingsModal.js'
import { ErrorBanner } from './components/ErrorBanner.js'

const h = React.createElement

export function App({ markdownRenderer, labels }) {
  const [dot, setDot] = React.useState({ id: 'dot-primary', name: 'Dot' })
  const [topics, setTopics] = React.useState([])
  const [topicFilter, setTopicFilter] = React.useState('all')
  const [messages, setMessages] = React.useState([])
  const [hasMore, setHasMore] = React.useState(false)
  const [runs, setRuns] = React.useState([])
  const [memories, setMemories] = React.useState([])
  const [schedules, setSchedules] = React.useState([])
  const [running, setRunning] = React.useState(false)
  const [streamText, setStreamText] = React.useState('')
  const [draft, setDraft] = React.useState('')
  const [replyTo, setReplyTo] = React.useState(null)
  const [targetTopicId, setTargetTopicId] = React.useState(null)
  const [sending, setSending] = React.useState(false)
  const [sidePanel, setSidePanel] = React.useState('')
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const [error, setError] = React.useState(null)
  const [connected, setConnected] = React.useState(false)
  const threadRef = React.useRef(null)

  const topicMap = React.useMemo(() => new Map(topics.map((t) => [t.id, t.title])), [topics])

  const loadMessages = React.useCallback(async (filter = topicFilter) => {
    const qs = filter && filter !== 'all' ? `?topicId=${encodeURIComponent(filter)}` : ''
    const { data } = await api(`/messages${qs}`)
    setMessages(data.messages || [])
    setHasMore(Boolean(data.hasMore))
    setRunning(Boolean(data.running))
  }, [topicFilter])

  const loadBootstrap = React.useCallback(async () => {
    try {
      const [{ data: state }, { data: runData }, { data: memData }, { data: schData }] = await Promise.all([
        api('/state'),
        api('/runs'),
        api('/memories'),
        api('/schedules'),
      ])
      if (state.dot) setDot(state.dot)
      setTopics(state.topics || [])
      setRunning(Boolean(state.running))
      setRuns(runData.runs || [])
      setMemories(memData.memories || [])
      setSchedules(schData.schedules || [])
      await loadMessages('all')
      setError(null)
    } catch (err) {
      setError(err)
    }
  }, [loadMessages])

  React.useEffect(() => {
    void loadBootstrap()
    return subscribeEvents({
      hello: (p) => setRunning(Boolean(p.running)),
      'message.created': ({ message }) => {
        setMessages((prev) => prev.some((m) => m.id === message.id) ? prev : [...prev, message])
        if (message.role === 'assistant') setStreamText('')
      },
      'run.started': ({ run }) => {
        setRunning(true)
        setStreamText('')
        setRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)])
      },
      'run.delta': ({ delta }) => {
        setStreamText((prev) => prev + delta)
      },
      'run.updated': ({ run }) => {
        setRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)])
        if (run.status !== 'running') {
          setRunning(false)
          setStreamText('')
        }
      },
      'topic.updated': ({ topics: next }) => setTopics(next || []),
      'memory.updated': ({ memories: next }) => setMemories(next || []),
      'schedule.updated': ({ schedules: next }) => setSchedules(next || []),
      'dot.updated': ({ dot: next }) => next && setDot(next),
    }, {
      onOpen: () => setConnected(true),
      onError: () => setConnected(false),
    })
  }, [loadBootstrap])

  React.useEffect(() => {
    const el = threadRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages.length, streamText])

  const changeFilter = async (next) => {
    setTopicFilter(next)
    setTargetTopicId(next === 'all' ? null : next)
    await loadMessages(next).catch((err) => setError(err))
  }

  const send = async () => {
    if (!draft.trim() || sending || running) return
    setSending(true)
    setError(null)
    try {
      await api('/messages', {
        method: 'POST',
        body: {
          content: draft.trim(),
          topicId: targetTopicId || (topicFilter !== 'all' ? topicFilter : null),
          replyToId: replyTo?.id || null,
        },
      })
      setDraft('')
      setReplyTo(null)
    } catch (err) {
      setError(err)
    } finally {
      setSending(false)
    }
  }

  const stop = async () => {
    await api('/stop', { method: 'POST' }).catch((err) => setError(err))
  }

  const loadOlder = async () => {
    if (messages.length === 0) return
    const beforeSeq = messages[0].seq
    const qs = new URLSearchParams({ beforeSeq: String(beforeSeq) })
    if (topicFilter !== 'all') qs.set('topicId', topicFilter)
    const { data } = await api(`/messages?${qs}`)
    setMessages((prev) => [...(data.messages || []), ...prev])
    setHasMore(Boolean(data.hasMore))
  }

  const jumpTo = (id) => {
    const el = document.getElementById(`v4-msg-${id}`)
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  return h('div', { className: 'v4-shell' },
    h('main', { className: 'v4-main' },
      h('header', { className: 'v4-head' },
        h('div', { className: 'v4-brand' },
          h('span', { className: `v4-dot${connected ? ' is-live' : ''}` }),
          h('strong', null, dot.name)),
        h('select', {
          className: 'v4-topic-select',
          value: topicFilter,
          'aria-label': '筛选话题',
          onChange: (e) => void changeFilter(e.target.value),
        },
          h('option', { value: 'all' }, '全部对话'),
          topics.map((t) => h('option', { key: t.id, value: t.id }, t.title))),
        h('div', { className: 'v4-head-actions' },
          h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => setSidePanel((p) => p === 'runs' ? '' : 'runs') }, '运行记录'),
          h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => setSidePanel((p) => p === 'mail' ? '' : 'mail') }, '邮箱'),
          h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => setSidePanel((p) => p === 'browser' ? '' : 'browser') }, '浏览器'),
          h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => setSettingsOpen(true) }, '设置'))),
      error && h('div', { className: 'v4-err-wrap' },
        h(ErrorBanner, { error, onDismiss: () => setError(null) })),
      h('div', { className: 'v4-thread', ref: threadRef, role: 'log' },
        h('div', { className: 'v4-thread-inner' },
          hasMore && h('button', { type: 'button', className: 'v4-ghost-btn v4-center', onClick: () => void loadOlder() }, '加载更早的消息'),
          messages.map((msg) => h(MessageItem, {
            key: msg.id,
            message: msg,
            topicTitle: topicFilter === 'all' && msg.topicId ? topicMap.get(msg.topicId) : '',
            onSelectTopic: (id) => id && void changeFilter(id),
            onReply: (m) => {
              setReplyTo({ id: m.id, excerpt: m.content.replace(/\s+/g, ' ').trim().slice(0, 120) || '（图片）' })
              setTargetTopicId(m.topicId || null)
            },
            onJumpTo: jumpTo,
            markdownRenderer,
            labels,
          })),
          running && h('div', { className: 'v4-msg is-assistant v4-stream' },
            streamText
              ? h(SafeMarkdown, { text: streamText, renderer: markdownRenderer, labels })
              : h('span', { className: 'v4-muted' }, '正在思考…')))),
      h(Composer, {
        draft,
        onDraft: setDraft,
        replyTo,
        onClearReply: () => setReplyTo(null),
        topics,
        targetTopicId,
        onTargetTopic: setTargetTopicId,
        running,
        sending,
        onSend: () => void send(),
        onStop: () => void stop(),
      })),
    sidePanel === 'runs' && h(RunDrawer, {
      runs,
      topics,
      onClose: () => setSidePanel(''),
      markdownRenderer,
      labels,
    }),
    sidePanel === 'mail' && h(MailboxPanel, { onClose: () => setSidePanel('') }),
    sidePanel === 'browser' && h(BrowserPanel, { onClose: () => setSidePanel('') }),
    settingsOpen && h(SettingsModal, {
      dot,
      memories,
      schedules,
      topics,
      onSaveDot: async (patch) => { await api('/dot', { method: 'PATCH', body: patch }); setSettingsOpen(false) },
      onAddMemory: (body) => void api('/memories', { method: 'POST', body }),
      onDeleteMemory: (id) => void api(`/memories/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      onAddSchedule: (body) => void api('/schedules', { method: 'POST', body }),
      onDeleteSchedule: (id) => void api(`/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      onClose: () => setSettingsOpen(false),
    }))
}
