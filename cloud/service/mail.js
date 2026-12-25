/**
 * dshbot — the Dot's own mailbox.
 *
 * A small, dependency-free SMTP/IMAP client plus a MIME reader. It is used for
 * three mailbox modes: an existing IMAP account, a catch-all mailbox on a
 * self-hosted domain, and a local virtual mailbox (no network at all).
 */

import { randomUUID } from 'node:crypto'
import { connect as connectTcp } from 'node:net'
import { connect as connectTls } from 'node:tls'
import { TextDecoder } from 'node:util'

export const MAIL_MODES = ['imap', 'domain', 'local']
const CONNECT_TIMEOUT = 20_000
const RECENT_LIMIT = 30
const BODY_TEXT_LIMIT = 20_000

const clip = (value, max) => String(value ?? '').slice(0, max)
const oneLine = (value, max) => clip(value, max).replace(/[\r\n]+/g, ' ').trim()

export function validAddress(value) {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value)
}

function validPort(value, fallback) {
  const port = Number(value)
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback
}

function server(raw, previous, fallbackPort) {
  raw = raw !== null && typeof raw === 'object' ? raw : {}
  previous = previous !== null && typeof previous === 'object' ? previous : {}
  return {
    host: oneLine(raw.host ?? previous.host, 200),
    port: validPort(raw.port ?? previous.port, fallbackPort),
    secure: raw.secure === undefined ? previous.secure !== false : raw.secure === true,
    user: clip(raw.user ?? previous.user, 320).trim(),
    password: typeof raw.password === 'string' ? raw.password.slice(0, 1024) : clip(previous.password, 1024),
  }
}

function slugOf(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '').replace(/^[._-]+/, '').slice(0, 40) || 'dot'
}

function recentEntry(raw) {
  if (raw === null || typeof raw !== 'object') return null
  return {
    id: clip(raw.id, 120) || randomUUID(),
    direction: raw.direction === 'out' ? 'out' : 'in',
    from: oneLine(raw.from, 320),
    to: oneLine(raw.to, 320),
    subject: oneLine(raw.subject, 200),
    text: clip(raw.text, 2000),
    messageId: oneLine(raw.messageId, 320),
    inReplyTo: oneLine(raw.inReplyTo, 320),
    references: oneLine(raw.references, 1000),
    at: Number.isFinite(raw.at) ? raw.at : Date.now(),
  }
}

/** Normalize the persisted mailbox settings of one Dot. */
export function normalizeMailbox(raw, previous) {
  raw = raw !== null && typeof raw === 'object' ? raw : {}
  previous = previous !== null && typeof previous === 'object' ? previous : {}
  const mode = MAIL_MODES.includes(raw.mode) ? raw.mode : (previous.mode ?? 'imap')
  const enabled = raw.enabled === undefined ? previous.enabled === true : raw.enabled === true
  const localpart = slugOf(raw.localpart ?? raw.slug ?? previous.localpart ?? 'dot')
  const domain = oneLine(raw.domain ?? previous.domain, 200).toLowerCase()
  const address = mode === 'domain'
    ? (domain ? `${localpart}@${domain}` : '')
    : mode === 'local'
      ? `${localpart}@dshbot.local`
      : clip(raw.address ?? previous.address, 254).trim().toLowerCase()
  const recent = Array.isArray(raw.recent) ? raw.recent.map(recentEntry).filter(Boolean) : (previous.recent ?? [])
  return {
    enabled,
    mode,
    name: oneLine(raw.name ?? previous.name, 80) || 'Dot',
    address,
    localpart,
    domain,
    autoReply: raw.autoReply === undefined ? previous.autoReply !== false : raw.autoReply !== false,
    imap: server(raw.imap, previous.imap, 993),
    smtp: server(raw.smtp, previous.smtp, 465),
    lastCheckAt: Number.isFinite(raw.lastCheckAt) ? raw.lastCheckAt : (previous.lastCheckAt ?? null),
    lastError: clip(raw.lastError ?? previous.lastError, 500),
    lastUid: Number.isInteger(raw.lastUid) && raw.lastUid >= 0 ? raw.lastUid : (previous.lastUid ?? 0),
    uidValidity: Number.isInteger(raw.uidValidity) ? raw.uidValidity : (previous.uidValidity ?? ''),
    unread: Number.isInteger(raw.unread) && raw.unread >= 0 ? raw.unread : 0,
    lastInbound: raw.lastInbound === undefined ? (previous.lastInbound ?? null) : recentEntry(raw.lastInbound),
    recent: recent.slice(-RECENT_LIMIT),
  }
}

