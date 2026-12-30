import type { DotProfile, Memory, Message, Topic } from '@dshbot/protocol'
import type { LlmChatMessage } from './llm.ts'

export function buildSystemPrompt({
  dot,
  memories,
  topics,
  activeTopic,
}: {
  dot: DotProfile
  memories: Memory[]
  topics: Topic[]
  activeTopic: Topic | null
}): string {
  const lines = [
    `你是 ${dot.name}，一个常驻的个人 AI 助手。回答简洁、自然、直接，不要暴露内部实现细节。`,
    '只有当用户明确要求记住、修改或删除记忆时，才调用 memory_manage；普通对话不要主动写记忆。',
    '用户要求创建、查看、启停或删除定时任务时，调用 schedule_manage 工具处理。',
    '用户开启明显不同的新话题时，可调用 topic_manage 创建或切换话题标签。',
  ]
  if (dot.browserEnabled) {
    lines.push('云浏览器已启用：可用 browser_use 访问网页，优先使用 snapshot（紧凑 @ref 语义树）和 run_js 多步脚本以节省 token，多账号切换用 list_profiles/use_profile；遇到登录或验证码时返回 live_view 链接请用户接管。')
  }
  if (topics.length > 0) {
    const list = topics.slice(0, 20).map((t) => `${t.title}(${t.id})`).join('、')
    lines.push(`当前话题：${activeTopic ? `${activeTopic.title}(${activeTopic.id})` : '未分类'}；已有话题：${list}`)
  }
  const relevant = selectRelevantMemories(memories)
  if (relevant.length > 0) {
    lines.push('长期记忆：')
    for (const m of relevant) {
      const prefix = [m.kind, m.tag ? `#${m.tag}` : ''].filter(Boolean).join(' ')
      lines.push(`- [${prefix}] ${m.content} (id:${m.id})`)
    }
  }
  return lines.join('\n')
}

function selectRelevantMemories(memories: Memory[], maxCount = 30): Memory[] {
  const pinned = memories.filter((m) => m.pinned)
  const core = memories.filter((m) => !m.pinned && (m.kind === 'preference' || m.kind === 'todo'))
  const rest = memories.filter((m) => !m.pinned && m.kind !== 'preference' && m.kind !== 'todo')
  return [...pinned, ...core, ...rest].slice(0, maxCount)
}

export function messageToLlmFormat(msg: Message): LlmChatMessage {
  const role: 'assistant' | 'user' = msg.role === 'assistant' ? 'assistant' : 'user'
  const textParts: string[] = []
  if (msg.replyExcerpt) {
    textParts.push(`> 引用回复：${msg.replyExcerpt}`)
  }
  if (msg.role === 'scheduled') {
    textParts.push(`[定时任务] ${msg.content}`)
  } else if (msg.role === 'email') {
    textParts.push(`[收到邮件] ${msg.content}`)
  } else if (msg.content) {
    textParts.push(msg.content)
  }
  const text = textParts.join('\n')
  const attachments = Array.isArray(msg.attachments) ? msg.attachments : []
  if (role === 'user' && attachments.length > 0) {
    return {
      role: 'user',
      content: [
        ...(text ? [{ type: 'text' as const, text }] : []),
        ...attachments.map((img) => ({
          type: 'image_url' as const,
          image_url: { url: `data:${img.mime};base64,${img.data}` },
        })),
      ],
    }
  }
  return { role, content: text }
}
