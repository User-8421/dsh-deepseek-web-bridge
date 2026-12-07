/**
 * 分享通道离线验证：mock fetch，不需要真实链接，也不写任何会话。
 *
 * 覆盖：限量加载、标题回落、完整性检测、错误码。
 */

import assert from 'node:assert/strict'

import { loadConversation } from '../lib/browse.js'
import { detectIncomplete, parseShareId } from '../lib/sources/share.js'

/** 造一段 30 轮的线性分享快照。 */
function sharePayload(turns = 30, { truncateLast = false } = {}) {
  const messages = []
  let id = 1
  for (let i = 1; i <= turns; i += 1) {
    messages.push({
      message_id: id++, parent_id: id - 2 <= 0 ? null : id - 2,
      role: 'USER', status: 'FINISHED', inserted_at: 1700000000 + i * 10,
      fragments: [{ type: 'REQUEST', content: `第 ${i} 问` }],
    })
    messages.push({
      message_id: id++, parent_id: id - 2,
      role: 'ASSISTANT', status: 'FINISHED', inserted_at: 1700000000 + i * 10 + 5,
      fragments: [{ type: 'RESPONSE', content: `第 ${i} 答` }],
    })
  }
  if (truncateLast) {
    messages.push({
      message_id: id++, parent_id: id - 2,
      role: 'USER', status: 'FINISHED', inserted_at: 1700000000 + turns * 10 + 20,
      fragments: [{ type: 'REQUEST', content: '还没被回答的问题' }],
    })
  }
  return {
    code: 0,
    data: { biz_code: 0, biz_msg: '', biz_data: { title: 'Shared Conversation', messages, model_type: 'default' } },
  }
}

let currentPayload = sharePayload()
globalThis.fetch = async () => new Response(JSON.stringify(currentPayload), {
  status: 200,
  headers: { 'content-type': 'application/json' },
})

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`ok ${passed} - ${label}`) }

await check('完整分享被判为完整', async () => {
  assert.deepEqual(detectIncomplete(currentPayload.data.biz_data), [])
})

await check('默认导入全部轮次', async () => {
  const loaded = await loadConversation({ kind: 'share', shareId: 'abcDEF123' })
  assert.equal(loaded.totalTurns, 30)
  assert.equal(loaded.keptTurns, 30)
  assert.equal(loaded.ir.messages[0].text, '第 1 问')
})

await check('轮数可调，且不会超过原文', async () => {
  const small = await loadConversation({ kind: 'share', shareId: 'abcDEF123' }, { tailTurns: 5 })
  assert.equal(small.keptTurns, 5)
  const huge = await loadConversation({ kind: 'share', shareId: 'abcDEF123' }, { tailTurns: 999 })
  assert.equal(huge.keptTurns, 30)
})

await check('取的是最近的部分，不是开头', async () => {
  const loaded = await loadConversation({ kind: 'share', shareId: 'abcDEF123' }, { tailTurns: 1 })
  assert.equal(loaded.ir.messages[0].text, '第 30 问')
})

await check('通用标题回落到首问', async () => {
  const loaded = await loadConversation({ kind: 'share', shareId: 'abcDEF123' }, { tailTurns: 1 })
  assert.equal(loaded.ir.title, '第 1 问')
})

await check('残缺快照默认拒绝并给出原因', async () => {
  currentPayload = sharePayload(3, { truncateLast: true })
  const reasons = detectIncomplete(currentPayload.data.biz_data)
  assert.ok(reasons.some((reason) => reason.includes('最后一条是提问')))
  await assert.rejects(
    () => loadConversation({ kind: 'share', shareId: 'abcDEF123' }),
    (error) => error.code === 'SHARE_INCOMPLETE',
  )
})

await check('显式允许时可以导入残缺快照', async () => {
  const loaded = await loadConversation({ kind: 'share', shareId: 'abcDEF123' }, { allowIncomplete: true, tailTurns: 5 })
  assert.equal(loaded.totalTurns, 3)
})

await check('分享 id 解析与去重键一致', async () => {
  assert.equal(parseShareId('https://chat.deepseek.com/share/abcDEF123'), 'abcDEF123')
  currentPayload = sharePayload(2)
  const loaded = await loadConversation({ kind: 'share', shareId: 'https://chat.deepseek.com/share/abcDEF123' })
  assert.equal(`${loaded.ir.sourceKind}:${loaded.ir.conversationId}`, 'share:share-abcDEF123')
})

console.log(`\n${passed} checks passed`)
