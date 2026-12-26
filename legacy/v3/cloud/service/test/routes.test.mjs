import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startStandalone } from '../standalone.js'
import { api, bootOptions, startModel, waitTaskCompleted, waitUntil } from './helpers.mjs'

test('one Dot/conversation: send, capture, cache/history, hidden prompts and single-Dot guards', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-routes-conv-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel((lastUser) => {
    if (lastUser.includes('帮我看下今天的日程')) return '今天上午开会，下午整理周报。'
    return '收到。'
  })
  host = await startStandalone(bootOptions(dataDir, model))
  const dotId = (await api(host, '/state')).data.dots[0].id
  const saved = await api(host, '/dot/save', { id: dotId, name: '测试 dot', emoji: '🧪' })
  assert.equal(saved.status, 200)
  assert.equal((await api(host, '/conversation?dotId=' + dotId)).status, 404, '还没有活动时没有对话')

  const sent = await api(host, '/message', { dotId, text: '帮我看下今天的日程' })
  assert.equal(sent.status, 200)
  const task = await waitTaskCompleted(host, dotId, '帮我看下今天的日程')
  assert.equal(task.status, 'completed')
  assert.match(task.reply, /今天上午开会/)

  const prompt = model.requests[0].lastUser
  assert.match(prompt, /熟悉的搭档/)
  assert.match(prompt, /闲聊时一句能说清就停/)
  assert.match(prompt, /帮我看下今天的日程/)
  assert.match(prompt, /<dshbot-context>/)

  const settled = await api(host, '/conversation?dotId=' + dotId)
  assert.equal(settled.data.dot.running, false)
  assert.deepEqual(settled.data.messages.map(entry => entry.role), ['user', 'assistant'])
  assert.equal(settled.data.messages[0].text, '帮我看下今天的日程')
  assert.equal(settled.data.messages[1].text, '今天上午开会，下午整理周报。')
  assert.ok(!settled.data.messages.some(message => /<dshbot-context>|本轮对话提示|长期记忆/.test(message.text)))
  assert.equal(settled.data.cached, false)
  assert.deepEqual(settled.data.rows[0].messages.map(entry => entry.text), ['帮我看下今天的日程', '今天上午开会，下午整理周报。'])
  assert.equal((await api(host, '/conversation')).data.dot.id, dotId)

  const dot = (await api(host, '/state')).data.dots[0]
  const disk = JSON.parse(await readFile(join(dataDir, 'state.json'), 'utf8'))
  assert.equal(disk.dots[0].cache.sessionId, dot.sessionId)
  assert.deepEqual(disk.dots[0].cache.rows[0].messages.map(entry => entry.role), ['user', 'assistant'])
  assert.equal(dot.messageCount, 2)

  // Concurrent /open keeps one execution session and one session file.
  const [first, second] = await Promise.all([
    api(host, '/open', { dotId }),
    api(host, '/open', { dotId }),
  ])
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.equal(first.data.sessionId, dot.sessionId)
  assert.equal(second.data.sessionId, dot.sessionId)
  assert.equal((await readdir(join(dataDir, 'sessions'))).length, 1)

  // Single-Dot and route guards (migrated from the DSH host test permissions).
  assert.equal((await api(host, '/dot/delete', { id: dotId })).status, 403)
  for (const id of [undefined, 'another']) {
    assert.equal((await api(host, '/dot/save', { id, name: 'extra' })).status, 403)
  }
  assert.equal((await api(host, '/message', { dotId: 'other', text: 'x' })).status, 404)
  assert.equal((await api(host, '/recent?dotId=other')).status, 404)
  assert.equal((await api(host, '/stop', { dotId })).status, 409)
  assert.equal((await api(host, '/ask/answer', { dotId, answer: '确认' })).status, 409)
  assert.equal((await api(host, '/dot/save', { id: dotId, name: '测试 dot', brief: 'x' })).status, 400)
  assert.deepEqual((await api(host, '/state')).data.dots.map(item => item.id), [dotId])
})

