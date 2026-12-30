import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_DOT, LIMITS, safeJsonParse } from '@dshbot/protocol'
import type {
  Attachment,
  BrowserAuthProfile,
  BrowserAuthProfileInput,
  DotPatch,
  DotProfile,
  Memory,
  MemoryInput,
  Message,
  MessageRole,
  Run,
  RunPlanStep,
  RunToolStep,
  Schedule,
  ScheduleInput,
  Topic,
} from '@dshbot/protocol'
import { initSchema } from './schema.ts'

type DbRow = Record<string, unknown>

const rowToDot = (row?: DbRow): DotProfile | null => row ? ({
  id: String(row.id),
  name: String(row.name),
  avatar: String(row.avatar),
  greetEnabled: Boolean(row.greet_enabled),
  chatEnabled: Boolean(row.chat_enabled),
  browserEnabled: Boolean(row.browser_enabled),
  fontSize: row.font_size === null || row.font_size === undefined ? null : Number(row.font_size),
  mailboxConfigured: Boolean(safeJsonParse<{ enabled?: boolean }>(row.mailbox_json, {})?.enabled),
  updatedAt: Number(row.updated_at),
}) : null

const rowToTopic = (row?: DbRow): Topic | null => row ? ({
  id: String(row.id),
  title: String(row.title),
  color: String(row.color || ''),
  archived: Boolean(row.is_archived),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
}) : null

const rowToMessage = (row?: DbRow): Message | null => row ? ({
  seq: Number(row.seq),
  id: String(row.id),
  topicId: row.topic_id ? String(row.topic_id) : null,
  runId: row.run_id ? String(row.run_id) : null,
  role: String(row.role) as MessageRole,
  content: String(row.content),
  attachments: safeJsonParse<Attachment[]>(row.attachments_json, []),
  replyToId: row.reply_to_id ? String(row.reply_to_id) : null,
  replyExcerpt: String(row.reply_excerpt || ''),
  createdAt: Number(row.created_at),
}) : null

const rowToRun = (row?: DbRow): Run | null => row ? ({
  id: String(row.id),
  topicId: row.topic_id ? String(row.topic_id) : null,
  triggerMessageId: row.trigger_message_id ? String(row.trigger_message_id) : null,
  replyMessageId: row.reply_message_id ? String(row.reply_message_id) : null,
  status: String(row.status) as Run['status'],
  plan: safeJsonParse<RunPlanStep[]>(row.plan_json, []),
  steps: safeJsonParse<RunToolStep[]>(row.steps_json, []),
  error: String(row.error || ''),
  startedAt: Number(row.started_at),
  endedAt: row.ended_at === null || row.ended_at === undefined ? null : Number(row.ended_at),
  ...(row.reply_content !== undefined ? { replyContent: String(row.reply_content ?? '') } : {}),
  ...(row.trigger_content !== undefined ? { triggerContent: String(row.trigger_content ?? '') } : {}),
}) : null

const rowToMemory = (row?: DbRow): Memory | null => row ? ({
  id: String(row.id),
  kind: String(row.kind) as Memory['kind'],
  tag: String(row.tag || ''),
  content: String(row.content),
  pinned: Boolean(row.pinned),
  source: String(row.source || 'user'),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
}) : null

const rowToSchedule = (row?: DbRow): Schedule | null => row ? ({
  id: String(row.id),
  name: String(row.name || ''),
  prompt: String(row.prompt),
  timeHhmm: String(row.time_hhmm),
  weekdays: safeJsonParse<number[]>(row.weekdays_json, [1, 2, 3, 4, 5, 6, 7]),
  topicId: row.topic_id ? String(row.topic_id) : null,
  enabled: Boolean(row.enabled),
  lastFiredDay: String(row.last_fired_day || ''),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
}) : null

const rowToBrowserProfile = (row?: DbRow): BrowserAuthProfile | null => row ? ({
  id: String(row.id),
  name: String(row.name),
  description: String(row.description || ''),
  url: String(row.url || ''),
  stealth: Boolean(row.stealth),
  persistent: Boolean(row.persistent),
  cookieCount: Number(row.cookie_count || 0),
  originCount: Number(row.origin_count || 0),
  lastRefreshedAt: row.last_refreshed_at === null || row.last_refreshed_at === undefined ? null : Number(row.last_refreshed_at),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
}) : null

function summarizeStorageState(rawJson: string): { cookieCount: number; originCount: number } {
  const parsed = safeJsonParse<{ cookies?: unknown[]; origins?: unknown[] } | null>(rawJson, null)
  return {
    cookieCount: Array.isArray(parsed?.cookies) ? parsed.cookies.length : 0,
    originCount: Array.isArray(parsed?.origins) ? parsed.origins.length : 0,
  }
}

