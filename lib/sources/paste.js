/**
 * Text / Markdown source adapter: turn pasted web-chat text into one IR
 * conversation. Deliberately heuristic and previewable — the panel shows what
 * was understood before anything is written.
 */

import { BridgeError, CODES } from '../errors.js'
import { makeConversation, cleanText, MEDIA_PLACEHOLDER } from '../ir.js'

const SPEAKER_LINE = /^\s*(?:#{1,6}\s*)?(?:\*\*)?\s*(user|human|you|me|assistant|ai|bot|deepseek|助手|用户|我|你)\s*(?:\*\*)?\s*[:：]\s*(.*)$/iu
const HEADING_LINE = /^#{1,6}\s+(.+)$/u

const USER_WORDS = new Set(['user', 'human', 'you', 'me', '我', '用户'])
const ASSISTANT_WORDS = new Set(['assistant', 'ai', 'bot', 'deepseek', '助手', '你'])

/**
 * Classify a speaker label.
 * @param {string} raw - matched speaker token.
 * @returns {'user'|'assistant'|null} role, or null when unknown.
 */
function roleOf(raw) {
  const word = raw.trim().toLowerCase()
  if (USER_WORDS.has(word)) return 'user'
  if (ASSISTANT_WORDS.has(word)) return 'assistant'
  return null
}

/**
 * Split pasted text into role-tagged messages.
 * @param {string} text - pasted content.
 * @returns {{title: string, messages: {role: string, text: string}[]}} parsed result.
 */
export function parsePastedText(text) {
  const source = String(text ?? '')
  const lines = source.split(/\r?\n/u)
  const messages = []
  let title = ''
  let current = null

  const flush = () => {
    if (!current) return
    const body = cleanText(current.lines.join('\n'))
    if (body) messages.push({ role: current.role, text: body })
    current = null
  }

  for (const line of lines) {
    const heading = HEADING_LINE.exec(line)
    if (heading && !title) title = cleanText(heading[1])
    const match = SPEAKER_LINE.exec(line)
    if (match) {
      const role = roleOf(match[1])
      if (role) {
        flush()
        current = { role, lines: match[2] ? [match[2]] : [] }
        continue
      }
    }
    if (current) current.lines.push(line)
    else if (cleanText(line)) current = { role: 'user', lines: [line] }
  }
  flush()

  return { title, messages }
}

/**
 * Build one IR conversation from pasted text.
 * @param {string} text - pasted content.
 * @param {object} [options] - adapter options.
 * @param {string} [options.conversationId] - identity when the caller has one.
 * @param {number} [options.createdAt] - creation time when known.
 * @returns {object} IR conversation.
 */
export function conversationFromText(text, options = {}) {
  const { title, messages } = parsePastedText(text)
  if (messages.length === 0) {
    throw new BridgeError(CODES.EMPTY_CONVERSATION, 'pasted text contains no readable content')
  }

  const paired = []
  let pendingUser = null
  for (const message of messages) {
    if (message.role === 'user') {
      if (pendingUser) {
        paired.push(pendingUser)
        paired.push({
          role: 'assistant',
          text: `${MEDIA_PLACEHOLDER}（上一条提问在粘贴内容中没有对应回答）`,
          hadMedia: true,
        })
      }
      pendingUser = message
      continue
    }
    if (pendingUser) {
      paired.push(pendingUser)
      pendingUser = null
    }
    paired.push(message)
  }
  if (pendingUser) {
    paired.push(pendingUser)
    paired.push({
      role: 'assistant',
      text: '（这条提问在粘贴内容中没有记录回答）',
      hadMedia: true,
    })
  }

  return makeConversation({
    sourceKind: 'paste',
    conversationId: options.conversationId ?? `paste-${paired.length}-${text.length}`,
    title,
    createdAt: options.createdAt,
    messages: paired,
  })
}
