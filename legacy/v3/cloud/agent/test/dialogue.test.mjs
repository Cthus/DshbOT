import assert from 'node:assert/strict'
import test from 'node:test'
import { dialogueContext, intentOf, planTurn, turnContext } from '../dialogue.js'
import { normalizeMemory } from '../memory.js'

test('route Chinese conversation by the current request, including changes of intent', () => {
  const cases = {
    listen: ['好烦', '今天开了一天会，累死了', '我只想吐槽，别给我建议', '难受，听我说就好'],
    answer: ['邮件发了吗？', '你帮我改完了吗', '好烦，我该怎么办？', '软件崩溃怎么办', '深圳到广州多远？'],
    task: ['好烦，帮我想个办法', '请整理今天的日程', '替我翻译这段话'],
    follow: ['那明天呢？', '不是，我说的是周五', '具体点', '继续第二轮'],
    chat: ['晚安', '嗯嗯', '谢谢啦', '在吗'],
    open: ['先不要帮我发邮件', '别帮我安排', '蓝色那本'],
  }
  for (const [expected, inputs] of Object.entries(cases)) {
    for (const text of inputs) assert.equal(intentOf(text), expected, text)
  }
})

test('built-in persona ignores legacy customizations and adapts to this turn', () => {
  const dot = { name: '阿星', brief: '用粤语', memory: normalizeMemory(), style: { voice: 'warm', length: 'detailed' } }
  assert.match(dialogueContext(dot), /部署在服务端.*聊天界面.*助手/)
  assert.match(dialogueContext(dot), /工作目录、文件和命令行都在服务端，不在用户的电脑上/)
  assert.match(dialogueContext(dot), /present 文件卡片.*在这个聊天界面里都不适用/)
  assert.match(dialogueContext(dot), /不是用户电脑上的编码代理/)
  assert.match(dialogueContext(dot), /直接写在回复正文里/)
  assert.match(dialogueContext(dot), /不要用「已生成 xxx\.md」、文件名或本地路径当成交付/)
  assert.doesNotMatch(dialogueContext(dot), /用粤语|耐心的朋友/)
  assert.match(dialogueContext(dot), /dshbot_chat_font/)
  assert.match(turnContext(dot, planTurn(dot.memory, '一句话讲明白')), /只保留核心内容/)
  assert.match(turnContext(dot, planTurn(dot.memory, '详细解释一下')), /按要求展开/)
})

test('explicit memory commands change memory, removals need a unique match, recall reads it back', () => {
  const initial = normalizeMemory()
  const preference = planTurn(initial, '记住，我不吃辣。').memory
  const background = planTurn(preference, '记住背景：在深圳上班').memory
  const memory = planTurn(background, '记个待办 取快递').memory
  assert.deepEqual(memory.entries.map(entry => [entry.kind, entry.text]), [
    ['preference', '我不吃辣'], ['fact', '在深圳上班'], ['todo', '取快递'],
  ])
  assert.equal(initial.entries.length, 0)
  assert.match(turnContext({ memory }, planTurn(memory, '查看我的待办')), /取快递/)
  assert.equal(planTurn(memory, '记住我不吃辣').memory, undefined)
  assert.equal(planTurn(memory, '忘掉辣').memory, undefined)
  assert.deepEqual(planTurn(memory, '完成待办 取快递').memory.entries.map(entry => entry.text),
    ['我不吃辣', '在深圳上班'])
  assert.equal(planTurn(preference, '忘掉我不吃辣').memory.entries.length, 0)
  assert.match(turnContext({ memory }, planTurn(memory, '待办：买牛奶')), /未安排提醒/)
})

test('do not learn from casual remarks, questions, email, proactive turns or scheduled tasks', () => {
  const memory = normalizeMemory({ background: ['住在广州'] })
  for (const text of ['今天不想吃辣', '记住了吗？', '待办有哪些', '记住我的密码123456', '记住一件事\n另一件事']) {
    assert.equal(planTurn(memory, text).memory, undefined, text)
  }
  for (const source of ['email', 'routine', 'greet', 'idle', 'peer']) {
    const plan = planTurn(memory, '记住我喜欢辣', source)
    assert.equal(plan.mode, source)
    assert.equal(plan.memory, undefined)
    assert.doesNotMatch(turnContext({ memory }, plan), /住在广州/)
  }
})

test('memory limits protect existing entries and normalize stored data', () => {
  const full = normalizeMemory({ todo: Array.from({ length: 200 }, (_, i) => `待办${i}`) })
  assert.match(planTurn(full, '待办：又来一条').result, /没有保存/)
  assert.deepEqual(
    normalizeMemory({ background: [' 北京 ', '北京', 42, 'a'.repeat(201)] }).entries.map(entry => entry.text),
    ['北京'])
})
