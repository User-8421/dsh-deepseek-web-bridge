/**
 * Browse-then-load flow for account conversations.
 *
 * Listing must never pull message bodies: the picker only ever sees ids,
 * titles, and update times. Reading one conversation happens only after the
 * user names it, and even then the caller caps how many turns come in.
 */

import { BridgeError, CODES } from './errors.js'
import { listAccountConversations, readAccountConversation } from './sources/web-token.js'
import { readSharedConversation } from './sources/share.js'
import { applySelection, conversationBytes } from './ir.js'
import { pairTurns } from './events.js'

/**
 * Default turn cap when the caller does not say.
 *
 * Importing a whole conversation is what people expect from "把这个对话拿过来";
 * silently keeping only the last 20 turns of a 100-turn share produced a session
 * whose body had nothing to do with the title. Callers that really want a short
 * tail pass an explicit `tailTurns`.
 */
export const DEFAULT_TAIL_TURNS = Infinity

/** Default rows returned by one listing call. */
export const DEFAULT_PAGE_SIZE = 30

/**
 * List conversations for the picker. Titles only, no message bodies.
 * @param {string} token - web userToken.
 * @param {object} [options] - paging and filtering.
 * @param {string} [options.keyword] - case-insensitive title filter.
 * @param {number} [options.offset] - rows to skip.
 * @param {number} [options.limit] - rows to return.
 * @returns {Promise<{total: number, matched: number, offset: number, rows: {index: number, id: string, title: string, updatedAt?: number}[], hasMore: boolean}>} page.
 */
export async function listForPicker(token, options = {}) {
  const { keyword = '', offset = 0, limit = DEFAULT_PAGE_SIZE } = options
  const all = await listAccountConversations(token)
  const needle = keyword.trim().toLowerCase()
  const matched = needle ? all.filter((row) => row.title.toLowerCase().includes(needle)) : all
  const start = Math.max(0, Math.floor(offset))
  const size = Math.min(200, Math.max(1, Math.floor(limit)))
  const rows = matched.slice(start, start + size).map((row, i) => ({
    index: start + i + 1,
    id: row.id,
    title: row.title,
    updatedAt: row.updatedAt,
  }))
  return {
    total: all.length,
    matched: matched.length,
    offset: start,
    rows,
    hasMore: start + rows.length < matched.length,
  }
}

/**
 * Load one conversation from any source, capped to its most recent turns.
 *
 * Both sources end in the same IR, so the cap and the reporting are written
 * once. A share snapshot is already linear; an account conversation arrives as
 * a message tree and is reduced to its visible branch by the account reader.
 *
 * @param {object} source - where to read from.
 * @param {'share'|'account'} source.kind - source kind.
 * @param {string} [source.shareId] - share URL or id when kind is `share`.
 * @param {string} [source.token] - web token when kind is `account`.
 * @param {string} [source.conversationId] - conversation id when kind is `account`.
 * @param {object} [options] - loading options.
 * @param {number} [options.tailTurns] - keep the last N turns.
 * @param {boolean} [options.includeReasoning] - keep thinking fragments.
 * @param {boolean} [options.allowIncomplete] - accept a partial share snapshot.
 * @returns {Promise<{ir: object, totalTurns: number, keptTurns: number, bytes: number}>} selection.
 */
export async function loadConversation(source, options = {}) {
  const { tailTurns = DEFAULT_TAIL_TURNS, includeReasoning = false, allowIncomplete = false } = options
  let ir
  if (source?.kind === 'share') {
    ir = await readSharedConversation(source.shareId, { includeReasoning, allowIncomplete })
  } else if (source?.kind === 'account') {
    if (!source.conversationId) throw new BridgeError(CODES.SOURCE_UNAVAILABLE, 'a conversation id is required')
    ir = await readAccountConversation(source.token, source.conversationId, { includeReasoning })
  } else {
    throw new BridgeError(CODES.SOURCE_UNAVAILABLE, 'unknown conversation source')
  }

  const totalTurns = pairTurns(ir).length
  if (totalTurns === 0) throw new BridgeError(CODES.EMPTY_CONVERSATION, 'this conversation has no complete turn')
  const cap = Number.isFinite(tailTurns) && tailTurns > 0 ? tailTurns : Infinity
  const selected = cap < totalTurns ? applySelection(ir, { tailTurns: cap }) : ir
  return {
    ir: selected,
    totalTurns,
    keptTurns: pairTurns(selected).length,
    bytes: conversationBytes(selected),
  }
}

/**
 * Account-source shorthand kept for the picker flow.
 * @param {string} token - web userToken.
 * @param {string} conversationId - selected id.
 * @param {object} [options] - loading options.
 * @returns {Promise<{ir: object, totalTurns: number, keptTurns: number, bytes: number}>} selection.
 */
export async function loadSelectedConversation(token, conversationId, options = {}) {
  if (!conversationId) throw new BridgeError(CODES.SOURCE_UNAVAILABLE, 'a conversation id is required')
  return loadConversation({ kind: 'account', token, conversationId }, options)
}

/**
 * Render a picker page as short text lines. Never includes message text.
 * @param {object} page - result of {@link listForPicker}.
 * @returns {string} display text.
 */
export function formatPickerPage(page) {
  if (page.rows.length === 0) {
    return `没有匹配的对话（共 ${page.total} 条）。`
  }
  const lines = page.rows.map((row) => {
    const when = row.updatedAt ? new Date(row.updatedAt).toISOString().slice(0, 10) : '未知日期'
    return `${row.index}. ${row.title}  —  ${when}`
  })
  const head = `共 ${page.total} 条，匹配 ${page.matched} 条，本页 ${page.offset + 1}–${page.offset + page.rows.length}：`
  const tail = page.hasMore ? '\n（还有更多：/bridge-list 关键词 页码）' : ''
  return `${head}\n${lines.join('\n')}${tail}`
}