test('chat images reach the model and history; image-only messages and limits work', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-routes-images-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel(() => '看到了')
  host = await startStandalone(bootOptions(dataDir, model))
  const dotId = (await api(host, '/state')).data.dots[0].id
  const png = Buffer.from('fake-png-bytes').toString('base64')
  const jpeg = Buffer.from('fake-jpeg-bytes').toString('base64')

  const sent = await api(host, '/message', {
    dotId, text: '看看这张图', images: [{ mime: 'image/png', data: png }],
  })
  assert.equal(sent.status, 200)
  const task = await waitTaskCompleted(host, dotId, '看看这张图')
  assert.equal(task.status, 'completed')

  const request = model.requests[0].body.messages.findLast(message => message.role === 'user')
  assert.ok(Array.isArray(request.content))
  const textPart = request.content.find(part => part.type === 'text')
  assert.match(textPart.text, /看看这张图/)
  assert.deepEqual(request.content.find(part => part.type === 'image_url'), {
    type: 'image_url', image_url: { url: `data:image/png;base64,${png}` },
  })

  const conversation = (await api(host, '/conversation?dotId=' + dotId)).data
  const userEntry = conversation.messages.find(entry => entry.role === 'user')
  assert.deepEqual(userEntry.images, [{ mime: 'image/png', data: png }])
  assert.deepEqual(conversation.rows[0].messages[0].images, [{ mime: 'image/png', data: png }])

  // An image without any text still becomes a visible turn and reaches the model.
  const imageOnly = await api(host, '/message', { dotId, text: '', images: [{ mime: 'image/jpeg', data: jpeg }] })
  assert.equal(imageOnly.status, 200)
  const sessionId = (await api(host, '/state')).data.dots[0].sessionId
  const recent = await waitUntil(async () => {
    const page = await api(host, '/recent?sessionId=' + encodeURIComponent(sessionId))
    const row = page.data.rows?.find(item => item.messages?.some(message =>
      message.role === 'user' && message.text === '' && message.images?.length === 1))
    return row ? page : null
  }, 'image-only user message was not captured')
  assert.deepEqual(recent.data.rows[0].messages[0].images, [{ mime: 'image/jpeg', data: jpeg }])
  const secondRequest = model.requests[1].body.messages.findLast(message => message.role === 'user')
  assert.ok(secondRequest.content.some(part => part.type === 'image_url' && part.image_url.url.endsWith(jpeg)))

  assert.equal((await api(host, '/message', { dotId, text: '   ' })).status, 400)
  assert.equal((await api(host, '/message', {
    dotId, text: '太多了', images: Array.from({ length: 5 }, () => ({ mime: 'image/png', data: png })),
  })).status, 400)
  assert.equal((await api(host, '/message', {
    dotId, text: '太大', images: [{ mime: 'image/png', data: Buffer.alloc(1024 * 1024 + 1).toString('base64') }],
  })).status, 400)
  assert.equal((await api(host, '/message', {
    dotId, text: '格式', images: [{ mime: 'text/plain', data: png }],
  })).status, 400)
})

