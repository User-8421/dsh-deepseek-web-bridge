/**
 * 真实分享通道验证：三条公开分享各跑一次限量加载。
 *
 * 只统计轮数与字节数，不打印正文、不写入任何会话。
 */

import assert from 'node:assert/strict'

import { loadConversation } from '../lib/browse.js'

/** 公开分享。轮数以 pairTurns 的实际结果为准（消息数 ÷ 2 会高估）。 */
const CASES = [
  { id: '3qm57yq2c79zf5fatq' },
  { id: 'xyf0ynd5gso7n5gnd0' },
  { id: 'n2q03fgyg8737nzq9i' },
]

for (const item of CASES) {
  const full = await loadConversation({ kind: 'share', shareId: item.id })
  assert.ok(full.totalTurns > 0, `${item.id} 应至少有一轮`)
  assert.equal(full.keptTurns, full.totalTurns, '默认应导入全部轮次')
  assert.equal(full.ir.messages[0].role, 'user', '默认导入应从开头开始')

  const tailed = await loadConversation({ kind: 'share', shareId: item.id }, { tailTurns: 20 })
  assert.equal(tailed.keptTurns, Math.min(20, full.totalTurns))
  assert.ok(tailed.bytes <= full.bytes, '限量后不应更大')
  assert.equal(tailed.ir.messages.at(-1).text, full.ir.messages.at(-1).text, '应保留结尾而不是开头')

  const prefix = item.id.slice(0, 8)
  console.log(
    `${prefix}…  共 ${String(full.totalTurns).padStart(3)} 轮 / ${String((full.bytes / 1024).toFixed(0)).padStart(5)} KB`
    + `  →  显式取 ${String(tailed.keptTurns).padStart(2)} 轮 / ${String((tailed.bytes / 1024).toFixed(0)).padStart(4)} KB`
    + `  标题「${full.ir.title.slice(0, 20)}」`,
  )
}

console.log('\nshare real integration passed')
