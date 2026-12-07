/**
 * Error vocabulary shared by the Host half and the browser panel.
 * Every message that reaches a user carries one of these codes.
 */

export const CODES = Object.freeze({
  // transport / credentials
  TOKEN_MISSING: 'TOKEN_MISSING',
  TOKEN_INVALID: 'TOKEN_INVALID',
  TOKEN_DISABLED: 'TOKEN_DISABLED',
  RATE_LIMITED: 'RATE_LIMITED',
  NETWORK_FAILED: 'NETWORK_FAILED',
  // source parsing
  SOURCE_UNAVAILABLE: 'SOURCE_UNAVAILABLE',
  SHARE_NOT_FOUND: 'SHARE_NOT_FOUND',
  SHARE_INCOMPLETE: 'SHARE_INCOMPLETE',
  PARSE_FAILED: 'PARSE_FAILED',
  EMPTY_CONVERSATION: 'EMPTY_CONVERSATION',
  FORMAT_UNSUPPORTED: 'FORMAT_UNSUPPORTED',
  // import
  ALREADY_IMPORTED: 'ALREADY_IMPORTED',
  WORKSPACE_REQUIRED: 'WORKSPACE_REQUIRED',
  PERSISTENCE_UNAVAILABLE: 'PERSISTENCE_UNAVAILABLE',
  WRITE_FAILED: 'WRITE_FAILED',
  VERIFY_FAILED: 'VERIFY_FAILED',
  LIMIT_EXCEEDED: 'LIMIT_EXCEEDED',
  INTERNAL: 'INTERNAL',
})

/** A user-facing bridge failure with a stable code. */
export class BridgeError extends Error {
  /**
   * @param {string} code - one of {@link CODES}.
   * @param {string} detail - short human-readable reason.
   */
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'BridgeError'
    this.code = code
    this.detail = detail ?? ''
  }
}

/**
 * Wrap an unknown thrown value as a BridgeError without losing the original.
 * @param {unknown} error - thrown value.
 * @param {string} fallbackCode - code used when the value is not a BridgeError.
 * @param {string} fallbackDetail - detail used when the value carries no message.
 * @returns {BridgeError} the wrapped failure.
 */
export function asBridgeError(error, fallbackCode = CODES.INTERNAL, fallbackDetail = '') {
  if (error instanceof BridgeError) return error
  const detail = error instanceof Error ? error.message : String(error ?? '')
  return new BridgeError(fallbackCode, detail || fallbackDetail)
}
