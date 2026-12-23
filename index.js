/**
 * dsh-deepseek-web-bridge — Host half.
 *
 * Imports DeepSeek web conversations into the Harness as durable, resumable
 * sessions. Every write goes through the published `sessionPersistence` seam and
 * is read back for verification; nothing rewrites an existing session.
 */

import { appendFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { BridgeError, CODES, asBridgeError } from './lib/errors.js'
import { conversationFromText } from './lib/sources/paste.js'
import { readSharedConversation, parseShareId } from './lib/sources/share.js'
import { listAccountConversations, readAccountConversation } from './lib/sources/web-token.js'
import { applySelection, conversationBytes } from './lib/ir.js'
import { importConversation, readIndex, writeIndex, attachToWorkspace } from './lib/writer.js'
import { sessionEventsToMarkdown } from './lib/markdown.js'
import {
  listForPicker, loadSelectedConversation, loadConversation, formatPickerPage,
} from './lib/browse.js'

export const name = 'deepseek-bridge'

/**
 * Startup breadcrumb.
 *
 * The Host gives no log sink here, and "plugin is active" says nothing about
 * whether the service callbacks actually ran. One line per mount step next to
 * the package makes a missing command diagnosable instead of a guess.
 *
 * @param {string} step - what happened.
 */
function trace(step) {
  try {
    appendFileSync(new URL('./.bridge-apply.log', import.meta.url), `${new Date().toISOString()} ${step}\n`)
  } catch {
    // Diagnostics must never break the Host half.
  }
}

const ROUTE_PREFIX = '/api/__dsh-deepseek-web-bridge'
const MAX_TEXT_BYTES = 8 * 1024 * 1024

/**
 * In-memory per-session scratch: the web token and the last picker page.
 *
 * The token deliberately lives only here. It is never written to disk, never
 * logged, and never echoed in a command result; `/bridge-token` is registered
 * with `recordInput: false` so the value does not enter the session log either.
 */
const runtime = new Map()

/**
 * Scratch slot for one session.
 * @param {{session?: {id?: string}}} agent - receiving agent, when available.
 * @returns {{token?: string, page?: object[]}} slot.
 */
function slotOf(agent) {
  const key = agent?.session?.id ?? 'shared'
  let slot = runtime.get(key)
  if (!slot) {
    slot = {}
    runtime.set(key, slot)
  }
  return slot
}

/**
 * Working directory of the session that ran the command.
 *
 * This must come from the Agent, never from the process: one Harness process
 * serves every workspace, so `process.cwd()` is the launch directory and using
 * it would file an import under the wrong project (and share one dedupe index
 * across all workspaces).
 *
 * @param {object} ctx - plugin context.
 * @param {object} agent - receiving agent.
 * @returns {Promise<string>} absolute working directory.
 */
async function resolveSessionCwd(ctx, agent) {
  const service = ctx.get('workingDirectory')
  if (service && typeof service.ensure === 'function' && agent) {
    try {
      const cwd = await service.ensure(agent)
      if (typeof cwd === 'string' && path.isAbsolute(cwd)) return cwd
    } catch {
      // Fall through to the process directory so the command still reports a
      // usable failure instead of throwing before it can explain itself.
    }
  }
  const fromEnv = process.env.DSH_WORKING_DIRECTORY
  return fromEnv && path.isAbsolute(fromEnv) ? fromEnv : process.cwd()
}

/**
 * Decode one JSON request body with a size cap.
 * @param {Request} request - incoming request.
 * @returns {Promise<object>} parsed body.
 */
async function readJsonBody(request) {
  const text = await request.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    throw new BridgeError(CODES.LIMIT_EXCEEDED, 'request body too large')
  }
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new BridgeError(CODES.PARSE_FAILED, 'request body is not valid JSON')
  }
}

/**
 * Answer one request with a JSON envelope; never leak a credential.
 * @param {() => Promise<object>} work - operation.
 * @returns {Promise<Response>} HTTP response.
 */