test('chat sync pages backwards, updates the last turn and rejects cursors from a different session', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-routes-pages-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel((lastUser) => {
    const numbers = [...lastUser.matchAll(/问题(\d+)/g)]
    const n = numbers.at(-1)?.[1] ?? '0'
    return '答案' + n
  })
  host = await startStandalone(bootOptions(dataDir, model))
  const dotId = (await api(host, '/state')).data.dots[0].id
  for (let n = 1; n <= 14; n += 1) {
    assert.equal((await api(host, '/message', { dotId, text: '问题' + n })).status, 200)
    const task = await waitTaskCompleted(host, dotId, '问题' + n)
    assert.equal(task.status, 'completed')
  }
  const sessionId = (await api(host, '/state')).data.dots[0].sessionId
  const get = async query => {
    const response = await api(host, '/recent?sessionId=' + encodeURIComponent(sessionId) + query)
    return response
  }
  const latest = await get('')
  assert.equal(latest.status, 200)
  assert.equal(latest.data.rows.length, 12)
  assert.equal(latest.data.more, true)
  assert.equal(latest.data.sessionId, sessionId)
  assert.deepEqual(latest.data.rows.map(row => row.id), Array.from({ length: 12 }, (_, i) => 14 - i))
  const cursor = '&seq=' + latest.data.seq + '&through=14'
  const unchanged = await get(cursor)
  assert.equal(unchanged.data.rows, undefined)
  assert.equal(latest.data.rows[0].messages[1].text, '答案14')

  await api(host, '/message', { dotId, text: '问题15' })
  await waitTaskCompleted(host, dotId, '问题15')
  const changed = await get(cursor)
  assert.equal(changed.data.delta, true)
  assert.deepEqual(changed.data.rows.map(row => row.id), [15, 14])

  const older = await get('&before=4')
  assert.equal(older.status, 200)
  assert.equal(older.data.more, false)
  assert.deepEqual(older.data.rows.map(row => row.id), [3, 2, 1])
  assert.equal(older.data.rows.at(-1).messages[1].text, '答案1')

  assert.equal((await api(host, '/recent?sessionId=other&before=4')).status, 409)
  assert.equal((await api(host, '/recent?sessionId=other&seq=1')).status, 409)
  assert.equal((await api(host, '/recent?before=4')).status, 409)
})

test('an existing bound conversation survives restarts while other profiles are archived exactly once', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-routes-archive-'))
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  // First boot creates the standalone bound session.
  host = await startStandalone(bootOptions(dataDir, null))
  const original = (await api(host, '/state')).data.dots[0]
  assert.match(original.sessionId, /^dshbot-/)
  await host.close()
  host = undefined
  // A second profile was present in the old state; the bound profile must win
  // and the other profile is archived once, without replacing the session.
  const file = join(dataDir, 'state.json')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  saved.dots.push({ id: 'other', name: 'Other', routine: { enabled: true, time: '09:00', prompt: 'hello' } })
  await writeFile(file, JSON.stringify(saved, null, 2))

  host = await startStandalone(bootOptions(dataDir, null))
  const first = (await api(host, '/state')).data
  assert.deepEqual(first.dots.map(dot => dot.id), [original.id])
  assert.equal(first.dots[0].sessionId, original.sessionId)
  assert.equal(first.dots[0].attached, true)
  assert.equal((await api(host, '/dot/save', { id: original.id, name: 'Dot' })).status, 200)
  const afterFirst = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(afterFirst.dots.map(dot => dot.id), [original.id])
  assert.deepEqual(afterFirst.archivedDots.map(dot => dot.id), ['other'])
  await host.close()
  host = undefined

  host = await startStandalone(bootOptions(dataDir, null))
  const second = (await api(host, '/state')).data
  assert.equal(second.dots[0].sessionId, original.sessionId)
  assert.equal((await api(host, '/dot/save', { id: original.id, name: 'Dot' })).status, 200)
  const afterSecond = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(afterSecond.archivedDots.map(dot => dot.id), ['other'], 'other profiles must not be archived twice')
  assert.equal(afterSecond.dots[0].conversation.sessionId, original.sessionId)
})