/** UI-safe mailbox projection: never leaves the process with a password. */
export function publicMailbox(mailbox) {
  const source = mailbox ?? normalizeMailbox({}, null)
  const wire = value => ({
    host: value.host,
    port: value.port,
    secure: value.secure,
    user: value.user,
    hasPassword: value.password !== '',
  })
  return {
    enabled: source.enabled,
    mode: source.mode,
    name: source.name,
    address: source.address,
    localpart: source.localpart,
    domain: source.domain,
    autoReply: source.autoReply,
    imap: wire(source.imap),
    smtp: wire(source.smtp),
    lastCheckAt: source.lastCheckAt,
    lastError: source.lastError,
    unread: source.unread,
    recent: [...source.recent].reverse(),
  }
}

export function configuredForNetwork(mailbox) {
  if (!mailbox?.enabled || mailbox.mode === 'local' || mailbox.address === '') return false
  return mailbox.imap.host !== '' && mailbox.imap.user !== '' && mailbox.imap.password !== ''
}

export function configuredForSmtp(mailbox) {
  if (!mailbox?.enabled || mailbox.mode === 'local' || mailbox.address === '') return false
  return mailbox.smtp.host !== '' && mailbox.smtp.user !== '' && mailbox.smtp.password !== ''
}

/** A transport for tests and for servers that expect a plain connection first. */
function openWire(host, port, secure) {
  return new Promise((resolve, reject) => {
    let socket
    const done = () => {
      socket.setTimeout(0)
      socket.removeListener('error', fail)
      resolve(new Wire(socket))
    }
    const fail = error => reject(error)
    socket = secure
      ? connectTls({ host, port, servername: host, rejectUnauthorized: true })
      : connectTcp({ host, port })
    socket.setTimeout(CONNECT_TIMEOUT, () => socket.destroy(new Error(`连接 ${host}:${port} 超时`)))
    socket.once('error', fail)
    if (secure) socket.once('secureConnect', done)
    else socket.once('connect', done)
  })
}

/** Buffered line/literal reader shared by SMTP and IMAP. */
class Wire {
  constructor(socket) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.error = null
    this.closed = false
    this.pending = null
    socket.setTimeout(CONNECT_TIMEOUT, () => socket.destroy(new Error('邮件服务器响应超时')))
    socket.on('data', chunk => { this.buffer = Buffer.concat([this.buffer, chunk]); this.flush() })
    socket.on('error', error => { this.error = error; this.flush() })
    socket.on('close', () => { this.closed = true; this.flush() })
  }

  write(text) {
    if (this.error) throw this.error
    this.socket.write(text)
  }

  flush() {
    const pending = this.pending
    if (!pending) return
    let hit = null
    try { hit = pending.match(this.buffer) } catch (error) { this.pending = null; pending.reject(error); return }
    if (hit) {
      this.buffer = hit.rest
      this.pending = null
      pending.resolve(hit.value)
      return
    }
    if (this.error) {
      this.pending = null
      pending.reject(this.error)
    } else if (this.closed) {
      this.pending = null
      pending.reject(new Error('邮件服务器提前关闭了连接'))
    }
  }

  read(match) {
    return new Promise((resolve, reject) => {
      this.pending = { match, resolve, reject }
      this.flush()
    })
  }

  async line() {
    const index = await this.read(buffer => {
      const at = buffer.indexOf('\r\n')
      if (at < 0) return null
      return { value: at, rest: buffer }
    })
    const raw = this.buffer.subarray(0, index)
    this.buffer = this.buffer.subarray(index + 2)
    return raw.toString('utf8')
  }

  async bytes(size) {
    const value = await this.read(buffer => buffer.length >= size ? { value: buffer.subarray(0, size), rest: buffer.subarray(size) } : null)
    return value
  }

  async upgrade(host) {
    await new Promise((resolve, reject) => {
      this.socket.removeAllListeners('data')
      this.socket.removeAllListeners('error')
      this.socket.removeAllListeners('close')
      const secure = connectTls({ socket: this.socket, servername: host, rejectUnauthorized: true })
      secure.once('secureConnect', resolve)
      secure.once('error', reject)
      this.socket = secure
    })
    this.socket.setTimeout(CONNECT_TIMEOUT, () => this.socket.destroy(new Error('邮件服务器响应超时')))
    this.socket.on('data', chunk => { this.buffer = Buffer.concat([this.buffer, chunk]); this.flush() })
    this.socket.on('error', error => { this.error = error; this.flush() })
    this.socket.on('close', () => { this.closed = true; this.flush() })
  }

  close() {
    try { this.socket.end() } catch { /* ignore */ }
    try { this.socket.destroy() } catch { /* ignore */ }
  }
}

