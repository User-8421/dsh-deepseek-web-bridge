/**
 * Pure translation: normalized conversation (IR) -> static v4 session events.
 *
 * No IO, no service access. Verified shape (DSH 0.2.2-rc.2):
 * turn/start -> step/start -> user/message -> assistant/message -> step/end -> turn/end,
 * optionally closed by session/end-seed.
 */

import { BridgeError, CODES } from './errors.js'
import {
  SESSION_FORMAT_VERSION, IMPORT_PROVIDER, IMPORT_MODEL,
} from './compat.js'

const SURFACE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])

/**
 * Pair messages into turns, merging consecutive assistant segments.
 *
 * The web app splits one answer into several assistant messages (tool/search
 * continuation, auto-continue), so two assistants in a row belong to the same
 * turn rather than replacing each other. A dangling question is dropped.
 *
 * @param {{messages: {role: string, text: string, createdAt?: number}[]}} ir - normalized conversation.
 * @returns {{question: object, answer: object}[]} complete turns only.
 */
export function pairTurns(ir) {
  const turns = []
  let pending = null
  for (const message of ir.messages) {
    if (message.role === 'user') {
      pending = message
      continue
    }
    if (message.role !== 'assistant') continue
    if (pending) {
      turns.push({ question: pending, answer: { ...message } })
      pending = null
      continue
    }
    const previous = turns[turns.length - 1]
    if (previous) {
      previous.answer = {
        ...previous.answer,
        text: `${previous.answer.text}\n\n${message.text}`,
        createdAt: previous.answer.createdAt ?? message.createdAt,
      }
    }
  }
  return turns
}

/**
 * Build the event list for one conversation.
 * @param {object} ir - normalized conversation.
 * @param {object} [options] - shaping options.
 * @param {boolean} [options.markImportedAsSeed] - append session/end-seed.
 * @param {number} [options.maxTurns] - keep at most this many turns.
 * @param {number} [options.now] - epoch ms used when a message carries no time.
 * @param {string} [options.sessionId] - identity used inside message ids.
 * @returns {{events: object[], turns: number, droppedTail: boolean}} events and stats.
 */
export function buildStaticSessionEvents(ir, options = {}) {
  const {
    markImportedAsSeed = true,
    maxTurns = Infinity,
    now = Date.now(),
    sessionId = 'import',
  } = options

  const allTurns = pairTurns(ir)
  if (allTurns.length === 0) {
    throw new BridgeError(CODES.EMPTY_CONVERSATION, 'no user/assistant pair to import')
  }
  const turns = maxTurns >= 1 ? allTurns.slice(0, maxTurns) : allTurns
  const droppedTail = turns.length < allTurns.length

  const events = []
  let seq = 0
  let clock = 0
  const nextTime = (preferred) => {
    const candidate = Number.isFinite(preferred) ? Math.max(0, Math.floor(preferred)) : clock + 1
    clock = Math.max(clock, candidate)
    return clock
  }
  const push = (type, data, extra, preferredTime) => {
    const event = { type, seq, time: nextTime(preferredTime), data }
    if (extra) Object.assign(event, extra)
    seq += 1
    events.push(event)
  }

  turns.forEach(({ question, answer }, index) => {
    const turn = index + 1
    const start = Number.isFinite(question.createdAt) ? question.createdAt : now
    push('turn/start', { turn }, undefined, start)
    push('step/start', { turn, step: 1 }, undefined, start)
    if (turn === 1) {
      // v4 requires the first surface node to be the (protected) system node.
      // Without it the app appends its rendered system prompt after the imported
      // history and the reader rejects the whole log with
      // "system/message requires a protected first surface head".
      // Empty content projects to no message, so the model sees nothing.
      push('system/message', {
        turn,
        step: 1,
        message: {
          id: `${sessionId}-sys-1`,
          role: 'system',
          content: [],
          source: { kind: 'system-prompt' },
        },
      }, { surfaceOp: 'append' }, start)
    }
    push('user/message', {
      id: `${sessionId}-u-${turn}`,
      role: 'user',
      content: [{ type: 'text', text: question.text }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' }, start)
    push('assistant/message', {
      turn,
      step: 1,
      message: {
        id: `${sessionId}-a-${turn}`,
        role: 'assistant',
        content: [{ type: 'text', text: answer.text }],
        source: { kind: 'model', provider: IMPORT_PROVIDER, model: IMPORT_MODEL },
      },
      stream: [],
    }, { surfaceOp: 'append' }, Number.isFinite(answer.createdAt) ? answer.createdAt : now)
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  })

  if (markImportedAsSeed) push('session/end-seed', {})

  assertStaticEventInvariants(events)
  return { events, turns: turns.length, droppedTail }
}

/**
 * Local invariant check mirroring the reader's constraints. Throwing here keeps
 * a bad event list away from durable storage.
 * @param {object[]} events - candidate events in seq order.
 * @returns {true} when every invariant holds.
 */
export function assertStaticEventInvariants(events) {
  let expectedSeq = 0
  let lastTime = -1
  let openTurn = 0
  let openStep = 0
  for (const event of events) {
    if (event.seq !== expectedSeq) {
      throw new BridgeError(CODES.WRITE_FAILED, `event seq ${event.seq} != ${expectedSeq}`)
    }
    expectedSeq += 1
    if (event.time < lastTime) {
      throw new BridgeError(CODES.WRITE_FAILED, `event time goes backwards at seq ${event.seq}`)
    }
    lastTime = event.time
    const isSurface = SURFACE_TYPES.has(event.type)
    if (isSurface && event.surfaceOp !== 'append') {
      throw new BridgeError(CODES.WRITE_FAILED, `surface event ${event.type} needs surfaceOp=append`)
    }
    if (!isSurface && event.surfaceOp !== undefined) {
      throw new BridgeError(CODES.WRITE_FAILED, `log-only event ${event.type} must not carry surfaceOp`)
    }
    if (event.type === 'turn/start') openTurn = event.data.turn
    if (event.type === 'step/start') {
      if (openTurn !== event.data.turn) {
        throw new BridgeError(CODES.WRITE_FAILED, `step/start turn ${event.data.turn} does not match open turn ${openTurn}`)
      }
      openStep = event.data.step
    }
    if (event.type === 'step/end') openStep = 0
    if (event.type === 'turn/end') openTurn = 0
    if (isSurface && event.type !== 'system/message' && openStep === 0) {
      throw new BridgeError(CODES.WRITE_FAILED, `${event.type} appears outside any open step`)
    }
  }
  if (openTurn !== 0) {
    throw new BridgeError(CODES.WRITE_FAILED, `last turn ${openTurn} is still open`)
  }
  return true
}

export { SESSION_FORMAT_VERSION }
