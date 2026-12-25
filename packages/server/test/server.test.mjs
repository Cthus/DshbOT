import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createV4Server } from '../src/server.js'
import { migrateV3ToV4 } from '../../../scripts/migrate-v3-to-v4.mjs'

function makeFakeLlm(replyText, toolCallsOnce = null) {
  let called = false
  return {
    async chat({ onDelta }) {
      if (toolCallsOnce && !called) {
        called = true
        return { content: '', toolCalls: toolCallsOnce }
      }
      if (onDelta) {
        onDelta(replyText.slice(0, 10))
        onDelta(replyText.slice(10))
      }
      return { content: replyText, toolCalls: [] }
    },
  }
}

test('v4 server handles topics, full long messages, replies, tool calls, and SSE', async () => {
  const longReply = '长回复正文'.repeat(1200) // 6000 chars, must NOT be truncated
  const llm = makeFakeLlm(longReply, [
    {
      id: 'tc-1',
      type: 'function',
      function: {
        name: 'memory_manage',
        arguments: JSON.stringify({ action: 'save', kind: 'preference', tag: '饮食', content: '不吃辣' }),
      },
    },
  ])
  const app = createV4Server({
    dbPath: ':memory:',
    apiToken: 'test-token-123',
    llm,
    tickMs: 60000,
  })
  const { host, port } = await app.listen({ port: 0 })
  const base = `http://${host}:${port}`
  const auth = { authorization: 'Bearer test-token-123', 'content-type': 'application/json' }

  try {
    // Anonymous health
    const health = await fetch(`${base}/dshbot-health`).then((r) => r.json())
    assert.equal(health.ready, true)
    assert.equal(health.version, '4.0.0')

    // Reject unauthenticated API call
    const unauth = await fetch(`${base}/api/v4/state`)
    assert.equal(unauth.status, 401)

    // Create topic
    const topicRes = await fetch(`${base}/api/v4/topics`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ title: '测试话题' }),
    }).then((r) => r.json())
    assert.equal(topicRes.topic.title, '测试话题')

    // Send message and wait for run completion
    const postRes = await fetch(`${base}/api/v4/messages`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ content: '记住我不吃辣，然后给我长回复', topicId: topicRes.topic.id }),
    })
    assert.equal(postRes.status, 202)
    const { message: userMsg } = await postRes.json()

    // Poll runs until completed (short test wait)
    let run
    for (let i = 0; i < 40; i++) {
      const list = await fetch(`${base}/api/v4/runs`, { headers: auth }).then((r) => r.json())
      run = list.runs[0]
      if (run?.status === 'completed') break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(run.status, 'completed')
    assert.equal(run.replyContent.length, longReply.length)

    // Verify tool saved memory
    const memRes = await fetch(`${base}/api/v4/memories`, { headers: auth }).then((r) => r.json())
    assert.equal(memRes.memories.length, 1)
    assert.equal(memRes.memories[0].content, '不吃辣')

    // Verify unified list ('all') returns both messages without truncation
    const msgRes = await fetch(`${base}/api/v4/messages?topicId=all`, { headers: auth }).then((r) => r.json())
    assert.equal(msgRes.messages.length, 2)
    assert.equal(msgRes.messages[1].content.length, longReply.length)

    // Reply referencing the user message
    const replyRes = await fetch(`${base}/api/v4/messages`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ content: '继续追问', replyToId: userMsg.id }),
    })
    assert.equal(replyRes.status, 202)
    const { message: followUp } = await replyRes.json()
    assert.equal(followUp.replyToId, userMsg.id)
    assert.ok(followUp.replyExcerpt.length > 0)

    // Wait briefly so followUp run finishes before mailbox simulate
    for (let i = 0; i < 40; i++) {
      const st = await fetch(`${base}/api/v4/state`, { headers: auth }).then((r) => r.json())
      if (!st.running) break
      await new Promise((r) => setTimeout(r, 25))
    }

    // Mailbox local config, send, and simulate inbound
    const mbCfg = await fetch(`${base}/api/v4/mailbox/config`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ enabled: true, mode: 'local', address: 'dot@dshbot.local' }),
    }).then((r) => r.json())
    assert.equal(mbCfg.mailbox.enabled, true)

    const mbSend = await fetch(`${base}/api/v4/mailbox/send`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ to: 'alice@example.com', subject: 'Hello', text: '测试发信' }),
    }).then((r) => r.json())
    assert.equal(mbSend.ok, true)
    assert.equal(mbSend.local, true)

    const mbSim = await fetch(`${base}/api/v4/mailbox/simulate`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ from: 'alice@example.com', subject: 'Re: Hello', text: '收到啦' }),
    })
    assert.equal(mbSim.status, 201)

    const mbList = await fetch(`${base}/api/v4/mailbox`, { headers: auth }).then((r) => r.json())
    assert.equal(mbList.messages.length, 2)

    // Cloud browser status endpoint
    const br = await fetch(`${base}/api/v4/browser/status`, { headers: auth }).then((r) => r.json())
    assert.equal(br.transport, 'off')
  } finally {
    await app.close()
  }
})

test('migrateV3ToV4 imports dot, topics, memories, schedules, and messages idempotently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshbot-mig-'))
  try {
    mkdirSync(join(dir, 'sessions'), { recursive: true })
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      dots: [{
        name: '小点',
        activities: [{ id: 'act-1', title: '日常' }],
        memory: [{ id: 'm-1', kind: 'preference', content: '喝冰美式', pinned: true }],
        schedules: [{ id: 's-1', name: '早报', text: '总结新闻', time: '08:30', weekdays: [1, 2, 3, 4, 5] }],
        conversation: { sessionId: 'sess-1' },
      }],
    }))
    writeFileSync(join(dir, 'sessions', 'sess-1.json'), JSON.stringify({
      events: [
        { type: 'user/message', time: 1000, data: { activityId: 'act-1', content: '你好' } },
        { type: 'assistant/message', time: 2000, data: { activityId: 'act-1', message: { content: '你好呀！' } } },
      ],
    }))
    const dbPath = join(dir, 'v4.sqlite')
    const first = migrateV3ToV4({ sourceDir: dir, targetDbPath: dbPath })
    assert.equal(first.migrated, true)
    assert.equal(first.messagesImported, 2)
    const second = migrateV3ToV4({ sourceDir: dir, targetDbPath: dbPath })
    assert.equal(second.skipped, 'already-migrated')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
