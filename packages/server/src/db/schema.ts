import type { DatabaseSync } from 'node:sqlite'
import { API_VERSION, DEFAULT_DOT } from '@dshbot/protocol'

export const SCHEMA_VERSION = 2

export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar TEXT NOT NULL DEFAULT 'dot',
  greet_enabled INTEGER NOT NULL DEFAULT 1,
  chat_enabled INTEGER NOT NULL DEFAULT 1,
  browser_enabled INTEGER NOT NULL DEFAULT 0,
  font_size INTEGER,
  mailbox_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS topics (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '',
  is_archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  run_id TEXT,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  reply_to_id TEXT,
  reply_excerpt TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_topic_seq ON messages(topic_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_messages_run_id ON messages(run_id);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  trigger_message_id TEXT,
  reply_message_id TEXT,
  status TEXT NOT NULL,
  plan_json TEXT NOT NULL DEFAULT '[]',
  steps_json TEXT NOT NULL DEFAULT '[]',
  error TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_topic ON runs(topic_id, started_at DESC);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'note',
  tag TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL,
  time_hhmm TEXT NOT NULL,
  weekdays_json TEXT NOT NULL DEFAULT '[1,2,3,4,5,6,7]',
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_fired_day TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mail_messages (
  id TEXT PRIMARY KEY,
  direction TEXT NOT NULL,
  uid INTEGER,
  message_id TEXT NOT NULL DEFAULT '',
  in_reply_to TEXT NOT NULL DEFAULT '',
  refs TEXT NOT NULL DEFAULT '',
  from_addr TEXT NOT NULL DEFAULT '',
  to_addr TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mail_created ON mail_messages(created_at DESC);

CREATE TABLE IF NOT EXISTS browser_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  stealth INTEGER NOT NULL DEFAULT 0,
  persistent INTEGER NOT NULL DEFAULT 1,
  storage_state_json TEXT NOT NULL DEFAULT '',
  cookie_count INTEGER NOT NULL DEFAULT 0,
  origin_count INTEGER NOT NULL DEFAULT 0,
  last_refreshed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`

export function initSchema(db: DatabaseSync, now = Date.now()): void {
  db.exec(SCHEMA_SQL)
  const setMeta = db.prepare(
    'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  )
  setMeta.run('schema_version', String(SCHEMA_VERSION))
  setMeta.run('api_version', API_VERSION)
  db.prepare(`
    INSERT OR IGNORE INTO dots(id, name, avatar, greet_enabled, chat_enabled, browser_enabled, font_size, mailbox_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?)
  `).run(
    DEFAULT_DOT.id,
    DEFAULT_DOT.name,
    DEFAULT_DOT.avatar,
    DEFAULT_DOT.greetEnabled ? 1 : 0,
    DEFAULT_DOT.chatEnabled ? 1 : 0,
    DEFAULT_DOT.browserEnabled ? 1 : 0,
    DEFAULT_DOT.fontSize,
    now,
  )
}