export interface MailCreateInput {
  id?: string
  direction: 'in' | 'out'
  uid?: number | null
  messageId?: string
  inReplyTo?: string
  references?: string
  from?: string
  to?: string
  subject?: string
  body?: string
  createdAt?: number
}

export function openDatabase(dbPath: string) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true })
  }
  const db = new DatabaseSync(dbPath)
  initSchema(db)

  return {
    raw: db,
    close: () => db.close(),

    meta: {
      get: (key: string): string | null => {
        const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as DbRow | undefined
        return row?.value === undefined ? null : String(row.value)
      },
      set: (key: string, value: string): void => {
        db.prepare(
          'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        ).run(key, String(value))
      },
    },

    dot: {
      get: (): DotProfile | null =>
        rowToDot(db.prepare('SELECT * FROM dots WHERE id = ?').get(DEFAULT_DOT.id) as DbRow | undefined),
      update: (patch: DotPatch, now = Date.now()): DotProfile | null => {
        const current = db.prepare('SELECT * FROM dots WHERE id = ?').get(DEFAULT_DOT.id) as DbRow
        const next = {
          name: patch.name ?? String(current.name),
          avatar: patch.avatar ?? String(current.avatar),
          greet_enabled: patch.greetEnabled === undefined ? Number(current.greet_enabled) : (patch.greetEnabled ? 1 : 0),
          chat_enabled: patch.chatEnabled === undefined ? Number(current.chat_enabled) : (patch.chatEnabled ? 1 : 0),
          browser_enabled: patch.browserEnabled === undefined ? Number(current.browser_enabled) : (patch.browserEnabled ? 1 : 0),
          font_size: patch.fontSize === undefined ? (current.font_size as number | null) : patch.fontSize,
        }
        db.prepare(`
          UPDATE dots
          SET name = ?, avatar = ?, greet_enabled = ?, chat_enabled = ?, browser_enabled = ?, font_size = ?, updated_at = ?
          WHERE id = ?
        `).run(
          next.name, next.avatar, next.greet_enabled, next.chat_enabled,
          next.browser_enabled, next.font_size, now, DEFAULT_DOT.id,
        )
        return rowToDot(db.prepare('SELECT * FROM dots WHERE id = ?').get(DEFAULT_DOT.id) as DbRow | undefined)
      },
      getMailboxRaw: (): Record<string, unknown> => safeJsonParse<Record<string, unknown>>(
        (db.prepare('SELECT mailbox_json FROM dots WHERE id = ?').get(DEFAULT_DOT.id) as DbRow | undefined)?.mailbox_json,
        {},
      ),
      setMailboxRaw: (mailbox: Record<string, unknown>, now = Date.now()): void => {
        db.prepare('UPDATE dots SET mailbox_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(mailbox ?? {}), now, DEFAULT_DOT.id)
      },
    },

    topics: {
      list: ({ includeArchived = false } = {}): Topic[] => {
        const sql = includeArchived
          ? 'SELECT * FROM topics ORDER BY updated_at DESC'
          : 'SELECT * FROM topics WHERE is_archived = 0 ORDER BY updated_at DESC'
        return (db.prepare(sql).all() as DbRow[]).map((r) => rowToTopic(r)!)
      },
      get: (id: string): Topic | null =>
        rowToTopic(db.prepare('SELECT * FROM topics WHERE id = ?').get(id) as DbRow | undefined),
      create: ({ id = `topic-${randomUUID()}`, title, color = '', createdAt = Date.now() }: { id?: string; title: string; color?: string; createdAt?: number }): Topic => {
        db.prepare(`
          INSERT INTO topics(id, title, color, is_archived, created_at, updated_at)
          VALUES (?, ?, ?, 0, ?, ?)
        `).run(id, title, color, createdAt, createdAt)
        return rowToTopic(db.prepare('SELECT * FROM topics WHERE id = ?').get(id) as DbRow)!
      },
      update: (id: string, patch: { title?: string; color?: string; archived?: boolean }, now = Date.now()): Topic | null => {
        const cur = db.prepare('SELECT * FROM topics WHERE id = ?').get(id) as DbRow | undefined
        if (!cur) return null
        db.prepare('UPDATE topics SET title = ?, color = ?, is_archived = ?, updated_at = ? WHERE id = ?').run(
          patch.title ?? String(cur.title),
          patch.color ?? String(cur.color),
          patch.archived === undefined ? Number(cur.is_archived) : (patch.archived ? 1 : 0),
          now,
          id,
        )
        return rowToTopic(db.prepare('SELECT * FROM topics WHERE id = ?').get(id) as DbRow | undefined)
      },
      delete: (id: string): boolean => db.prepare('DELETE FROM topics WHERE id = ?').run(id).changes > 0,
      touch: (id: string | null, now = Date.now()): void => {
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
      }: {
        id?: string
        topicId?: string | null
        runId?: string | null
        role: MessageRole
        content: string
        attachments?: Attachment[]
        replyToId?: string | null
        replyExcerpt?: string
        createdAt?: number
      }): Message => {
        db.prepare(`
          INSERT INTO messages(id, topic_id, run_id, role, content, attachments_json, reply_to_id, reply_excerpt, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, topicId, runId, role, content, JSON.stringify(attachments), replyToId, replyExcerpt, createdAt)
        if (topicId) db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(createdAt, topicId)
        return rowToMessage(db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as DbRow)!
      },
      getById: (id: string): Message | null =>
        rowToMessage(db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as DbRow | undefined),
      list: ({
        topicId = null,
        beforeSeq = null,
        afterSeq = null,
        limit = LIMITS.DEFAULT_PAGE_SIZE,
      }: {
        topicId?: string | null
        beforeSeq?: number | null
        afterSeq?: number | null
        limit?: number
      } = {}): { messages: Message[]; hasMore: boolean } => {
        const cap = Math.max(1, Math.min(LIMITS.MAX_PAGE_SIZE, Number(limit) || LIMITS.DEFAULT_PAGE_SIZE))
        const clauses: string[] = []
        const params: Array<string | number> = []
        if (topicId) {
          clauses.push('topic_id = ?')
          params.push(topicId)
        }
        if (Number.isInteger(beforeSeq)) {
          clauses.push('seq < ?')
          params.push(beforeSeq as number)
        }
        if (Number.isInteger(afterSeq)) {
          clauses.push('seq > ?')
          params.push(afterSeq as number)
        }
        const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
        const rows = Number.isInteger(afterSeq)
          ? (db.prepare(`SELECT * FROM messages ${where} ORDER BY seq ASC LIMIT ?`).all(...params, cap) as DbRow[])
          : (db.prepare(`SELECT * FROM messages ${where} ORDER BY seq DESC LIMIT ?`).all(...params, cap) as DbRow[]).reverse()
        const hasMore = rows.length === cap && !Number.isInteger(afterSeq)
          ? Boolean(db.prepare(
            `SELECT 1 FROM messages ${topicId ? 'WHERE topic_id = ? AND seq < ?' : 'WHERE seq < ?'} LIMIT 1`,
          ).get(...(topicId ? [topicId, Number(rows[0].seq)] : [Number(rows[0].seq)])))
          : false
        return { messages: rows.map((r) => rowToMessage(r)!), hasMore }
      },
      latestSeq: (): number => Number((db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM messages').get() as DbRow).s),
      recentForContext: ({ topicId = null, limit = 24 }: { topicId?: string | null; limit?: number } = {}): Message[] => {
        const rows = topicId
          ? (db.prepare('SELECT * FROM messages WHERE topic_id = ? ORDER BY seq DESC LIMIT ?').all(topicId, limit) as DbRow[])
          : (db.prepare('SELECT * FROM messages ORDER BY seq DESC LIMIT ?').all(limit) as DbRow[])
        return rows.reverse().map((r) => rowToMessage(r)!)
      },
    },

    runs: {
      create: ({
        id = `run-${randomUUID()}`,
        topicId = null,
        triggerMessageId = null,
        status = 'running',
        startedAt = Date.now(),
      }: {
        id?: string
        topicId?: string | null
        triggerMessageId?: string | null
        status?: Run['status']
        startedAt?: number
      }): Run => {
        db.prepare(`
          INSERT INTO runs(id, topic_id, trigger_message_id, status, started_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(id, topicId, triggerMessageId, status, startedAt)
        return rowToRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as DbRow)!
      },
      get: (id: string): Run | null => rowToRun(db.prepare(`
        SELECT r.*,
          tm.content AS trigger_content,
          rm.content AS reply_content
        FROM runs r
        LEFT JOIN messages tm ON tm.id = r.trigger_message_id
        LEFT JOIN messages rm ON rm.id = r.reply_message_id
        WHERE r.id = ?
      `).get(id) as DbRow | undefined),
      update: (id: string, patch: Partial<Run>): Run | null => {
        const cur = db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as DbRow | undefined
        if (!cur) return null
        db.prepare(`
          UPDATE runs
          SET topic_id = ?, reply_message_id = ?, status = ?, plan_json = ?, steps_json = ?, error = ?, ended_at = ?
          WHERE id = ?
        `).run(
          patch.topicId === undefined ? (cur.topic_id as string | null) : patch.topicId,
          patch.replyMessageId === undefined ? (cur.reply_message_id as string | null) : patch.replyMessageId,
          patch.status ?? String(cur.status),
          patch.plan === undefined ? String(cur.plan_json) : JSON.stringify(patch.plan),
          patch.steps === undefined ? String(cur.steps_json) : JSON.stringify(patch.steps),
          patch.error === undefined ? String(cur.error) : String(patch.error ?? ''),
          patch.endedAt === undefined ? (cur.ended_at as number | null) : patch.endedAt,
          id,
        )
        return rowToRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as DbRow | undefined)
      },
      list: ({ topicId = null, status = null, limit = 60 }: { topicId?: string | null; status?: string | null; limit?: number } = {}): Run[] => {
        const clauses: string[] = []
        const params: Array<string | number> = []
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
        `).all(...params, Math.max(1, Math.min(200, Number(limit) || 60))) as DbRow[]
        return rows.map((r) => rowToRun(r)!)
      },
      interruptRunning: (now = Date.now()): number | bigint => db.prepare(
        "UPDATE runs SET status = 'interrupted', ended_at = ? WHERE status = 'running'",
      ).run(now).changes,
    },

    memories: {
      list: (): Memory[] =>
        (db.prepare('SELECT * FROM memories ORDER BY pinned DESC, updated_at DESC').all() as DbRow[]).map((r) => rowToMemory(r)!),
      get: (id: string): Memory | null =>
        rowToMemory(db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as DbRow | undefined),
      create: ({ id = `mem-${randomUUID()}`, kind = 'note', tag = '', content, pinned = false, source = 'user', now = Date.now() }: MemoryInput & { id?: string; now?: number }): Memory => {
        db.prepare(`
          INSERT INTO memories(id, kind, tag, content, pinned, source, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, kind, tag, content, pinned ? 1 : 0, source, now, now)
        return rowToMemory(db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as DbRow)!
      },
      update: (id: string, patch: Partial<Memory>, now = Date.now()): Memory | null => {
        const cur = db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as DbRow | undefined
        if (!cur) return null
        db.prepare(`
          UPDATE memories SET kind = ?, tag = ?, content = ?, pinned = ?, updated_at = ? WHERE id = ?
        `).run(
          patch.kind ?? String(cur.kind),
          patch.tag ?? String(cur.tag),
          patch.content ?? String(cur.content),
          patch.pinned === undefined ? Number(cur.pinned) : (patch.pinned ? 1 : 0),
          now,
          id,
        )
        return rowToMemory(db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as DbRow | undefined)
      },
      delete: (id: string): boolean => db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes > 0,
    },

    schedules: {
      list: (): Schedule[] =>
        (db.prepare('SELECT * FROM schedules ORDER BY time_hhmm ASC, created_at ASC').all() as DbRow[]).map((r) => rowToSchedule(r)!),
      get: (id: string): Schedule | null =>
        rowToSchedule(db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as DbRow | undefined),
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
      }: ScheduleInput & { id?: string; lastFiredDay?: string; now?: number }): Schedule => {
        db.prepare(`
          INSERT INTO schedules(id, name, prompt, time_hhmm, weekdays_json, topic_id, enabled, last_fired_day, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, name, prompt, timeHhmm, JSON.stringify(weekdays), topicId, enabled ? 1 : 0, lastFiredDay, now, now)
        return rowToSchedule(db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as DbRow)!
      },
      update: (id: string, patch: Partial<Schedule>, now = Date.now()): Schedule | null => {
        const cur = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as DbRow | undefined
        if (!cur) return null
        db.prepare(`
          UPDATE schedules
          SET name = ?, prompt = ?, time_hhmm = ?, weekdays_json = ?, topic_id = ?, enabled = ?, last_fired_day = ?, updated_at = ?
          WHERE id = ?
        `).run(
          patch.name ?? String(cur.name),
          patch.prompt ?? String(cur.prompt),
          patch.timeHhmm ?? String(cur.time_hhmm),
          patch.weekdays === undefined ? String(cur.weekdays_json) : JSON.stringify(patch.weekdays),
          patch.topicId === undefined ? (cur.topic_id as string | null) : patch.topicId,
          patch.enabled === undefined ? Number(cur.enabled) : (patch.enabled ? 1 : 0),
          patch.lastFiredDay ?? String(cur.last_fired_day),
          now,
          id,
        )
        return rowToSchedule(db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as DbRow | undefined)
      },
      delete: (id: string): boolean => db.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes > 0,
    },

    mail: {
      list: ({ limit = 50 } = {}): DbRow[] => db.prepare(
        'SELECT * FROM mail_messages ORDER BY created_at DESC LIMIT ?',
      ).all(Math.max(1, Math.min(200, Number(limit) || 50))) as DbRow[],
      create: (entry: MailCreateInput): string => {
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

    browserProfiles: {
      list: (): BrowserAuthProfile[] =>
        (db.prepare('SELECT * FROM browser_profiles ORDER BY updated_at DESC, created_at DESC').all() as DbRow[])
          .map((r) => rowToBrowserProfile(r)!),
      get: (id: string): BrowserAuthProfile | null =>
        rowToBrowserProfile(db.prepare('SELECT * FROM browser_profiles WHERE id = ?').get(id) as DbRow | undefined),
      getByName: (name: string): BrowserAuthProfile | null =>
        rowToBrowserProfile(
          db.prepare('SELECT * FROM browser_profiles WHERE lower(name) = lower(?)').get(name) as DbRow | undefined,
        ),
      getStorageState: (id: string): string => {
        const row = db.prepare('SELECT storage_state_json FROM browser_profiles WHERE id = ?').get(id) as DbRow | undefined
        return row?.storage_state_json ? String(row.storage_state_json) : ''
      },
      create: ({
        id = `bp-${randomUUID()}`,
        name,
        description = '',
        url = '',
        stealth = false,
        persistent = true,
        storageStateJson = '',
        now = Date.now(),
      }: BrowserAuthProfileInput & { id?: string; storageStateJson?: string; now?: number }): BrowserAuthProfile => {
        const summary = storageStateJson ? summarizeStorageState(storageStateJson) : { cookieCount: 0, originCount: 0 }
        db.prepare(`
          INSERT INTO browser_profiles(
            id, name, description, url, stealth, persistent,
            storage_state_json, cookie_count, origin_count, last_refreshed_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, name, description, url, stealth ? 1 : 0, persistent ? 1 : 0,
          storageStateJson, summary.cookieCount, summary.originCount,
          storageStateJson ? now : null, now, now,
        )
        return rowToBrowserProfile(db.prepare('SELECT * FROM browser_profiles WHERE id = ?').get(id) as DbRow)!
      },
      update: (
        id: string,
        patch: Partial<BrowserAuthProfileInput> & { storageStateJson?: string; lastRefreshedAt?: number | null },
        now = Date.now(),
      ): BrowserAuthProfile | null => {
        const cur = db.prepare('SELECT * FROM browser_profiles WHERE id = ?').get(id) as DbRow | undefined
        if (!cur) return null
        const nextStorage = patch.storageStateJson !== undefined ? patch.storageStateJson : String(cur.storage_state_json || '')
        const summary = patch.storageStateJson !== undefined
          ? summarizeStorageState(nextStorage)
          : { cookieCount: Number(cur.cookie_count || 0), originCount: Number(cur.origin_count || 0) }
        const nextRefreshed = patch.lastRefreshedAt !== undefined
          ? patch.lastRefreshedAt
          : (patch.storageStateJson !== undefined ? now : (cur.last_refreshed_at as number | null))
        db.prepare(`
          UPDATE browser_profiles
          SET name = ?, description = ?, url = ?, stealth = ?, persistent = ?,
              storage_state_json = ?, cookie_count = ?, origin_count = ?, last_refreshed_at = ?, updated_at = ?
          WHERE id = ?
        `).run(
          patch.name ?? String(cur.name),
          patch.description ?? String(cur.description),
          patch.url ?? String(cur.url),
          patch.stealth === undefined ? Number(cur.stealth) : (patch.stealth ? 1 : 0),
          patch.persistent === undefined ? Number(cur.persistent) : (patch.persistent ? 1 : 0),
          nextStorage,
          summary.cookieCount,
          summary.originCount,
          nextRefreshed,
          now,
          id,
        )
        return rowToBrowserProfile(db.prepare('SELECT * FROM browser_profiles WHERE id = ?').get(id) as DbRow | undefined)
      },
      delete: (id: string): boolean => db.prepare('DELETE FROM browser_profiles WHERE id = ?').run(id).changes > 0,
    },
  }
}

export type AppDatabase = ReturnType<typeof openDatabase>
