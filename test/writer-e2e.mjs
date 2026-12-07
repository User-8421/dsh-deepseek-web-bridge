/**
 * End-to-end write verification without installing the plugin.
 *
 * Mounts the real JSONL persistence backend in a temporary root, hands
 * `importConversation` a minimal fake context, and verifies the durable log and
 * the derived model history. Run with:
 *   ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" test/writer-e2e.mjs
 */

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const installDir = process.env.DSH_INSTALL_DIR
const requireFromDsh = createRequire(path.join(installDir, 'package.json'))
const load = (s) => import(pathToFileURL(requireFromDsh.resolve(s)).href)

const cordis = await load('@deepseek-ai/cordis')
const jsonl = await load('@deepseek-ai/dsh-session-persistence-jsonl')
const session = await load('@deepseek-ai/dsh-session')

const { importConversation, sessionIdFor } = await import('../lib/writer.js')
const { makeConversation } = await import('../lib/ir.js')

const Context = cordis.Context ?? cordis.default?.Context
const root = await mkdtemp(path.join(tmpdir(), 'dsh-bridge-e2e-'))
const workspace = process.env.DSH_IMPORT_TEST_CWD ?? process.cwd()

const ctx = new Context()
await ctx.plugin(jsonl, { root, compression: 'zstd' }).await()
const store = ctx.get('sessionPersistence')
assert.ok(store, 'sessionPersistence backend mounted')

const fakeCtx = { get: (name) => (name === 'sessionPersistence' ? store : undefined) }

const ir = makeConversation({
  sourceKind: 'web-token',
  conversationId: 'e2e-conv-1',
  title: '网页端的调试记录',
  createdAt: Date.parse('2026-01-02T03:04:05Z'),
  messages: [
    { role: 'user', text: '第一问：索引为什么失效？', createdAt: Date.parse('2026-01-02T03:04:05Z') },
    { role: 'assistant', text: '第一答：因为没有命中前缀。', createdAt: Date.parse('2026-01-02T03:05:00Z') },
    { role: 'user', text: '第二问：那要怎么改？', createdAt: Date.parse('2026-01-02T03:06:00Z') },
    { role: 'assistant', text: '第二答：把条件列放在最左侧。', createdAt: Date.parse('2026-01-02T03:07:00Z') },
  ],
})

const result = await importConversation(fakeCtx, ir, { cwd: workspace, workspaceRoot: workspace })
console.log('import result:', JSON.stringify(result))
assert.equal(result.turns, 2)
assert.equal(result.sessionId, sessionIdFor(ir, workspace))
assert.ok(result.path && result.path.endsWith('.zstd'), `unexpected artifact path: ${result.path}`)

// Read the durable log back through the seam and replay it through the reader.
const reader = await store.open(result.sessionId, 'read')
const read = await reader.read()
await reader.close()
const stored = read.events
console.log('stored events:', stored.length, 'state:', read.eventState)

const header = {
  version: session.SESSION_FORMAT_VERSION,
  id: result.sessionId,
  createdAt: ir.createdAt,
  cwd: workspace,
  isSeeded: false,
}
const restored = session.Session.fromRestore(
  session.SessionId(result.sessionId),
  stored,
  header,
  session.SessionLogOffset(0),
  read.eventState ?? 'detached',
  [],
)
const messages = restored.deriveMessages()
console.log('derived messages:', messages.length, messages.map((m) => m.role).join(','))
assert.equal(messages.length, 4)
assert.equal(messages[0].role, 'user')
assert.equal(messages[3].role, 'assistant')
assert.match(messages[0].content[0].text, /索引为什么失效/u)

// A second import of the same source must collide instead of duplicating.
let collided = false
try {
  await importConversation(fakeCtx, ir, { cwd: workspace, workspaceRoot: workspace })
} catch (error) {
  collided = true
  console.log('second import rejected with:', error.code ?? error.name)
}
assert.equal(collided, true, 're-importing the same conversation must fail loudly')

await rm(root, { recursive: true, force: true })
console.log('\nwriter e2e passed')
