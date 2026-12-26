import React from 'react'
import type { Attachment, DotProfile, Memory, Message, Run, Schedule, Topic } from '@dshbot/protocol'
import type { MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import { api, subscribeEvents } from './api.ts'
import type { MarkdownRenderer } from './components/Markdown.ts'
import type { ReplyTarget } from './components/Composer.ts'
import { SessionTemplate } from './SessionTemplate.ts'

const h = React.createElement

interface MessagesResponse {
  messages?: Message[]
  hasMore?: boolean
  running?: boolean
}

interface StateResponse {
  dot?: DotProfile
  topics?: Topic[]
  running?: boolean
}

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return `${sec}秒`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min}分${rem}秒` : `${min}分`
}

export interface AppProps {
  markdownRenderer?: MarkdownRenderer
  labels?: MarkdownLabels
}

export function App({ markdownRenderer, labels }: AppProps): unknown {
  const [dot, setDot] = React.useState<Pick<DotProfile, 'id' | 'name'>>({ id: 'dot-primary', name: 'Dot' })
  const [topics, setTopics] = React.useState<Topic[]>([])
  const [topicFilter, setTopicFilter] = React.useState('all')
  const [messages, setMessages] = React.useState<Message[]>([])
  const [hasMore, setHasMore] = React.useState(false)
  const [runs, setRuns] = React.useState<Run[]>([])
  const [memories, setMemories] = React.useState<Memory[]>([])
  const [schedules, setSchedules] = React.useState<Schedule[]>([])
  const [running, setRunning] = React.useState(false)
  const [streamText, setStreamText] = React.useState('')
  const [draft, setDraft] = React.useState('')
  const [attachments, setAttachments] = React.useState<Attachment[]>([])
  const [replyTo, setReplyTo] = React.useState<ReplyTarget | null>(null)
  const [targetTopicId, setTargetTopicId] = React.useState<string | null>(null)
  const [sending, setSending] = React.useState(false)
  const [error, setError] = React.useState<unknown>(null)
  const [connected, setConnected] = React.useState(false)
  const [now, setNow] = React.useState<number>(() => Date.now())
  const threadRef = React.useRef<HTMLDivElement>(null)

  const activeRun = React.useMemo(() => runs.find((r) => r.status === 'running') || null, [runs])

  React.useEffect(() => {
    if (!running) return undefined
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])

  const loadMessages = React.useCallback(async (filter = topicFilter): Promise<void> => {
    const qs = filter && filter !== 'all' ? `?topicId=${encodeURIComponent(filter)}` : ''
    const { data } = await api<MessagesResponse>(`/messages${qs}`)
    setMessages(data.messages || [])
    setHasMore(Boolean(data.hasMore))
    setRunning(Boolean(data.running))
  }, [topicFilter])

  const loadBootstrap = React.useCallback(async (): Promise<void> => {
    try {
      const [{ data: state }, { data: runData }, { data: memData }, { data: schData }] = await Promise.all([
        api<StateResponse>('/state'),
        api<{ runs?: Run[] }>('/runs'),
        api<{ memories?: Memory[] }>('/memories'),
        api<{ schedules?: Schedule[] }>('/schedules'),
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
      'message.created': (p) => {
        const message = p.message as Message | undefined
        if (!message) return
        setMessages((prev) => prev.some((m) => m.id === message.id) ? prev : [...prev, message])
        if (message.role === 'assistant') setStreamText('')
      },
      'run.started': (p) => {
        const run = p.run as Run | undefined
        if (!run) return
        setRunning(true)
        setStreamText('')
        setRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)])
      },
      'run.delta': (p) => {
        const delta = typeof p.delta === 'string' ? p.delta : ''
        setStreamText((prev) => prev + delta)
      },
      'run.updated': (p) => {
        const run = p.run as Run | undefined
        if (!run) return
        setRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)])
        if (run.status !== 'running') {
          setRunning(false)
          setStreamText('')
        }
      },
      'topic.updated': (p) => setTopics((p.topics as Topic[] | undefined) || []),
      'memory.updated': (p) => setMemories((p.memories as Memory[] | undefined) || []),
      'schedule.updated': (p) => setSchedules((p.schedules as Schedule[] | undefined) || []),
      'dot.updated': (p) => {
        const next = p.dot as DotProfile | undefined
        if (next) setDot(next)
      },
    }, {
      onOpen: () => setConnected(true),
      onError: () => setConnected(false),
    })
  }, [loadBootstrap])

  React.useEffect(() => {
    const el = threadRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages.length, streamText, running])

  const changeFilter = async (next: string): Promise<void> => {
    setTopicFilter(next)
    setTargetTopicId(next === 'all' ? null : next)
    await loadMessages(next).catch((err) => setError(err))
  }

  const send = async (): Promise<void> => {
    if ((!draft.trim() && attachments.length === 0) || sending || running) return
    setSending(true)
    setError(null)
    try {
      await api('/messages', {
        method: 'POST',
        body: {
          content: draft.trim(),
          attachments,
          topicId: targetTopicId || (topicFilter !== 'all' ? topicFilter : null),
          replyToId: replyTo?.id || null,
        },
      })
      setDraft('')
      setAttachments([])
      setReplyTo(null)
    } catch (err) {
      setError(err)
    } finally {
      setSending(false)
    }
  }

  const stop = async (): Promise<void> => {
    await api('/stop', { method: 'POST' }).catch((err) => setError(err))
  }

  const loadOlder = async (): Promise<void> => {
    if (messages.length === 0) return
    const beforeSeq = messages[0].seq
    const qs = new URLSearchParams({ beforeSeq: String(beforeSeq) })
    if (topicFilter !== 'all') qs.set('topicId', topicFilter)
    const { data } = await api<MessagesResponse>(`/messages?${qs}`)
    setMessages((prev) => [...(data.messages || []), ...prev])
    setHasMore(Boolean(data.hasMore))
  }

  const jumpTo = (id: string): void => {
    const el = document.getElementById(`v4-msg-${id}`)
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  const elapsedText = activeRun?.startedAt ? formatElapsed(now - activeRun.startedAt) : ''

  return h(SessionTemplate, {
    dot,
    connected,
    running,
    sending,
    error,
    onDismissError: () => setError(null),
    topics,
    topicFilter,
    onChangeTopicFilter: (id) => { void changeFilter(id) },
    messages,
    hasMore,
    onLoadOlder: () => { void loadOlder() },
    streamText,
    activeRun,
    elapsedText,
    draft,
    onDraft: setDraft,
    attachments,
    onAttachments: setAttachments,
    replyTo,
    onReply: (m) => {
      const flat = m.content.replace(/\s+/g, ' ').trim()
      setReplyTo({ id: m.id, excerpt: (flat.length > 60 ? flat.slice(0, 59).trimEnd() + '…' : flat) || '（图片）' })
      setTargetTopicId(m.topicId || null)
    },
    onClearReply: () => setReplyTo(null),
    targetTopicId,
    onTargetTopic: setTargetTopicId,
    onSend: () => { void send() },
    onStop: () => { void stop() },
    threadRef,
    onJumpTo: jumpTo,
    runs,
    memories,
    schedules,
    onSaveDot: async (patch) => {
      const { data } = await api<{ dot?: DotProfile }>('/dot', { method: 'PATCH', body: patch })
      if (data?.dot) setDot(data.dot)
      else setDot((prev) => ({ ...prev, ...patch }))
    },
    onAddMemory: (body) => { void api('/memories', { method: 'POST', body }) },
    onDeleteMemory: (id) => { void api(`/memories/${encodeURIComponent(id)}`, { method: 'DELETE' }) },
    onAddSchedule: (body) => { void api('/schedules', { method: 'POST', body }) },
    onDeleteSchedule: (id) => { void api(`/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }) },
    markdownRenderer,
    labels,
  })
}
