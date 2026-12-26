import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MEMORY_LIMIT, deleteMemory, memoryCommand, memoryContext, memorySummary, normalizeMemory,
  publicMemory, recallContext, saveMemory, selectMemory,
} from '../memory.js'

const texts = memory => memory.entries.map(entry => [entry.kind, entry.text])

test('migrates the old notes shape into entries and drops duplicates', () => {
  const memory = normalizeMemory({
    preference: ['我不吃辣', ' 我不吃辣 ', ''],
    background: ['在深圳上班'],
    todo: ['取快递', 42],
  })
  assert.deepEqual(texts(memory), [['preference', '我不吃辣'], ['fact', '在深圳上班'], ['todo', '取快递']])
  assert.equal(memory.version, 2)
  assert.equal(normalizeMemory().entries.length, 0)
  assert.equal(normalizeMemory(null).entries.length, 0)
})

test('normalization protects the store from bad rows and keeps the newest entries', () => {
  assert.deepEqual(normalizeMemory({
    background: [' 北京 ', '北京', '第一行\n第二行', 'a'.repeat(201)],
  }).entries.map(entry => entry.text), ['北京'])
  const full = normalizeMemory({ preference: Array.from({ length: MEMORY_LIMIT + 20 }, (_, i) => `偏好${i}`) })
  assert.equal(full.entries.length, MEMORY_LIMIT)
  assert.equal(full.entries.at(-1).text, `偏好${MEMORY_LIMIT + 19}`)
})

test('explicit remember commands classify, tag and refuse secrets or duplicates', () => {
  let memory = normalizeMemory()
  const first = memoryCommand('记住，我不吃辣。', memory)
  assert.equal(first.result, '已记入偏好。')
  memory = first.memory
  memory = memoryCommand('记住背景：在深圳上班', memory).memory
  memory = memoryCommand('记个待办 取快递', memory).memory
  memory = memoryCommand('记住 #饮食 #口味 我不吃辣', memory).memory ?? memory
  assert.deepEqual(texts(memory), [['preference', '我不吃辣'], ['fact', '在深圳上班'], ['todo', '取快递']])

  assert.match(memoryCommand('记住我不吃辣', memory).result, /已经存在/)
  assert.equal(memoryCommand('记住我不吃辣', memory).memory, undefined)
  assert.match(memoryCommand('记住我的密码123456', memory).result, /没有保存[\s\S]*密码/)
  assert.match(memoryCommand(`记住${'长'.repeat(201)}`, memory).result, /没有保存/)
  assert.equal(memoryCommand('记住一件事\n另一件事', memory), null)
  assert.equal(memoryCommand('记住了吗？', memory), null)
  assert.equal(memoryCommand('备忘录里有什么', memory), null)
  assert.equal(memoryCommand('今天不想吃辣', memory), null)
})

test('remember accepts the label-first form and stores tags', () => {
  const memory = normalizeMemory()
  const added = memoryCommand('记住偏好：#饮食 不吃辣', memory)
  assert.equal(added.result, '已记入偏好。')
  assert.equal(added.memory.entries[0].text, '不吃辣')
  assert.deepEqual(added.memory.entries[0].tags, ['饮食'])
  assert.equal(memoryCommand('记住事实：在深圳上班', memory).memory.entries[0].kind, 'fact')
})

test('recall lists everything, search filters, and both stay owner-visible', () => {
  const memory = normalizeMemory({ preference: ['我不吃辣'], background: ['在深圳上班', '养了一只猫'] })
  assert.match(recallContext(memory), /偏好：[\s\S]*我不吃辣[\s\S]*背景：[\s\S]*在深圳上班/)
  assert.match(recallContext(memory, '深圳'), /在深圳上班/)
  assert.doesNotMatch(recallContext(memory, '深圳'), /养了一只猫/)
  assert.match(recallContext(memory, '北京'), /没有和「北京」相关/)
  const recall = memoryCommand('查看我的记忆', memory)
  assert.equal(recall.recall, true)
  assert.equal(memoryCommand('记得我什么', memory).recall, true)
  assert.equal(memoryCommand('查记忆 深圳', memory).query, '深圳')
  assert.equal(memoryCommand('待办有哪些', memory).recall, true)
})

