/**
 * 真实账号通道集成测试（只读）。
 *
 * 用法：<node> test/web-token-live.mjs <userToken> [sessionId]
 *
 * 只打印结构与统计，不回显 token，不写入任何会话。
 */

import assert from 'node:assert/strict'

import { listAccountConversations, readAccountConversation } from '../lib/sources/web-token.js'
import { buildStaticSessionEvents, pairTurns } from '../lib/events.js'
import { conversationBytes, applySelection } from '../lib/ir.js'

const token = process.argv[2] ?? process.env.DSH_WEB_TOKEN
if (!token) {
  console.error('usage: web-token-live.mjs <userToken> [sessionId]')
  process.exit(2)
}

const list = await listAccountConversations(token)
console.log('conversations visible:', list.length)
console.log('newest:', list[0]?.title, '|', list[0] ? new Date(list[0].updatedAt).toISOString() : '')
assert.ok(list.length > 0, 'account list should not be empty')
assert.ok(list.every((item) => item.id && item.title), 'every row needs id and title')

const targetId = process.argv[3] ?? list[0].id
const ir = await readAccountConversation(token, targetId)

console.log('---')
console.log('conversationId:', ir.conversationId)
console.log('title:', ir.title)
console.log('messages:', ir.messages.length, 'bytes:', conversationBytes(ir))
const roleCounts = ir.messages.reduce((acc, m) => ({ ...acc, [m.role]: (acc[m.role] ?? 0) + 1 }), {})
console.log('role counts:', JSON.stringify(roleCounts))
console.log('createdAt:', ir.createdAt ? new Date(ir.createdAt).toISOString() : 'unknown')
console.log('first prompt:', JSON.stringify(ir.messages.find((m) => m.role === 'user')?.text.slice(0, 80)))
console.log('first answer:', JSON.stringify(ir.messages.find((m) => m.role === 'assistant')?.text.slice(0, 80)))

// The web tree carries every edited/regenerated variant; the visible branch must
// be smaller than the raw node count and produce well-formed turns.
const turns = pairTurns(ir)
console.log('complete turns:', turns.length)
console.log('user messages:', ir.messages.filter((m) => m.role === 'user').length)
assert.ok(turns.length >= 1, 'needs at least one complete turn')
assert.ok(turns.every((turn) => turn.question.text && turn.answer.text), 'every turn needs both sides')

const tailed = applySelection(ir, { tailTurns: 5 })
console.log('tailTurns=5 ->', tailed ? `${tailed.messages.length} messages` : 'empty')
if (tailed) assert.ok(pairTurns(tailed).length <= 5)

const { events, droppedTail } = buildStaticSessionEvents(ir, { sessionId: 'imp-live-account', maxTurns: 50 })
console.log('events (maxTurns=50):', events.length, 'droppedTail:', droppedTail)
assert.equal(events.at(-1).type, 'session/end-seed')

console.log('\naccount live integration passed')