function smtpCode(line) {
  const match = /^(\d{3})[ -]/.exec(line)
  return match ? Number(match[1]) : 0
}

async function smtpReply(wire) {
  const lines = [await wire.line()]
  let code = smtpCode(lines[0])
  while (lines.at(-1).length > 3 && lines.at(-1)[3] === '-') lines.push(await wire.line())
  code = smtpCode(lines[0])
  return { code, lines }
}

async function smtpCommand(wire, text) {
  wire.write(text + '\r\n')
  return smtpReply(wire)
}

function expectSmtp(reply, wanted, stage) {
  if (reply.code !== wanted) throw new Error(`${stage}失败：${reply.lines.join(' ').slice(0, 300)}`)
}

async function openSmtp(mailbox) {
  const wire = await openWire(mailbox.smtp.host, mailbox.smtp.port, mailbox.smtp.secure)
  try {
    expectSmtp(await smtpReply(wire), 220, 'SMTP 连接')
    let ehlo = await smtpCommand(wire, `EHLO ${mailbox.smtp.host}`)
    if (ehlo.code !== 250) throw new Error('SMTP EHLO 失败：' + ehlo.lines.join(' ').slice(0, 300))
    if (!mailbox.smtp.secure && ehlo.lines.some(line => /STARTTLS/i.test(line))) {
      expectSmtp(await smtpCommand(wire, 'STARTTLS'), 220, 'SMTP STARTTLS')
      await wire.upgrade(mailbox.smtp.host)
      ehlo = await smtpCommand(wire, `EHLO ${mailbox.smtp.host}`)
      expectSmtp(ehlo, 250, 'SMTP EHLO')
    }
    const auth = ehlo.lines.join('\n')
    if (/\bAUTH\b/i.test(auth) && mailbox.smtp.user !== '') {
      if (/AUTH[^\n]*\bLOGIN\b/i.test(auth)) {
        expectSmtp(await smtpCommand(wire, 'AUTH LOGIN'), 334, 'SMTP 登录')
        expectSmtp(await smtpCommand(wire, Buffer.from(mailbox.smtp.user, 'utf8').toString('base64')), 334, 'SMTP 用户名')
        expectSmtp(await smtpCommand(wire, Buffer.from(mailbox.smtp.password, 'utf8').toString('base64')), 235, 'SMTP 密码')
      } else {
        const token = Buffer.from(`\0${mailbox.smtp.user}\0${mailbox.smtp.password}`, 'utf8').toString('base64')
        expectSmtp(await smtpCommand(wire, `AUTH PLAIN ${token}`), 235, 'SMTP 登录')
      }
    }
    return wire
  } catch (error) {
    wire.close()
    throw error
  }
}

/** Send one UTF-8 plain-text mail through SMTP, using LOGIN or PLAIN. */
export async function sendMail(mailbox, { to, subject, text, inReplyTo = '', references = '' }) {
  if (!configuredForSmtp(mailbox)) throw new Error('SMTP 邮箱尚未配置完整')
  if (!validAddress(to)) throw new Error('收件人邮箱格式不正确')
  const from = mailbox.address
  if (!validAddress(from)) throw new Error('发件邮箱地址不正确')
  const wire = await openSmtp(mailbox)
  try {
    expectSmtp(await smtpCommand(wire, `MAIL FROM:<${from}>`), 250, 'SMTP 发件人')
    const rcpt = await smtpCommand(wire, `RCPT TO:<${to}>`)
    if (rcpt.code !== 250 && rcpt.code !== 251) expectSmtp(rcpt, 250, 'SMTP 收件人')
    expectSmtp(await smtpCommand(wire, 'DATA'), 354, 'SMTP DATA')
    const raw = composeMessage(mailbox, { to, subject, text, inReplyTo, references })
    const messageId = /^Message-ID:\s*<([^>]+)>/im.exec(raw)?.[1] ?? ''
    const stuffed = raw.replace(/^\./gm, '..')
    wire.write(stuffed + '\r\n.\r\n')
    expectSmtp(await smtpReply(wire), 250, 'SMTP 发送')
    await smtpCommand(wire, 'QUIT').catch(() => {})
    return { ok: true, from, to, messageId }
  } finally {
    wire.close()
  }
}

