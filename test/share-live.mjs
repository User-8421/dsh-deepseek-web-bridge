/**
 * 真实网络集成测试：用公开分享链接跑一遍 share 适配器 + 事件构造。
 * 不写入任何会话、不落盘。
 *
 * 用法：<node> test/share-live.mjs [shareId|url]
 */

import assert from 'node:assert/strict'

import { readSharedConversation } from '../lib/sources/share.js'
import { buildStaticSessionEvents, pairTurns } from '../lib/events.js'
import { conversationBytes } from '../lib/ir.js'

const target = process.argv[2] ?? '3qm57yq2c79zf5fatq'
const ir = await readSharedConversation(target)

console.log('sourceKind:', ir.sourceKind)
console.log('conversationId:', ir.conversationId)
console.log('title:', ir.title)
console.log('messages:', ir.messages.length, 'bytes:', conversationBytes(ir))
console.log('roles:', ir.messages.map((m) => m.role).join(','))
console.log('first user text:', JSON.stringify(ir.messages[0]?.text.slice(0, 80)))
console.log('first assistant text:', JSON.stringify(ir.messages.find((m) => m.role === 'assistant')?.text.slice(0, 80)))
console.log('createdAt:', ir.createdAt, ir.createdAt ? new Date(ir.createdAt).toISOString() : '')

assert.ok(ir.messages.length >= 2, 'a share should yield at least one pair')
assert.notEqual(ir.title, 'Shared Conversation', 'generic share title must be replaced')
assert.ok(ir.messages.some((m) => m.role === 'user'), 'needs a user message')
assert.ok(ir.messages.some((m) => m.role === 'assistant'), 'needs an assistant message')

const turns = pairTurns(ir)
console.log('complete turns:', turns.length)
assert.ok(turns.length >= 1, 'needs at least one complete turn')

const { events, droppedTail } = buildStaticSessionEvents(ir, { sessionId: 'imp-live' })
console.log('events:', events.length, 'droppedTail:', droppedTail)
assert.equal(events.at(-1).type, 'session/end-seed')

console.log('\nshare live integration passed')
