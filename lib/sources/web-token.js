/**
 * Account source: read the signed-in user's own chat history through the
 * `chat.deepseek.com` web API with a `userToken`.
 *
 * This is an undocumented internal API. Field shapes are probed rather than
 * assumed, and anything unreadable fails loudly instead of producing a
 * half-empty conversation.
 */

import { BridgeError, CODES } from '../errors.js'
import { getJson, unwrapBizData } from '../http.js'
import { makeConversation, cleanText } from '../ir.js'
import { findMessageArray, toIrMessages, toEpochMs, extractMainChain } from './probe.js'

const ORIGIN = 'https://chat.deepseek.com'
const SESSION_LIST_PATH = '/api/v0/chat_session/fetch_page'
const HISTORY_PATH = '/api/v0/chat/history_messages'

/**
 * List the account's conversations.
 * @param {string} token - web `userToken`.
 * @param {object} [options] - request options.
 * @param {AbortSignal} [options.signal] - cancellation.
 * @returns {Promise<{id: string, title: string, updatedAt?: number}[]>} summaries.
 */
export async function listAccountConversations(token, options = {}) {
  if (!token) throw new BridgeError(CODES.TOKEN_MISSING, 'a web userToken is required')
  const envelope = await getJson(`${ORIGIN}${SESSION_LIST_PATH}`, { token, signal: options.signal })
  const bizData = unwrapBizData(envelope, 'chat_session/fetch_page')
  const sessions = Array.isArray(bizData?.chat_sessions)
    ? bizData.chat_sessions
    : Array.isArray(bizData)
      ? bizData
      : undefined
  if (!Array.isArray(sessions)) {
    throw new BridgeError(CODES.PARSE_FAILED, 'conversation list shape not recognized')
  }
  const mapped = []
  for (const item of sessions) {
    if (!item || typeof item !== 'object') continue
    const id = String(item.id ?? item.chat_session_id ?? item.session_id ?? '')
    if (!id) continue
    mapped.push({
      id,
      title: cleanText(item.title ?? item.name ?? '') || 'Untitled conversation',
      updatedAt: toEpochMs(item.updated_at ?? item.updatedAt ?? item.updated_at_ms),
    })
  }
  if (mapped.length === 0) {
    throw new BridgeError(CODES.EMPTY_CONVERSATION, 'this account returned no conversations')
  }
  mapped.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  return mapped
}

/**
 * Read one conversation's full history.
 * @param {string} token - web `userToken`.
 * @param {string} conversationId - chat session id.
 * @param {object} [options] - extraction options.
 * @param {boolean} [options.includeReasoning] - keep thinking fragments.
 * @param {AbortSignal} [options.signal] - cancellation.
 * @returns {Promise<object>} IR conversation.
 */
export async function readAccountConversation(token, conversationId, options = {}) {
  if (!token) throw new BridgeError(CODES.TOKEN_MISSING, 'a web userToken is required')
  const url = `${ORIGIN}${HISTORY_PATH}?chat_session_id=${encodeURIComponent(conversationId)}`
  const envelope = await getJson(url, { token, signal: options.signal })
  const bizData = unwrapBizData(envelope, 'chat/history_messages')
  const raw = findMessageArray(bizData)
  if (!raw || raw.length === 0) {
    throw new BridgeError(CODES.EMPTY_CONVERSATION, 'this conversation returned no messages')
  }
  // The web payload is a message tree with every edited/regenerated variant;
  // only the visible branch ending at current_message_id is the conversation.
  const chain = extractMainChain(raw, bizData?.chat_session?.current_message_id)
  if (chain.length === 0) {
    throw new BridgeError(CODES.EMPTY_CONVERSATION, 'this conversation has no visible branch')
  }
  const messages = toIrMessages(chain, options)
  const title = cleanText(bizData?.chat_session?.title ?? bizData?.title ?? '') || conversationId
  return makeConversation({
    sourceKind: 'web-token',
    conversationId,
    title,
    createdAt: toEpochMs(bizData?.chat_session?.inserted_at ?? bizData?.chat_session?.created_at) ?? messages[0]?.createdAt,
    messages,
  })
}
