/**
 * Share-link source: read a public `chat.deepseek.com/share/<id>` conversation.
 *
 * Zero credentials: the public share endpoint answers anonymous GETs. Only
 * conversations the user explicitly shared can be read this way.
 */

import { BridgeError, CODES } from '../errors.js'
import { getJson, unwrapBizData } from '../http.js'
import { makeConversation, cleanText } from '../ir.js'
import { findMessageArray, toIrMessages, toEpochMs } from './probe.js'

const ORIGIN = 'https://chat.deepseek.com'
const SHARE_PATH = '/api/v0/share/content'
const SHARE_ID = /^[A-Za-z0-9_-]{4,64}$/u
/** Titles the web app serves for every share; never useful as a session title. */
const GENERIC_TITLES = new Set(['shared conversation', '来自分享的对话', '分享的对话'])

/**
 * Extract the share id from a URL or bare id.
 * @param {string} input - share URL or id.
 * @returns {string} share id.
 */
export function parseShareId(input) {
  const text = String(input ?? '').trim()
  if (!text) throw new BridgeError(CODES.FORMAT_UNSUPPORTED, 'empty share link')
  const direct = SHARE_ID.exec(text)
  if (direct) return direct[0]
  let url
  try {
    url = new URL(text)
  } catch {
    throw new BridgeError(CODES.FORMAT_UNSUPPORTED, 'not a share URL')
  }
  if (!/(^|\.)chat\.deepseek\.com$/u.test(url.hostname)) {
    throw new BridgeError(CODES.FORMAT_UNSUPPORTED, 'only chat.deepseek.com share links are supported')
  }
  const match = /^\/share\/([A-Za-z0-9_-]{4,64})\/?$/u.exec(url.pathname)
  if (!match) throw new BridgeError(CODES.FORMAT_UNSUPPORTED, 'share path not recognized')
  return match[1]
}

/**
 * Report reasons the served snapshot may be truncated.
 *
 * A share is a frozen snapshot, so an unanswered last question or a message the
 * server still marks unfinished means the copy is partial. Importing that
 * silently would produce a conversation that ends mid-thought.
 *
 * @param {object} bizData - `data.biz_data` of a share response.
 * @returns {string[]} reasons, empty when the snapshot looks complete.
 */
export function detectIncomplete(bizData) {
  const messages = Array.isArray(bizData?.messages) ? bizData.messages : []
  const reasons = []
  if (bizData?.has_more === true) reasons.push('服务端标记还有更多消息（has_more）')
  const unfinished = messages.filter((message) => message?.incomplete_message != null)
  if (unfinished.length > 0) reasons.push(`${unfinished.length} 条消息带有未完成标记`)
  const notFinished = messages.filter((message) => typeof message?.status === 'string' && message.status !== 'FINISHED')
  if (notFinished.length > 0) reasons.push(`${notFinished.length} 条消息状态不是 FINISHED`)
  const last = messages[messages.length - 1]
  if (last && String(last.role ?? '').toUpperCase() === 'USER') reasons.push('最后一条是提问且没有回答')
  return reasons
}

/**
 * Read one public shared conversation.
 * @param {string} input - share URL or id.
 * @param {object} [options] - extraction options.
 * @param {boolean} [options.includeReasoning] - keep thinking fragments.
 * @param {boolean} [options.allowIncomplete] - import a partial snapshot anyway.
 * @param {AbortSignal} [options.signal] - cancellation.
 * @returns {Promise<object>} IR conversation.
 */
export async function readSharedConversation(input, options = {}) {
  const shareId = parseShareId(input)
  const envelope = await getJson(`${ORIGIN}${SHARE_PATH}?share_id=${encodeURIComponent(shareId)}`, {
    signal: options.signal,
  })
  const bizData = unwrapBizData(envelope, 'share/content')
  const raw = findMessageArray(bizData)
  if (!raw || raw.length === 0) {
    throw new BridgeError(CODES.EMPTY_CONVERSATION, 'this share returned no messages')
  }
  const incomplete = detectIncomplete(bizData)
  if (incomplete.length > 0 && !options.allowIncomplete) {
    throw new BridgeError(
      CODES.SHARE_INCOMPLETE,
      `分享快照可能不完整：${incomplete.join('；')}（确认要导入时加 allowIncomplete）`,
    )
  }
  const messages = toIrMessages(raw, options)
  const servedTitle = cleanText(bizData?.title ?? bizData?.chat_session?.title ?? '')
  const title = GENERIC_TITLES.has(servedTitle.toLowerCase()) ? '' : servedTitle
  return makeConversation({
    sourceKind: 'share',
    conversationId: `share-${shareId}`,
    title,
    createdAt: toEpochMs(bizData?.inserted_at ?? bizData?.created_at) ?? messages[0]?.createdAt,
    messages,
  })
}

export { ORIGIN as SHARE_ORIGIN }