/** Verify SMTP credentials without sending a mail. */
export async function testSmtp(mailbox) {
  if (mailbox.smtp.host === '' || mailbox.smtp.user === '' || mailbox.smtp.password === '') {
    throw new Error('请先填写 SMTP 服务器、账号和授权码')
  }
  const wire = await openSmtp(mailbox)
  try {
    await smtpCommand(wire, 'QUIT').catch(() => {})
    return { ok: true }
  } finally {
    wire.close()
  }
}

function encodeHeader(value) {
  const text = String(value ?? '').replace(/[\r\n]+/g, ' ').trim()
  return /^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`
}

/** Compose an RFC 5322 message with a base64 UTF-8 body. */
export function composeMessage(mailbox, { to, subject, text, inReplyTo = '', references = '' }) {
  const domain = mailbox.address.split('@')[1] || 'dshbot.local'
  const body = Buffer.from(String(text ?? ''), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n')
  const lines = [
    `From: ${encodeHeader(mailbox.name)} <${mailbox.address}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(subject || '(无主题)')}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ]
  if (inReplyTo) lines.push(`In-Reply-To: <${String(inReplyTo).replace(/[<>]/g, '')}>`)
  if (references) lines.push(`References: ${String(references).slice(0, 1000)}`)
  return lines.join('\r\n') + '\r\n\r\n' + body
}

/* ------------------------------------------------------------------ IMAP */

async function imapCommand(wire, tag, command) {
  wire.write(`${tag} ${command}\r\n`)
  const parts = []
  for (;;) {
    const line = await wire.line()
    const literal = /\{(\d+)\}$/.exec(line)
    if (literal) {
      const data = await wire.bytes(Number(literal[1]))
      const tail = await wire.line()
      parts.push({ line, data, tail })
    } else {
      parts.push({ line })
    }
    if (line.startsWith(tag + ' ')) {
      const ok = new RegExp(`^${tag}\\s+OK\\b`, 'i').test(line)
      if (!ok) {
        const error = parts.map(part => part.line).filter(Boolean).join(' ').slice(-400)
        throw new Error('IMAP 命令失败：' + (error || line))
      }
      return parts
    }
  }
}

function findLine(parts, pattern) {
  for (const part of parts) {
    const match = pattern.exec(part.line ?? '')
    if (match) return match
  }
  return null
}

function logout(wire) {
  try { wire.write('ZZ LOGOUT\r\n') } catch { /* ignore */ }
  wire.close()
}

/** Verify the IMAP login and the INBOX selection. */
export async function testImap(mailbox) {
  if (mailbox.imap.host === '' || mailbox.imap.user === '' || mailbox.imap.password === '') {
    throw new Error('请先填写 IMAP 服务器、账号和授权码')
  }
  const wire = await openWire(mailbox.imap.host, mailbox.imap.port, mailbox.imap.secure)
  try {
    const greeting = await wire.line()
    if (!/^\* (OK|PREAUTH)/i.test(greeting)) throw new Error('IMAP 连接失败：' + greeting.slice(0, 200))
    await imapCommand(wire, 'A1', `LOGIN "${escapeImap(mailbox.imap.user)}" "${escapeImap(mailbox.imap.password)}"`)
    await imapCommand(wire, 'A2', 'SELECT "INBOX"')
    logout(wire)
    return { ok: true }
  } catch (error) {
    wire.close()
    throw error
  }
}

