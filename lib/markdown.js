/**
 * Reverse direction: turn a DSH session log into text that can be pasted into
 * the DeepSeek web app.
 *
 * The web app has no write API, so the only honest reverse path is a portable
 * transcript the user pastes into a new conversation. Pure logic, no IO.
 */

import { BridgeError, CODES } from './errors.js'

const CONTINUE_HEADER = [
  '下面是我在另一个工具里的一段对话记录。请把它当作我们对话的既有上下文，',
  '读完后直接等我的下一个问题，不要复述、不要总结、不要重新介绍自己。',
  '',
  '--- 对话记录开始 ---',
  '',
].join('\n')

const CONTINUE_FOOTER = ['', '--- 对话记录结束 ---', '', '我的下一个问题是：'].join('\n')

/**
 * Extract the append-origin user/assistant messages from raw session events.
 * @param {object[]} events - session events in seq order.
 * @returns {{role: 'user'|'assistant', text: string, time: number}[]} transcript rows.
 */
export function transcriptRows(events) {
  const rows = []
  for (const event of events ?? []) {
    if (event?.surfaceOp !== 'append') continue
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
    const message = event.type === 'user/message' ? event.data : event.data?.message
    if (!message || !Array.isArray(message.content)) continue
    const role = message.role
    if (role !== 'user' && role !== 'assistant') continue
    if (event.type === 'user/message' && message.source?.kind !== 'user') continue
    const text = message.content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (!text) continue
    rows.push({ role, text, time: event.time })
  }
  return rows
}

/**
 * Render a transcript as Markdown.
 * @param {object[]} rows - transcript rows.
 * @param {object} [options] - rendering options.
 * @param {'transcript'|'continue'|'digest'} [options.mode] - output mode.
 * @param {string} [options.title] - heading.
 * @param {number} [options.digestHead] - turns kept at the head of a digest.
 * @param {number} [options.digestTail] - turns kept at the tail of a digest.
 * @returns {string} Markdown text.
 */
export function renderMarkdown(rows, options = {}) {
  const { mode = 'continue', title = '', digestHead = 2, digestTail = 6 } = options
  if (rows.length === 0) {
    throw new BridgeError(CODES.EMPTY_CONVERSATION, 'this session has no append-origin messages to export')
  }

  let body = rows
  let omitted = 0
  if (mode === 'digest') {
    const keep = Math.max(1, digestHead) + Math.max(1, digestTail)
    if (rows.length > keep) {
      const head = rows.slice(0, Math.max(1, digestHead))
      const tail = rows.slice(-Math.max(1, digestTail))
      omitted = rows.length - head.length - tail.length
      body = [...head, { role: 'divider', text: '', time: 0 }, ...tail]
    }
  }

  const lines = []
  if (title) {
    lines.push(`# ${title}`, '')
  }
  for (const row of body) {
    if (row.role === 'divider') {
      lines.push(`> …… 省略了中间 ${omitted} 条消息 ……`, '')
      continue
    }
    const label = row.role === 'user' ? '用户' : '助手'
    const quoted = row.text.split('\n').map((line) => `> ${line}`).join('\n')
    lines.push(`**${label}**`, '', quoted, '')
  }
  const transcript = lines.join('\n').trimEnd()

  if (mode === 'transcript') return `${transcript}\n`
  return `${CONTINUE_HEADER}${transcript}\n${CONTINUE_FOOTER}\n`
}

/**
 * One-call helper: session events -> portable Markdown.
 * @param {object[]} events - session events.
 * @param {object} [options] - rendering options.
 * @returns {{markdown: string, messages: number}} result.
 */
export function sessionEventsToMarkdown(events, options = {}) {
  const rows = transcriptRows(events)
  return { markdown: renderMarkdown(rows, options), messages: rows.length }
}
