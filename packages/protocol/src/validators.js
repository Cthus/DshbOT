import {
  ALLOWED_IMAGE_MIMES,
  LIMITS,
  MEMORY_KINDS,
  PRESET_AVATARS,
} from './constants.js'
import { badRequest } from './errors.js'

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

export function isValidId(value) {
  return typeof value === 'string' && ID_RE.test(value)
}

export function isValidHhmm(value) {
  return typeof value === 'string' && HHMM_RE.test(value.trim())
}

export function normalizeExcerpt(text, maxLen = LIMITS.MAX_EXCERPT) {
  const flat = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`>#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (flat.length <= maxLen) return flat
  return flat.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…'
}

export function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string' || raw === '') return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

export function normalizeWeekdays(input) {
  if (!Array.isArray(input) || input.length === 0) return [1, 2, 3, 4, 5, 6, 7]
  const set = new Set()
  for (const item of input) {
    const n = Number(item)
    if (Number.isInteger(n) && n >= 1 && n <= 7) set.add(n)
  }
  return set.size > 0 ? [...set].sort((a, b) => a - b) : [1, 2, 3, 4, 5, 6, 7]
}

export function validateAttachments(input) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) throw badRequest('attachments 必须是数组')
  if (input.length > LIMITS.MAX_ATTACHMENTS) {
    throw badRequest(`最多支持 ${LIMITS.MAX_ATTACHMENTS} 张图片`)
  }
  return input.map((item, idx) => {
    if (!item || typeof item !== 'object') throw badRequest(`第 ${idx + 1} 张图片格式无效`)
    const mime = String(item.mime ?? '').trim()
    const data = String(item.data ?? '').trim()
    if (!ALLOWED_IMAGE_MIMES.includes(mime)) {
      throw badRequest('仅支持 PNG、JPEG、WebP、GIF 图片')
    }
    if (!data || data.length > LIMITS.MAX_ATTACHMENT_BYTES * 1.4) {
      throw badRequest('图片数据为空或超过大小限制')
    }
    return { mime, data }
  })
}

export function validateMessageInput(body) {
  if (!body || typeof body !== 'object') throw badRequest('请求体无效')
  const content = String(body.content ?? body.text ?? '').trim()
  const attachments = validateAttachments(body.attachments ?? body.images)
  if (!content && attachments.length === 0) {
    throw badRequest('消息内容不能为空')
  }
  const rawTopicId = body.topicId === undefined || body.topicId === null ? null : String(body.topicId).trim()
  const topicId = rawTopicId && rawTopicId !== 'all' ? rawTopicId : null
  if (topicId !== null && !isValidId(topicId)) {
    throw badRequest('topicId 格式无效')
  }
  const rawReplyToId = body.replyToId === undefined || body.replyToId === null
    ? null
    : String(body.replyToId).trim()
  const replyToId = rawReplyToId || null
  if (replyToId !== null && !isValidId(replyToId)) {
    throw badRequest('replyToId 格式无效')
  }
  return { content, attachments, topicId, replyToId }
}

export function validateTopicInput(body, { requireTitle = true } = {}) {
  if (!body || typeof body !== 'object') throw badRequest('请求体无效')
  const title = body.title === undefined ? undefined : String(body.title).trim().slice(0, LIMITS.MAX_TOPIC_TITLE)
  if (requireTitle && !title) throw badRequest('话题名称不能为空')
  const color = body.color === undefined ? undefined : String(body.color ?? '').trim().slice(0, 24)
  const archived = body.archived === undefined ? undefined : Boolean(body.archived)
  return {
    ...(title !== undefined ? { title } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(archived !== undefined ? { archived } : {}),
  }
}

export function validateMemoryInput(body) {
  if (!body || typeof body !== 'object') throw badRequest('请求体无效')
  const content = String(body.content ?? '').trim()
  if (!content) throw badRequest('记忆内容不能为空')
  if (content.length > LIMITS.MAX_MEMORY_CONTENT) {
    throw badRequest(`记忆内容最多 ${LIMITS.MAX_MEMORY_CONTENT} 字`)
  }
  const kind = MEMORY_KINDS.includes(body.kind) ? body.kind : 'note'
  const tag = String(body.tag ?? '').trim().slice(0, LIMITS.MAX_MEMORY_TAG)
  const pinned = Boolean(body.pinned)
  const source = String(body.source ?? 'user').trim().slice(0, 32)
  return { kind, tag, content, pinned, source }
}

export function validateScheduleInput(body) {
  if (!body || typeof body !== 'object') throw badRequest('请求体无效')
  const name = String(body.name ?? '').trim().slice(0, LIMITS.MAX_SCHEDULE_NAME)
  const prompt = String(body.prompt ?? body.text ?? '').trim()
  if (!prompt) throw badRequest('定时任务内容不能为空')
  if (prompt.length > LIMITS.MAX_SCHEDULE_PROMPT) {
    throw badRequest(`定时任务内容最多 ${LIMITS.MAX_SCHEDULE_PROMPT} 字`)
  }
  const timeHhmm = String(body.timeHhmm ?? body.time ?? '').trim()
  if (!isValidHhmm(timeHhmm)) {
    throw badRequest('时间格式必须为 HH:MM（24 小时制）')
  }
  const weekdays = normalizeWeekdays(body.weekdays)
  const rawTopicId = body.topicId === undefined || body.topicId === null ? null : String(body.topicId).trim()
  const topicId = rawTopicId && rawTopicId !== 'all' ? rawTopicId : null
  if (topicId !== null && !isValidId(topicId)) {
    throw badRequest('topicId 格式无效')
  }
  const enabled = body.enabled === undefined ? true : Boolean(body.enabled)
  return { name, prompt, timeHhmm, weekdays, topicId, enabled }
}

export function validateDotPatch(body) {
  if (!body || typeof body !== 'object') throw badRequest('请求体无效')
  const patch = {}
  if (body.name !== undefined) {
    const name = String(body.name).trim().slice(0, LIMITS.MAX_DOT_NAME)
    if (!name) throw badRequest('名字不能为空')
    patch.name = name
  }
  if (body.avatar !== undefined) {
    const avatar = String(body.avatar).trim()
    patch.avatar = PRESET_AVATARS.includes(avatar) ? avatar : 'dot'
  }
  if (body.greetEnabled !== undefined) patch.greetEnabled = Boolean(body.greetEnabled)
  if (body.chatEnabled !== undefined) patch.chatEnabled = Boolean(body.chatEnabled)
  if (body.browserEnabled !== undefined) patch.browserEnabled = Boolean(body.browserEnabled)
  if (body.fontSize !== undefined) {
    if (body.fontSize === null) {
      patch.fontSize = null
    } else {
      const size = Number(body.fontSize)
      if (!Number.isInteger(size) || size < LIMITS.DEFAULT_FONT_SIZE_MIN || size > LIMITS.DEFAULT_FONT_SIZE_MAX) {
        throw badRequest(`字号必须在 ${LIMITS.DEFAULT_FONT_SIZE_MIN}-${LIMITS.DEFAULT_FONT_SIZE_MAX} 之间`)
      }
      patch.fontSize = size
    }
  }
  return patch
}