function escapeImap(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** Read new messages from INBOX. UIDs at or below `sinceUid` are skipped. */
export async function fetchImap(mailbox, { sinceUid = 0, limit = 20 } = {}) {
  limit = Math.max(1, Math.min(50, Number(limit) || 20))
  if (mailbox.imap.host === '' || mailbox.imap.user === '' || mailbox.imap.password === '') {
    throw new Error('IMAP 尚未配置完整')
  }
  const wire = await openWire(mailbox.imap.host, mailbox.imap.port, mailbox.imap.secure)
  try {
    const greeting = await wire.line()
    if (!/^\* (OK|PREAUTH)/i.test(greeting)) throw new Error('IMAP 连接失败：' + greeting.slice(0, 200))
    await imapCommand(wire, 'A1', `LOGIN "${escapeImap(mailbox.imap.user)}" "${escapeImap(mailbox.imap.password)}"`)
    const selected = await imapCommand(wire, 'A2', 'SELECT "INBOX"')
    const validity = findLine(selected, /\[UIDVALIDITY (\d+)\]/i)
    const uidValidity = validity ? Number(validity[1]) : ''
    const search = await imapCommand(wire, 'A3', sinceUid > 0 ? `UID SEARCH UID ${sinceUid + 1}:*` : 'UID SEARCH ALL')
    const searchLine = findLine(search, /^\* SEARCH(?: (.*))?$/)
    const uids = (searchLine?.[1] ?? '').split(' ').map(Number).filter(uid => Number.isInteger(uid) && uid > sinceUid)
    if (uids.length === 0) {
      logout(wire)
      return { uidValidity, lastUid: sinceUid, messages: [] }
    }
    const batch = sinceUid > 0 ? uids.slice(0, limit) : uids.slice(-limit)
    const fetched = await imapCommand(wire, 'A4', `UID FETCH ${batch.join(',')} (UID BODY.PEEK[])`)
    const messages = []
    let highest = sinceUid
    for (const part of fetched) {
      if (!part.data) continue
      const uidMatch = /\bUID (\d+)\b/i.exec(part.line)
      const uid = uidMatch ? Number(uidMatch[1]) : 0
      if (!uid || uid <= sinceUid) continue
      highest = Math.max(highest, uid)
      try {
        messages.push(parseMessage(part.data, uid))
      } catch {
        // A malformed message must not block the rest of the inbox.
      }
    }
    logout(wire)
    return { uidValidity, lastUid: highest, messages }
  } catch (error) {
    wire.close()
    throw error
  }
}

/** Mark handled UIDs as read so another mail client does not show them again. */
export async function markImapSeen(mailbox, uids) {
  if (!Array.isArray(uids) || uids.length === 0) return
  const wire = await openWire(mailbox.imap.host, mailbox.imap.port, mailbox.imap.secure)
  try {
    const greeting = await wire.line()
    if (!/^\* (OK|PREAUTH)/i.test(greeting)) throw new Error('IMAP 连接失败')
    await imapCommand(wire, 'A1', `LOGIN "${escapeImap(mailbox.imap.user)}" "${escapeImap(mailbox.imap.password)}"`)
    await imapCommand(wire, 'A2', 'SELECT "INBOX"')
    await imapCommand(wire, 'A3', `UID STORE ${uids.join(',')} +FLAGS.SILENT (\\Seen)`)
    logout(wire)
  } catch (error) {
    wire.close()
    throw error
  }
}

/* ------------------------------------------------------------------ MIME */

function headerMap(head) {
  const result = {}
  const unfolded = String(head).replace(/\r?\n[ \t]+/g, ' ')
  for (const line of unfolded.split(/\r?\n/)) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    const key = line.slice(0, at).trim().toLowerCase()
    if (!(key in result)) result[key] = line.slice(at + 1).trim()
  }
  return result
}

function decodeEncodedWords(value) {
  const joined = String(value ?? '').replace(/(\?=)\s+(=\?)/g, '$1$2')
  return joined.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (whole, charset, encoding, data) => {
    try {
      const buffer = encoding.toLowerCase() === 'b'
        ? Buffer.from(data, 'base64')
        : quotedPrintable(Buffer.from(data.replace(/_/g, ' '), 'latin1'))
      return decodeCharset(buffer, charset)
    } catch { return whole }
  })
}

function decodeCharset(buffer, charset) {
  const label = String(charset || 'utf-8').trim().toLowerCase().replace(/^utf8$/, 'utf-8')
  try { return new TextDecoder(label).decode(buffer) } catch { return buffer.toString('utf8') }
}