async function jsonAnswer(work) {
  try {
    return new Response(JSON.stringify({ ok: true, ...(await work()) }), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  } catch (error) {
    const failure = asBridgeError(error)
    return new Response(JSON.stringify({ ok: false, code: failure.code, message: failure.detail || failure.message }), {
      status: failure.code === CODES.TOKEN_MISSING || failure.code === CODES.TOKEN_INVALID ? 401 : 400,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
}

/**
 * Build one IR conversation from a request payload.
 * @param {object} body - request body.
 * @returns {Promise<object>} IR conversation.
 */
async function resolveConversation(body) {
  if (body.shareUrl) return readSharedConversation(body.shareUrl)
  if (body.token && body.conversationId) {
    return readAccountConversation(body.token, String(body.conversationId), {
      includeReasoning: body.includeReasoning === true,
    })
  }
  if (typeof body.text === 'string' && body.text.trim()) {
    return conversationFromText(body.text)
  }
  if (typeof body.filePath === 'string' && body.filePath.trim()) {
    const text = await readFile(path.resolve(body.filePath), 'utf8')
    return conversationFromText(text)
  }
  throw new BridgeError(CODES.SOURCE_UNAVAILABLE, 'no importable source in the request')
}

/**
 * Summarize one conversation for a preview response.
 * @param {object} ir - normalized conversation.
 * @returns {object} JSON-safe summary.
 */
function summarize(ir) {
  const questions = ir.messages.filter((message) => message.role === 'user')
  return {
    sourceKind: ir.sourceKind,
    conversationId: ir.conversationId,
    title: ir.title,
    turns: questions.length,
    bytes: conversationBytes(ir),
    firstPrompt: questions[0]?.text.slice(0, 120) ?? '',
    lastPrompt: questions[questions.length - 1]?.text.slice(-120) ?? '',
  }
}

/**
 * Import already-resolved IR conversations, honoring the dedupe index.
 * @param {object} ctx - plugin context.
 * @param {object} body - request body.
 * @returns {Promise<object>} report.
 */
async function runImport(ctx, body) {
  const cwd = String(body.cwd ?? '').trim()
  if (!cwd) throw new BridgeError(CODES.WORKSPACE_REQUIRED, 'select a workspace directory first')
  const sources = Array.isArray(body.conversations) ? body.conversations.slice(0, 50) : null
  if (!sources || sources.length === 0) {
    throw new BridgeError(CODES.SOURCE_UNAVAILABLE, 'nothing selected to import')
  }

  const index = await readIndex(cwd)
  const results = []
  for (const source of sources) {
    try {
      const ir = await resolveConversation(source)
      const selected = applySelection(ir, {
        maxTurns: body.maxTurns,
        tailTurns: body.tailTurns,
        keyword: body.keyword ?? '',
      })
      if (!selected) {
        results.push({ conversationId: ir.conversationId, skipped: 'empty-after-selection' })
        continue
      }
      const key = `${selected.sourceKind}:${selected.conversationId}`
      const existing = index[key]
      if (existing && !body.force) {
        const attached = await attachToWorkspace(ctx, existing.sessionId, cwd)
        results.push({
          conversationId: selected.conversationId,
          skipped: CODES.ALREADY_IMPORTED,
          sessionId: existing.sessionId,
          attached: attached.attached,
          workspaceTitle: attached.workspaceTitle,
          attachReason: attached.reason,
        })
        continue
      }
      const written = await importConversation(ctx, selected, {
        cwd,
        workspaceRoot: cwd,
        markImportedAsSeed: body.markImportedAsSeed !== false,
        maxTurns: body.maxTurns,
      })
      index[key] = {
        sessionId: written.sessionId,
        title: selected.title,
        importedAt: new Date().toISOString(),
        turns: written.turns,
      }
      results.push({
        conversationId: selected.conversationId,
        sessionId: written.sessionId,
        title: selected.title,
        turns: written.turns,
        path: written.path,
        attached: written.workspace?.attached === true,
        workspaceTitle: written.workspace?.workspaceTitle,
        attachReason: written.workspace?.reason,
      })
    } catch (error) {
      const failure = asBridgeError(error)
      results.push({ conversationId: source.conversationId, error: failure.code, message: failure.detail })
    }
  }
  await writeIndex(index, cwd)
  return { results }
}

/**
 * Mount the Host half.
 * @param {object} ctx - Cordis context.
 */
export function apply(ctx) {
  trace('apply:start')
  // 服务尚未组合时 ctx.get() 返回 undefined，用 if 守卫会静默跳过且永不重试——
  // 重启后加载顺序一变就复现「命令消失」。函数级 ctx.inject 在服务可用时回调一次。
  ctx.inject(['connection'], (connCtx) => {
    trace('connection:injected')
    const connection = connCtx.connection
    if (!connection?.fetch || typeof connection.fetch.register !== 'function') return
    const routes = [
      {
        path: `${ROUTE_PREFIX}/list`,
        handler: (body) => listForPicker(String(body.token ?? ''), {
          keyword: body.keyword ?? '',
          offset: Number(body.offset) || 0,
          limit: Number(body.limit) || 30,
        }),
      },
      {
        path: `${ROUTE_PREFIX}/preview`,
        handler: async (body) => {
          if (body.token && body.conversationId) {
            const loaded = await loadSelectedConversation(String(body.token), String(body.conversationId), {
              tailTurns: Number(body.tailTurns) || undefined,
              includeReasoning: body.includeReasoning === true,
            })
            return {
              preview: {
                ...summarize(loaded.ir),
                totalTurns: loaded.totalTurns,
                keptTurns: loaded.keptTurns,
              },
            }
          }
          const ir = await resolveConversation(body)
          return { preview: summarize(ir) }
        },
      },
      {
        path: `${ROUTE_PREFIX}/import`,
        handler: (body) => runImport(ctx, body),
      },
      {
        path: `${ROUTE_PREFIX}/export`,
        handler: async (body) => {
          const sessionId = String(body.sessionId ?? '').trim()
          if (!sessionId) throw new BridgeError(CODES.SOURCE_UNAVAILABLE, 'sessionId is required')
          const query = ctx.get('sessionQuery')
          if (!query) throw new BridgeError(CODES.PERSISTENCE_UNAVAILABLE, 'sessionQuery is not composed')
          const events = await query.readSession(sessionId)
          const mode = body.mode === 'transcript' || body.mode === 'digest' ? body.mode : 'continue'
          return sessionEventsToMarkdown(events, { mode, title: body.title })
        },
      },
    ]
    for (const route of routes) {
      ctx.effect(() => connection.fetch.register({
        path: route.path,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => jsonAnswer(async () => route.handler(await readJsonBody(request))),
      }), `deepseek-bridge: ${route.path}`)
    }
  })

  ctx.inject(['commands'], (cmdCtx) => {
    trace('commands:injected')
    const commands = cmdCtx.commands
    if (!commands || typeof commands.register !== 'function') {
      trace('commands:unusable')
      return
    }
    ctx.effect(() => commands.register({
      name: 'bridge-share',
      description: 'Import a whole DeepSeek share as a session (all turns by default; add a number to keep only the latest N)',
      input: { hint: '<分享链接|share id> [只取最近 N 轮]' },
      handler: async ({ rawInput, agent }) => {
        const parts = String(rawInput ?? '').trim().split(/\s+/u).filter(Boolean)
        if (parts.length === 0) {
          return {
            kind: 'error',
            text: '用法：/bridge-share <分享链接>\n默认导入全部轮次；只想取最近 N 轮时再加一个数字，例如 /bridge-share <链接> 10。',
          }
        }
        const turnArg = Number(parts[1])
        // 默认全量导入：只截尾部曾导致「标题是 A、正文是 A 的最后 20 轮」的错位。
        const tailTurns = Number.isFinite(turnArg) && turnArg > 0 ? turnArg : undefined
        try {
          const loaded = await loadConversation({ kind: 'share', shareId: parts[0] }, { tailTurns })
          const cwd = await resolveSessionCwd(ctx, agent)
          const index = await readIndex(cwd)
          const key = `${loaded.ir.sourceKind}:${loaded.ir.conversationId}`
          if (index[key]) {
            const attached = await attachToWorkspace(ctx, index[key].sessionId, cwd)
            const had = Number(index[key].turns) || 0
            const gap = had > 0 && had < loaded.totalTurns
              ? `\n注意：当时只导入了 ${had} 轮，原文共 ${loaded.totalTurns} 轮。要补全，先删掉侧栏里那条会话，再从 ${cwd}\\.dsh-bridge\\index.json 移除该条记录，然后重新执行本命令。`
              : ''
            return attached.attached
              ? { kind: 'success', text: `这个分享已经导入过：${index[key].sessionId}，已确认它在工作区《${attached.workspaceTitle}》里，刷新侧边栏可见。${gap}` }
              : { kind: 'error', text: `这个分享已经导入过：${index[key].sessionId}，但未能加入工作区（${attached.reason ?? 'unknown'}）。${gap}` }
          }
          const written = await importConversation(ctx, loaded.ir, { cwd, workspaceRoot: cwd })
          index[key] = {
            sessionId: written.sessionId,
            title: loaded.ir.title,
            importedAt: new Date().toISOString(),
            turns: written.turns,
          }
          await writeIndex(index, cwd)
          return {
            kind: 'success',
            text: [
              `已导入《${loaded.ir.title}》`,
              loaded.keptTurns === loaded.totalTurns
                ? `全文 ${loaded.totalTurns} 轮已全部导入（${loaded.bytes} 字节）`
                : `原文共 ${loaded.totalTurns} 轮，按你的要求只取最近 ${loaded.keptTurns} 轮（${loaded.bytes} 字节）`,
              `会话 ${written.sessionId}（工作区 ${cwd}）`,
              written.workspace?.attached
                ? `已加入工作区《${written.workspace.workspaceTitle}》，刷新侧边栏即可看到`
                : `注意：未能加入工作区（${written.workspace?.reason ?? 'unknown'}），侧边栏可能看不到它`,
              '提示：分享链接是公开可访问的，导入后可回网页端取消分享。',
            ].join('\n'),
          }
        } catch (error) {
          const failure = asBridgeError(error)
          return { kind: 'error', text: `${failure.code}: ${failure.detail || failure.message}` }
        }
      },
    }), 'deepseek-bridge: /bridge-share')

    ctx.effect(() => commands.register({
      name: 'bridge-token',
      description: 'Hold a DeepSeek web userToken in memory for this session (never logged)',
      input: { hint: '<userToken>' },
      recordInput: false,
      handler: ({ rawInput, agent }) => {
        const token = String(rawInput ?? '').trim()
        if (!token) return { kind: 'error', text: '用法：/bridge-token <userToken>（只存在内存，不写日志）' }
        slotOf(agent).token = token
        return { kind: 'success', text: '已记在内存，仅本次进程有效。接着用 /bridge-list 看对话列表。' }
      },
    }), 'deepseek-bridge: /bridge-token')

    ctx.effect(() => commands.register({
      name: 'bridge-list',
      description: 'List web conversations (titles only, newest first) so you can pick one',
      input: { hint: '[关键词] [页码]' },
      handler: async ({ rawInput, agent }) => {
        const slot = slotOf(agent)
        if (!slot.token) return { kind: 'error', text: '先执行 /bridge-token <userToken>' }
        const parts = String(rawInput ?? '').trim().split(/\s+/u).filter(Boolean)
        const pageNumber = Number(parts.find((part) => /^\d+$/u.test(part)) ?? 1)
        const keyword = parts.filter((part) => !/^\d+$/u.test(part)).join(' ')
        try {
          const page = await listForPicker(slot.token, {
            keyword,
            offset: (Math.max(1, pageNumber) - 1) * 30,
            limit: 30,
          })
          slot.page = page.rows
          return { kind: 'success', text: formatPickerPage(page) }
        } catch (error) {
          const failure = asBridgeError(error)
          return { kind: 'error', text: `${failure.code}: ${failure.detail || failure.message}` }
        }
      },
    }), 'deepseek-bridge: /bridge-list')

    ctx.effect(() => commands.register({
      name: 'bridge-load',
      description: 'Import one conversation from the last list (every turn by default)',
      input: { hint: '<序号|会话id> [只取最近 N 轮]' },
      handler: async ({ rawInput, agent }) => {
        const slot = slotOf(agent)
        if (!slot.token) return { kind: 'error', text: '先执行 /bridge-token <userToken> 和 /bridge-list' }
        const parts = String(rawInput ?? '').trim().split(/\s+/u).filter(Boolean)
        if (parts.length === 0) return { kind: 'error', text: '用法：/bridge-load <序号|会话id> [只取最近 N 轮]' }
        const selector = parts[0]
        const turnArg = Number(parts[1])
        const tailTurns = Number.isFinite(turnArg) && turnArg > 0 ? turnArg : undefined
        let conversationId = selector
        if (/^\d+$/u.test(selector)) {
          const row = slot.page?.find((item) => item.index === Number(selector))
          if (!row) return { kind: 'error', text: `列表里没有第 ${selector} 条，先执行 /bridge-list` }
          conversationId = row.id
        }
        try {
          const loaded = await loadSelectedConversation(slot.token, conversationId, { tailTurns })
          const cwd = await resolveSessionCwd(ctx, agent)
          const index = await readIndex(cwd)
          const key = `${loaded.ir.sourceKind}:${loaded.ir.conversationId}`
          if (index[key]) {
            const attached = await attachToWorkspace(ctx, index[key].sessionId, cwd)
            const had = Number(index[key].turns) || 0
            const gap = had > 0 && had < loaded.totalTurns
              ? `\n注意：当时只导入了 ${had} 轮，这段对话共 ${loaded.totalTurns} 轮。要补全，先删掉侧栏里那条会话，再从 ${cwd}\\.dsh-bridge\\index.json 移除该条记录，然后重新执行本命令。`
              : ''
            return attached.attached
              ? { kind: 'success', text: `这段对话已导入过：${index[key].sessionId}，已确认它在工作区《${attached.workspaceTitle}》里，刷新侧边栏可见。${gap}` }
              : { kind: 'error', text: `这段对话已导入过：${index[key].sessionId}，但未能加入工作区（${attached.reason ?? 'unknown'}）。${gap}` }
          }
          const written = await importConversation(ctx, loaded.ir, { cwd, workspaceRoot: cwd })
          index[key] = {
            sessionId: written.sessionId,
            title: loaded.ir.title,
            importedAt: new Date().toISOString(),
            turns: written.turns,
          }
          await writeIndex(index, cwd)
          return {
            kind: 'success',
            text: [
              `已导入《${loaded.ir.title}》`,
              loaded.keptTurns === loaded.totalTurns
                ? `全文 ${loaded.totalTurns} 轮已全部导入（${loaded.bytes} 字节）`
                : `原文共 ${loaded.totalTurns} 轮，按你的要求只取最近 ${loaded.keptTurns} 轮（${loaded.bytes} 字节）`,
              `会话 ${written.sessionId}（工作区 ${cwd}）`,
              written.workspace?.attached
                ? `已加入工作区《${written.workspace.workspaceTitle}》，刷新侧边栏即可看到`
                : `注意：未能加入工作区（${written.workspace?.reason ?? 'unknown'}），侧边栏可能看不到它`,
            ].join('\n'),
          }
        } catch (error) {
          const failure = asBridgeError(error)
          return { kind: 'error', text: `${failure.code}: ${failure.detail || failure.message}` }
        }
      },
    }), 'deepseek-bridge: /bridge-load')

    ctx.effect(() => commands.register({
      name: 'bridge-import',
      description: 'Import a DeepSeek web conversation into this workspace as a session',
      input: { hint: '<share-url | file path>' },
      handler: async ({ rawInput, agent }) => {
        const target = String(rawInput ?? '').trim()
        if (!target) {
          return { kind: 'error', text: '用法：/bridge-import <分享链接 | 文本文件路径>' }
        }
        try {
          const ir = parseShareId(target) && /^https?:\/\//u.test(target)
            ? await readSharedConversation(target)
            : conversationFromText(await readFile(path.resolve(target), 'utf8'))
          const cwd = await resolveSessionCwd(ctx, agent)
          const index = await readIndex(cwd)
          const key = `${ir.sourceKind}:${ir.conversationId}`
          if (index[key]) {
            const attached = await attachToWorkspace(ctx, index[key].sessionId, cwd)
            const had = Number(index[key].turns) || 0
            const gap = had > 0 && had < loaded.totalTurns
              ? `\n注意：当时只导入了 ${had} 轮，这段对话共 ${loaded.totalTurns} 轮。要补全，先删掉侧栏里那条会话，再从 ${cwd}\\.dsh-bridge\\index.json 移除该条记录，然后重新执行本命令。`
              : ''
            return attached.attached
              ? { kind: 'success', text: `这段对话已导入过：${index[key].sessionId}，已确认它在工作区《${attached.workspaceTitle}》里，刷新侧边栏可见。${gap}` }
              : { kind: 'error', text: `这段对话已导入过：${index[key].sessionId}，但未能加入工作区（${attached.reason ?? 'unknown'}）。${gap}` }
          }
          const written = await importConversation(ctx, ir, { cwd, workspaceRoot: cwd })
          index[key] = { sessionId: written.sessionId, title: ir.title, importedAt: new Date().toISOString(), turns: written.turns }
          await writeIndex(index, cwd)
          return {
            kind: 'success',
            text: [
              `已导入《${ir.title}》：${written.turns} 轮 → 会话 ${written.sessionId}（工作区 ${cwd}）`,
              written.workspace?.attached
                ? `已加入工作区《${written.workspace.workspaceTitle}》，刷新侧边栏即可看到`
                : `注意：未能加入工作区（${written.workspace?.reason ?? 'unknown'}），侧边栏可能看不到它`,
            ].join('\n'),
          }
        } catch (error) {
          const failure = asBridgeError(error)
          return { kind: 'error', text: `${failure.code}: ${failure.detail || failure.message}` }
        }
      },
    }), 'deepseek-bridge: /bridge-import')

    ctx.effect(() => commands.register({
      name: 'bridge-attach',
      description: 'Join an already-imported session to the workspace of this conversation',
      input: { hint: '[sessionId|分享链接]' },
      handler: async ({ rawInput, agent }) => {
        const arg = String(rawInput ?? '').trim()
        try {
          const cwd = await resolveSessionCwd(ctx, agent)
          const index = await readIndex(cwd)
          let sessionId = arg
          if (!sessionId) {
            const ids = [...new Set(Object.values(index).map((entry) => entry.sessionId))].filter(Boolean)
            if (ids.length === 0) return { kind: 'error', text: '这个工作区还没有导入记录，先用 /bridge-share 导入。' }
            if (ids.length > 1) {
              return { kind: 'error', text: `这个工作区有多条导入记录，请指定其一：\n${ids.join('\n')}` }
            }
            sessionId = ids[0]
          } else {
            const shareId = parseShareId(arg)
            if (shareId) {
              const keys = [`share:share-${shareId}`, `share:${shareId}`]
              sessionId = keys.map((key) => index[key]?.sessionId).find(Boolean) ?? ''
              if (!sessionId) return { kind: 'error', text: '这个分享不在当前工作区的导入记录里，先用 /bridge-share 导入。' }
            }
          }
          const attached = await attachToWorkspace(ctx, sessionId, cwd)
          return attached.attached
            ? { kind: 'success', text: `会话 ${sessionId} 已在工作区《${attached.workspaceTitle}》，刷新侧边栏可见。` }
            : { kind: 'error', text: `未能加入工作区：${attached.reason ?? 'unknown'}` }
        } catch (error) {
          const failure = asBridgeError(error)
          return { kind: 'error', text: `${failure.code}: ${failure.detail || failure.message}` }
        }
      },
    }), 'deepseek-bridge: /bridge-attach')

    ctx.effect(() => commands.register({
      name: 'bridge-export',
      description: 'Export a session as Markdown (transcript | continue | digest)',
      input: { hint: '[sessionId] [transcript|continue|digest]' },
      handler: async ({ rawInput, agent }) => {
        const parts = String(rawInput ?? '').trim().split(/\s+/u).filter(Boolean)
        const sessionId = parts.find((part) => /^session-/u.test(part)) ?? agent?.session?.id
        const mode = parts.find((part) => ['transcript', 'continue', 'digest'].includes(part)) ?? 'continue'
        if (!sessionId) {
          return { kind: 'error', text: '用法：/bridge-export [sessionId] [transcript|continue|digest]' }
        }
        try {
          const query = ctx.get('sessionQuery')
          if (!query) throw new BridgeError(CODES.PERSISTENCE_UNAVAILABLE, 'sessionQuery is not composed')
          const events = await query.readSession(sessionId)
          const { markdown, messages } = sessionEventsToMarkdown(events, { mode })
          return {
            kind: 'success',
            text: `已导出会话 Markdown（${messages} 条消息，${markdown.length} 字符，模式 ${mode}）。\n\n${markdown}`,
          }
        } catch (error) {
          const failure = asBridgeError(error)
          return { kind: 'error', text: `${failure.code}: ${failure.detail || failure.message}` }
        }
      },
    }), 'deepseek-bridge: /bridge-export')
    trace('commands:registered')
  })
}