test('settings, schedules/routine compatibility, mailbox routes and browser setting survive on the standalone service', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-routes-settings-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  model = await startModel((lastUser) => {
    if (lastUser.includes('（收到邮件）')) return '可以，周三下午。'
    if (lastUser.endsWith('早上好')) return '早，今天有 3 个会。'
    return '收到。'
  })
  host = await startStandalone(bootOptions(dataDir, model))
  const dotId = (await api(host, '/state')).data.dots[0].id
  const first = await api(host, '/dot/save', { id: dotId, name: '日常', emoji: '🌤' })
  assert.equal(first.status, 200)

  await api(host, '/message', { dotId, text: '早上好' })
  const greeting = await waitTaskCompleted(host, dotId, '早上好')
  assert.match(greeting.reply, /今天有 3 个会/)

  const renamed = await api(host, '/dot/save', {
    id: dotId, name: '日常助理', emoji: '🌤',
    routine: { enabled: true, time: '09:00', prompt: '整理今天的日程' },
  })
  assert.equal(renamed.status, 200)
  assert.equal(renamed.data.dot.name, '日常助理')
  assert.equal(renamed.data.dot.routine.time, '09:00')
  assert.equal((await api(host, '/conversation?dotId=' + dotId)).data.messages.length, 2)
  assert.equal((await api(host, '/dot/save', {
    id: dotId, name: '日常助理', routine: { enabled: true, time: '25:99', prompt: 'x' },
  })).status, 400)

  const saved = await api(host, '/dot/save', {
    id: dotId, name: '日常',
    schedules: [
      { id: 'daily', title: '每日简报', prompt: '整理今天的变化', time: '09:00', weekdays: [], enabled: true },
      { id: 'weekly', title: '每周回顾', prompt: '回顾这一周', time: '16:00', weekdays: [5], enabled: true },
      { id: 'off', title: '草稿', prompt: '', time: '12:00', enabled: false },
    ],
  })
  assert.equal(saved.status, 200, JSON.stringify(saved.data))
  assert.deepEqual(saved.data.dot.schedules.map(task => task.id), ['daily', 'weekly', 'off'])
  assert.equal(saved.data.dot.routine.time, '09:00')
  assert.equal((await api(host, '/dot/save', {
    id: dotId, name: '日常', schedules: [{ enabled: true, time: '09:00', prompt: '  ' }],
  })).status, 400)
  assert.equal((await api(host, '/dot/save', {
    id: dotId, name: '日常', schedules: [{ enabled: true, time: '09:00', prompt: 'x', weekdays: [8] }],
  })).status, 400)
  const legacy = await api(host, '/dot/save', {
    id: dotId, name: '日常', routine: { enabled: true, time: '10:00', prompt: '改成十点' },
  })
  assert.equal(legacy.status, 200)
  assert.equal(legacy.data.dot.schedules.length, 3)
  assert.equal(legacy.data.dot.schedules[0].time, '10:00')
  assert.equal(legacy.data.dot.schedules[0].title, '每日简报')
  assert.equal(legacy.data.dot.schedules[1].id, 'weekly')
  const stored = JSON.parse(await readFile(join(dataDir, 'state.json'), 'utf8'))
  assert.equal(stored.dots[0].schedules.length, 3)
  assert.equal(stored.dots[0].routine.time, '10:00')

  // Mailbox: local simulated inbound feeds the conversation, panel read clears unread, local reply is recorded.
  const mailboxSaved = await api(host, '/dot/save', {
    id: dotId, name: '日常助理',
    mailbox: { enabled: true, mode: 'local', localpart: 'assistant', name: '调研助手', autoReply: true },
  })
  assert.equal(mailboxSaved.status, 200)
  assert.equal(mailboxSaved.data.dot.mailbox.address, 'assistant@dshbot.local')
  assert.equal(mailboxSaved.data.dot.mailbox.imap.password, undefined)
  const received = await api(host, '/mailbox/receive', {
    dotId, from: 'friend@example.com', fromName: '朋友', subject: '合作方案', text: '下周能通个电话吗？',
  })
  assert.equal(received.status, 200)
  assert.equal(received.data.mailbox.unread, 1)
  assert.equal(received.data.mailbox.recent[0].subject, '合作方案')
  assert.equal((await api(host, '/mailbox?dotId=' + dotId)).data.mailbox.unread, 0)
  const mailTask = await waitTaskCompleted(host, dotId, '收到邮件')
  assert.equal(mailTask.status, 'completed')
  assert.match(mailTask.reply, /周三下午/)
  const mailState = (await api(host, '/state')).data.dots[0]
  const mailActivity = mailState.activities.find(item => item.title === '邮件')
  assert.ok(mailActivity, '邮件应自动创建自己的活动')
  const afterMail = await api(host, `/conversation?dotId=${dotId}&activityId=${encodeURIComponent(mailActivity.id)}`)
  assert.ok(afterMail.data.messages.some(message => String(message.text).includes('收到邮件')))
  assert.ok(afterMail.data.messages.some(message => String(message.text).includes('下周能通个电话吗？')))
  const mainActivity = mailState.activities.find(item => item.title === '早上好')
  const mainConversation = await api(host, `/conversation?dotId=${dotId}&activityId=${encodeURIComponent(mainActivity.id)}`)
  assert.equal(mainConversation.data.messages.length, 2, '邮件不应混入原来的聊天活动')
  const sentMail = await api(host, '/mailbox/send', {
    dotId, to: 'friend@example.com', subject: 'Re: 合作方案', text: '可以，周三下午。',
  })
  assert.equal(sentMail.status, 200)
  assert.equal(sentMail.data.local, true)
  assert.equal(sentMail.data.mailbox.recent[0].direction, 'out')
  assert.equal(sentMail.data.mailbox.recent.length, 2)
  assert.equal((await api(host, '/dot/save', {
    id: dotId, name: '调研助手', mailbox: { enabled: true, mode: 'imap', address: 'dot@example.com' },
  })).status, 400)

  // Browser setting exposes the tool and takeover route; disabling rejects /browser.
  assert.equal((await api(host, '/browser', { dotId, action: 'frame' })).status, 400)
  const enabled = await api(host, '/dot/save', { id: dotId, name: '日常助理', browser: true })
  assert.equal(enabled.status, 200)
  assert.equal(enabled.data.dot.browser, true)
  assert.deepEqual((await api(host, '/browser', { dotId, action: 'frame' })).data, { closed: true })
  assert.equal((await api(host, '/dot/save', { id: dotId, name: '日常助理', browser: false })).status, 200)
  assert.equal((await api(host, '/browser', { dotId, action: 'frame' })).status, 400)
})

