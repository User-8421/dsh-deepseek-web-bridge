/**
 * Offline unit checks for the Workspace attachment seam.
 *
 * The sidebar renders a Workspace's own `sessionIds`, so an imported log that
 * was written straight to persistence is invisible until it is attached. These
 * checks pin the failure modes (no registry, no Workspace, registry refusing
 * the join) and the idempotent success path. Run with:
 *   ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" test/attach.mjs
 */

import assert from 'node:assert/strict'

import { attachToWorkspace } from '../lib/writer.js'

const cwd = 'E:\\AI\\Deepseek\\工作区10号'

/** @param {unknown} registry - fake registry, or undefined for an unmounted one. */
const fakeCtx = (registry) => ({ get: (name) => (name === 'workspaceRegistry' ? registry : undefined) })

/** @param {object} [overrides] - workspace fields to override. */
function fakeWorkspace(overrides = {}) {
  const calls = []
  return {
    calls,
    id: 'ws-1',
    title: '工作区10号',
    sessionIds: [],
    async attachSession(sessionId) {
      calls.push(sessionId)
      this.sessionIds.push(sessionId)
    },
    ...overrides,
  }
}

// 1. Service absent: report, never throw.
const none = await attachToWorkspace(fakeCtx(undefined), 'imp-1', cwd)
assert.equal(none.attached, false)
assert.match(none.reason, /workspaceRegistry is not composed/u)

// 2. Directory not registered as a Workspace.
const missing = await attachToWorkspace(fakeCtx({ async resolveByPath() { return undefined } }), 'imp-1', cwd)
assert.equal(missing.attached, false)
assert.match(missing.reason, /no Workspace is registered/u)

// 3. Normal join passes the session directory through and attaches once.
const workspace = fakeWorkspace()
const joined = await attachToWorkspace(fakeCtx({
  async resolveByPath(requested) {
    assert.equal(requested, cwd)
    return workspace
  },
}), 'imp-1', cwd)
assert.equal(joined.attached, true)
assert.equal(joined.already, false)
assert.equal(joined.workspaceTitle, '工作区10号')
assert.deepEqual(workspace.calls, ['imp-1'])

// 4. Already joined: idempotent, no second attach.
const again = await attachToWorkspace(fakeCtx({ async resolveByPath() { return workspace } }), 'imp-1', cwd)
assert.equal(again.attached, true)
assert.equal(again.already, true)
assert.deepEqual(workspace.calls, ['imp-1'])

// 5. The registry refuses: surfaced as a reason, not an exception.
const broken = fakeWorkspace({ async attachSession() { throw new Error('registry write failed') } })
const refused = await attachToWorkspace(fakeCtx({ async resolveByPath() { return broken } }), 'imp-2', cwd)
assert.equal(refused.attached, false)
assert.match(refused.reason, /registry write failed/u)

// 6. Path resolution throws.
const threw = await attachToWorkspace(fakeCtx({ async resolveByPath() { throw new Error('bad path') } }), 'imp-3', cwd)
assert.equal(threw.attached, false)
assert.match(threw.reason, /resolveByPath failed: bad path/u)

console.log('attach: 6 checks passed')
