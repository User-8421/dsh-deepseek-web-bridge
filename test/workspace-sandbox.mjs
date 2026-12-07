/**
 * 工作区沙箱验证：所有插件自有的文件写入都必须落在工作区内。
 *
 * 覆盖路径逃逸拒绝、索引位置、读写一致性、工作区目录校验。
 */

import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import {
  workspaceRoot, assertInsideWorkspace, indexPaths, readIndex, writeIndex, assertWorkspaceDirectory,
} from '../lib/writer.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`ok ${passed} - ${label}`) }

const root = await mkdtemp(path.join(tmpdir(), 'dsh-sandbox-'))

await check('默认工作区根是绝对路径', async () => {
  assert.equal(path.isAbsolute(workspaceRoot()), true)
})

await check('索引固定在 <工作区>/.dsh-bridge/index.json', async () => {
  const paths = indexPaths(root)
  assert.equal(paths.dir, path.join(root, '.dsh-bridge'))
  assert.equal(paths.file, path.join(root, '.dsh-bridge', 'index.json'))
  assert.equal(assertInsideWorkspace(paths.file, root), paths.file)
})

await check('拒绝 ../ 逃逸', async () => {
  assert.throws(() => assertInsideWorkspace(path.join(root, '..', 'evil.json'), root), /WRITE_FAILED/u)
})

await check('拒绝绝对路径逃逸到系统目录', async () => {
  assert.throws(() => assertInsideWorkspace('C:\\Windows\\evil.json', root), /WRITE_FAILED/u)
})

await check('拒绝用前缀相似的兄弟目录', async () => {
  const sibling = `${root}-evil`
  assert.throws(() => assertInsideWorkspace(path.join(sibling, 'x.json'), root), /WRITE_FAILED/u)
})

await check('索引写入落在工作区内并可读回', async () => {
  const entries = { 'share:share-abc': { sessionId: 'imp-1', title: 't', turns: 2 } }
  const file = await writeIndex(entries, root)
  assert.equal(path.relative(root, file).startsWith('..'), false, '索引必须写在工作区内')
  assert.equal(file, path.join(root, '.dsh-bridge', 'index.json'))
  const back = await readIndex(root)
  assert.deepEqual(back, entries)
  const raw = await readFile(file, 'utf8')
  assert.match(raw, /share:share-abc/u)
})

await check('索引不存在时返回空对象而不是抛错', async () => {
  const empty = path.join(root, 'nested-workspace')
  await mkdir(empty, { recursive: true })
  assert.deepEqual(await readIndex(empty), {})
})

await check('损坏的索引被当作空索引', async () => {
  const broken = path.join(root, 'broken-workspace')
  await mkdir(path.join(broken, '.dsh-bridge'), { recursive: true })
  await writeFile(path.join(broken, '.dsh-bridge', 'index.json'), '{ not json', 'utf8')
  assert.deepEqual(await readIndex(broken), {})
})

await check('工作区目录校验接受区内目录', async () => {
  const inside = path.join(root, 'work')
  await mkdir(inside, { recursive: true })
  assert.equal(await assertWorkspaceDirectory(inside, root), inside)
})

await check('工作区目录校验拒绝区外目录', async () => {
  await assert.rejects(() => assertWorkspaceDirectory(path.join(root, '..'), root), /WORKSPACE_REQUIRED/u)
})

await check('工作区目录校验拒绝不存在的路径', async () => {
  await assert.rejects(() => assertWorkspaceDirectory(path.join(root, 'nope'), root), /WORKSPACE_REQUIRED/u)
})

await check('工作区目录校验拒绝文件', async () => {
  const file = path.join(root, 'a-file.txt')
  await writeFile(file, 'x', 'utf8')
  await assert.rejects(() => assertWorkspaceDirectory(file, root), /WORKSPACE_REQUIRED/u)
})

await rm(root, { recursive: true, force: true })
console.log(`\n${passed} checks passed`)
