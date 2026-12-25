import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_DOT, LIMITS, safeJsonParse } from '@dshbot/protocol'
import { initSchema } from './schema.js'

const rowToDot = (row) => row ? ({
  id: row.id,
  name: row.name,
  avatar: row.avatar,
  greetEnabled: Boolean(row.greet_enabled),
  chatEnabled: Boolean(row.chat_enabled),
  browserEnabled: Boolean(row.browser_enabled),
  fontSize: row.font_size ?? null,
  mailboxConfigured: Boolean(safeJsonParse(row.mailbox_json, {})?.enabled),
  updatedAt: row.updated_at,
}) : null

const rowToTopic = (row) => row ? ({
  id: row.id,
  title: row.title,
  color: row.color || '',
  archived: Boolean(row.is_archived),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
}) : null

const rowToMessage = (row) => row ? ({
  seq: row.seq,
  id: row.id,
  topicId: row.topic_id ?? null,
  runId: row.run_id ?? null,
  role: row.role,
  content: row.content,
  attachments: safeJsonParse(row.attachments_json, []),
  replyToId: row.reply_to_id ?? null,
  replyExcerpt: row.reply_excerpt || '',
  createdAt: row.created_at,
}) : null

const rowToRun = (row) => row ? ({
  id: row.id,
  topicId: row.topic_id ?? null,
  triggerMessageId: row.trigger_message_id ?? null,
  replyMessageId: row.reply_message_id ?? null,
  status: row.status,
  plan: safeJsonParse(row.plan_json, []),
  steps: safeJsonParse(row.steps_json, []),
  error: row.error || '',
  startedAt: row.started_at,
  endedAt: row.ended_at ?? null,
  ...(row.reply_content !== undefined ? { replyContent: row.reply_content ?? '' } : {}),
  ...(row.trigger_content !== undefined ? { triggerContent: row.trigger_content ?? '' } : {}),
}) : null

const rowToMemory = (row) => row ? ({
  id: row.id,
  kind: row.kind,
  tag: row.tag || '',
  content: row.content,
  pinned: Boolean(row.pinned),
  source: row.source || 'user',
  createdAt: row.created_at,
  updatedAt: row.updated_at,
}) : null

const rowToSchedule = (row) => row ? ({
  id: row.id,
  name: row.name || '',
  prompt: row.prompt,
  timeHhmm: row.time_hhmm,
  weekdays: safeJsonParse(row.weekdays_json, [1, 2, 3, 4, 5, 6, 7]),
  topicId: row.topic_id ?? null,
  enabled: Boolean(row.enabled),
  lastFiredDay: row.last_fired_day || '',
  createdAt: row.created_at,
  updatedAt: row.updated_at,
}) : null

