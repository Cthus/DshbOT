import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

const PREFIX = 'dshbot'
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
const KEY_PATTERN = /^dshbot_([0-9a-f]{8})_([A-Za-z0-9_-]{20,})$/
export const SCOPES = ['admin', 'device']

function derive(secret, salt) {
  return scryptSync(secret, Buffer.from(salt, 'base64'), 32, SCRYPT)
}

export function parseKey(text) {
  if (typeof text !== 'string') return null
  const match = KEY_PATTERN.exec(text.trim())
  return match ? { id: match[1], secret: match[2] } : null
}

/** Import a key that was handed to the operator out of band. The id is kept. */
export function importKeyRecord(text, { name = 'bootstrap', scope = 'admin' } = {}) {
  const parsed = parseKey(text)
  if (!parsed) throw new Error('密钥格式不对，应形如 dshbot_xxxxxxxx_<secret>')
  const salt = randomBytes(16).toString('base64')
  return {
    record: {
      id: parsed.id,
      name,
      scope: SCOPES.includes(scope) ? scope : 'device',
      salt,
      hash: derive(parsed.secret, salt).toString('base64'),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    },
    key: `${PREFIX}_${parsed.id}_${parsed.secret}`,
  }
}

/** Mint a brand new key. The plaintext is returned once and never stored. */
export function createKeyRecord({ name = 'key', scope = 'device' } = {}) {
  const id = randomBytes(4).toString('hex')
  const secret = randomBytes(32).toString('base64url')
  const salt = randomBytes(16).toString('base64')
  return {
    record: {
      id,
      name: String(name).slice(0, 64),
      scope: SCOPES.includes(scope) ? scope : 'device',
      salt,
      hash: derive(secret, salt).toString('base64'),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    },
    key: `${PREFIX}_${id}_${secret}`,
  }
}

export function verifyKey(text, keysById) {
  const parsed = parseKey(text)
  if (!parsed) return null
  const record = keysById.get(parsed.id)
  if (!record) return null
  const expected = Buffer.from(record.hash, 'base64')
  const actual = derive(parsed.secret, record.salt)
  if (expected.length !== actual.length) return null
  return timingSafeEqual(expected, actual) ? record : null
}

/** Crude per-address throttle for failed authentication attempts. */
export class AuthLimiter {
  constructor({ windowMs = 60_000, max = 12 } = {}) {
    this.windowMs = windowMs
    this.max = max
    this.entries = new Map()
  }

  allow(address) {
    const now = Date.now()
    const entry = this.entries.get(address)
    if (!entry || entry.resetAt <= now) {
      this.entries.set(address, { count: 0, resetAt: now + this.windowMs })
      return true
    }
    return entry.count < this.max
  }

  fail(address) {
    const now = Date.now()
    const entry = this.entries.get(address)
    if (!entry || entry.resetAt <= now) {
      this.entries.set(address, { count: 1, resetAt: now + this.windowMs })
      return
    }
    entry.count += 1
  }

  sweep(now = Date.now()) {
    for (const [address, entry] of this.entries) {
      if (entry.resetAt <= now) this.entries.delete(address)
    }
  }
}

/**
 * Short-lived, single-use, purpose-bound tickets. The browser can only put a
 * WebSocket URL in a query string, so the long-lived key never travels there.
 */
export class TicketStore {
  constructor({ ttlMs = 60_000, max = 2048 } = {}) {
    this.ttlMs = ttlMs
    this.max = max
    this.tickets = new Map()
  }

  issue(dotId, purpose) {
    const now = Date.now()
    this.sweep(now)
    if (this.tickets.size >= this.max) {
      const oldest = this.tickets.keys().next().value
      this.tickets.delete(oldest)
    }
    const token = randomBytes(24).toString('base64url')
    this.tickets.set(token, { dotId, purpose, expiresAt: now + this.ttlMs })
    return { token, expiresAt: now + this.ttlMs }
  }

  consume(token, purpose) {
    if (typeof token !== 'string' || !token) return null
    const now = Date.now()
    const entry = this.tickets.get(token)
    if (!entry) return null
    this.tickets.delete(token)
    if (entry.expiresAt <= now) return null
    if (purpose && entry.purpose !== purpose) return null
    return entry
  }

  sweep(now = Date.now()) {
    for (const [token, entry] of this.tickets) {
      if (entry.expiresAt <= now) this.tickets.delete(token)
    }
  }
}
