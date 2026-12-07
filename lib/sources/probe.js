/**
 * Tolerant probing helpers for the undocumented DeepSeek web payloads.
 *
 * The internal API has no contract: field names and wrappers have changed
 * before. These helpers locate the message array and per-message text by shape
 * instead of by fixed paths, and fail explicitly when nothing plausible exists.
 */

import { BridgeError, CODES } from '../errors.js'
import { cleanText } from '../ir.js'

/**
 * Normalize a possibly second-based timestamp to epoch milliseconds.
 * @param {unknown} value - raw timestamp.
 * @returns {number|undefined} epoch ms, or undefined.
 */
export function toEpochMs(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return n < 10_000_000_000 ? Math.round(n * 1000) : Math.round(n)
}

/**
 * Find the first array in a tree whose items look like chat messages.
 * @param {unknown} node - subtree.
 * @param {number} [depth] - recursion guard.
 * @returns {object[]|undefined} message array.
 */
export function findMessageArray(node, depth = 0) {  if (!node || typeof node !== 'object' || depth > 8) return undefined
  if (Array.isArray(node)) {
    if (node.length > 0 && node.every((item) => item && typeof item === 'object'
      && ('role' in item || 'content' in item || 'fragments' in item || 'message' in item))) {
      return node
    }
    for (const item of node) {
      const found = findMessageArray(item, depth + 1)
      if (found) return found
    }
    return undefined
  }
  for (const key of ['chat_messages', 'messages', 'message_list', 'items', 'data', 'biz_data', 'chat_session', 'chat_sessions']) {
    if (key in node) {
      const found = findMessageArray(node[key], depth + 1)
      if (found) return found
    }
  }
  return undefined
}

/**
 * Classify one raw message role.
 * @param {unknown} raw - role-ish field value.
 * @returns {'user'|'assistant'|null} role.
 */
export function roleOf(raw) {
  const text = String(raw ?? '').trim().toLowerCase()
  if (!text) return null
  if (['user', 'human', 'request', 'ask', 'question'].includes(text)) return 'user'
  if (['assistant', 'ai', 'bot', 'model', 'response', 'answer', 'reply'].includes(text)) return 'assistant'
  return null
}

/**
 * Extract visible text plus whether non-text blocks were present.
 * @param {object} message - raw message.
 * @param {object} [options] - extraction options.
 * @param {boolean} [options.includeReasoning] - keep thinking fragments.
 * @returns {{text: string, hadMedia: boolean}} extracted content.
 */
export function extractText(message, options = {}) {
  const { includeReasoning = false } = options
  const source = message && typeof message.message === 'object' && message.message !== null
    ? message.message
    : message
  const parts = []
  let hadMedia = false

  const considerFragment = (fragment) => {
    if (!fragment || typeof fragment !== 'object') return
    const type = String(fragment.type ?? '').toUpperCase()
    const body = typeof fragment.content === 'string' ? fragment.content : undefined
    if (type === 'THINK' || type === 'REASONING') {
      if (includeReasoning && body) parts.push(`【思考】${body}`)
      return
    }
    if (body) {
      parts.push(body)
      return
    }
    if (type && !['REQUEST', 'RESPONSE', 'TEXT'].includes(type)) hadMedia = true
  }

  if (Array.isArray(source.fragments)) source.fragments.forEach(considerFragment)
  if (parts.length === 0 && typeof source.content === 'string' && source.content.trim()) {
    parts.push(source.content)
  }
  if (parts.length === 0 && Array.isArray(source.content)) {
    for (const block of source.content) {
      if (typeof block === 'string') parts.push(block)
      else if (block && typeof block === 'object') {
        if (typeof block.text === 'string') parts.push(block.text)
        else if (typeof block.content === 'string') parts.push(block.content)
        else hadMedia = true
      }
    }
  }
  if (parts.length === 0 && typeof source.text === 'string') parts.push(source.text)

  const text = cleanText(parts.join('\n\n'))
  if (!text) hadMedia = true
  return { text, hadMedia }
}

/**
 * Reduce a web chat message tree to the single visible branch.
 *
 * `chat_messages` is a tree, not a list: editing a prompt or regenerating an
 * answer keeps every discarded variant, so one real conversation can arrive as
 * thousands of nodes. The visible history is the `parent_id` chain ending at
 * `current_message_id`.
 *
 * @param {object[]} messages - raw message nodes.
 * @param {unknown} [currentMessageId] - id of the last visible message.
 * @returns {object[]} messages of the visible branch, oldest first.
 */
export function extractMainChain(messages, currentMessageId) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const byId = new Map()
  for (const node of messages) {
    if (!node || typeof node !== 'object') continue
    const id = node.message_id ?? node.id
    if (id !== undefined && id !== null) byId.set(String(id), node)
  }

  const walk = (startId) => {
    const chain = []
    const seen = new Set()
    let cursor = startId === undefined || startId === null ? undefined : String(startId)
    while (cursor !== undefined && byId.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor)
      const node = byId.get(cursor)
      chain.push(node)
      const parent = node.parent_id
      cursor = parent === undefined || parent === null ? undefined : String(parent)
    }
    return chain.reverse()
  }

  if (currentMessageId !== undefined && currentMessageId !== null) {
    const chain = walk(currentMessageId)
    // A trustworthy chain must reach a root; otherwise the tree is inconsistent
    // and the numeric fallback below is the safer read.
    if (chain.length > 0 && chain[0]?.parent_id === null) return chain
    if (chain.length > 1) return chain
  }

  const last = messages[messages.length - 1]
  const lastId = last?.message_id ?? last?.id
  if (lastId !== undefined && lastId !== null) {
    const chain = walk(lastId)
    if (chain.length > 1) return chain
  }

  return [...messages].sort((a, b) => Number(a?.message_id ?? a?.id ?? 0) - Number(b?.message_id ?? b?.id ?? 0))
}

/**
 * Turn a probed message array into IR messages.
 * @param {object[]} raw - probed messages.
 * @param {object} [options] - extraction options.
 * @returns {{role: string, text: string, createdAt?: number, hadMedia: boolean}[]} IR messages.
 */
export function toIrMessages(raw, options = {}) {
  const messages = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const inner = item.message && typeof item.message === 'object' ? item.message : item
    const role = roleOf(inner.role ?? item.role ?? item.sender ?? item.author ?? inner.author ?? item.message_type)
    if (!role) continue
    const { text, hadMedia } = extractText(item, options)
    if (!text) continue
    messages.push({
      role,
      text,
      createdAt: toEpochMs(inner.inserted_at ?? inner.created_at ?? item.inserted_at ?? item.created_at ?? item.time),
      hadMedia,
    })
  }
  if (messages.length === 0) {
    throw new BridgeError(CODES.PARSE_FAILED, 'messages were found but none carried readable text')
  }
  return messages
}