function quotedPrintable(buffer) {
  const source = buffer.toString('latin1').replace(/=\r?\n/g, '')
  const bytes = []
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '=' && /^[0-9A-F]{2}$/i.test(source.slice(i + 1, i + 3))) {
      bytes.push(parseInt(source.slice(i + 1, i + 3), 16))
      i += 2
    } else bytes.push(source.charCodeAt(i) & 0xff)
  }
  return Buffer.from(bytes)
}

function decodePart(body, encoding) {
  const name = String(encoding ?? '').trim().toLowerCase()
  if (name === 'base64') return Buffer.from(body.toString('latin1').replace(/[^\w+/=]/g, ''), 'base64')
  if (name === 'quoted-printable') return quotedPrintable(body)
  return body
}

function stripHtml(html) {
  return String(html)
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
    .trim()
}

function parseAddressList(value) {
  const text = String(value ?? '')
  const rows = []
  const pattern = /(?:"([^"]*)"|([^,<]*))\s*<([^<>\s]+@[^<>\s]+)>|([^,<>\s]+@[^,<>\s]+)/g
  let match
  while ((match = pattern.exec(text))) {
    const address = (match[3] || match[4] || '').trim().toLowerCase()
    if (!address) continue
    rows.push({ name: decodeEncodedWords((match[1] || match[2] || '').trim()), address })
  }
  return rows
}

function headerSeparator(buffer) {
  const crlf = buffer.indexOf('\r\n\r\n')
  if (crlf >= 0) return { index: crlf, length: 4 }
  const lf = buffer.indexOf('\n\n')
  if (lf >= 0) return { index: lf, length: 2 }
  return null
}

function decodeAttachmentName(disposition, contentType) {
  const rfc2231 = /filename\*\s*=\s*([^;\r\n]+)/i.exec(disposition)?.[1]
    ?? /name\*\s*=\s*([^;\r\n]+)/i.exec(contentType)?.[1]
  if (rfc2231) {
    const parts = rfc2231.trim().replace(/^"|"$/g, '').split("''")
    if (parts.length >= 2) {
      const encoded = parts.slice(1).join("''")
      try { return decodeURIComponent(encoded) } catch { return encoded }
    }
  }
  const plain = /filename="?([^";\r\n]+)"?/i.exec(disposition)?.[1]
    ?? /name="?([^";\r\n]+)"?/i.exec(contentType)?.[1]
  return plain ? decodeEncodedWords(plain) : ''
}

function splitMultipart(body, boundary) {
  const text = body.toString('latin1')
  const marker = '--' + boundary
  const parts = []
  let index = text.indexOf(marker)
  while (index >= 0) {
    const afterMarker = index + marker.length
    if (text.startsWith('--', afterMarker)) break
    const lineEnd = text.indexOf('\n', afterMarker)
    if (lineEnd < 0) break
    const start = lineEnd + 1
    let next = text.indexOf('\r\n' + marker, start)
    let advance = 2
    if (next < 0) {
      next = text.indexOf('\n' + marker, start)
      advance = 1
    }
    if (next < 0) break
    parts.push(body.subarray(start, next))
    index = next + advance
  }
  return parts
}

function readBody(headers, body) {
  const type = String(headers['content-type'] ?? 'text/plain').toLowerCase()
  const encoding = headers['content-transfer-encoding']
  if (type.startsWith('multipart/')) {
    const boundary = /boundary="?([^";\r\n]+)"?/i.exec(headers['content-type'] ?? '')?.[1]
    if (!boundary) return { plain: '', html: '', attachments: [] }
    let plain = ''
    let html = ''
    const attachments = []
    for (const part of splitMultipart(body, boundary)) {
      const sep = headerSeparator(part)
      if (!sep) continue
      const partHeaders = headerMap(part.subarray(0, sep.index).toString('latin1'))
      const nested = readBody(partHeaders, part.subarray(sep.index + sep.length))
      attachments.push(...nested.attachments)
      const filename = decodeAttachmentName(String(partHeaders['content-disposition'] ?? ''), String(partHeaders['content-type'] ?? ''))
      if (filename) attachments.push(filename)
      if (!plain && nested.plain) plain = nested.plain
      if (!html && nested.html) html = nested.html
    }
    return { plain, html, attachments }
  }
  const charset = /charset="?([^";\r\n]+)"?/i.exec(headers['content-type'] ?? '')?.[1] ?? 'utf-8'
  const decoded = decodePart(body, encoding)
  const text = decodeCharset(decoded, charset)
  if (type.startsWith('text/html')) return { plain: '', html: text, attachments: [] }
  if (type.startsWith('text/')) return { plain: text, attachments: [] }
  return { plain: '', html: '', attachments: [] }
}

