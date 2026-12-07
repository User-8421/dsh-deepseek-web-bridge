/**
 * Durable write path.
 *
 * Two very different file targets exist here, and the plugin only owns one:
 *
 * 1. Session logs. Written by the Harness `sessionPersistence` seam under the
 *    Harness home. The plugin never opens those files; it calls create/append/
 *    flush/close and then reads the log back to verify. That location is the
 *    product's storage and cannot be moved into a workspace without making the
 *    sessions invisible to the app.
 * 2. The dedupe index. This IS plugin-owned state, so it lives inside the
 *    workspace at `<workspace>/.dsh-bridge/index.json` and every path is
 *    checked to stay under the workspace root.
 */

import { createHash } from 'node:crypto'
import path from 'node:path'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'

import { BridgeError, CODES } from './errors.js'
import { buildStaticSessionEvents, SESSION_FORMAT_VERSION } from './events.js'

const INDEX_DIR_NAME = '.dsh-bridge'
const INDEX_FILE = 'index.json'

/**
 * Workspace root the plugin is allowed to write under.
 *
 * The launcher's working directory wins; otherwise the process directory. Both
 * are absolute, so the containment check below always has a real anchor.
 *
 * @returns {string} absolute directory.
 */
export function workspaceRoot() {
  const fromEnv = process.env.DSH_WORKING_DIRECTORY
  if (fromEnv && path.isAbsolute(fromEnv)) return path.resolve(fromEnv)
  return path.resolve(process.cwd())
}

/**
 * Refuse any path that resolves outside the workspace.
 * @param {string} target - candidate path.
 * @param {string} [root] - workspace root.
 * @returns {string} the resolved path when it is inside.
 * @throws {BridgeError} with `WRITE_FAILED` when the path escapes.
 */
export function assertInsideWorkspace(target, root = workspaceRoot()) {
  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(target)
  const relative = path.relative(resolvedRoot, resolvedTarget)
  const inside = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  if (!inside) {
    throw new BridgeError(CODES.WRITE_FAILED, `refusing to write outside the workspace: ${resolvedTarget}`)
  }
  return resolvedTarget
}

/**
 * Absolute locations of the plugin-owned index.
 * @param {string} [root] - workspace root.
 * @returns {{dir: string, file: string}} checked paths.
 */
export function indexPaths(root = workspaceRoot()) {
  const dir = assertInsideWorkspace(path.join(root, INDEX_DIR_NAME), root)
  return { dir, file: assertInsideWorkspace(path.join(dir, INDEX_FILE), root) }
}

/**
 * Deterministic session id for one source conversation inside one workspace.
 *
 * The workspace is part of the identity on purpose: the same share may be
 * imported into two projects, and those are two different sessions. Hashing
 * only the share would make the second import collide with the first.
 *
 * @param {object} ir - normalized conversation.
 * @param {string} [cwd] - target workspace directory.
 * @returns {string} path-safe id.
 */
export function sessionIdFor(ir, cwd = '') {
  const digest = createHash('sha256')
    .update(`${ir.sourceKind}\u0000${ir.conversationId}\u0000${path.resolve(cwd || '.')}`)
    .digest('hex')
    .slice(0, 16)
  return `imp-${digest}`
}

/**
 * Read the dedupe index from the workspace, tolerating a missing or damaged file.
 * @param {string} [root] - workspace root.
 * @returns {Promise<Record<string, object>>} index keyed by `source:id`.
 */
export async function readIndex(root = workspaceRoot()) {
  const { file } = indexPaths(root)
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' && parsed.entries ? parsed.entries : {}
  } catch {
    return {}
  }
}

/**
 * Persist the dedupe index atomically inside the workspace.
 * @param {Record<string, object>} entries - full index.
 * @param {string} [root] - workspace root.
 * @returns {Promise<string>} index file path.
 */
export async function writeIndex(entries, root = workspaceRoot()) {
  const { dir, file } = indexPaths(root)
  for (const target of [dir, file, `${file}.tmp`]) assertInsideWorkspace(target, root)
  await mkdir(dir, { recursive: true })
  const temp = `${file}.tmp`
  await writeFile(temp, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, 'utf8')
  await rename(temp, file)
  return file
}

/**
 * Ensure the target workspace directory is a real absolute directory inside the
 * workspace root.
 * @param {string} cwd - candidate working directory.
 * @param {string} [root] - workspace root.
 * @returns {Promise<string>} resolved directory.
 */
export async function assertWorkspaceDirectory(cwd, root = workspaceRoot()) {
  if (!cwd || !path.isAbsolute(cwd)) {
    throw new BridgeError(CODES.WORKSPACE_REQUIRED, 'an absolute workspace directory is required')
  }
  let resolved
  try {
    resolved = assertInsideWorkspace(cwd, root)
  } catch {
    throw new BridgeError(CODES.WORKSPACE_REQUIRED, `workspace directory is outside the allowed root: ${root}`)
  }
  let info
  try {
    info = await stat(resolved)
  } catch {
    throw new BridgeError(CODES.WORKSPACE_REQUIRED, `workspace directory does not exist: ${resolved}`)
  }
  if (!info.isDirectory()) {
    throw new BridgeError(CODES.WORKSPACE_REQUIRED, `workspace path is not a directory: ${resolved}`)
  }
  return resolved
}

const SURFACE_TYPES = new Set([
  'system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result',
])

/**
 * Compare a stored log against the intended event list.
 * @param {object} stored - events read back from persistence.
 * @param {object[]} intended - events that were written.
 * @param {string} sessionId - session identity.
 * @throws {BridgeError} when the stored log disagrees with the intent.
 */
