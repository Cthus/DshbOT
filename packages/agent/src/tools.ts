import {
  LIMITS,
  SSE_EVENTS,
  validateMemoryInput,
  validateScheduleInput,
  validateTopicInput,
} from '@dshbot/protocol'
import type {
  DotProfile,
  Memory,
  MemoryInput,
  Message,
  Run,
  RunPlanStep,
  Schedule,
  ScheduleInput,
  SseEventName,
  Topic,
} from '@dshbot/protocol'
import type { ToolDefinition } from './llm.ts'

export interface AgentDb {
  dot: { get(): DotProfile | null }
  topics: {
    list(): Topic[]
    get(id: string): Topic | null
    create(input: { title: string; color?: string }): Topic
  }
  memories: {
    list(): Memory[]
    create(input: MemoryInput): Memory
    delete(id: string): boolean
  }
  schedules: {
    list(): Schedule[]
    create(input: ScheduleInput): Schedule
    update(id: string, patch: Partial<Schedule>): Schedule | null
    delete(id: string): boolean
  }
  messages: {
    create(input: { topicId?: string | null; runId?: string | null; role: Message['role']; content: string }): Message
    recentForContext(input: { topicId?: string | null; limit?: number }): Message[]
  }
  runs: {
    create(input: { topicId?: string | null; triggerMessageId?: string | null; status?: Run['status'] }): Run
    update(id: string, patch: Partial<Run>): Run | null
  }
}

export interface ToolContext {
  topicId: string | null
  setTopicId(next: string | null): void
  updatePlan(plan: RunPlanStep[]): void
}

export interface AgentServices {
  sendEmail?: (args: Record<string, unknown>) => Promise<unknown>
}

