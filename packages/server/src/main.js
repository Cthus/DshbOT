#!/usr/bin/env node
import { isAbsolute, join } from 'node:path'
import { createLlmClient } from '@dshbot/agent'
import { createV4Server } from './server.js'

const token = String(process.env.DSHBOT_API_TOKEN ?? '').trim()
const dataDir = String(process.env.DSHBOT_DATA_DIR ?? '').trim()
const apiKey = String(process.env.DSHBOT_LLM_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? '').trim()
const baseUrl = String(process.env.DSHBOT_LLM_BASE_URL ?? 'https://api.deepseek.com/v1').trim()
const model = String(process.env.DSHBOT_LLM_MODEL ?? 'deepseek-chat').trim()
const host = String(process.env.DSHBOT_BIND ?? '127.0.0.1').trim()
const port = Number(process.env.DSHBOT_PORT ?? 13080)
const timeZone = String(process.env.TZ ?? 'Asia/Hong_Kong').trim()
const maxSteps = Number(process.env.DSHBOT_LLM_MAX_STEPS ?? 12)

if (!token) {
  console.error('Missing required DSHBOT_API_TOKEN')
  process.exit(2)
}
if (!dataDir || !isAbsolute(dataDir)) {
  console.error('DSHBOT_DATA_DIR must be an absolute path')
  process.exit(2)
}
if (!apiKey) {
  console.error('Missing required DSHBOT_LLM_API_KEY or DEEPSEEK_API_KEY')
  process.exit(2)
}

const app = createV4Server({
  dbPath: join(dataDir, 'dshbot.sqlite'),
  apiToken: token,
  llm: createLlmClient({ apiKey, baseUrl, model }),
  timeZone,
  maxSteps,
})

const info = await app.listen({ host, port })
console.log(`DshbOT v4 server listening on http://${info.host}:${info.port}`)

let closing = false
const shutdown = async () => {
  if (closing) return
  closing = true
  setTimeout(() => process.exit(1), 15000).unref()
  await app.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