test('Dot can adjust its own chat font size; settings validate it and /recent projects it', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshbot-routes-font-'))
  let model
  let host
  t.after(async () => {
    if (host) await host.close().catch(() => {})
    if (model) await model.close().catch(() => {})
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  })
  let calls = 0
  model = await startModel(lastUser => {
    if (lastUser.includes('字小一点') && calls++ === 0) {
      return {
        role: 'assistant', content: null,
        tool_calls: [{
          id: 'call_font', type: 'function',
          function: { name: 'dshbot_chat_font', arguments: JSON.stringify({ action: 'smaller' }) },
        }],
      }
    }
    return '好了。'
  })
  host = await startStandalone(bootOptions(dataDir, model))
  const initial = await api(host, '/state')
  const dotId = initial.data.dots[0].id
  assert.equal(initial.data.dots[0].fontSize, null)

  for (const fontSize of [9, 23, 13.5, '13', true]) {
    const invalid = await api(host, '/dot/save', { id: dotId, name: '字号助手', fontSize })
    assert.equal(invalid.status, 400, JSON.stringify({ fontSize, data: invalid.data }))
  }
  const saved = await api(host, '/dot/save', { id: dotId, name: '字号助手', fontSize: 16 })
  assert.equal(saved.status, 200)
  assert.equal(saved.data.dot.fontSize, 16)
  const reset = await api(host, '/dot/save', { id: dotId, name: '字号助手', fontSize: null })
  assert.equal(reset.data.dot.fontSize, null)

  assert.equal((await api(host, '/message', { dotId, text: '字小一点' })).status, 200)
  const task = await waitTaskCompleted(host, dotId, '字小一点')
  await waitUntil(async () => !(await api(host, '/state')).data.dots[0].running, 'Dot 进入空闲')
  assert.equal(task.status, 'completed')
  assert.ok(task.toolSteps.some(step => step.name === 'dshbot_chat_font' && step.status === 'done'))
  assert.match(task.reply, /好了/)
  assert.equal((await api(host, '/state')).data.dots[0].fontSize, 13)

  const sessionId = (await api(host, '/state')).data.dots[0].sessionId
  const recent = await api(host, `/recent?dotId=${dotId}&sessionId=${sessionId}`)
  assert.equal(recent.data.fontSize, 13)
  const disk = JSON.parse(await readFile(join(dataDir, 'state.json'), 'utf8'))
  assert.equal(disk.dots[0].fontSize, 13)
})
