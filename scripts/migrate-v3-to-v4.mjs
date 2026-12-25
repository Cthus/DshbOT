#!/usr/bin/env node
/**
 * Read-only migration tool: v3.5 (state.json + sessions/*.json) -> v4 (dshbot.sqlite).
 * Safe to re-run (idempotent via migration_source_digest). Never prints secrets.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openDatabase } from '../packages/server/src/db/database.ts'
import { normalizeExcerpt } from '../packages/protocol/src/validators.ts'

const parseArgs = (argv) => {
  const out = { check: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--check') out.check = true
    else if (a === '--source') out.source = argv[++i]
    else if (a === '--target') out.target = argv[++i]
  }
  return out
}

export function migrateV3ToV4({ sourceDir, targetDbPath, checkOnly = false }) {
  const statePath = join(resolve(sourceDir), 'state.json')
  if (!existsSync(statePath)) throw new Error(`Missing v3 state.json at ${statePath}`)
  const rawState = readFileSync(statePath, 'utf8')
  const digest = createHash('sha256').update(rawState).digest('hex')
  const state = JSON.parse(rawState)
  const dot = Array.isArray(state.dots) ? state.dots[0] : (state.dot ?? null)
  if (!dot) throw new Error('No Dot profile found in v3 state.json')

  const sessionId = dot.conversation?.sessionId || ''
  const sessionFile = sessionId
    ? join(resolve(sourceDir), 'sessions', `${encodeURIComponent(sessionId)}.json`)
    : ''
  const sessionData = sessionFile && existsSync(sessionFile)
    ? JSON.parse(readFileSync(sessionFile, 'utf8'))
    : null

  const memoryItems = Array.isArray(dot.memory)
    ? dot.memory
    : (Array.isArray(dot.memory?.items) ? dot.memory.items : [])

  const summary = {
    sourceDigest: digest,
    dotName: dot.name ?? 'Dot',
    topics: Array.isArray(dot.activities) ? dot.activities.length : 0,
    memories: memoryItems.length,
    schedules: Array.isArray(dot.schedules) ? dot.schedules.length : 0,
    sessionEvents: Array.isArray(sessionData?.events) ? sessionData.events.length : 0,
    migrated: false,
  }
  if (checkOnly) return summary

  const db = openDatabase(targetDbPath)
  try {
    if (db.meta.get('migration_source_digest') === digest) {
      return { ...summary, skipped: 'already-migrated' }
    }
    db.dot.update({
      name: dot.name || 'Dot',
      greetEnabled: dot.greet !== false,
      chatEnabled: dot.chat !== false,
      browserEnabled: Boolean(dot.browser),
      fontSize: Number.isInteger(dot.fontSize) ? dot.fontSize : null,
    })
    if (dot.mailbox) db.dot.setMailboxRaw(dot.mailbox)

    const topicIds = new Set()
    for (const act of (dot.activities ?? [])) {
      if (!act?.id || !act?.title) continue
      if (!db.topics.get(act.id)) {
        db.topics.create({ id: act.id, title: act.title, createdAt: act.createdAt || Date.now() })
      }
      topicIds.add(act.id)
    }

    for (const mem of memoryItems) {
      if (!mem?.content) continue
      db.memories.create({
        id: mem.id || undefined,
        kind: mem.kind || 'note',
        tag: mem.tag || '',
        content: mem.content,
        pinned: Boolean(mem.pinned),
        source: mem.source || 'v3',
        now: mem.updatedAt || mem.createdAt || Date.now(),
      })
    }

    for (const sch of (dot.schedules ?? [])) {
      if (!sch?.text && !sch?.prompt) continue
      db.schedules.create({
        id: sch.id || undefined,
        name: sch.name || '',
        prompt: sch.prompt || sch.text,
        timeHhmm: sch.time || sch.timeHhmm || '09:00',
        weekdays: sch.weekdays || [1, 2, 3, 4, 5, 6, 7],
        topicId: sch.activityId && topicIds.has(sch.activityId) ? sch.activityId : null,
        enabled: sch.enabled !== false,
        lastFiredDay: sch.lastFiredDay || '',
      })
    }

    let msgCount = 0
    for (const ev of (sessionData?.events ?? [])) {
      if (ev.type === 'user/message') {
        const text = typeof ev.data?.content === 'string'
          ? ev.data.content
          : Array.isArray(ev.data?.content)
            ? ev.data.content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n')
            : ''
        if (!text.trim()) continue
        const topicId = ev.data?.activityId && topicIds.has(ev.data.activityId) ? ev.data.activityId : null
        db.messages.create({
          topicId,
          role: ev.data?.source === 'schedule' ? 'scheduled' : (ev.data?.source === 'email' ? 'email' : 'user'),
          content: text.trim(),
          replyExcerpt: ev.data?.replyTo?.excerpt ? normalizeExcerpt(ev.data.replyTo.excerpt) : '',
          createdAt: ev.time || Date.now(),
        })
        msgCount += 1
      } else if (ev.type === 'assistant/message') {
        const content = ev.data?.message?.content
        const text = typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n')
            : ''
        if (!text.trim()) continue
        const topicId = ev.data?.activityId && topicIds.has(ev.data.activityId) ? ev.data.activityId : null
        db.messages.create({
          topicId,
          role: 'assistant',
          content: text.trim(),
          createdAt: ev.time || Date.now(),
        })
        msgCount += 1
      }
    }

    db.meta.set('migration_source_digest', digest)
    return { ...summary, messagesImported: msgCount, migrated: true }
  } finally {
    db.close()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = parseArgs(process.argv.slice(2))
  if (!args.source || (!args.target && !args.check)) {
    console.error('Usage: node scripts/migrate-v3-to-v4.mjs --source <v3-data-dir> --target <v4.sqlite> [--check]')
    process.exit(2)
  }
  const result = migrateV3ToV4({
    sourceDir: args.source,
    targetDbPath: args.target || ':memory:',
    checkOnly: args.check,
  })
  console.log(JSON.stringify(result, null, 2))
}
