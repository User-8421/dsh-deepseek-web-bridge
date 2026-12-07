/**
 * Reverse-direction assertions: session events -> portable Markdown.
 */

import assert from 'node:assert/strict'

import { transcriptRows, renderMarkdown, sessionEventsToMarkdown } from '../lib/markdown.js'
import { buildStaticSessionEvents } from '../lib/events.js'
import { makeConversation } from '../lib/ir.js'

let passed = 0
const check = (label, fn) => { fn(); passed += 1; console.log(`ok ${passed} - ${label}`) }

const ir = makeConversation({
  sourceKind: 'paste',
  conversationId: 'md-1',
  title: '导出测试',
  messages: [
    { role: 'user', text: '第一个问题' },
    { role: 'assistant', text: '第一个回答\n含两行' },
    { role: 'user', text: '第二个问题' },
    { role: 'assistant', text: '第二个回答' },
  ],
})
const { events } = buildStaticSessionEvents(ir, { sessionId: 'imp-md' })

check('append-origin user and assistant rows are extracted in order', () => {
  const rows = transcriptRows(events)
  assert.equal(rows.length, 4)
  assert.deepEqual(rows.map((r) => r.role), ['user', 'assistant', 'user', 'assistant'])
  assert.equal(rows[1].text, '第一个回答\n含两行')
})

check('injected context and log-only events are skipped', () => {
  const noisy = [
    ...events,
    { type: 'user/message', seq: 99, time: 1, surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '注入的上下文' }], source: { kind: 'notice' } } },
    { type: 'turn/start', seq: 100, time: 2, data: { turn: 9 } },
  ]
  const rows = transcriptRows(noisy)
  assert.equal(rows.length, 4)
  assert.equal(rows.some((r) => r.text.includes('注入的上下文')), false)
})

check('continue mode wraps the transcript with paste instructions', () => {
  const { markdown } = sessionEventsToMarkdown(events, { mode: 'continue', title: '导出测试' })
  assert.match(markdown, /对话记录开始/u)
  assert.match(markdown, /我的下一个问题是/u)
  assert.match(markdown, /# 导出测试/u)
  assert.match(markdown, /\*\*用户\*\*/u)
})

check('transcript mode omits the wrapper', () => {
  const { markdown } = sessionEventsToMarkdown(events, { mode: 'transcript' })
  assert.equal(markdown.includes('对话记录开始'), false)
  assert.match(markdown, /\*\*助手\*\*/u)
})

check('digest mode keeps head and tail and reports the omission', () => {
  const long = makeConversation({
    sourceKind: 'paste',
    conversationId: 'md-2',
    title: 'long',
    messages: Array.from({ length: 20 }, (_, i) => [
      { role: 'user', text: `q${i + 1}` },
      { role: 'assistant', text: `a${i + 1}` },
    ]).flat(),
  })
  const { events: longEvents } = buildStaticSessionEvents(long, { sessionId: 'imp-long' })
  const { markdown } = sessionEventsToMarkdown(longEvents, { mode: 'digest', digestHead: 1, digestTail: 2 })
  assert.match(markdown, /省略了中间 \d+ 条消息/u)
})

check('an empty transcript fails loudly', () => {
  assert.throws(() => renderMarkdown([], {}), /EMPTY_CONVERSATION/u)
})

console.log(`\n${passed} checks passed`)
