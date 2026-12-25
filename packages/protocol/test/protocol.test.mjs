import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeExcerpt,
  validateMessageInput,
  validateScheduleInput,
  validateMemoryInput,
  validateDotPatch,
  ProtocolError,
} from '../src/index.ts'

test('normalizeExcerpt flattens code blocks, markdown links, and whitespace', () => {
  const input = '你好\n\n```js\nconsole.log(1)\n```\n\n查看 [文档](https://example.com) **重点**'
  assert.equal(normalizeExcerpt(input, 80), '你好 [代码] 查看 文档 重点')
  assert.equal(normalizeExcerpt('a'.repeat(50), 10), 'aaaaaaaaa…')
})

test('validateMessageInput strips "all" topicId and enforces non-empty content or attachments', () => {
  const parsed = validateMessageInput({ text: '  hello  ', topicId: 'all', replyToId: 'msg-1' })
  assert.deepEqual(parsed, { content: 'hello', attachments: [], topicId: null, replyToId: 'msg-1' })
  assert.throws(() => validateMessageInput({ text: '   ' }), ProtocolError)
})

test('validateScheduleInput checks HH:MM and normalizes weekdays', () => {
  const s = validateScheduleInput({ name: '早报', prompt: '总结今天', time: '09:30', weekdays: [3, 1, 3, 9] })
  assert.equal(s.timeHhmm, '09:30')
  assert.deepEqual(s.weekdays, [1, 3])
  assert.throws(() => validateScheduleInput({ prompt: 'hi', time: '25:00' }), ProtocolError)
})

test('validateMemoryInput and validateDotPatch validate bounds', () => {
  const m = validateMemoryInput({ kind: 'preference', tag: '饮食', content: '不吃辣', pinned: true })
  assert.equal(m.kind, 'preference')
  assert.equal(m.pinned, true)
  assert.throws(() => validateDotPatch({ fontSize: 99 }), ProtocolError)
  assert.deepEqual(validateDotPatch({ name: '小点', fontSize: 15 }), { name: '小点', fontSize: 15 })
})