/** Parse one raw RFC 5322 message fetched from IMAP. */
export function parseMessage(raw, uid = 0) {
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'latin1')
  const sep = headerSeparator(buffer)
  const head = sep ? buffer.subarray(0, sep.index) : buffer
  const body = sep ? buffer.subarray(sep.index + sep.length) : Buffer.alloc(0)
  const headers = headerMap(head.toString('latin1'))
  const decoded = readBody(headers, body)
  const text = (decoded.plain || stripHtml(decoded.html) || '').trim()
  return {
    uid,
    messageId: decodeEncodedWords(headers['message-id'] ?? '').replace(/^<|>$/g, ''),
    inReplyTo: decodeEncodedWords(headers['in-reply-to'] ?? ''),
    references: decodeEncodedWords(headers['references'] ?? ''),
    subject: decodeEncodedWords(headers.subject ?? '(无主题)').trim(),
    from: parseAddressList(headers.from),
    replyTo: parseAddressList(headers['reply-to'] ?? ''),
    to: parseAddressList(headers.to),
    cc: parseAddressList(headers.cc),
    deliveredTo: parseAddressList(headers['delivered-to'] ?? ''),
    date: headers.date ?? '',
    autoSubmitted: String(headers['auto-submitted'] ?? '').toLowerCase(),
    text: text.slice(0, BODY_TEXT_LIMIT),
    attachments: decoded.attachments.slice(0, 20),
  }
}

/** Whether a message was addressed to this Dot's own address. */
export function addressedTo(message, address) {
  const target = String(address ?? '').trim().toLowerCase()
  if (target === '') return false
  return [...message.to, ...message.cc, ...message.deliveredTo].some(row => row.address === target)
}

export function replyAddress(message) {
  return message.replyTo?.[0]?.address || message.from[0]?.address || ''
}

export function buildReferences(inReplyTo = '', priorReferences = '') {
  const ids = []
  const seen = new Set()
  const push = raw => {
    const clean = String(raw ?? '').replace(/[<>]/g, '').trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    ids.push(`<${clean}>`)
  }
  for (const token of String(priorReferences ?? '').split(/\s+/)) push(token)
  push(inReplyTo)
  return ids.join(' ').slice(0, 1000)
}

/** The text injected into the conversation when a mail arrives. */
export function formatInbound(message) {
  const from = message.from.map(row => row.name ? `${row.name} <${row.address}>` : row.address).join(', ') || '未知发件人'
  const reply = message.replyTo?.length && message.replyTo[0].address !== message.from[0]?.address
    ? message.replyTo.map(row => row.name ? `${row.name} <${row.address}>` : row.address).join(', ')
    : ''
  const to = message.to.map(row => row.address).join(', ')
  const lines = [
    `发件人：${from}`,
    reply ? `回复地址：${reply}` : '',
    `收件人：${to}`,
    `主题：${message.subject || '(无主题)'}`,
    message.date ? `时间：${message.date}` : '',
    message.messageId ? `Message-ID：${message.messageId}` : '',
    message.attachments.length ? `附件：${message.attachments.join('、')}（仅列出文件名）` : '',
  ].filter(Boolean)
  return `${lines.join('\n')}\n\n${message.text || '（这封邮件没有可显示的正文）'}`
}

export function isAutoGenerated(message) {
  const submitted = String(message.autoSubmitted ?? '')
  return submitted !== '' && submitted !== 'no'
}

/** Test both servers of the saved configuration and report each result. */
export async function testMailbox(mailbox) {
  const result = { imap: null, smtp: null }
  if (mailbox.mode === 'local') return { imap: { ok: true }, smtp: { ok: true } }
  try { result.imap = await testImap(mailbox) } catch (error) { result.imap = { ok: false, error: String(error?.message ?? error) } }
  try { result.smtp = await testSmtp(mailbox) } catch (error) { result.smtp = { ok: false, error: String(error?.message ?? error) } }
  return result
}
