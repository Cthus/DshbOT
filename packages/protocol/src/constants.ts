/**
 * Shared DshbOT v4 protocol constants.
 * Single source of truth for server, agent, bridge, and client UI.
 */

export const PRODUCT_NAME = 'dshbot'
export const API_VERSION = '4.0.0'
export const API_MAJOR = 4
export const API_PREFIX = '/api/v4'
export const HEALTH_PATH = '/dshbot-health'

export const HEADER_API_VERSION = 'x-dshbot-api-version'
export const HEADER_VERSION_MISMATCH = 'x-dshbot-version-mismatch'
export const HEADER_PLUGIN_VERSION = 'x-dshbot-plugin-version'
export const HEADER_CLOUD_VERSION = 'x-dshbot-cloud-version'

export const LIMITS = Object.freeze({
  MAX_TOPICS: 50,
  MAX_TOPIC_TITLE: 60,
  MAX_MEMORY_ITEMS: 200,
  MAX_MEMORY_CONTENT: 200,
  MAX_MEMORY_TAG: 30,
  MAX_SCHEDULES: 50,
  MAX_SCHEDULE_NAME: 60,
  MAX_SCHEDULE_PROMPT: 2000,
  MAX_EXCERPT: 160,
  MAX_MESSAGE_BYTES: 4 * 1024 * 1024,
  MAX_ATTACHMENTS: 4,
  MAX_ATTACHMENT_BYTES: 700 * 1024,
  DEFAULT_PAGE_SIZE: 40,
  MAX_PAGE_SIZE: 100,
  DEFAULT_MAX_STEPS: 12,
  MAX_DOT_NAME: 40,
  MAX_BROWSER_PROFILES: 30,
  MAX_BROWSER_PROFILE_NAME: 60,
  MAX_BROWSER_PROFILE_DESC: 240,
  MAX_BROWSER_JS_CHARS: 16_000,
  MAX_SNAPSHOT_CHARS: 24_000,
  MAX_BROWSER_ACTIONS: 40,
  DEFAULT_FONT_SIZE_MIN: 10,
  DEFAULT_FONT_SIZE_MAX: 22,
})

export const MESSAGE_ROLES = Object.freeze([
  'user',
  'assistant',
  'scheduled',
  'email',
  'system',
] as const)

export const RUN_STATUS = Object.freeze({
  RUNNING: 'running',
  COMPLETED: 'completed',
  ERROR: 'error',
  INTERRUPTED: 'interrupted',
} as const)

export const MEMORY_KINDS = Object.freeze([
  'preference',
  'background',
  'todo',
  'note',
] as const)

export const SSE_EVENTS = Object.freeze({
  HELLO: 'hello',
  MESSAGE_CREATED: 'message.created',
  RUN_STARTED: 'run.started',
  RUN_DELTA: 'run.delta',
  RUN_UPDATED: 'run.updated',
  TOPIC_UPDATED: 'topic.updated',
  MEMORY_UPDATED: 'memory.updated',
  SCHEDULE_UPDATED: 'schedule.updated',
  DOT_UPDATED: 'dot.updated',
  MAIL_RECEIVED: 'mail.received',
  BROWSER_UPDATED: 'browser.updated',
  HEARTBEAT: 'heartbeat',
} as const)

export type SseEventName = (typeof SSE_EVENTS)[keyof typeof SSE_EVENTS]

export const ALLOWED_IMAGE_MIMES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const)

export const PRESET_AVATARS = Object.freeze([
  'dot',
  'spark',
  'orbit',
  'wave',
  'leaf',
  'owl',
  'bolt',
  'moon',
] as const)

export const DEFAULT_DOT = Object.freeze({
  id: 'dot-primary',
  name: 'Dot',
  avatar: 'dot',
  greetEnabled: true,
  chatEnabled: true,
  browserEnabled: false,
  fontSize: null as number | null,
})
