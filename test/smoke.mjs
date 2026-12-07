/**
 * Pure-logic smoke assertions. No network, no Harness, no writes.
 * Run with: ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" test/smoke.mjs
 */

import assert from 'node:assert/strict'

import { buildStaticSessionEvents, pairTurns, assertStaticEventInvariants } from '../lib/events.js'
import { conversationFromText, parsePastedText } from '../lib/sources/paste.js'
import { parseShareId } from '../lib/sources/share.js'
import { applySelection, makeConversation, cutToBytes } from '../lib/ir.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${label}`)
}

check('speaker lines split into roles', () => {
  const { messages } = parsePastedText('User: 你好\nAssistant: 你好，有什么可以帮你？\n用户：第二个问题\n助手：第二个回答')
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant'])
  assert.equal(messages[1].text, '你好，有什么可以帮你？')
})

check('first markdown heading becomes the title', () => {
  const { title } = parsePastedText('# 调试记录\nUser: q\nAssistant: a')
  assert.equal(title, '调试记录')
})

check('unanswered question gets an explicit placeholder answer', () => {
  const ir = conversationFromText('User: 只有一个问题')
  assert.equal(ir.messages.length, 2)
  assert.equal(ir.messages[1].role, 'assistant')
  assert.match(ir.messages[1].text, /没有记录回答/u)
})

check('pairs only complete turns', () => {
  const ir = makeConversation({
    sourceKind: 'paste',
    conversationId: 'c1',
    title: 't',
    messages: [
      { role: 'user', text: 'q1' },
      { role: 'assistant', text: 'a1' },
      { role: 'user', text: 'q2' },
    ],
  })
  const turns = pairTurns(ir)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].question.text, 'q1')
})

check('event list satisfies the reader invariants', () => {
  const ir = makeConversation({
    sourceKind: 'paste',
    conversationId: 'c2',
    title: '两轮',
    messages: [
      { role: 'user', text: 'q1', createdAt: 1700000000000 },
      { role: 'assistant', text: 'a1', createdAt: 1700000001000 },
      { role: 'user', text: 'q2', createdAt: 1700000002000 },
      { role: 'assistant', text: 'a2', createdAt: 1700000003000 },
    ],
  })
  const { events, turns } = buildStaticSessionEvents(ir, { now: 1700000000000, sessionId: 'imp-test' })
  assert.equal(turns, 2)
  assert.equal(assertStaticEventInvariants(events), true)
  // 每轮 6 个事件，外加受保护的 system 头与 end-seed。
  assert.equal(events.length, 2 * 6 + 2)
  assert.equal(events.at(-1).type, 'session/end-seed')
  assert.deepEqual(events.map((e) => e.type).slice(0, 7), [
    'turn/start', 'step/start', 'system/message', 'user/message', 'assistant/message', 'step/end', 'turn/end',
  ])
  // v4 要求第一个 surface 节点是 system，否则后续续聊追加 system 会让 reader 判整个日志损坏。
  const firstSurface = events.find((e) => ['system/message', 'user/message', 'assistant/message'].includes(e.type))
  assert.equal(firstSurface.type, 'system/message')
  assert.deepEqual(firstSurface.data.message.content, [])
  assert.equal(firstSurface.data.message.source.kind, 'system-prompt')
  const user = events.find((e) => e.type === 'user/message')
  assert.equal(user.surfaceOp, 'append')
  assert.equal(user.data.source.kind, 'user')
  const assistant = events.find((e) => e.type === 'assistant/message')
  assert.deepEqual(assistant.data.stream, [])
  assert.equal(assistant.data.message.source.kind, 'model')
})

check('maxTurns truncates and reports the dropped tail', () => {
  const ir = makeConversation({
    sourceKind: 'paste',
    conversationId: 'c3',
    title: 't',
    messages: [
      { role: 'user', text: 'q1' }, { role: 'assistant', text: 'a1' },
      { role: 'user', text: 'q2' }, { role: 'assistant', text: 'a2' },
    ],
  })
  const { turns, droppedTail } = buildStaticSessionEvents(ir, { maxTurns: 1 })
  assert.equal(turns, 1)
  assert.equal(droppedTail, true)
})

check('consecutive assistant segments merge into one turn', () => {
  const ir = makeConversation({
    sourceKind: 'paste',
    conversationId: 'c-merge',
    title: 't',
    messages: [
      { role: 'user', text: 'q1' },
      { role: 'assistant', text: 'a1 前半' },
      { role: 'assistant', text: 'a1 后半' },
      { role: 'user', text: 'q2' },
      { role: 'assistant', text: 'a2' },
    ],
  })
  const turns = pairTurns(ir)
  assert.equal(turns.length, 2)
  assert.match(turns[0].answer.text, /a1 前半[\s\S]*a1 后半/u)
})

check('tailTurns keeps the most recent turns', () => {
  const ir = makeConversation({
    sourceKind: 'paste',
    conversationId: 'c-tail',
    title: 't',
    messages: Array.from({ length: 6 }, (_, i) => [
      { role: 'user', text: `q${i + 1}` },
      { role: 'assistant', text: `a${i + 1}` },
    ]).flat(),
  })
  const tailed = applySelection(ir, { tailTurns: 2 })
  assert.equal(tailed.messages.length, 4)
  assert.equal(tailed.messages[0].text, 'q5')
})

check('keyword selection excludes non-matching conversations', () => {
  const ir = makeConversation({
    sourceKind: 'paste',
    conversationId: 'c4',
    title: 't',
    messages: [{ role: 'user', text: '数据库索引' }, { role: 'assistant', text: 'ok' }],
  })
  assert.equal(applySelection(ir, { keyword: '不存在的词' }), null)
  assert.ok(applySelection(ir, { keyword: '索引' }))
})

check('share ids parse from URLs and bare ids', () => {
  assert.equal(parseShareId('https://chat.deepseek.com/share/abcDEF123'), 'abcDEF123')
  assert.equal(parseShareId('abcDEF123'), 'abcDEF123')
  assert.throws(() => parseShareId('https://example.com/share/x'), /FORMAT_UNSUPPORTED/u)
})

check('byte cutting never splits a code point', () => {
  const text = '中文abc'
  const cut = cutToBytes(text, 7)
  assert.equal(Buffer.byteLength(cut, 'utf8') <= 7, true)
  assert.equal(text.startsWith(cut), true)
})

console.log(`\n${passed} checks passed`)
