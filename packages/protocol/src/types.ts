export type MessageRole = 'user' | 'assistant' | 'scheduled' | 'email' | 'system'
export type RunStatus = 'running' | 'completed' | 'error' | 'interrupted'
export type MemoryKind = 'preference' | 'background' | 'todo' | 'note'
export type BrowserTransport = 'ws-v2' | 'http-v1' | 'off'

export interface Attachment {
  mime: string
  data: string
}

export interface DotProfile {
  id: string
  name: string
  avatar: string
  greetEnabled: boolean
  chatEnabled: boolean
  browserEnabled: boolean
  fontSize: number | null
  mailboxConfigured: boolean
  browserTransport?: BrowserTransport
  updatedAt: number
}

export interface DotPatch {
  name?: string
  avatar?: string
  greetEnabled?: boolean
  chatEnabled?: boolean
  browserEnabled?: boolean
  fontSize?: number | null
}

export interface Topic {
  id: string
  title: string
  color: string
  archived: boolean
  createdAt: number
  updatedAt: number
}

export interface Message {
  seq: number
  id: string
  topicId: string | null
  runId: string | null
  role: MessageRole
  content: string
  attachments: Attachment[]
  replyToId: string | null
  replyExcerpt: string
  createdAt: number
}

export interface RunPlanStep {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface RunToolStep {
  name: string
  status: 'running' | 'done' | 'error'
}

export interface Run {
  id: string
  topicId: string | null
  triggerMessageId: string | null
  replyMessageId: string | null
  status: RunStatus
  plan: RunPlanStep[]
  steps: RunToolStep[]
  error: string
  startedAt: number
  endedAt: number | null
  triggerContent?: string
  replyContent?: string
}

export interface Memory {
  id: string
  kind: MemoryKind
  tag: string
  content: string
  pinned: boolean
  source: string
  createdAt: number
  updatedAt: number
}

export interface Schedule {
  id: string
  name: string
  prompt: string
  timeHhmm: string
  weekdays: number[]
  topicId: string | null
  enabled: boolean
  lastFiredDay: string
  createdAt: number
  updatedAt: number
}

export interface MessageInput {
  content: string
  attachments: Attachment[]
  topicId: string | null
  replyToId: string | null
}

export interface TopicInput {
  title?: string
  color?: string
  archived?: boolean
}

export interface MemoryInput {
  kind: MemoryKind
  tag: string
  content: string
  pinned: boolean
  source: string
}

export interface ScheduleInput {
  name: string
  prompt: string
  timeHhmm: string
  weekdays: number[]
  topicId: string | null
  enabled: boolean
}