export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true })
  }
  const db = new DatabaseSync(dbPath)
  initSchema(db)

  return {
    raw: db,
    close: () => db.close(),

    meta: {
      get: (key) => db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null,
      set: (key, value) => db.prepare(
        'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run(key, String(value)),
    },

    dot: {
      get: () => rowToDot(db.prepare('SELECT * FROM dots WHERE id = ?').get(DEFAULT_DOT.id)),
      update: (patch, now = Date.now()) => {
        const current = db.prepare('SELECT * FROM dots WHERE id = ?').get(DEFAULT_DOT.id)
        const next = {
          name: patch.name ?? current.name,
          avatar: patch.avatar ?? current.avatar,
          greet_enabled: patch.greetEnabled === undefined ? current.greet_enabled : (patch.greetEnabled ? 1 : 0),
          chat_enabled: patch.chatEnabled === undefined ? current.chat_enabled : (patch.chatEnabled ? 1 : 0),
          browser_enabled: patch.browserEnabled === undefined ? current.browser_enabled : (patch.browserEnabled ? 1 : 0),
          font_size: patch.fontSize === undefined ? current.font_size : patch.fontSize,
        }
        db.prepare(`
          UPDATE dots
          SET name = ?, avatar = ?, greet_enabled = ?, chat_enabled = ?, browser_enabled = ?, font_size = ?, updated_at = ?
          WHERE id = ?
        `).run(
          next.name, next.avatar, next.greet_enabled, next.chat_enabled,
          next.browser_enabled, next.font_size, now, DEFAULT_DOT.id,
        )
        return rowToDot(db.prepare('SELECT * FROM dots WHERE id = ?').get(DEFAULT_DOT.id))
      },
      getMailboxRaw: () => safeJsonParse(
        db.prepare('SELECT mailbox_json FROM dots WHERE id = ?').get(DEFAULT_DOT.id)?.mailbox_json,
        {},
      ),
      setMailboxRaw: (mailbox, now = Date.now()) => {
        db.prepare('UPDATE dots SET mailbox_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(mailbox ?? {}), now, DEFAULT_DOT.id)
      },
    },

    topics: {
      list: ({ includeArchived = false } = {}) => {
        const sql = includeArchived
          ? 'SELECT * FROM topics ORDER BY updated_at DESC'
          : 'SELECT * FROM topics WHERE is_archived = 0 ORDER BY updated_at DESC'
        return db.prepare(sql).all().map(rowToTopic)
      },
      get: (id) => rowToTopic(db.prepare('SELECT * FROM topics WHERE id = ?').get(id)),
      create: ({ id = `topic-${randomUUID()}`, title, color = '', createdAt = Date.now() }) => {
        db.prepare(`
          INSERT INTO topics(id, title, color, is_archived, created_at, updated_at)
          VALUES (?, ?, ?, 0, ?, ?)
        `).run(id, title, color, createdAt, createdAt)
        return rowToTopic(db.prepare('SELECT * FROM topics WHERE id = ?').get(id))
      },
      update: (id, patch, now = Date.now()) => {
        const cur = db.prepare('SELECT * FROM topics WHERE id = ?').get(id)
        if (!cur) return null
        db.prepare('UPDATE topics SET title = ?, color = ?, is_archived = ?, updated_at = ? WHERE id = ?').run(
          patch.title ?? cur.title,
          patch.color ?? cur.color,
          patch.archived === undefined ? cur.is_archived : (patch.archived ? 1 : 0),
          now,
          id,
        )
        return rowToTopic(db.prepare('SELECT * FROM topics WHERE id = ?').get(id))
      },
      delete: (id) => db.prepare('DELETE FROM topics WHERE id = ?').run(id).changes > 0,
      touch: (id, now = Date.now()) => {
        if (!id) return
        db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(now, id)
      },
    },

    messages: {
      create: ({
        id = `msg-${randomUUID()}`,
        topicId = null,
        runId = null,
        role,
        content,
        attachments = [],
        replyToId = null,
        replyExcerpt = '',
        createdAt = Date.now(),
      }) => {
        db.prepare(`
          INSERT INTO messages(id, topic_id, run_id, role, content, attachments_json, reply_to_id, reply_excerpt, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, topicId, runId, role, content, JSON.stringify(attachments), replyToId, replyExcerpt, createdAt)
        if (topicId) db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(createdAt, topicId)
        return rowToMessage(db.prepare('SELECT * FROM messages WHERE id = ?').get(id))
      },
      getById: (id) => rowToMessage(db.prepare('SELECT * FROM messages WHERE id = ?').get(id)),
      list: ({ topicId = null, beforeSeq = null, afterSeq = null, limit = LIMITS.DEFAULT_PAGE_SIZE } = {}) => {
        const cap = Math.max(1, Math.min(LIMITS.MAX_PAGE_SIZE, Number(limit) || LIMITS.DEFAULT_PAGE_SIZE))
        const clauses = []
        const params = []
        if (topicId) {
          clauses.push('topic_id = ?')
          params.push(topicId)
        }
        if (Number.isInteger(beforeSeq)) {
          clauses.push('seq < ?')
          params.push(beforeSeq)
        }
        if (Number.isInteger(afterSeq)) {
          clauses.push('seq > ?')
          params.push(afterSeq)
        }
        const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
        const rows = Number.isInteger(afterSeq)
          ? db.prepare(`SELECT * FROM messages ${where} ORDER BY seq ASC LIMIT ?`).all(...params, cap)
          : db.prepare(`SELECT * FROM messages ${where} ORDER BY seq DESC LIMIT ?`).all(...params, cap).reverse()
        const hasMore = rows.length === cap && !Number.isInteger(afterSeq)
          ? Boolean(db.prepare(
            `SELECT 1 FROM messages ${topicId ? 'WHERE topic_id = ? AND seq < ?' : 'WHERE seq < ?'} LIMIT 1`,
          ).get(...(topicId ? [topicId, rows[0].seq] : [rows[0].seq])))
          : false
        return { messages: rows.map(rowToMessage), hasMore }
      },
      latestSeq: () => db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM messages').get().s,
      recentForContext: ({ topicId = null, limit = 24 } = {}) => {
        const rows = topicId
          ? db.prepare('SELECT * FROM messages WHERE topic_id = ? ORDER BY seq DESC LIMIT ?').all(topicId, limit)
          : db.prepare('SELECT * FROM messages ORDER BY seq DESC LIMIT ?').all(limit)
        return rows.reverse().map(rowToMessage)
      },
    },

    runs: {
      create: ({
        id = `run-${randomUUID()}`,
        topicId = null,
        triggerMessageId = null,
        status = 'running',
        startedAt = Date.now(),
      }) => {
        db.prepare(`
          INSERT INTO runs(id, topic_id, trigger_message_id, status, started_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(id, topicId, triggerMessageId, status, startedAt)
        return rowToRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(id))
      },
      get: (id) => rowToRun(db.prepare(`
        SELECT r.*,
          tm.content AS trigger_content,
          rm.content AS reply_content
        FROM runs r
        LEFT JOIN messages tm ON tm.id = r.trigger_message_id
        LEFT JOIN messages rm ON rm.id = r.reply_message_id
        WHERE r.id = ?
      `).get(id)),
      update: (id, patch) => {
        const cur = db.prepare('SELECT * FROM runs WHERE id = ?').get(id)
        if (!cur) return null
        db.prepare(`
          UPDATE runs
          SET topic_id = ?, reply_message_id = ?, status = ?, plan_json = ?, steps_json = ?, error = ?, ended_at = ?
          WHERE id = ?
        `).run(
          patch.topicId === undefined ? cur.topic_id : patch.topicId,
          patch.replyMessageId === undefined ? cur.reply_message_id : patch.replyMessageId,
          patch.status ?? cur.status,
          patch.plan === undefined ? cur.plan_json : JSON.stringify(patch.plan),
          patch.steps === undefined ? cur.steps_json : JSON.stringify(patch.steps),
          patch.error === undefined ? cur.error : String(patch.error ?? ''),
          patch.endedAt === undefined ? cur.ended_at : patch.endedAt,
          id,
        )
        return rowToRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(id))
      },
      list: ({ topicId = null, status = null, limit = 60 } = {}) => {
        const clauses = []
        const params = []
        if (topicId) {
          clauses.push('r.topic_id = ?')
          params.push(topicId)
        }
        if (status) {
          clauses.push('r.status = ?')
          params.push(status)
        }
        const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
        const rows = db.prepare(`
          SELECT r.*,
            tm.content AS trigger_content,
            rm.content AS reply_content
          FROM runs r
          LEFT JOIN messages tm ON tm.id = r.trigger_message_id
          LEFT JOIN messages rm ON rm.id = r.reply_message_id
          ${where}
          ORDER BY r.started_at DESC
          LIMIT ?
        `).all(...params, Math.max(1, Math.min(200, Number(limit) || 60)))
        return rows.map(rowToRun)
      },
      interruptRunning: (now = Date.now()) => db.prepare(
        "UPDATE runs SET status = 'interrupted', ended_at = ? WHERE status = 'running'",
      ).run(now).changes,
    },

    memories: {
      list: () => db.prepare('SELECT * FROM memories ORDER BY pinned DESC, updated_at DESC').all().map(rowToMemory),
      get: (id) => rowToMemory(db.prepare('SELECT * FROM memories WHERE id = ?').get(id)),
      create: ({ id = `mem-${randomUUID()}`, kind = 'note', tag = '', content, pinned = false, source = 'user', now = Date.now() }) => {
        db.prepare(`
          INSERT INTO memories(id, kind, tag, content, pinned, source, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, kind, tag, content, pinned ? 1 : 0, source, now, now)
        return rowToMemory(db.prepare('SELECT * FROM memories WHERE id = ?').get(id))
      },
      update: (id, patch, now = Date.now()) => {
        const cur = db.prepare('SELECT * FROM memories WHERE id = ?').get(id)
        if (!cur) return null
        db.prepare(`
          UPDATE memories SET kind = ?, tag = ?, content = ?, pinned = ?, updated_at = ? WHERE id = ?
        `).run(
          patch.kind ?? cur.kind,
          patch.tag ?? cur.tag,
          patch.content ?? cur.content,
          patch.pinned === undefined ? cur.pinned : (patch.pinned ? 1 : 0),
          now,
          id,
        )
        return rowToMemory(db.prepare('SELECT * FROM memories WHERE id = ?').get(id))
      },
      delete: (id) => db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes > 0,
    },

    schedules: {
      list: () => db.prepare('SELECT * FROM schedules ORDER BY time_hhmm ASC, created_at ASC').all().map(rowToSchedule),
      get: (id) => rowToSchedule(db.prepare('SELECT * FROM schedules WHERE id = ?').get(id)),
      create: ({
        id = `sch-${randomUUID()}`,
        name = '',
        prompt,
        timeHhmm,
        weekdays = [1, 2, 3, 4, 5, 6, 7],
        topicId = null,
        enabled = true,
        lastFiredDay = '',
        now = Date.now(),
      }) => {
        db.prepare(`
          INSERT INTO schedules(id, name, prompt, time_hhmm, weekdays_json, topic_id, enabled, last_fired_day, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, name, prompt, timeHhmm, JSON.stringify(weekdays), topicId, enabled ? 1 : 0, lastFiredDay, now, now)
        return rowToSchedule(db.prepare('SELECT * FROM schedules WHERE id = ?').get(id))
      },
      update: (id, patch, now = Date.now()) => {
        const cur = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id)
        if (!cur) return null
        db.prepare(`
          UPDATE schedules
          SET name = ?, prompt = ?, time_hhmm = ?, weekdays_json = ?, topic_id = ?, enabled = ?, last_fired_day = ?, updated_at = ?
          WHERE id = ?
        `).run(
          patch.name ?? cur.name,
          patch.prompt ?? cur.prompt,
          patch.timeHhmm ?? cur.time_hhmm,
          patch.weekdays === undefined ? cur.weekdays_json : JSON.stringify(patch.weekdays),
          patch.topicId === undefined ? cur.topic_id : patch.topicId,
          patch.enabled === undefined ? cur.enabled : (patch.enabled ? 1 : 0),
          patch.lastFiredDay ?? cur.last_fired_day,
          now,
          id,
        )
        return rowToSchedule(db.prepare('SELECT * FROM schedules WHERE id = ?').get(id))
      },
      delete: (id) => db.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes > 0,
    },

    mail: {
      list: ({ limit = 50 } = {}) => db.prepare(
        'SELECT * FROM mail_messages ORDER BY created_at DESC LIMIT ?',
      ).all(Math.max(1, Math.min(200, Number(limit) || 50))),
      create: (entry) => {
        const id = entry.id || `mail-${randomUUID()}`
        db.prepare(`
          INSERT INTO mail_messages(id, direction, uid, message_id, in_reply_to, refs, from_addr, to_addr, subject, body, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, entry.direction, entry.uid ?? null, entry.messageId ?? '', entry.inReplyTo ?? '',
          entry.references ?? '', entry.from ?? '', entry.to ?? '', entry.subject ?? '', entry.body ?? '',
          entry.createdAt ?? Date.now(),
        )
        return id
      },
    },
  }
}
