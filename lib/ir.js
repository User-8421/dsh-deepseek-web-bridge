/**
 * Normalized conversation model (IR) plus selection helpers.
 *
 * Every source adapter ends here, so filtering, limits, and guards are written
 * once. The IR only carries text: images, files, search citations, and other
 * blocks collapse into a short placeholder so a turn never silently disappears.
 */

import { BridgeError, CODES } from './errors.js'

/** Placeholder used where a non-text block existed in the source. */
export const MEDIA_PLACEHOLDER = '（这里在网页端是非文字内容，未导入）'

/**
 * Collapse runs of blank lines and trim each end.
 * @param {string} text - raw text.
 * @returns {string} cleaned text.
 */
export function cleanText(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/u, ''))
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

/**
 * Cut a string to a UTF-8 byte budget without splitting a code point.
 * @param {string} text - source text.
 * @param {number} maxBytes - byte budget.
 * @returns {string} possibly shortened text.
 */
export function cutToBytes(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let out = ''
  let used = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > maxBytes) break
    out += char
    used += size
  }
  return out
}

/**
 * Assemble one IR conversation.
 * @param {object} fields - conversation fields.
 * @returns {object} frozen IR object.
 */
export function makeConversation({ sourceKind, conversationId, title, createdAt, messages }) {
  const clean = messages
    .map((message) => ({
      role: message.role,
      text: cleanText(message.text),
      createdAt: Number.isFinite(message.createdAt) ? message.createdAt : undefined,
      hadMedia: Boolean(message.hadMedia),
    }))
    .filter((message) => message.text.length > 0)
  return Object.freeze({
    sourceKind,
    conversationId: String(conversationId ?? ''),
    title: cleanText(title ?? '') || firstPrompt(clean) || 'Untitled conversation',
    createdAt: Number.isFinite(createdAt) ? createdAt : undefined,
    messages: Object.freeze(clean),
  })
}

/**
 * First human prompt, used as a title fallback.
 * @param {{role: string, text: string}[]} messages - conversation messages.
 * @returns {string} one-line title or empty string.
 */
export function firstPrompt(messages) {
  const found = messages.find((message) => message.role === 'user' && message.text.length > 0)
  return found ? found.text.split('\n')[0].slice(0, 60) : ''
}

/**
 * Apply user selection to one conversation without mutating it.
 * @param {object} ir - normalized conversation.
 * @param {object} [options] - selection options.
 * @param {number} [options.maxTurns] - keep the first N complete turns.
 * @param {number} [options.tailTurns] - keep the last N complete turns (wins over maxTurns).
 * @param {string} [options.keyword] - keep only conversations containing this text.
 * @param {boolean} [options.strict] - throw when the selection empties the conversation.
 * @returns {object|null} filtered IR, or null when nothing matched.
 */
export function applySelection(ir, options = {}) {
  const { maxTurns = Infinity, tailTurns = Infinity, keyword = '', strict = false } = options
  if (keyword) {
    const needle = keyword.toLowerCase()
    const hit = ir.messages.some((message) => message.text.toLowerCase().includes(needle))
    if (!hit) return null
  }
  let messages = ir.messages
  if (Number.isFinite(tailTurns) && tailTurns > 0) {
    const startIndex = turnStartIndexes(messages)
    const keepFromTurn = Math.max(0, startIndex.length - tailTurns)
    messages = startIndex.length > 0 && keepFromTurn > 0
      ? messages.slice(startIndex[keepFromTurn])
      : messages
  } else if (Number.isFinite(maxTurns) && maxTurns > 0) {
    const kept = []
    let turns = 0
    for (const message of messages) {
      if (message.role === 'user') {
        if (turns >= maxTurns) break
        turns += 1
      }
      kept.push(message)
    }
    messages = kept
  }
  if (messages.length === 0) {
    if (strict) throw new BridgeError(CODES.EMPTY_CONVERSATION, 'selection matched nothing')
    return null
  }
  return { ...ir, messages }
}

/**
 * Indexes of the messages that open each turn.
 * @param {object[]} messages - IR messages.
 * @returns {number[]} indexes of user messages.
 */
function turnStartIndexes(messages) {
  const indexes = []
  messages.forEach((message, index) => {
    if (message.role === 'user') indexes.push(index)
  })
  return indexes
}

/**
 * Total UTF-8 bytes of one conversation's text.
 * @param {object} ir - normalized conversation.
 * @returns {number} bytes.
 */
export function conversationBytes(ir) {
  return ir.messages.reduce((total, message) => total + Buffer.byteLength(message.text, 'utf8'), 0)
}
