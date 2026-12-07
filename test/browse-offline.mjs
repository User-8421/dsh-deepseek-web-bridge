/**
 * 离线验证「先列表、再选择性加载」流程：mock 掉 fetch，不需要真实 token。
 *
 * 覆盖：列表不含正文、分页不重叠、标题关键词过滤、消息树主链提取、
 * 连续 assistant 合并、tailTurns 限量。
 */

import assert from 'node:assert/strict'

import { listForPicker, loadSelectedConversation, formatPickerPage } from '../lib/browse.js'

/** 造一棵含编辑分支的消息树：主链只有 4 条，废弃分支有 3 条。 */
function messageTree() {
  return [
    { message_id: 1, parent_id: null, role: 'USER', inserted_at: 1700000000.1, fragments: [{ type: 'REQUEST', content: '第一问' }] },
    { message_id: 2, parent_id: 1, role: 'ASSISTANT', inserted_at: 1700000010.1, fragments: [{ type: 'RESPONSE', content: '第一答（废弃版本）' }] },
    { message_id: 3, parent_id: 1, role: 'ASSISTANT', inserted_at: 1700000011.1, fragments: [{ type: 'RESPONSE', content: '第一答（当前版本）' }] },
    { message_id: 4, parent_id: 3, role: 'USER', inserted_at: 1700000020.1, fragments: [{ type: 'REQUEST', content: '第二问' }] },
    { message_id: 5, parent_id: 4, role: 'ASSISTANT', inserted_at: 1700000021.1, fragments: [{ type: 'RESPONSE', content: '第二答 前半' }] },
    { message_id: 6, parent_id: 5, role: 'ASSISTANT', inserted_at: 1700000022.1, fragments: [{ type: 'RESPONSE', content: '第二答 后半' }] },
    { message_id: 7, parent_id: 6, role: 'USER', inserted_at: 1700000030.1, fragments: [{ type: 'REQUEST', content: '第三问' }] },
    { message_id: 8, parent_id: 7, role: 'ASSISTANT', inserted_at: 1700000031.1, fragments: [{ type: 'RESPONSE', content: '第三答' }] },
  ]
}

const SESSIONS = Array.from({ length: 12 }, (_, i) => ({
  id: `conv-${i + 1}`,
  title: i % 2 === 0 ? `索引问题 ${i + 1}` : `闲聊 ${i + 1}`,
  pinned: false,
  updated_at: 1790000000 - i * 60,
}))

const calls = []
globalThis.fetch = async (url) => {
  const target = String(url)
  calls.push(target)
  if (target.includes('chat_session/fetch_page')) {
    return new Response(JSON.stringify({
      code: 0,
      data: { biz_code: 0, biz_msg: '', biz_data: { chat_sessions: SESSIONS, has_more: false } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.includes('chat/history_messages')) {
    return new Response(JSON.stringify({
      code: 0,
      data: {
        biz_code: 0,
        biz_msg: '',
        biz_data: {
          chat_session: { id: 'conv-1', title: '索引问题 1', current_message_id: 8, inserted_at: 1700000000 },
          chat_messages: messageTree(),
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return new Response('{}', { status: 404 })
}

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`ok ${passed} - ${label}`) }

await check('列表只拿标题，不请求任何正文', async () => {
  const page = await listForPicker('fake-token', { limit: 5 })
  assert.equal(page.rows.length, 5)
  assert.equal(page.total, 12)
  assert.equal(calls.some((url) => url.includes('history_messages')), false, 'listing must not touch message bodies')
  assert.equal('messages' in page.rows[0], false)
  console.log('  ' + formatPickerPage(page).split('\n')[0])
})

await check('分页不重叠且序号连续', async () => {
  const p1 = await listForPicker('fake-token', { offset: 0, limit: 5 })
  const p2 = await listForPicker('fake-token', { offset: 5, limit: 5 })
  assert.equal(p2.rows[0].index, 6)
  assert.equal(p1.rows.some((row) => p2.rows.some((other) => other.id === row.id)), false)
})

await check('关键词只过滤标题', async () => {
  const page = await listForPicker('fake-token', { keyword: '索引', limit: 20 })
  assert.equal(page.matched, 6)
  assert.ok(page.rows.every((row) => row.title.includes('索引')))
})

await check('选中后只取主链，废弃分支不进来', async () => {
  const loaded = await loadSelectedConversation('fake-token', 'conv-1', { tailTurns: 10 })
  const texts = loaded.ir.messages.map((message) => message.text)
  assert.equal(loaded.totalTurns, 3)
  assert.equal(texts.some((text) => text.includes('废弃版本')), false)
  assert.ok(texts.includes('第一答（当前版本）'))
  assert.ok(texts.some((text) => text.includes('第二答 前半')))
})

await check('连续 assistant 合并成同一轮', async () => {
  const { pairTurns } = await import('../lib/events.js')
  const loaded = await loadSelectedConversation('fake-token', 'conv-1', { tailTurns: 10 })
  const turns = pairTurns(loaded.ir)
  assert.equal(turns.length, 3)
  assert.match(turns[1].answer.text, /前半[\s\S]*后半/u)
})

await check('tailTurns 只保留最近的部分', async () => {
  const loaded = await loadSelectedConversation('fake-token', 'conv-1', { tailTurns: 1 })
  assert.equal(loaded.totalTurns, 3)
  assert.equal(loaded.keptTurns, 1)
  assert.equal(loaded.ir.messages[0].text, '第三问')
})

await check('默认导入全部轮次而不是只取尾部', async () => {
  const loaded = await loadSelectedConversation('fake-token', 'conv-1')
  assert.equal(loaded.keptTurns, loaded.totalTurns)
  assert.equal(loaded.ir.messages[0].text, '第一问')
})

console.log(`\n${passed} checks passed`)