export function createToolRegistry({
  db,
  emit,
  services = {},
}: {
  db: AgentDb
  emit: (event: SseEventName, data: unknown) => void
  services?: AgentServices
}): {
  definitions: ToolDefinition[]
  execute(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<unknown>
} {
  const definitions: ToolDefinition[] = [
    {
      type: 'function',
      function: {
        name: 'todo_write',
        description: '更新当前任务的步骤计划列表。',
        parameters: {
          type: 'object',
          properties: {
            todos: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  content: { type: 'string' },
                  status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
                },
                required: ['content', 'status'],
              },
            },
          },
          required: ['todos'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'memory_manage',
        description: '管理用户明确要求的长期记忆（新增、列出、删除）。普通聊天不要主动写入记忆。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'save', 'delete'] },
            id: { type: 'string' },
            kind: { type: 'string', enum: ['preference', 'background', 'todo', 'note'] },
            tag: { type: 'string' },
            content: { type: 'string' },
            pinned: { type: 'boolean' },
          },
          required: ['action'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'topic_manage',
        description: '管理话题标签（列出、新建或切换当前回复所属话题）。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'create', 'switch'] },
            id: { type: 'string' },
            title: { type: 'string' },
          },
          required: ['action'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'schedule_manage',
        description: '创建、查看、启停或删除定时任务。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'create', 'toggle', 'delete'] },
            id: { type: 'string' },
            name: { type: 'string' },
            prompt: { type: 'string' },
            timeHhmm: { type: 'string', description: '24 小时制 HH:MM' },
            weekdays: { type: 'array', items: { type: 'integer' } },
            enabled: { type: 'boolean' },
          },
          required: ['action'],
        },
      },
    },
    ...(typeof services.sendEmail === 'function' ? [{
      type: 'function' as const,
      function: {
        name: 'send_email',
        description: '使用 Dot 的独立邮箱发送邮件。',
        parameters: {
          type: 'object',
          properties: {
            to: { type: 'string', description: '收件人邮箱地址' },
            subject: { type: 'string', description: '邮件主题' },
            text: { type: 'string', description: '邮件正文' },
            inReplyTo: { type: 'string', description: '可选，回复的 Message-ID' },
          },
          required: ['to', 'subject', 'text'],
        },
      },
    }] : []),
  ]

  async function execute(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<unknown> {
    if (name === 'todo_write') {
      const todos = Array.isArray(args?.todos) ? args.todos : []
      const plan: RunPlanStep[] = todos.slice(0, 20).map((t) => {
        const rec = (t ?? {}) as Record<string, unknown>
        const rawStatus = String(rec.status ?? 'pending')
        const status: RunPlanStep['status'] =
          rawStatus === 'in_progress' || rawStatus === 'completed' ? rawStatus : 'pending'
        return { content: String(rec.content ?? '').slice(0, 200), status }
      })
      ctx.updatePlan(plan)
      return { ok: true, count: plan.length }
    }

    if (name === 'memory_manage') {
      if (args.action === 'list') {
        return { ok: true, memories: db.memories.list() }
      }
      if (args.action === 'save') {
        const existing = db.memories.list()
        if (existing.length >= LIMITS.MAX_MEMORY_ITEMS) {
          return { ok: false, error: `记忆数量已达上限（${LIMITS.MAX_MEMORY_ITEMS}）` }
        }
        const input = validateMemoryInput(args)
        const dup = existing.find((m) => m.content === input.content)
        if (dup) return { ok: true, memory: dup, duplicate: true }
        const memory = db.memories.create(input)
        emit(SSE_EVENTS.MEMORY_UPDATED, { memories: db.memories.list() })
        return { ok: true, memory }
      }
      if (args.action === 'delete') {
        if (!args.id) return { ok: false, error: '缺少记忆 id' }
        const deleted = db.memories.delete(String(args.id))
        emit(SSE_EVENTS.MEMORY_UPDATED, { memories: db.memories.list() })
        return { ok: deleted }
      }
    }

    if (name === 'topic_manage') {
      if (args.action === 'list') {
        return { ok: true, topics: db.topics.list() }
      }
      if (args.action === 'create') {
        const input = validateTopicInput(args)
        const topic = db.topics.create({ title: input.title ?? '新话题', color: input.color })
        ctx.setTopicId(topic.id)
        emit(SSE_EVENTS.TOPIC_UPDATED, { topics: db.topics.list() })
        return { ok: true, topic }
      }
      if (args.action === 'switch') {
        const topic = args.id ? db.topics.get(String(args.id)) : null
        if (!topic) return { ok: false, error: '没有这个话题' }
        ctx.setTopicId(topic.id)
        return { ok: true, topic }
      }
    }

    if (name === 'schedule_manage') {
      if (args.action === 'list') {
        return { ok: true, schedules: db.schedules.list() }
      }
      if (args.action === 'create') {
        const input = validateScheduleInput({ ...args, topicId: ctx.topicId ?? null })
        const schedule = db.schedules.create(input)
        emit(SSE_EVENTS.SCHEDULE_UPDATED, { schedules: db.schedules.list() })
        return { ok: true, schedule }
      }
      if (args.action === 'toggle') {
        if (!args.id) return { ok: false, error: '缺少定时任务 id' }
        const updated = db.schedules.update(String(args.id), { enabled: Boolean(args.enabled) })
        emit(SSE_EVENTS.SCHEDULE_UPDATED, { schedules: db.schedules.list() })
        return { ok: Boolean(updated), schedule: updated }
      }
      if (args.action === 'delete') {
        if (!args.id) return { ok: false, error: '缺少定时任务 id' }
        const deleted = db.schedules.delete(String(args.id))
        emit(SSE_EVENTS.SCHEDULE_UPDATED, { schedules: db.schedules.list() })
        return { ok: deleted }
      }
    }

    if (name === 'send_email' && typeof services.sendEmail === 'function') {
      return services.sendEmail(args)
    }

    return { ok: false, error: `未知工具：${name}` }
  }

  return { definitions, execute }
}