export function assertVerified(stored, intended, sessionId) {
  if (!Array.isArray(stored) || stored.length !== intended.length) {
    throw new BridgeError(
      CODES.VERIFY_FAILED,
      `session ${sessionId} stored ${Array.isArray(stored) ? stored.length : 'no'} events, expected ${intended.length}`,
    )
  }
  const last = stored[stored.length - 1]
  const expectedLast = intended[intended.length - 1]
  if (!last || last.type !== expectedLast.type) {
    throw new BridgeError(CODES.VERIFY_FAILED, `session ${sessionId} tail is ${last?.type ?? 'missing'}`)
  }
  const users = stored.filter((event) => event.type === 'user/message').length
  const expectedUsers = intended.filter((event) => event.type === 'user/message').length
  if (users !== expectedUsers) {
    throw new BridgeError(CODES.VERIFY_FAILED, `session ${sessionId} stored ${users} user messages, expected ${expectedUsers}`)
  }
  // The v4 surface keeps the first `system/message` as a protected head. A log
  // whose surface starts with anything else can still be read, but the first
  // resumed turn appends a system node after that head-less surface and the
  // reader then rejects the whole log
  // ("system/message requires a protected first surface head").
  const firstSurface = stored.find((event) => SURFACE_TYPES.has(event.type))
  if (firstSurface?.type !== 'system/message') {
    throw new BridgeError(
      CODES.VERIFY_FAILED,
      `session ${sessionId} has no protected system head (first surface event is ${firstSurface?.type ?? 'none'})`,
    )
  }
}

/**
 * Join an imported session to the Workspace registered at its directory.
 *
 * The sidebar renders a Workspace's own `sessionIds`, and a log written
 * straight to `sessionPersistence` belongs to no Workspace — so the app cannot
 * list it even though the file is valid. The official schedule plugin joins the
 * Sessions it creates through the same registry seam (`resolveByPath` →
 * `attachSession`); this does the same for imported ones. A failure here never
 * invalidates the write, so it is reported instead of thrown.
 *
 * @param {object} ctx - plugin context exposing `get()`.
 * @param {string} sessionId - imported session identity.
 * @param {string} cwd - workspace directory the session was written under.
 * @returns {Promise<{attached: boolean, already?: boolean, workspaceId?: string, workspaceTitle?: string, reason?: string}>} attachment outcome.
 */
export async function attachToWorkspace(ctx, sessionId, cwd) {
  const registry = ctx?.get?.('workspaceRegistry')
  if (!registry || typeof registry.resolveByPath !== 'function') {
    return { attached: false, reason: 'workspaceRegistry is not composed' }
  }
  let workspace
  try {
    workspace = await registry.resolveByPath(cwd)
  } catch (error) {
    return { attached: false, reason: `resolveByPath failed: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (!workspace || typeof workspace.attachSession !== 'function') {
    return { attached: false, reason: `no Workspace is registered at ${cwd}` }
  }
  if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) {
    return { attached: true, already: true, workspaceId: workspace.id, workspaceTitle: workspace.title }
  }
  try {
    await workspace.attachSession(sessionId)
  } catch (error) {
    return {
      attached: false,
      workspaceId: workspace.id,
      workspaceTitle: workspace.title,
      reason: `attachSession failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  return { attached: true, already: false, workspaceId: workspace.id, workspaceTitle: workspace.title }
}

/**
 * Write one conversation as a durable static session.
 * @param {object} ctx - plugin context exposing `sessionPersistence`.
 * @param {object} ir - normalized conversation.
 * @param {object} options - write options.
 * @param {string} options.cwd - target workspace directory (must be inside the workspace root).
 * @param {boolean} [options.markImportedAsSeed] - append the seed-end marker.
 * @param {number} [options.maxTurns] - keep at most this many turns.
 * @returns {Promise<{sessionId: string, turns: number, droppedTail: boolean, path?: string}>} result.
 */
export async function importConversation(ctx, ir, options) {
  const store = ctx.get('sessionPersistence')
  if (!store) throw new BridgeError(CODES.PERSISTENCE_UNAVAILABLE, 'sessionPersistence is not composed')
  const root = options.workspaceRoot ?? workspaceRoot()
  const cwd = await assertWorkspaceDirectory(options.cwd, root)

  const sessionId = options.sessionId ?? sessionIdFor(ir, cwd)
  const built = buildStaticSessionEvents(ir, {
    markImportedAsSeed: options.markImportedAsSeed !== false,
    maxTurns: options.maxTurns,
    sessionId,
    now: ir.createdAt ?? Date.now(),
  })
  const createdAt = ir.createdAt ?? built.events[0]?.time ?? Date.now()
  const header = {
    version: SESSION_FORMAT_VERSION,
    id: sessionId,
    createdAt,
    cwd,
    isSeeded: false,
  }

  let handle
  try {
    handle = await store.create(header)
    await handle.append(built.events)
    await handle.flush()
  } catch (error) {
    if (error instanceof BridgeError) throw error
    const code = error?.name === 'SessionAlreadyExistsError' ? CODES.ALREADY_IMPORTED : CODES.WRITE_FAILED
    throw new BridgeError(code, error instanceof Error ? error.message : String(error))
  } finally {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // A close failure after a successful flush does not invalidate the log.
      }
    }
  }

  let path
  try {
    const reader = await store.open(sessionId, 'read')
    const result = await reader.read()
    await reader.close()
    assertVerified(result.events ?? [], built.events, sessionId)
    const snapshot = await store.stat?.(sessionId)
    path = snapshot?.location?.path
  } catch (error) {
    if (error instanceof BridgeError) throw error
    throw new BridgeError(CODES.VERIFY_FAILED, error instanceof Error ? error.message : String(error))
  }

  const workspace = await attachToWorkspace(ctx, sessionId, cwd)

  return { sessionId, turns: built.turns, droppedTail: built.droppedTail, path, workspace }
}