test('removal needs a unique match and never guesses at one character', () => {
  const memory = normalizeMemory({ preference: ['我不吃辣'], background: ['我不吃辣也爱甜'], todo: ['取快递'] })
  assert.match(memoryCommand('忘掉不吃辣', memory).result, /匹配到 2 条/)
  assert.match(memoryCommand('忘掉辣', memory).result, /没有找到/)
  assert.match(memoryCommand('忘掉我不吃辣', memory).result, /已从长期记忆移除/)
  assert.deepEqual(texts(memoryCommand('忘掉我不吃辣', memory).memory), [['fact', '我不吃辣也爱甜'], ['todo', '取快递']])
  assert.match(memoryCommand('完成待办 取快递', memory).result, /已完成并从待办移除/)
  assert.deepEqual(texts(memoryCommand('完成待办 取快递', memory).memory), [['preference', '我不吃辣'], ['fact', '我不吃辣也爱甜']])
  assert.match(memoryCommand('完成待办 写周报', memory).result, /没有找到/)
})

test('in-place correction only applies when the old text is unique', () => {
  const memory = normalizeMemory({ background: ['在深圳上班', '住在广州', '深圳天气'] })
  const corrected = memoryCommand('把在深圳上班改成在上海上班', memory)
  assert.match(corrected.result, /已更正/)
  assert.ok(corrected.memory.entries.some(entry => entry.text === '在上海上班'))
  assert.ok(!corrected.memory.entries.some(entry => entry.text === '在深圳上班'))
  assert.equal(memoryCommand('把邮件改成通知', memory), null)
  assert.match(memoryCommand('把深圳改成北京', memory).result, /匹配到 2 条/)
})

test('retrieval always keeps preferences, todos and pins, and matches facts by keyword', () => {
  const memory = normalizeMemory({
    preference: ['我不吃辣'], background: ['在深圳上班', '养了一只猫'], todo: ['取快递'],
  })
  const picked = selectMemory(memory, '今天吃什么')
  assert.ok(picked.some(entry => entry.text === '我不吃辣'))
  assert.ok(picked.some(entry => entry.text === '取快递'))
  assert.deepEqual(selectMemory(memory, '深圳').map(entry => entry.text), ['我不吃辣', '取快递', '在深圳上班'])
  assert.doesNotMatch(memoryContext(memory, '深圳'), /养了一只猫/)

  const pinned = saveMemory(memory, { kind: 'fact', text: '对花生过敏', pinned: true }).memory
  assert.match(memoryContext(pinned, '今天吃什么'), /对花生过敏/)
})

test('empty or unrelated questions still carry a little context but stay bounded', () => {
  assert.match(memoryContext(normalizeMemory()), /暂无记录/)
  const memory = normalizeMemory({ background: Array.from({ length: 60 }, (_, i) => `事实${i}${'长'.repeat(180)}`) })
  const context = memoryContext(memory, '事实')
  assert.ok(context.length < 6000, 'context stays bounded')
  assert.ok(context.split('\n').length <= 25)
  assert.match(context, /事实0/)
})

test('the settings panel can add, pin, edit and delete entries', () => {
  let memory = normalizeMemory()
  const added = saveMemory(memory, { kind: 'todo', text: '取快递' })
  memory = added.memory
  assert.deepEqual(texts(memory), [['todo', '取快递']])
  assert.match(saveMemory(memory, { kind: 'todo', text: '取快递' }).error, /已经存在/)
  assert.match(saveMemory(memory, { kind: 'fact', text: '密码 abc' }).error, /密码/)
  assert.match(saveMemory(memory, { kind: 'fact', text: '' }).error, /不能为空/)
  assert.match(deleteMemory(memory, 'missing').error, /没有这条记忆/)

  const id = memory.entries[0].id
  memory = saveMemory(memory, { id, pinned: true }).memory
  assert.equal(memory.entries[0].pinned, true)
  memory = saveMemory(memory, { id, text: '取两个快递' }).memory
  assert.equal(memory.entries[0].text, '取两个快递')
  const view = publicMemory(memory)
  assert.equal(view.total, 1)
  assert.equal(view.entries[0].label, '待办')
  assert.equal(view.events[0].action, 'update')
  assert.equal(deleteMemory(memory, id).memory.entries.length, 0)
})

test('summary counts every kind', () => {
  const memory = normalizeMemory({ preference: ['a'], background: ['b', 'c'], todo: ['d'] })
  assert.deepEqual(memorySummary(memory).byKind, { preference: 1, fact: 2, todo: 1, note: 0 })
  assert.equal(memorySummary(normalizeMemory()).updatedAt, null)
})
