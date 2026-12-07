/**
 * Cross-workspace isolation.
 *
 * One Harness process serves every workspace, so the same share may be imported
 * into two projects. This test mounts a single persistence backend (the "one
 * process" case), imports the same conversation into two directories, and checks
 * that the sessions, the returned ids, and the dedupe indexes stay independent.
 *
 * Run with:
 *   ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" test/multi-workspace.mjs
 */

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const installDir = process.env.DSH_INSTALL_DIR
const requireFromDsh = createRequire(path.join(installDir, 'package.json'))
const load = (specifier) => import(pathToFileURL(requireFromDsh.resolve(specifier)).href)

const cordis = await load('@deepseek-ai/cordis')
const jsonl = await load('@deepseek-ai/dsh-session-persistence-jsonl')

const { importConversation, readIndex, writeIndex } = await import('../lib/writer.js')
const { makeConversation } = await import('../lib/ir.js')
const { BridgeError, CODES } = await import('../lib/errors.js')

const Context = cordis.Context ?? cordis.default?.Context
const root = await mkdtemp(path.join(tmpdir(), 'dsh-bridge-multi-'))
const workspaceA = path.join(root, 'workspace-a')
const workspaceB = path.join(root, 'workspace-b')
await mkdir(workspaceA, { recursive: true })
await mkdir(workspaceB, { recursive: true })

const ctx = new Context()
await ctx.plugin(jsonl, { root, compression: 'zstd' }).await()
const store = ctx.get('sessionPersistence')
assert.ok(store, 'sessionPersistence backend mounted')
const fakeCtx = { get: (name) => (name === 'sessionPersistence' ? store : undefined) }

const ir = makeConversation({
  sourceKind: 'share',
  conversationId: 'shared-once',
  title: '同一个分享',
  createdAt: Date.parse('2026-03-04T05:06:07Z'),
  messages: [
    { role: 'user', text: '共享的第一问', createdAt: Date.parse('2026-03-04T05:06:07Z') },
    { role: 'assistant', text: '共享的第一答', createdAt: Date.parse('2026-03-04T05:07:00Z') },
  ],
})

const a = await importConversation(fakeCtx, ir, { cwd: workspaceA, workspaceRoot: workspaceA })
const b = await importConversation(fakeCtx, ir, { cwd: workspaceB, workspaceRoot: workspaceB })
console.log('A:', a.sessionId, 'turns:', a.turns)
console.log('B:', b.sessionId, 'turns:', b.turns)

assert.notEqual(a.sessionId, b.sessionId, 'the same share in two workspaces must not share a session id')
assert.ok(a.sessionId.startsWith('imp-') && b.sessionId.startsWith('imp-'))

for (const id of [a.sessionId, b.sessionId]) {
  const reader = await store.open(id, 'read')
  const read = await reader.read()
  await reader.close()
  assert.equal(read.events.length > 0, true, `session ${id} should contain events`)
}

// Re-importing into the SAME workspace still collides.
let collided = false
try {
  await importConversation(fakeCtx, ir, { cwd: workspaceA, workspaceRoot: workspaceA })
} catch (error) {
  collided = error instanceof BridgeError && error.code === CODES.ALREADY_IMPORTED
  console.log('same-workspace re-import rejected:', error.code ?? error.name)
}
assert.equal(collided, true, 'the same share in one workspace must stay deduplicated')

// Dedupe indexes are per workspace.
const key = `${ir.sourceKind}:${ir.conversationId}`
await writeIndex({ [key]: { sessionId: a.sessionId, title: ir.title, importedAt: new Date().toISOString(), turns: a.turns } }, workspaceA)
const indexA = await readIndex(workspaceA)
const indexB = await readIndex(workspaceB)
console.log('index A keys:', Object.keys(indexA).length, 'index B keys:', Object.keys(indexB).length)
assert.equal(indexA[key]?.sessionId, a.sessionId)
assert.equal(indexB[key], undefined, 'workspace B must not inherit workspace A\'s index')

await rm(root, { recursive: true, force: true })
console.log('\nmulti-workspace isolation passed')
