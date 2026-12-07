/**
 * Minimal JSON-over-HTTP helper for the web sources.
 *
 * Redirects are refused, response bodies are bounded, and every failure becomes
 * a BridgeError with a stable code. No credential is ever echoed in a message.
 */

import { BridgeError, CODES } from './errors.js'

const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024

/**
 * Read a response body with a hard byte cap.
 * @param {Response} response - fetch response.
 * @param {number} maxBytes - byte budget.
 * @returns {Promise<string>} decoded text.
 */
async function readBounded(response, maxBytes) {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        throw new BridgeError(CODES.LIMIT_EXCEEDED, `response larger than ${maxBytes} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8').decode(merged)
}

/**
 * GET one JSON document.
 * @param {string} url - absolute URL.
 * @param {object} [options] - request options.
 * @param {string} [options.token] - bearer token for account endpoints.
 * @param {number} [options.timeoutMs] - deadline.
 * @param {number} [options.maxBytes] - body cap.
 * @param {AbortSignal} [options.signal] - caller cancellation.
 * @param {string} [options.userAgent] - override.
 * @returns {Promise<unknown>} parsed JSON.
 */
export async function getJson(url, options = {}) {
  const {
    token, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES, signal, userAgent,
  } = options
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
  const onAbort = () => controller.abort(signal.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const headers = {
      accept: 'application/json',
      'user-agent': userAgent ?? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) deepseek-bridge',
    }
    if (token) headers.authorization = `Bearer ${token}`
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      headers,
      signal: controller.signal,
    })
    if (response.status === 429) {
      throw new BridgeError(CODES.RATE_LIMITED, 'the web service is rate limiting this account')
    }
    if (response.status === 401 || response.status === 403) {
      throw new BridgeError(CODES.TOKEN_INVALID, `web service rejected the credential (HTTP ${response.status})`)
    }
    if (!response.ok) {
      throw new BridgeError(CODES.SOURCE_UNAVAILABLE, `web service answered HTTP ${response.status}`)
    }
    const text = await readBounded(response, maxBytes)
    try {
      return JSON.parse(text)
    } catch {
      throw new BridgeError(CODES.PARSE_FAILED, 'web service answered non-JSON content')
    }
  } catch (error) {
    if (error instanceof BridgeError) throw error
    if (controller.signal.aborted && !(signal?.aborted)) {
      throw new BridgeError(CODES.NETWORK_FAILED, 'request timed out')
    }
    throw new BridgeError(CODES.NETWORK_FAILED, error instanceof Error ? error.message : 'request failed')
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * DeepSeek web endpoints use a `{ code, msg, data }` envelope with the payload
 * under `data.biz_data`. Return the payload or fail with the service's reason.
 * @param {unknown} envelope - decoded body.
 * @param {string} what - operation name for diagnostics.
 * @returns {unknown} `data.biz_data`.
 */
export function unwrapBizData(envelope, what) {
  if (!envelope || typeof envelope !== 'object') {
    throw new BridgeError(CODES.PARSE_FAILED, `${what}: empty response`)
  }
  const code = envelope.code ?? 0
  if (code !== 0) {
    if (code === 40003 || code === 40001 || code === 401) {
      throw new BridgeError(CODES.TOKEN_INVALID, `${what}: ${envelope.msg ?? code}`)
    }
    throw new BridgeError(CODES.SOURCE_UNAVAILABLE, `${what}: ${envelope.msg ?? code}`)
  }
  const data = envelope.data
  if (!data || typeof data !== 'object') {
    throw new BridgeError(CODES.PARSE_FAILED, `${what}: missing data`)
  }
  const bizCode = data.biz_code
  if (bizCode !== undefined && bizCode !== 0) {
    if (bizCode === 1) throw new BridgeError(CODES.SHARE_NOT_FOUND, `${what}: ${data.biz_msg ?? 'not found'}`)
    throw new BridgeError(CODES.SOURCE_UNAVAILABLE, `${what}: ${data.biz_msg ?? bizCode}`)
  }
  return data.biz_data
}
