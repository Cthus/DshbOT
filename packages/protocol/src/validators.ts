import {
  ALLOWED_IMAGE_MIMES,
  LIMITS,
  MEMORY_KINDS,
  PRESET_AVATARS,
} from './constants.ts'
import { badRequest } from './errors.ts'
import type {
  Attachment,
  BrowserAuthProfileInput,
  DotPatch,
  MemoryInput,
  MemoryKind,
  MessageInput,
  ScheduleInput,
  TopicInput,
} from './types.ts'

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

export function isValidId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value)
}

export function isValidHhmm(value: unknown): value is string {
  return typeof value === 'string' && HHMM_RE.test(value.trim())
}

export function normalizeExcerpt(text: unknown, maxLen: number = LIMITS.MAX_EXCERPT): string {
  const flat = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`>#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (flat.length <= maxLen) return flat
  return flat.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…'
}

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw === '') return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function normalizeWeekdays(input: unknown): number[] {
  if (!Array.isArray(input) || input.length === 0) return [1, 2, 3, 4, 5, 6, 7]
  const set = new Set<number>()
  for (const item of input) {
    const n = Number(item)
    if (Number.isInteger(n) && n >= 1 && n <= 7) set.add(n)
  }
  return set.size > 0 ? [...set].sort((a, b) => a - b) : [1, 2, 3, 4, 5, 6, 7]
}

export function validateAttachments(input: unknown): Attachment[] {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) throw badRequest('attachments 必须是数组')
  if (input.length > LIMITS.MAX_ATTACHMENTS) {
    throw badRequest(`最多支持 ${LIMITS.MAX_ATTACHMENTS} 张图片`)
  }
  return input.map((item: unknown, idx: number) => {
    if (!item || typeof item !== 'object') throw badRequest(`第 ${idx + 1} 张图片格式无效`)
    const rec = item as Record<string, unknown>
    const mime = String(rec.mime ?? '').trim()
    const data = String(rec.data ?? '').trim()
    if (!(ALLOWED_IMAGE_MIMES as readonly string[]).includes(mime)) {
      throw badRequest('仅支持 PNG、JPEG、WebP、GIF 图片')
    }
    if (!data || data.length > LIMITS.MAX_ATTACHMENT_BYTES * 1.4) {
      throw badRequest('图片数据为空或超过大小限制')
    }
    return { mime, data }
  })
}

export function validateMessageInput(body: unknown): MessageInput {
  if (!body || typeof body !== 'object') throw badRequest('请求体无效')
  const rec = body as Record<string, unknown>
  const content = String(rec.content ?? rec.text ?? '').trim()
  const attachments = validateAttachments(rec.attachments ?? rec.images)
  if (!content && attachments.length === 0) {
    throw badRequest('消息内容不能为空')
  }
  const rawTopicId = rec.topicId === undefined || rec.topicId === null ? null : String(rec.topicId).trim()
  const topicId = rawTopicId && rawTopicId !== 'all' ? rawTopicId : null
  if (topicId !== null && !isValidId(topicId)) {
    throw badRequest('topicId 格式无效')
  }
  const rawReplyToId = rec.replyToId === undefined || rec.replyToId === null
    ? null
    : String(rec.replyToId).trim()
  const replyToId = rawReplyToId || null
  if (replyToId !== null && !isValidId(replyToId)) {
    throw badRequest('replyToId 格式无效')
  }
  return { content, attachments, topicId, replyToId }
}

export function validateTopicInput(body: unknown, { requireTitle = true } = {}): TopicInput {
  if (!body || typeof body !== 'object') throw badRequest('请求体无效')
  const rec = body as Record<string, unknown>
  const title = rec.title === undefined ? undefined : String(rec.title).trim().slice(0, LIMITS.MAX_TOPIC_TITLE)
  if (requireTitle && !title) throw badRequest('话题名称不能为空')
  const color = rec.color === undefined ? undefined : String(rec.color ?? '').trim().slice(0, 24)
  const archived = rec.archived === undefined ? undefined : Boolean(rec.archived)
  return {
    ...(title !== undefined ? { title } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(archived !== undefined ? { archived } : {}),
  }
}

export function validateMemoryInput(body: unknown): MemoryInput {
  if (!body || typeof body !== 'object') throw badRequest('请求体无效')
  const rec = body as Record<string, unknown>
  const content = String(rec.content ?? '').trim()
  if (!content) throw badRequest('记忆内容不能为空')
  if (content.length > LIMITS.MAX_MEMORY_CONTENT) {
    throw badRequest(`记忆内容最多 ${LIMITS.MAX_MEMORY_CONTENT} 字`)
  }
  const rawKind = String(rec.kind ?? 'note')
  const kind: MemoryKind = (MEMORY_KINDS as readonly string[]).includes(rawKind)
    ? (rawKind as MemoryKind)
    : 'note'
  const tag = String(rec.tag ?? '').trim().slice(0, LIMITS.MAX_MEMORY_TAG)
  const pinned = Boolean(rec.pinned)
  const source = String(rec.source ?? 'user').trim().slice(0, 32)
  return { kind, tag, content, pinned, source }
}

export function validateScheduleInput(body: unknown): ScheduleInput {
  if (!body || typeof body !== 'object') throw badRequest('请求体无效')
  const rec = body as Record<string, unknown>
  const name = String(rec.name ?? '').trim().slice(0, LIMITS.MAX_SCHEDULE_NAME)
  const prompt = String(rec.prompt ?? rec.text ?? '').trim()
  if (!prompt) throw badRequest('定时任务内容不能为空')
  if (prompt.length > LIMITS.MAX_SCHEDULE_PROMPT) {
    throw badRequest(`定时任务内容最多 ${LIMITS.MAX_SCHEDULE_PROMPT} 字`)
  }
  const timeHhmm = String(rec.timeHhmm ?? rec.time ?? '').trim()
  if (!isValidHhmm(timeHhmm)) {
    throw badRequest('时间格式必须为 HH:MM（24 小时制）')
  }
  const weekdays = normalizeWeekdays(rec.weekdays)
  const rawTopicId = rec.topicId === undefined || rec.topicId === null ? null : String(rec.topicId).trim()
  const topicId = rawTopicId && rawTopicId !== 'all' ? rawTopicId : null
  if (topicId !== null && !isValidId(topicId)) {
    throw badRequest('topicId 格式无效')
  }
  const enabled = rec.enabled === undefined ? true : Boolean(rec.enabled)
  return { name, prompt, timeHhmm, weekdays, topicId, enabled }
}

export function validateDotPatch(body: unknown): DotPatch {
  if (!body || typeof body !== 'object') throw badRequest('请求体无效')
  const rec = body as Record<string, unknown>
  const patch: DotPatch = {}
  if (rec.name !== undefined) {
    const name = String(rec.name).trim().slice(0, LIMITS.MAX_DOT_NAME)
    if (!name) throw badRequest('名字不能为空')
    patch.name = name
  }
  if (rec.avatar !== undefined) {
    const avatar = String(rec.avatar).trim()
    patch.avatar = (PRESET_AVATARS as readonly string[]).includes(avatar) ? avatar : 'dot'
  }
  if (rec.greetEnabled !== undefined) patch.greetEnabled = Boolean(rec.greetEnabled)
  if (rec.chatEnabled !== undefined) patch.chatEnabled = Boolean(rec.chatEnabled)
  if (rec.browserEnabled !== undefined) patch.browserEnabled = Boolean(rec.browserEnabled)
  if (rec.fontSize !== undefined) {
    if (rec.fontSize === null) {
      patch.fontSize = null
    } else {
      const size = Number(rec.fontSize)
      if (!Number.isInteger(size) || size < LIMITS.DEFAULT_FONT_SIZE_MIN || size > LIMITS.DEFAULT_FONT_SIZE_MAX) {
        throw badRequest(`字号必须在 ${LIMITS.DEFAULT_FONT_SIZE_MIN}-${LIMITS.DEFAULT_FONT_SIZE_MAX} 之间`)
      }
      patch.fontSize = size
    }
  }
  return patch
}

export function validateBrowserProfileInput(
  body: unknown,
  { requireName = true }: { requireName?: boolean } = {},
): Partial<BrowserAuthProfileInput> & { name?: string } {
  if (!body || typeof body !== 'object') throw badRequest('请求体无效')
  const rec = body as Record<string, unknown>
  const out: Partial<BrowserAuthProfileInput> & { name?: string } = {}
  if (rec.name !== undefined || requireName) {
    const name = String(rec.name ?? '').trim().slice(0, LIMITS.MAX_BROWSER_PROFILE_NAME)
    if (!name) throw badRequest('账号配置名称不能为空')
    out.name = name
  }
  if (rec.description !== undefined) {
    out.description = String(rec.description ?? '').trim().slice(0, LIMITS.MAX_BROWSER_PROFILE_DESC)
  }
  if (rec.url !== undefined) {
    const rawUrl = String(rec.url ?? '').trim()
    if (!rawUrl) {
      out.url = ''
    } else {
      let parsed: URL
      try {
        parsed = new URL(rawUrl)
      } catch {
        throw badRequest('账号配置 URL 格式无效')
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw badRequest('账号配置 URL 仅支持 http/https')
      }
      out.url = parsed.toString()
    }
  }
  if (rec.stealth !== undefined) out.stealth = Boolean(rec.stealth)
  if (rec.persistent !== undefined) out.persistent = Boolean(rec.persistent)
  return out
}
