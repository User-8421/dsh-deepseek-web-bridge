/**
 * Session-format compatibility constants.
 *
 * Everything the bridge assumes about the installed Harness lives here so a
 * future format change is a single-file edit. These values were verified
 * against DSH 0.2.2-rc.2 with a write/read/restore spike.
 */

/** Logical session log format the writer produces. */
export const SESSION_FORMAT_VERSION = 4

/** Provider/model attributed to imported assistant turns. */
export const IMPORT_PROVIDER = 'deepseek'
export const IMPORT_MODEL = 'deepseek-chat'

/** Marker that closes the imported static prefix. */
export const END_SEED_ENABLED_DEFAULT = true

/**
 * Capability probe result: does the composed profile expose the services this
 * plugin needs? Returns a short list of missing service names.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @returns {string[]} missing service names, empty when ready.
 */
export function missingServices(ctx) {
  const missing = []
  if (!ctx.get('sessionPersistence')) missing.push('sessionPersistence')
  if (!ctx.get('sessionQuery')) missing.push('sessionQuery')
  return missing
}
