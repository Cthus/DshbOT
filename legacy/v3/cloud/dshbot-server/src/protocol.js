import { VIEWPORT } from './config.js'

export const PROTOCOL_VERSION = 2
export const FRAME_HEADER_BYTES = 16
export const JSON_LIMIT = 64 * 1024
export const FRAME_HIGH_WATER = 256 * 1024
export const MAX_EARLY_MESSAGES = 32

/** Human readable text for every v2 error code. The wire contract only adds `state`. */
export const ERROR_TEXT = {
  busy: '另一个设备正在控制这个浏览器',
  'not-controller': '先获取控制权才能操作这个浏览器',
  'stale-epoch': '控制权已切换，请刷新状态后重试',
  'stale-document': '页面已切换，请核对最新画面后重试',
  'stale-session': '浏览器实例已更换，请刷新状态后重试',
  'request-changed': '接管请求已更新，请核对最新画面',
  paused: '浏览器正由用户接管或等待交还，暂时不能访问',
  'browser-closed': '远端浏览器已关闭',
  'version-required': '需要携带浏览器版本（sessionId、epoch、document）',
  'upgrade-required': '该浏览器已启用新版流协议，请升级客户端',
  'v2-not-enabled': '浏览器服务未启用新版流协议',
  'bad-input': '请求格式不正确',
  'bad-message': '未知的消息类型',
  'rate-limited': '操作过于频繁',
  'too-many-viewers': '同时观看的窗口过多',
  'heartbeat-timeout': '心跳超时',
  'slow-viewer': '网络较慢，请重新连接',
  timeout: '页面加载超时',
  'controller-busy': '正在被人工接管，请等交还后再操作',
}

const CLIENT_ERROR_CODES = new Set([
  'bad-action', 'bad-url', 'bad-input', 'bad-message', 'version-required', 'upgrade-required', 'v2-not-enabled',
])
const CONFLICT_ERROR_CODES = new Set([
  'busy', 'not-controller', 'stale-epoch', 'stale-document', 'stale-session', 'request-changed', 'paused',
  'browser-closed', 'too-many-viewers', 'rate-limited', 'controller-busy', 'heartbeat-timeout', 'slow-viewer',
])

export function statusForCode(code) {
  if (CLIENT_ERROR_CODES.has(code)) return 400
  if (code === 'timeout') return 504
  if (CONFLICT_ERROR_CODES.has(code)) return 409
  return 400
}

export function messageForCode(code, fallback) {
  return ERROR_TEXT[code] ?? fallback ?? String(code ?? 'error')
}

/** 16-byte big-endian header: document, epoch, frameSeq, appliedInputSeq. */
export function encodeFrame(frame) {
  const header = Buffer.alloc(FRAME_HEADER_BYTES)
  header.writeUInt32BE(frame.document >>> 0, 0)
  header.writeUInt32BE(frame.epoch >>> 0, 4)
  header.writeUInt32BE(frame.frameSeq >>> 0, 8)
  header.writeUInt32BE(frame.appliedInputSeq >>> 0, 12)
  return Buffer.concat([header, frame.jpeg])
}

export function decodeFrame(payload) {
  const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  if (raw.length < FRAME_HEADER_BYTES) return null
  return {
    document: raw.readUInt32BE(0),
    epoch: raw.readUInt32BE(4),
    frameSeq: raw.readUInt32BE(8),
    appliedInputSeq: raw.readUInt32BE(12),
    jpeg: raw.subarray(FRAME_HEADER_BYTES),
  }
}

const NAMED_KEYS = new Set([
  'Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'Space',
])

function keyToken(token) {
  if (NAMED_KEYS.has(token)) return true
  if (/^[A-Za-z0-9]$/.test(token)) return true
  if (/^F([1-9]|1[0-2])$/.test(token)) return true
  return false
}

/** Human key events accept single keys and up to three-part combinations like Control+a. */
export function validKey(key, { combo = true } = {}) {
  if (typeof key !== 'string' || key.length === 0 || key.length > 40) return false
  if (!combo) return keyToken(key)
  const parts = key.split('+')
  if (parts.length === 0 || parts.length > 3) return false
  return parts.every(keyToken)
}

const SECRET_QUERY_KEY = /(token|key|secret|passw|pwd|auth|session|sig|signature|code|credential|otp|verification|ticket)/i

/**
 * URLs shown to the model must not carry credentials, query secrets or exceed
 * a sensible length. The same helper is used for state? No: the UI address bar
 * keeps the raw URL; only model views are sanitized.
 */
export function sanitizeUrl(raw) {
  if (typeof raw !== 'string' || raw === '') return ''
  let url
  try {
    url = new URL(raw)
  } catch {
    return raw.slice(0, 300)
  }
  if (url.username || url.password) {
    url.username = ''
    url.password = ''
  }
  for (const name of [...url.searchParams.keys()]) {
    if (SECRET_QUERY_KEY.test(name)) url.searchParams.delete(name)
  }
  const text = url.href
  return text.length > 600 ? `${text.slice(0, 600)}…` : text
}

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

export function inViewport(x, y) {
  return isFiniteNumber(x) && isFiniteNumber(y) && x >= 0 && y >= 0 && x < VIEWPORT.width && y < VIEWPORT.height
}

export function uint(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}
