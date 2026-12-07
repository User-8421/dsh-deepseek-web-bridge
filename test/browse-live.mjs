/**
 * 真实账号的「先看列表、再只加载选中项」流程测试（只读，不写入）。
 *
 * 用法：<node> test/browse-live.mjs <userToken>
 *
 * 刻意只打印很少的行：列表阶段不读正文，加载阶段只取最近几轮。
 */

import assert from 'node:assert/strict'

import { listForPicker, loadSelectedConversation, formatPickerPage } from '../lib/browse.js'

const token = process.argv[2] ?? process.env.DSH_WEB_TOKEN
if (!token) {
  console.error('usage: browse-live.mjs <userToken>')
  process.exit(2)
}

// 1) 第一页：只要标题，不碰正文
const first = await listForPicker(token, { limit: 5 })
console.log(formatPickerPage(first))
assert.equal(first.rows.length, 5)
assert.ok(first.total >= 5)
assert.equal(typeof first.rows[0].title, 'string')
assert.equal('messages' in first.rows[0], false, 'picker rows must not carry message bodies')

// 2) 翻页：第二页不重复第一页
const second = await listForPicker(token, { offset: 5, limit: 5 })
const overlap = second.rows.filter((row) => first.rows.some((prev) => prev.id === row.id))
assert.equal(overlap.length, 0, 'pages must not overlap')
console.log(`第 2 页：${second.rows.map((r) => `${r.index}. ${r.title}`).slice(0, 3).join(' | ')}`)

// 3) 关键词过滤只作用在标题上
const keyword = first.rows[0].title.slice(0, 2)
const filtered = await listForPicker(token, { keyword, limit: 5 })
console.log(`关键词「${keyword}」匹配 ${filtered.matched} 条（总 ${filtered.total}）`)
assert.ok(filtered.matched <= filtered.total)

// 4) 只加载选中的那一个，且只取最近 3 轮
const loaded = await loadSelectedConversation(token, first.rows[0].id, { tailTurns: 3 })
console.log('---')
console.log('选中:', first.rows[0].title)
console.log(`原文 ${loaded.totalTurns} 轮 → 本次 ${loaded.keptTurns} 轮，${loaded.bytes} 字节`)
assert.ok(loaded.totalTurns >= 1)
assert.ok(loaded.keptTurns <= 3)
assert.ok(loaded.keptTurns <= loaded.totalTurns)

console.log('\nbrowse-then-load passed')
