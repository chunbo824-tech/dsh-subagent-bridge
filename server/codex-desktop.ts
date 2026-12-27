import { spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BridgeError } from './diagnostics.js'
import type { Agent, Host } from './host.js'
import type { Settings } from './types.js'
import {
  type CodexDesktopPrefill,
  type CodexDesktopTarget,
  type CodexTreeObservation,
} from './codex-desktop-tree.js'
import {
  runCuaStage,
  safeReasonToken,
} from './codex-cua.js'
import { requireCuaImageBlock } from './codex-visual.js'
import {
  CODEX_WINDOW_ACTION,
  type CodexWindowCreation,
  type CodexWindowGate,
  type CodexWindowStatus,
  type CodexWindowTransport,
} from './codex-window.js'

type CuaPrepare = {
  appId: string
  displayName: string
  windows: { windowId: string; width: number; height: number }[]
  prefill: CodexDesktopPrefill
}

type CuaSubmission = {
  windowId: string
  via: 'invoke'
  dispatched: boolean
  treeBytes: number
}

export type CodexDesktopDiagnostics = {
  phase: 'precheck' | 'prefill'
  reason: string
  observations: CodexTreeObservation[]
}

export type CodexDesktopInspection =
  | { ok: true; target: CodexDesktopTarget; observation?: CodexTreeObservation; treeBytes?: number }
  | { ok: false; reason: string; observations: CodexTreeObservation[] }

const CODEX_TREE_MODULE = new URL('./codex-desktop-tree.js', import.meta.url).href

/** Quiet period after a real page open before any page read/precheck. */
export const CODEX_DESKTOP_STABILITY_MS = 2_000
/** Read-only precheck retry budget measured from the real page open. */
export const CODEX_DESKTOP_PRECHECK_TIMEOUT_MS = 10_000
const CODEX_DESKTOP_PRECHECK_RETRY_MS = 500
const MAX_PRECHECK_ATTEMPTS = Math.ceil(CODEX_DESKTOP_PRECHECK_TIMEOUT_MS / CODEX_DESKTOP_PRECHECK_RETRY_MS) + 2

export type CodexDesktopClock = {
  /** Monotonic milliseconds used only for elapsed-time decisions. */
  now(): number
  /** Wall clock used only for the auditable ISO start timestamp. */
  isoNow(): string
  sleep(ms: number, signal: AbortSignal): Promise<void>
}

export type CodexDesktopDriverInput = {
  agent: Agent
  sessionId: string
  project: string
  projectLabel: string
  receiptText: string
  signal: AbortSignal
  handoffId?: string
}

export type CodexDesktopDriver = {
  prepare(input: CodexDesktopDriverInput): Promise<CuaPrepare>
  inspect(input: CodexDesktopDriverInput): Promise<CodexDesktopInspection>
  submit(input: CodexDesktopDriverInput, target: CodexDesktopTarget): Promise<CuaSubmission>
  /** P7 trusted stage 0: open one fixed blank new-session draft and confirm readiness. */
  startStage?(input: CodexDesktopDriverInput): Promise<{ startedAt: string }>
  /** P7 trusted stage 1: screenshot plus sanitized summary of the unique window. */
  observeStage?(input: CodexDesktopDriverInput): Promise<CuaStageObservation>
  /** P7 trusted stage 2a: re-read the bound window before any deep link. */
  precheckStage?(input: CodexDesktopDriverInput, windowId: string): Promise<CodexDesktopPrefill>
  /** P7 trusted stage 2b: post-prefill target selection and second screenshot. */
  prefillStage?(input: CodexDesktopDriverInput, windowId: string): Promise<CuaStagePrefill>
  /** P7 trusted stage 3: re-read the bound window, then invoke its send once. */
  submitStage?(input: CodexDesktopDriverInput, target: CodexDesktopTarget): Promise<CuaSubmission>
}

export type CodexDesktopStageInput = {
  sessionId: string
  project: string
  handoffId: string
  signal: AbortSignal
}

export type CodexDesktopStageResult = {
  /** Native DSH CUA `{ type: 'image', attachment }` content block. */
  image: unknown
  /** Sanitized CodexTreeObservation; never the tree, names, values or a path. */
  summary: unknown
}

export type CuaStageObservation =
  | { ok: true; windowId: string; observation: CodexTreeObservation; treeBytes?: number; image: unknown }
  | { ok: false; reason: string; observations: CodexTreeObservation[] }

export type CuaStagePrefill =
  | {
    ok: true
    target: CodexDesktopTarget
    observation: CodexTreeObservation
    treeBytes?: number
    image: unknown
  }
  | { ok: false; reason: string; observations: CodexTreeObservation[] }

export type CodexThreadProof = {
  id: string
  projectId: string
  cwdMatches: boolean
  projectMatches: boolean
  firstUserMessageMatches: boolean
  threadSource: string | null
  title: string
  createdAt: number | null
  updatedAt: number | null
}

export type CodexDesktopCatalog = {
  matches(project: string, receiptText: string): Promise<string[]>
  waitForNew(project: string, receiptText: string, before: readonly string[], signal: AbortSignal, timeoutMs: number): Promise<string>
  lookup(threadId: string, project: string, receiptText: string): Promise<CodexThreadProof | undefined>
  selected(project: string): Promise<boolean>
}

type ThreadRow = {
  id: string
  cwd: string
  title: string
  thread_source: string | null
  first_user_message: string
  project_id: string | null
  created_ms: number | null
  updated_ms: number | null
}

type SqliteStatement = { all(...parameters: unknown[]): unknown[] }
type SqliteDatabase = { prepare(sql: string): SqliteStatement; close(): void }
type SqliteModule = { DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => SqliteDatabase }

let sqliteModule: Promise<SqliteModule> | undefined
const sqliteSpecifier: string = 'node:sqlite'

function sqlite(): Promise<SqliteModule> {
  return sqliteModule ??= import(sqliteSpecifier) as Promise<SqliteModule>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function withoutExtendedPrefix(path: string): string {
  return path.startsWith('\\\\?\\') ? path.slice(4) : path
}

export function sameDirectory(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return false
  const normalize = (value: string) => {
    const stripped = withoutExtendedPrefix(value)
    let real = stripped
    try { real = realpathSync.native(stripped) } catch { /* A stored path may no longer resolve. */ }
    return (process.platform === 'win32' ? real.toLowerCase() : real).replace(/[\\/]+$/, '')
  }
  return normalize(left) === normalize(right)
}

function canonicalProject(value: unknown): string {
  if (typeof value !== 'string' || value === '' || value.length > 2048 || value.trim() !== value) {
    throw new BridgeError('codexWindowProject')
  }
  try {
    const real = realpathSync.native(value)
    if (!statSync(real).isDirectory()) throw new Error()
    return process.platform === 'win32' ? real.toLowerCase() : real
  } catch {
    throw new BridgeError('codexWindowProject')
  }
}

function readJsonSetting(db: SqliteDatabase, key: string): unknown {
  const rows = db.prepare(
    "SELECT value FROM settings WHERE scope = 'global' AND key = ?",
  ).all(key) as { value?: unknown }[]
  if (rows.length !== 1 || typeof rows[0]?.value !== 'string') return undefined
  try { return JSON.parse(rows[0].value) } catch { return undefined }
}

function projectForRoot(global: SqliteDatabase, projectRoot: string): string | undefined {
  const projects = readJsonSetting(global, 'local-projects')
  if (!isRecord(projects)) return undefined
  let found: string | undefined
  for (const [id, value] of Object.entries(projects)) {
    if (id === '') continue
    if (!isRecord(value) || !Array.isArray(value.rootPaths)) continue
    if (!value.rootPaths.some(root => typeof root === 'string' && sameDirectory(root, projectRoot))) continue
    if (found !== undefined && found !== id) return undefined
    found = id
  }
  return found
}

function projectAssignments(global: SqliteDatabase): Map<string, string> {
  const value = readJsonSetting(global, 'thread-project-assignments')
  const result = new Map<string, string>()
  if (!isRecord(value)) return result
  for (const [threadId, assignment] of Object.entries(value)) {
    if (isRecord(assignment) && typeof assignment.projectId === 'string') result.set(threadId, assignment.projectId)
  }
  return result
}

function threadRow(value: unknown): ThreadRow | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.cwd !== 'string'
      || typeof value.title !== 'string' || typeof value.first_user_message !== 'string') return undefined
  return {
    id: value.id,
    cwd: value.cwd,
    title: value.title,
    thread_source: typeof value.thread_source === 'string' ? value.thread_source : null,
    first_user_message: value.first_user_message,
    project_id: typeof value.project_id === 'string' ? value.project_id : null,
    created_ms: typeof value.created_ms === 'number' ? value.created_ms : null,
    updated_ms: typeof value.updated_ms === 'number' ? value.updated_ms : null,
  }
}

/**
 * A thread belongs to exactly one project. A legacy row may carry only the
 * assignment setting, but a populated thread.project_id and a conflicting
 * assignment must not be treated as an alias for the requested project.
 */
export function codexThreadMatchesProject(
  rowProjectId: string | null,
  assignment: string | undefined,
  projectId: string,
): boolean {
  if (rowProjectId !== null && assignment !== undefined && rowProjectId !== assignment) return false
  return rowProjectId === projectId || (rowProjectId === null && assignment === projectId)
}

class LocalCodexCatalog implements CodexDesktopCatalog {
  constructor(private readonly codexHome = process.env.CODEX_HOME?.trim()
    || join(homedir(), '.codex')) {}

  private async open(): Promise<{ state: SqliteDatabase; global: SqliteDatabase }> {
    try {
      const { DatabaseSync } = await sqlite()
      return {
        state: new DatabaseSync(join(this.codexHome, 'state_5.sqlite'), { readOnly: true }),
        global: new DatabaseSync(join(this.codexHome, '.codex-global-state.sqlite'), { readOnly: true }),
      }
    } catch {
      throw new BridgeError('codexWindowLookup')
    }
  }

  private async read(project: string, sql: string, parameters: unknown[]): Promise<{ projectId: string; rows: ThreadRow[] }> {
    const { state, global } = await this.open()
    try {
      const projectId = projectForRoot(global, project)
      if (projectId === undefined) throw new BridgeError('codexWindowLookup')
      const assignments = projectAssignments(global)
      const rows = (state.prepare(sql).all(...parameters) as unknown[])
        .map(threadRow)
        .filter((row): row is ThreadRow => row !== undefined)
      return {
        projectId,
        rows: rows.flatMap(row => {
          const assigned = assignments.get(row.id)
          return sameDirectory(row.cwd, project)
            && codexThreadMatchesProject(row.project_id, assigned, projectId)
            ? [{ ...row, project_id: projectId }]
            : []
        }),
      }
    } catch (error) {
      if (error instanceof BridgeError) throw error
      throw new BridgeError('codexWindowLookup')
    } finally {
      try { state.close() } catch {}
      try { global.close() } catch {}
    }
  }

  async matches(project: string, receiptText: string): Promise<string[]> {
    const { rows } = await this.read(project,
      'SELECT id, cwd, title, thread_source, first_user_message, project_id, '
      + 'COALESCE(created_at_ms, created_at) AS created_ms, COALESCE(updated_at_ms, updated_at) AS updated_ms '
      + 'FROM threads WHERE first_user_message = ?', [receiptText])
    return rows.map(row => row.id).sort()
  }

  async selected(project: string): Promise<boolean> {
    const { global } = await this.open()
    try {
      const projectId = projectForRoot(global, project)
      if (projectId === undefined) return false
      const rows = global.prepare(
        "SELECT value FROM settings WHERE scope = 'global' AND key LIKE '%:selected-project:%'",
      ).all() as { value?: unknown }[]
      let found = false
      for (const row of rows) {
        if (typeof row.value !== 'string') return false
        let value: unknown
        try { value = JSON.parse(row.value) } catch { return false }
        if (value === null) continue
        if (!isRecord(value) || value.type !== 'local' || value.projectId !== projectId) return false
        found = true
      }
      return found
    } catch {
      return false
    } finally {
      try { global.close() } catch {}
    }
  }

  async waitForNew(
    project: string,
    receiptText: string,
    before: readonly string[],
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<string> {
    const previous = new Set(before)
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      signal.throwIfAborted()
      const added = (await this.matches(project, receiptText)).filter(id => !previous.has(id))
      if (added.length === 1) return added[0]!
      if (added.length > 1) throw new BridgeError('codexWindowLookup')
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 400)
        const abort = () => {
          clearTimeout(timer)
          reject(signal.reason ?? new Error('aborted'))
        }
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
      })
    }
    throw new BridgeError('codexWindowLookup')
  }

  async lookup(threadId: string, project: string, receiptText: string): Promise<CodexThreadProof | undefined> {
    if (typeof threadId !== 'string' || threadId === '' || threadId.length > 512) return undefined
    const { projectId, rows } = await this.read(project,
      'SELECT id, cwd, title, thread_source, first_user_message, project_id, '
      + 'COALESCE(created_at_ms, created_at) AS created_ms, COALESCE(updated_at_ms, updated_at) AS updated_ms '
      + 'FROM threads WHERE id = ?', [threadId])
    const row = rows.find(candidate => candidate.id === threadId)
    if (row === undefined) return undefined
    return {
      id: row.id,
      projectId,
      cwdMatches: sameDirectory(row.cwd, project),
      projectMatches: row.project_id === projectId,
      firstUserMessageMatches: row.first_user_message === receiptText,
      threadSource: row.thread_source,
      title: row.title,
      createdAt: row.created_ms,
      updatedAt: row.updated_ms,
    }
  }
}

const STAGE_RUNTIME = [
  'const reasonOf = (error) => {',
  '  const code = error && typeof error === "object" ? error.code : undefined',
  '  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{2,60}$/.test(code)) return code',
  '  const name = error && typeof error === "object" && typeof error.name === "string" ? error.name : ""',
  '  const text = name.toUpperCase().replace(/[^A-Z0-9_]/g, "_").slice(0, 40)',
  '  return text || "UNKNOWN"',
  '}',
  'const fail = (kind, reason) => { const error = new Error("CODEX_STAGE"); error.kind = kind; error.reason = reason; throw error }',
  'const at = async (kind, run) => { try { return await run() } catch (error) { if (error && typeof error.kind === "string") throw error; throw fail(kind, reasonOf(error)) } }',
].join('\n')

function stagedProgram(marker: string, fallbackKind: string, lines: readonly string[], constants: Record<string, unknown>): string {
  return [
    ...Object.entries(constants).map(([name, value]) => `const ${name} = ${JSON.stringify(value)}`),
    STAGE_RUNTIME,
    'try {',
    ...lines.map(line => '  ' + line),
    '} catch (error) {',
    `  const kind = error && typeof error.kind === 'string' ? error.kind : ${JSON.stringify(fallbackKind)}`,
    `  inspect(${JSON.stringify(marker)} + JSON.stringify({ ok: false, kind, reason: typeof error?.reason === 'string' ? error.reason : reasonOf(error) }))`,
    '}',
  ].join('\n')
}

export function buildCodexDesktopPrepareProgram(appId: string, receiptText: string, projectLabel: string): string {
  return stagedProgram('DSH_CODEX_PREPARE ', 'prepare', [
    "const caps = await at('prepare', () => cua.getCapabilities())",
    "if (caps.sessionLocked !== false) fail('prepare', 'DESKTOP_NOT_UNLOCKED')",
    "if (!Array.isArray(caps.methods) || !caps.methods.includes('getApp') || !caps.methods.includes('listApps')) fail('prepare', 'CUA_METHOD_MISSING')",
    "const listed = await at('prepare', () => cua.listApps())",
    "const appRow = Array.isArray(listed) ? listed.find(app => app && app.id === APP_ID) : undefined",
    "if (!appRow) fail('prepare', 'CODEX_APP_NOT_RUNNING')",
    "const modules = await at('tree', () => import(TREE_MODULE))",
    "const app = await at('prepare', () => cua.getApp(APP_ID))",
    "const all = await at('window', () => app.getWindows())",
    "const visible = Array.isArray(all) ? all.filter(win => win && win.isOnScreen && win.title && win.bounds && win.bounds.width > 0 && win.bounds.height > 0) : []",
    'const snapshots = []',
    'if (visible.length > 0 && visible.length <= 4) {',
    '  for (const entry of visible) {',
    '    let tree = ""',
    '    try {',
    "      const win = await at('window', () => app.getWindow(entry.windowId))",
    "      const value = await win.getAccessibilityTree({ details: true, maxElements: 6000 })",
    "      if (typeof value === 'string') tree = value",
    '    } catch (error) { tree = "" }',
    '    snapshots.push({ windowId: entry.windowId, title: entry.title, tree })',
    '  }',
    '}',
    "const prefill = visible.length > 4 ? { ok: false, reason: 'window-count-exceeded', observations: [] } : modules.checkCodexDesktopPrefill(snapshots, RECEIPT_TEXT, PROJECT_LABEL)",
    "inspect('DSH_CODEX_PREPARE ' + JSON.stringify({ ok: true, appId: appRow.id, displayName: appRow.displayName, windows: visible.map(win => ({ windowId: win.windowId, width: win.bounds.width, height: win.bounds.height })), prefill }))",
  ], { APP_ID: appId, TREE_MODULE: CODEX_TREE_MODULE, RECEIPT_TEXT: receiptText, PROJECT_LABEL: projectLabel })
}

export function buildCodexDesktopInspectProgram(appId: string, receiptText: string, projectLabel: string): string {
  return stagedProgram('DSH_CODEX_INSPECT ', 'window', [
    "const caps = await at('prepare', () => cua.getCapabilities())",
    "if (caps.sessionLocked !== false) fail('prepare', 'DESKTOP_NOT_UNLOCKED')",
    "if (!Array.isArray(caps.methods) || !caps.methods.includes('getApp') || !caps.methods.includes('listApps')) fail('prepare', 'CUA_METHOD_MISSING')",
    "const listed = await at('prepare', () => cua.listApps())",
    "if (!Array.isArray(listed) || !listed.some(app => app && app.id === APP_ID)) fail('prepare', 'CODEX_APP_NOT_RUNNING')",
    "const app = await at('prepare', () => cua.getApp(APP_ID))",
    "const modules = await at('tree', () => import(TREE_MODULE))",
    'let result = null',
    'let lastFailure = null',
    'const validObservation = failure => Array.isArray(failure?.observations) && failure.observations.some(item => item && item.parse && item.parse.ok === true)',
    'const remember = failure => {',
    '  if (!failure) return',
    '  if (lastFailure === null || !validObservation(lastFailure) || validObservation(failure)) lastFailure = failure',
    '}',
    'for (let attempt = 0; attempt < 2 && result === null; attempt += 1) {',
    '  try {',
    "  const all = await at('window', () => app.getWindows())",
    '  const visible = Array.isArray(all) ? all.filter(win => win && win.isOnScreen && win.title && win.bounds && win.bounds.width > 0 && win.bounds.height > 0) : []',
    '  const observations = []',
    '  if (visible.length > 4) { result = { ok: false, reason: "window-count-exceeded", observations: validObservation(lastFailure) ? lastFailure.observations : [] }; break }',
    '  if (visible.length === 0) {',
    '    remember({ ok: false, reason: "no-visible-window", observations: [] })',
    '  } else {',
    '    let treeErrors = 0',
    '    const snapshots = []',
    '    for (const entry of visible) {',
    '      let tree = ""',
    '      try {',
    "        const win = await at('window', () => app.getWindow(entry.windowId))",
    "        const value = await win.getAccessibilityTree({ details: true, maxElements: 6000 })",
    "        if (typeof value === 'string') tree = value",
    '      } catch (error) { treeErrors += 1; continue }',
    '      const observation = modules.observeCodexAccessibilityTree(tree, RECEIPT_TEXT, PROJECT_LABEL)',
    '      observations.push(observation)',
    '      snapshots.push({ windowId: entry.windowId, title: entry.title, tree, observation })',
    '    }',
    '    if (treeErrors === visible.length) {',
    '      remember({ ok: false, reason: "tree-unreadable", observations: [] })',
    '    } else if (observations.length > 0 && observations.every(item => !item.parse.ok)) {',
    '      remember({ ok: false, reason: observations[0].parse.reason || "tree-parse", observations })',
    '    } else {',
    '      const candidates = snapshots.filter(item => item.observation.receipt.exactEditorCount > 0)',
    '      if (candidates.length > 1) { result = { ok: false, reason: "window-target-ambiguous", observations }; break }',
    '      if (candidates.length === 1) {',
    '        const chosen = candidates[0]',
    "        const selected = modules.selectCodexDesktopTarget([{ windowId: chosen.windowId, title: chosen.title, tree: chosen.tree }], RECEIPT_TEXT, PROJECT_LABEL)",
    '        if (!selected.ok) result = { ok: false, reason: selected.reason || "target-not-confirmed", observations }',
    '        else result = { ok: true, target: { windowId: chosen.windowId, editorId: selected.target.editorId, sendId: selected.target.sendId }, observation: chosen.observation, treeBytes: chosen.tree.length }',
    '        break',
    '      }',
    '      remember({ ok: false, reason: "receipt-prefill-not-found", observations })',
    '    }',
    '  }',
    '  } catch (error) {',
    '    if (lastFailure === null) throw error',
    '    break',
    '  }',
    '  if (attempt === 0 && result === null) await new Promise(resolve => setTimeout(resolve, 500))',
    '}',
    'if (result === null) result = lastFailure || { ok: false, reason: "receipt-prefill-not-found", observations: [] }',
    "inspect('DSH_CODEX_INSPECT ' + JSON.stringify(result))",
  ], { APP_ID: appId, TREE_MODULE: CODEX_TREE_MODULE, RECEIPT_TEXT: receiptText, PROJECT_LABEL: projectLabel })
}

export function buildCodexDesktopSubmitProgram(appId: string, receiptText: string, projectLabel: string, target: CodexDesktopTarget): string {
  return stagedProgram('DSH_CODEX_SUBMIT ', 'tree', [
    "const caps = await at('prepare', () => cua.getCapabilities())",
    "if (caps.sessionLocked !== false) fail('prepare', 'DESKTOP_NOT_UNLOCKED')",
    "if (!Array.isArray(caps.methods) || !caps.methods.includes('getApp') || !caps.methods.includes('listApps')) fail('prepare', 'CUA_METHOD_MISSING')",
    "const listed = await at('prepare', () => cua.listApps())",
    "if (!Array.isArray(listed) || !listed.some(app => app && app.id === APP_ID)) fail('prepare', 'CODEX_APP_NOT_RUNNING')",
    "const app = await at('prepare', () => cua.getApp(APP_ID))",
    "const modules = await at('tree', () => import(TREE_MODULE))",
    "const all = await at('window', () => app.getWindows())",
    'const visible = Array.isArray(all) ? all.filter(win => win && win.isOnScreen && win.title && win.bounds && win.bounds.width > 0 && win.bounds.height > 0) : []',
    'const snapshots = []',
    'for (const entry of visible) {',
    '  let tree = ""',
    '  try {',
    "    const win = await at('window', () => app.getWindow(entry.windowId))",
    "    const value = await win.getAccessibilityTree({ details: true, maxElements: 6000 })",
    "    if (typeof value === 'string') tree = value",
    "  } catch (error) { fail('tree', 'TARGET_TREE_UNREADABLE') }",
    '  const observation = modules.observeCodexAccessibilityTree(tree, RECEIPT_TEXT, PROJECT_LABEL)',
    '  if (observation.receipt.exactEditorCount > 0) snapshots.push({ windowId: entry.windowId, title: entry.title, tree })',
    '}',
    'if (snapshots.length !== 1) fail(\'tree\', snapshots.length === 0 ? "receipt-prefill-not-found" : "window-target-ambiguous")',
    'const selected = modules.selectCodexDesktopTarget(snapshots, RECEIPT_TEXT, PROJECT_LABEL)',
    'if (!selected.ok) fail(\'tree\', selected.reason || "target-not-confirmed")',
    "if (selected.target.windowId !== TARGET.windowId || selected.target.editorId !== TARGET.editorId || selected.target.sendId !== TARGET.sendId) fail('tree', 'TARGET_CHANGED')",
    "const win = await at('window', () => app.getWindow(TARGET.windowId))",
    "const dispatched = await at('dispatch', () => win.invoke(TARGET.sendId))",
    "if (!dispatched || dispatched.dispatched !== true) fail('dispatch', 'not-dispatched')",
    "inspect('DSH_CODEX_SUBMIT ' + JSON.stringify({ ok: true, windowId: TARGET.windowId, via: 'invoke', dispatched: true, treeBytes: snapshots[0].tree.length }))",
  ], { APP_ID: appId, TREE_MODULE: CODEX_TREE_MODULE, RECEIPT_TEXT: receiptText, PROJECT_LABEL: projectLabel, TARGET: target })
}

// ---------------------------------------------------------------------------
// P7 trusted stage programs. Start only checks a fixed host-built deep link,
// the middle stages only read/capture, and only the final stage invokes the
// one window and target bound by the preceding stages.

export function buildCodexDesktopStartGuardProgram(appId: string): string {
  return stagedProgram('DSH_CODEX_STAGE_START_GUARD ', 'prepare', [
    "const caps = await at('prepare', () => cua.getCapabilities())",
    "if (caps.sessionLocked !== false) fail('prepare', 'DESKTOP_NOT_UNLOCKED')",
    "if (!Array.isArray(caps.methods) || !caps.methods.includes('getApp') || !caps.methods.includes('listApps')) fail('prepare', 'CUA_METHOD_MISSING')",
    "const listed = await at('prepare', () => cua.listApps())",
    "if (!Array.isArray(listed) || !listed.some(app => app && app.id === APP_ID)) fail('prepare', 'CODEX_APP_NOT_RUNNING')",
    "inspect('DSH_CODEX_STAGE_START_GUARD ' + JSON.stringify({ ok: true }))",
  ], { APP_ID: appId })
}

export function buildCodexDesktopStartStageProgram(
  appId: string,
  receiptText: string,
  projectLabel: string,
): string {
  return stagedProgram('DSH_CODEX_STAGE_START ', 'window', [
    "const caps = await at('prepare', () => cua.getCapabilities())",
    "if (caps.sessionLocked !== false) fail('prepare', 'DESKTOP_NOT_UNLOCKED')",
    "if (!Array.isArray(caps.methods) || !caps.methods.includes('getApp') || !caps.methods.includes('listApps')) fail('prepare', 'CUA_METHOD_MISSING')",
    "const listed = await at('prepare', () => cua.listApps())",
    "if (!Array.isArray(listed) || !listed.some(app => app && app.id === APP_ID)) fail('prepare', 'CODEX_APP_NOT_RUNNING')",
    "const app = await at('prepare', () => cua.getApp(APP_ID))",
    "const modules = await at('tree', () => import(TREE_MODULE))",
    "const all = await at('window', () => app.getWindows())",
    'const visible = Array.isArray(all) ? all.filter(win => win && win.isOnScreen && win.title && win.bounds && win.bounds.width > 0 && win.bounds.height > 0) : []',
    'let result = null',
    "if (visible.length === 0) result = { ok: false, reason: 'no-visible-window', observations: [] }",
    "else if (visible.length !== 1) result = { ok: false, reason: visible.length > 4 ? 'window-count-exceeded' : 'window-ambiguous', observations: [] }",
    'else {',
    '  const entry = visible[0]',
    '  let tree = ""',
    '  let treeError = false',
    '  try {',
    "    const win = await app.getWindow(entry.windowId)",
    "    const value = await win.getAccessibilityTree({ details: true, maxElements: 6000 })",
    "    if (typeof value === 'string') tree = value",
    '  } catch (error) { treeError = true }',
    '  if (treeError) {',
    "    result = { ok: false, reason: 'tree-unreadable', observations: [] }",
    '  } else {',
    '    const snapshot = [{ windowId: entry.windowId, title: entry.title, tree }]',
    '    const observation = modules.observeCodexAccessibilityTree(tree, RECEIPT_TEXT, PROJECT_LABEL)',
    '    const prefill = modules.checkCodexDesktopPrefill(snapshot, RECEIPT_TEXT, PROJECT_LABEL)',
    '    const checked = modules.checkCodexDesktopObservation(snapshot[0], RECEIPT_TEXT, PROJECT_LABEL)',
    '    if (prefill.ok !== true && (prefill.reason === "draft-present" || prefill.reason === "prefill-already-present")) {',
    '      result = prefill',
    '    } else if (checked.ok !== true) {',
    '      result = { ok: false, reason: checked.reason, observations: Array.isArray(checked.observations) ? checked.observations : [observation] }',
    '    } else if (prefill.ok !== true) {',
    '      result = prefill',
    '    } else {',
    '      result = { ok: true, windowId: entry.windowId }',
    '    }',
    '  }',
    '}',
    "inspect('DSH_CODEX_STAGE_START ' + JSON.stringify(result))",
  ], { APP_ID: appId, TREE_MODULE: CODEX_TREE_MODULE, RECEIPT_TEXT: receiptText, PROJECT_LABEL: projectLabel })
}

export function buildCodexDesktopObserveStageProgram(appId: string, receiptText: string, projectLabel: string): string {
  return stagedProgram('DSH_CODEX_STAGE_OBSERVE ', 'window', [
    "const caps = await at('prepare', () => cua.getCapabilities())",
    "if (caps.sessionLocked !== false) fail('prepare', 'DESKTOP_NOT_UNLOCKED')",
    "if (!Array.isArray(caps.methods) || !caps.methods.includes('getApp') || !caps.methods.includes('listApps')) fail('prepare', 'CUA_METHOD_MISSING')",
    "const listed = await at('prepare', () => cua.listApps())",
    "if (!Array.isArray(listed) || !listed.some(app => app && app.id === APP_ID)) fail('prepare', 'CODEX_APP_NOT_RUNNING')",
    "const app = await at('prepare', () => cua.getApp(APP_ID))",
    "const modules = await at('tree', () => import(TREE_MODULE))",
    "const all = await at('window', () => app.getWindows())",
    'const visible = Array.isArray(all) ? all.filter(win => win && win.isOnScreen && win.title && win.bounds && win.bounds.width > 0 && win.bounds.height > 0) : []',
    'let result = null',
    "if (visible.length === 0) result = { ok: false, reason: 'no-visible-window', observations: [] }",
    "else if (visible.length !== 1) result = { ok: false, reason: visible.length > 4 ? 'window-count-exceeded' : 'window-ambiguous', observations: [] }",
    'else {',
    '  const bound = visible[0]',
    '  let tree = ""',
    '  let treeError = false',
    '  let win = null',
    '  try {',
    "    win = await app.getWindow(bound.windowId)",
    "    const value = await win.getAccessibilityTree({ details: true, maxElements: 6000 })",
    "    if (typeof value === 'string') tree = value",
    '  } catch (error) { treeError = true }',
    '  if (treeError) {',
    "    result = { ok: false, reason: 'tree-unreadable', observations: [] }",
    '  } else {',
    '    const checked = modules.checkCodexDesktopObservation({ windowId: bound.windowId, title: bound.title, tree }, RECEIPT_TEXT, PROJECT_LABEL)',
    '    if (checked.ok !== true) {',
    '      result = { ok: false, reason: checked.reason, observations: Array.isArray(checked.observations) ? checked.observations : [] }',
    '    } else {',
    '      let shot = null',
    '      let captureFailed = false',
    '      try { shot = await win.getScreenshot() } catch (error) { captureFailed = true }',
    '      if (captureFailed) {',
    "        result = { ok: false, reason: 'window-capture-failed', observations: [] }",
    '      } else {',
    '        const observation = modules.observeCodexAccessibilityTree(tree, RECEIPT_TEXT, PROJECT_LABEL)',
    '        result = { ok: true, windowId: bound.windowId, observation, treeBytes: tree.length }',
    '        inspect(shot)',
    '      }',
    '    }',
    '  }',
    '}',
    "inspect('DSH_CODEX_STAGE_OBSERVE ' + JSON.stringify(result))",
  ], { APP_ID: appId, TREE_MODULE: CODEX_TREE_MODULE, RECEIPT_TEXT: receiptText, PROJECT_LABEL: projectLabel })
}

export function buildCodexDesktopPrecheckStageProgram(
  appId: string,
  receiptText: string,
  projectLabel: string,
  windowId: string,
): string {
  return stagedProgram('DSH_CODEX_STAGE_PRECHECK ', 'window', [
    "const caps = await at('prepare', () => cua.getCapabilities())",
    "if (caps.sessionLocked !== false) fail('prepare', 'DESKTOP_NOT_UNLOCKED')",
    "if (!Array.isArray(caps.methods) || !caps.methods.includes('getApp') || !caps.methods.includes('listApps')) fail('prepare', 'CUA_METHOD_MISSING')",
    "const listed = await at('prepare', () => cua.listApps())",
    "if (!Array.isArray(listed) || !listed.some(app => app && app.id === APP_ID)) fail('prepare', 'CODEX_APP_NOT_RUNNING')",
    "const app = await at('prepare', () => cua.getApp(APP_ID))",
    "const modules = await at('tree', () => import(TREE_MODULE))",
    "const all = await at('window', () => app.getWindows())",
    'const visible = Array.isArray(all) ? all.filter(win => win && win.isOnScreen && win.title && win.bounds && win.bounds.width > 0 && win.bounds.height > 0) : []',
    'let result = null',
    "if (visible.length === 0) result = { ok: false, reason: 'no-visible-window', observations: [] }",
    "else if (visible.length !== 1) result = { ok: false, reason: visible.length > 4 ? 'window-count-exceeded' : 'window-ambiguous', observations: [] }",
    "else if (visible[0].windowId !== WINDOW_ID) result = { ok: false, reason: 'window-changed', observations: [] }",
    'else {',
    '  const entry = visible[0]',
    '  let tree = ""',
    '  let treeError = false',
    '  try {',
    "    const win = await app.getWindow(WINDOW_ID)",
    "    const value = await win.getAccessibilityTree({ details: true, maxElements: 6000 })",
    "    if (typeof value === 'string') tree = value",
    '  } catch (error) { treeError = true }',
    '  if (treeError) {',
    "    result = { ok: false, reason: 'tree-unreadable', observations: [] }",
    '  } else {',
    "    result = modules.checkCodexDesktopPrefill([{ windowId: WINDOW_ID, title: entry.title, tree }], RECEIPT_TEXT, PROJECT_LABEL)",
    '  }',
    '}',
    "inspect('DSH_CODEX_STAGE_PRECHECK ' + JSON.stringify(result))",
  ], { APP_ID: appId, TREE_MODULE: CODEX_TREE_MODULE, RECEIPT_TEXT: receiptText, PROJECT_LABEL: projectLabel, WINDOW_ID: windowId })
}

export function buildCodexDesktopPrefillStageProgram(
  appId: string,
  receiptText: string,
  projectLabel: string,
  windowId: string,
): string {
  return stagedProgram('DSH_CODEX_STAGE_PREFILL ', 'window', [
    "const caps = await at('prepare', () => cua.getCapabilities())",
    "if (caps.sessionLocked !== false) fail('prepare', 'DESKTOP_NOT_UNLOCKED')",
    "if (!Array.isArray(caps.methods) || !caps.methods.includes('getApp') || !caps.methods.includes('listApps')) fail('prepare', 'CUA_METHOD_MISSING')",
    "const listed = await at('prepare', () => cua.listApps())",
    "if (!Array.isArray(listed) || !listed.some(app => app && app.id === APP_ID)) fail('prepare', 'CODEX_APP_NOT_RUNNING')",
    "const app = await at('prepare', () => cua.getApp(APP_ID))",
    "const modules = await at('tree', () => import(TREE_MODULE))",
    "const all = await at('window', () => app.getWindows())",
    'const visible = Array.isArray(all) ? all.filter(win => win && win.isOnScreen && win.title && win.bounds && win.bounds.width > 0 && win.bounds.height > 0) : []',
    'let result = null',
    "if (visible.length === 0) result = { ok: false, reason: 'no-visible-window', observations: [] }",
    "else if (visible.length !== 1) result = { ok: false, reason: visible.length > 4 ? 'window-count-exceeded' : 'window-ambiguous', observations: [] }",
    "else if (visible[0].windowId !== WINDOW_ID) result = { ok: false, reason: 'window-changed', observations: [] }",
    'else {',
    '  const entry = visible[0]',
    '  let tree = ""',
    '  let treeError = false',
    '  try {',
    "    const win = await app.getWindow(WINDOW_ID)",
    "    const value = await win.getAccessibilityTree({ details: true, maxElements: 6000 })",
    "    if (typeof value === 'string') tree = value",
    '  } catch (error) { treeError = true }',
    '  if (treeError) {',
    "    result = { ok: false, reason: 'tree-unreadable', observations: [] }",
    '  } else {',
    '    const observation = modules.observeCodexAccessibilityTree(tree, RECEIPT_TEXT, PROJECT_LABEL)',
    '    if (!observation.parse.ok) {',
    "      result = { ok: false, reason: observation.parse.reason || 'tree-parse', observations: [observation] }",
    '    } else {',
    "      const selected = modules.selectCodexDesktopTarget([{ windowId: WINDOW_ID, title: entry.title, tree }], RECEIPT_TEXT, PROJECT_LABEL)",
    '      if (!selected.ok) {',
    "        result = { ok: false, reason: selected.reason || 'target-not-confirmed', observations: [observation] }",
    '      } else {',
    '        let shot = null',
    '        let captureFailed = false',
    "        try { const win = await app.getWindow(WINDOW_ID); shot = await win.getScreenshot() } catch (error) { captureFailed = true }",
    '        if (captureFailed) {',
    "          result = { ok: false, reason: 'window-capture-failed', observations: [observation] }",
    '        } else {',
    '          result = { ok: true, target: selected.target, observation, treeBytes: tree.length }',
    '          inspect(shot)',
    '        }',
    '      }',
    '    }',
    '  }',
    '}',
    "inspect('DSH_CODEX_STAGE_PREFILL ' + JSON.stringify(result))",
  ], { APP_ID: appId, TREE_MODULE: CODEX_TREE_MODULE, RECEIPT_TEXT: receiptText, PROJECT_LABEL: projectLabel, WINDOW_ID: windowId })
}

export function buildCodexDesktopSubmitStageProgram(
  appId: string,
  receiptText: string,
  projectLabel: string,
  target: CodexDesktopTarget,
): string {
  return stagedProgram('DSH_CODEX_STAGE_SUBMIT ', 'tree', [
    "const caps = await at('prepare', () => cua.getCapabilities())",
    "if (caps.sessionLocked !== false) fail('prepare', 'DESKTOP_NOT_UNLOCKED')",
    "if (!Array.isArray(caps.methods) || !caps.methods.includes('getApp') || !caps.methods.includes('listApps')) fail('prepare', 'CUA_METHOD_MISSING')",
    "const listed = await at('prepare', () => cua.listApps())",
    "if (!Array.isArray(listed) || !listed.some(app => app && app.id === APP_ID)) fail('prepare', 'CODEX_APP_NOT_RUNNING')",
    "const app = await at('prepare', () => cua.getApp(APP_ID))",
    "const modules = await at('tree', () => import(TREE_MODULE))",
    "const all = await at('window', () => app.getWindows())",
    'const visible = Array.isArray(all) ? all.filter(win => win && win.isOnScreen && win.title && win.bounds && win.bounds.width > 0 && win.bounds.height > 0) : []',
    "if (visible.length === 0) fail('window', 'no-visible-window')",
    "if (visible.length !== 1) fail('window', visible.length > 4 ? 'window-count-exceeded' : 'window-ambiguous')",
    "if (visible[0].windowId !== TARGET.windowId) fail('window', 'window-changed')",
    "const win = await at('window', () => app.getWindow(TARGET.windowId))",
    'let tree = ""',
    'try {',
    "  const value = await win.getAccessibilityTree({ details: true, maxElements: 6000 })",
    "  if (typeof value === 'string') tree = value",
    "} catch (error) { fail('tree', 'TARGET_TREE_UNREADABLE') }",
    "const selected = modules.selectCodexDesktopTarget([{ windowId: TARGET.windowId, title: visible[0].title, tree }], RECEIPT_TEXT, PROJECT_LABEL)",
    "if (!selected.ok) fail('tree', selected.reason || 'target-not-confirmed')",
    "if (selected.target.windowId !== TARGET.windowId || selected.target.editorId !== TARGET.editorId || selected.target.sendId !== TARGET.sendId) fail('tree', 'TARGET_CHANGED')",
    "const dispatched = await at('dispatch', () => win.invoke(TARGET.sendId))",
    "if (!dispatched || dispatched.dispatched !== true) fail('dispatch', 'not-dispatched')",
    "inspect('DSH_CODEX_STAGE_SUBMIT ' + JSON.stringify({ ok: true, windowId: TARGET.windowId, via: 'invoke', dispatched: true, treeBytes: tree.length }))",
  ], { APP_ID: appId, TREE_MODULE: CODEX_TREE_MODULE, RECEIPT_TEXT: receiptText, PROJECT_LABEL: projectLabel, TARGET: target })
}

const WINDOW_SELECTION_REASONS = new Set([
  'no-candidate-window', 'window-identity', 'window-title-ambiguous', 'window-target-ambiguous',
  'no-visible-window', 'tree-unreadable', 'window-count-exceeded', 'window-ambiguous',
  'receipt-prefill-not-found', 'window-capture-failed', 'window-changed',
])
const PROJECT_SELECTION_REASONS = new Set(['composer-project-context-missing', 'active-project-conflict'])

function diagnosisError(
  reason: string,
  phase: 'precheck' | 'prefill',
  observations: CodexTreeObservation[],
): BridgeError {
  const token = safeReasonToken(reason)
  let error: BridgeError
  if (reason === 'draft-present' || reason === 'prefill-already-present') {
    error = new BridgeError('codexWindowDraft', token)
  } else if (PROJECT_SELECTION_REASONS.has(reason)) {
    error = new BridgeError('codexWindowProject', token)
  } else if (WINDOW_SELECTION_REASONS.has(reason)) {
    error = new BridgeError('codexWindowWindow', token)
  } else {
    error = new BridgeError('codexWindowTree', token)
  }
  error.evidence = { phase, reason: token, observations } satisfies CodexDesktopDiagnostics
  return error
}

export function buildCodexDesktopUri(project: string, receiptText: string): string {
  const url = new URL('codex://threads/new')
  url.searchParams.set('path', project)
  url.searchParams.set('prompt', receiptText)
  return url.toString()
}

/** Fixed blank-draft URI for the start stage: the project path is the only parameter. */
export function buildCodexDesktopStartUri(project: string): string {
  const url = new URL('codex://threads/new')
  url.searchParams.set('path', project)
  return url.toString()
}

function fixedCodexDesktopUri(url: string): URL {
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new Error('codex-desktop-uri') }
  const keys = [...parsed.searchParams.keys()].sort()
  const paths = parsed.searchParams.getAll('path')
  const prompts = parsed.searchParams.getAll('prompt')
  const pathOnly = keys.length === 1 && keys[0] === 'path' && paths.length === 1 && prompts.length === 0
  const withReceipt = keys.length === 2 && keys[0] === 'path' && keys[1] === 'prompt'
    && paths.length === 1 && prompts.length === 1
  if (parsed.protocol !== 'codex:' || parsed.hostname !== 'threads' || parsed.pathname !== '/new'
      || parsed.username !== '' || parsed.password !== '' || parsed.hash !== ''
      || (!pathOnly && !withReceipt) || paths[0] === '') {
    throw new Error('codex-desktop-uri')
  }
  return parsed
}

/**
 * Build a fixed ShellExecute invocation. Neither the URL nor any caller text
 * is placed in command-line arguments: both scripts are encoded UTF-16LE and
 * the target URL is additionally held as Base64 inside that fixed script.
 */
export function windowsShellExecuteCommand(url: string): { command: string; args: string[] } {
  fixedCodexDesktopUri(url)
  const target = Buffer.from(url, 'utf8').toString('base64')
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$target = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${target}'))`,
    'try {',
    '  $psi = New-Object System.Diagnostics.ProcessStartInfo',
    '  $psi.FileName = $target',
    '  $psi.UseShellExecute = $true',
    '  $null = [System.Diagnostics.Process]::Start($psi)',
    "  [Console]::Out.WriteLine('DSH_CODEX_SHELL_EXECUTE_OK')",
    '} catch {',
    "  [Console]::Error.WriteLine('DSH_CODEX_SHELL_EXECUTE_FAILED')",
    '  exit 1',
    '}',
  ].join('\n')
  const systemRoot = (process.env.SystemRoot?.trim() || 'C:\\Windows').replace(/[\\/]+$/, '')
  return {
    command: `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    args: [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
  }
}

const WINDOWS_SHELL_EXECUTE_OK = 'DSH_CODEX_SHELL_EXECUTE_OK'
const WINDOWS_SHELL_EXECUTE_FAILED = 'DSH_CODEX_SHELL_EXECUTE_FAILED'

/**
 * Run the encoded ShellExecute script and require its success marker. A
 * spawned explorer.exe or a zero exit code alone is not evidence of delivery.
 */
export function runWindowsShellExecute(
  url: string,
  launch: typeof spawn = spawn,
  timeoutMs = 10_000,
): Promise<void> {
  const { command, args } = windowsShellExecuteCommand(url)
  return new Promise((resolve, reject) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let stdout = ''
    let stderr = ''
    const child = launch(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false,
    })
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (error === undefined) resolve()
      else reject(error)
    }
    timer = setTimeout(() => {
      try { child.kill() } catch { /* The bounded launch still fails without a live child. */ }
      finish(new Error('shell-execute-timeout'))
    }, timeoutMs)
    child.once('error', () => finish(new Error('shell-execute-error')))
    child.stdout?.on('data', chunk => {
      if (stdout.length < 4096) stdout += String(chunk)
      if (stdout.includes(WINDOWS_SHELL_EXECUTE_OK)) {
        // A launched URI handler may inherit these pipes and outlive the
        // ShellExecute helper. The success marker is already authoritative.
        try { child.stdout?.destroy(); child.stderr?.destroy(); child.unref() } catch { /* Best effort after confirmed delivery. */ }
        finish()
      }
    })
    child.stderr?.on('data', chunk => {
      if (stderr.length < 4096) stderr += String(chunk)
    })
    child.once('close', code => {
      if (code === 0 && stdout.includes(WINDOWS_SHELL_EXECUTE_OK)) finish()
      else finish(new Error(stderr.includes(WINDOWS_SHELL_EXECUTE_FAILED)
        ? 'shell-execute-failed'
        : 'shell-execute-unconfirmed'))
    })
  })
}

function defaultOpenUrl(url: string): Promise<void> {
  if (process.platform === 'win32') return runWindowsShellExecute(url)
  const [command, args] = process.platform === 'darwin'
    ? ['open', [url]]
    : ['xdg-open', [url]]
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

function abortError(): Error {
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? abortError()
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (error === undefined) resolve()
      else reject(error)
    }
    const onAbort = () => finish(abortReason(signal))
    timer = setTimeout(() => finish(), Math.max(0, ms))
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

const defaultCodexDesktopClock: CodexDesktopClock = {
  now: () => performance.now(),
  isoNow: () => new Date().toISOString(),
  sleep: defaultSleep,
}

type StageReadFailure = { reason: string; observations: CodexTreeObservation[] }
type StageReadResult<T> = { ok: true; value: T } | { ok: false; reason: string; observations: CodexTreeObservation[] }

function transientStageFailure(error: unknown): StageReadFailure | undefined {
  if (!(error instanceof BridgeError)) return undefined
  const code = error.diagnostic.code
  if (code !== 'codexWindowWindow' && code !== 'codexWindowTree' && code !== 'codexWindowPrepare') return undefined
  const raw = error.diagnostic.params?.[0]
  if (code === 'codexWindowPrepare' && (raw === 'DESKTOP_NOT_UNLOCKED' || raw === 'CUA_METHOD_MISSING')) {
    return undefined
  }
  return {
    reason: typeof raw === 'string' ? safeReasonToken(raw) : 'stage-unready',
    observations: [],
  }
}

class CuaCodexDesktopDriver implements CodexDesktopDriver {
  constructor(private readonly ctx: Host, private readonly appId: string, private readonly projectLabel: string,
    private readonly timeoutMs: number, private readonly openUrl: (url: string) => Promise<void> = defaultOpenUrl,
    private readonly clock: CodexDesktopClock = defaultCodexDesktopClock) {}

  private lastOpenMono: number | undefined

  private async waitForStablePage(sinceMono: number | undefined, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (sinceMono === undefined) return
    const waitMs = sinceMono + CODEX_DESKTOP_STABILITY_MS - this.clock.now()
    if (waitMs > 0) await this.clock.sleep(waitMs, signal)
    signal.throwIfAborted()
  }

  private async readWithStability<T>(
    input: CodexDesktopDriverInput,
    options: {
      sinceMono: number | undefined
      deadlineMono: number
      phase: 'precheck' | 'prefill'
      attempt: () => Promise<StageReadResult<T>>
    },
  ): Promise<T> {
    await this.waitForStablePage(options.sinceMono, input.signal)
    let lastFailure: StageReadFailure | undefined
    let attempts = 0
    while (true) {
      input.signal.throwIfAborted()
      const now = this.clock.now()
      if (now > options.deadlineMono || attempts >= MAX_PRECHECK_ATTEMPTS) break
      attempts += 1
      let result: StageReadResult<T>
      try {
        result = await options.attempt()
      } catch (error) {
        input.signal.throwIfAborted()
        const failure = transientStageFailure(error)
        if (failure === undefined) throw error
        result = { ok: false, ...failure }
      }
      input.signal.throwIfAborted()
      if (result.ok) {
        return result.value
      }
      lastFailure = { reason: result.reason, observations: result.observations }
      const after = this.clock.now()
      if (after >= options.deadlineMono || attempts >= MAX_PRECHECK_ATTEMPTS) break
      const waitMs = Math.min(CODEX_DESKTOP_PRECHECK_RETRY_MS, options.deadlineMono - after)
      if (waitMs > 0) await this.clock.sleep(waitMs, input.signal)
    }
    if (lastFailure === undefined) throw new BridgeError('codexWindowTimeout', options.phase)
    throw diagnosisError(lastFailure.reason, options.phase, lastFailure.observations)
  }

  async startStage(input: CodexDesktopDriverInput): Promise<{ startedAt: string }> {
    // A proven turn-bound CUA call must exist before the host-side protocol
    // open. This guard is read-only and never reads the page before the open.
    await runCuaStage({
      ctx: this.ctx,
      agent: input.agent,
      stage: 'start',
      marker: 'DSH_CODEX_STAGE_START_GUARD ',
      code: buildCodexDesktopStartGuardProgram(this.appId),
      description: 'Verify DSH Computer Use access and the running Codex app before opening the blank draft',
      signal: input.signal,
      timeoutMs: this.timeoutMs,
    })
    const openMono = this.clock.now()
    const startedAt = this.clock.isoNow()
    this.lastOpenMono = openMono
    try {
      await this.openUrl(buildCodexDesktopStartUri(input.project))
    } catch {
      throw new BridgeError('codexWindowDeepLink')
    }
    input.signal.throwIfAborted()
    try {
      await this.readWithStability<{ windowId: string }>(input, {
        sinceMono: openMono,
        deadlineMono: openMono + CODEX_DESKTOP_PRECHECK_TIMEOUT_MS,
        phase: 'precheck',
        attempt: async () => {
          const value = await runCuaStage({
            ctx: this.ctx,
            agent: input.agent,
            stage: 'start',
            marker: 'DSH_CODEX_STAGE_START ',
            code: buildCodexDesktopStartStageProgram(this.appId, input.receiptText, this.projectLabel),
            description: "Wait for the bound project's blank draft to become ready, focused and visibly blank without typing",
            signal: input.signal,
            timeoutMs: this.timeoutMs,
            acceptFailure: true,
          })
          const prefill = readPrefill(value)
          if (prefill === undefined) throw new BridgeError('codexWindowOutput', 'start')
          return prefill.ok
            ? { ok: true, value: { windowId: prefill.windowId } }
            : { ok: false, reason: prefill.reason, observations: prefill.observations }
        },
      })
    } catch (error) {
      if (error instanceof BridgeError) {
        error.evidence = {
          ...(isRecord(error.evidence) ? error.evidence : {}),
          startedAt,
        }
      }
      throw error
    }
    input.signal.throwIfAborted()
    return { startedAt }
  }

  async prepare(input: CodexDesktopDriverInput): Promise<CuaPrepare> {
    const value = await runCuaStage({
      ctx: this.ctx,
      agent: input.agent,
      stage: 'prepare',
      marker: 'DSH_CODEX_PREPARE ',
      code: buildCodexDesktopPrepareProgram(this.appId, input.receiptText, this.projectLabel),
      description: 'Check DSH Computer Use access and the blank Codex composer before opening any deep link',
      signal: input.signal,
      timeoutMs: this.timeoutMs,
    })
    const windows = readWindowSummaries(value.windows)
    const prefill = readPrefill(value.prefill)
    if (windows === undefined || prefill === undefined) throw new BridgeError('codexWindowOutput', 'prepare')
    const displayName = typeof value.displayName === 'string' ? value.displayName : ''
    this.ctx.logger?.info?.(`codex-window: DSH CUA prepared ${windows.length} visible ${displayName} window(s)`)
    return {
      appId: typeof value.appId === 'string' ? value.appId : this.appId,
      displayName,
      windows,
      prefill,
    }
  }

  async inspect(input: CodexDesktopDriverInput): Promise<CodexDesktopInspection> {
    const url = buildCodexDesktopUri(input.project, input.receiptText)
    try {
      await this.openUrl(url)
    } catch {
      throw new BridgeError('codexWindowDeepLink')
    }
    const value = await runCuaStage({
      ctx: this.ctx,
      agent: input.agent,
      stage: 'inspect',
      marker: 'DSH_CODEX_INSPECT ',
      code: buildCodexDesktopInspectProgram(this.appId, input.receiptText, this.projectLabel),
      description: 'Parse the actual Codex accessibility tree in CUA and return only sanitized evidence plus one target locator',
      signal: input.signal,
      timeoutMs: this.timeoutMs,
      acceptFailure: true,
    })
    if (value.ok === false) {
      const observations = readTreeObservations(value.observations)
      if (observations === undefined) throw new BridgeError('codexWindowOutput', 'inspect')
      return { ok: false, reason: safeReasonToken(value.reason), observations }
    }
    const target = value.target
    if (!isRecord(target) || typeof target.windowId !== 'string' || target.windowId === ''
        || typeof target.editorId !== 'string' || target.editorId === ''
        || typeof target.sendId !== 'string' || target.sendId === '') {
      throw new BridgeError('codexWindowOutput', 'inspect')
    }
    const observation = value.observation === undefined
      ? undefined
      : readTreeObservations([value.observation])?.[0]
    if (value.observation !== undefined && observation === undefined) {
      throw new BridgeError('codexWindowOutput', 'inspect')
    }
    return {
      ok: true,
      target: { windowId: target.windowId, editorId: target.editorId, sendId: target.sendId },
      ...(observation === undefined ? {} : { observation }),
      ...(typeof value.treeBytes === 'number' ? { treeBytes: value.treeBytes } : {}),
    }
  }

  async submit(input: CodexDesktopDriverInput, target: CodexDesktopTarget): Promise<CuaSubmission> {
    const value = await runCuaStage({
      ctx: this.ctx,
      agent: input.agent,
      stage: 'submit',
      marker: 'DSH_CODEX_SUBMIT ',
      code: buildCodexDesktopSubmitProgram(this.appId, input.receiptText, this.projectLabel, target),
      description: 'Recheck the unique DART composer and invoke its own send control once',
      signal: input.signal,
      timeoutMs: this.timeoutMs,
    })
    if (value.dispatched !== true) throw new BridgeError('codexWindowDispatch', 'not-dispatched')
    if (typeof value.windowId === 'string' && value.windowId !== target.windowId) {
      throw new BridgeError('codexWindowOutput', 'submit')
    }
    return {
      windowId: target.windowId,
      via: 'invoke',
      dispatched: true,
      treeBytes: typeof value.treeBytes === 'number' ? value.treeBytes : 0,
    }
  }

  async observeStage(input: CodexDesktopDriverInput): Promise<CuaStageObservation> {
    const value = await this.readWithStability<Omit<Extract<CuaStageObservation, { ok: true }>, 'ok'>>(input, {
      sinceMono: this.lastOpenMono,
      deadlineMono: this.clock.now() + CODEX_DESKTOP_PRECHECK_TIMEOUT_MS,
      phase: 'precheck',
      attempt: async () => {
        const response = await runCuaStage({
          ctx: this.ctx,
          agent: input.agent,
          stage: 'observe',
          marker: 'DSH_CODEX_STAGE_OBSERVE ',
          code: buildCodexDesktopObserveStageProgram(this.appId, input.receiptText, this.projectLabel),
          description: 'Bind the one visible Codex window, read its sanitized summary and capture its screenshot',
          signal: input.signal,
          timeoutMs: this.timeoutMs,
          acceptFailure: true,
          image: true,
        })
        if (response.ok === false) {
          const observations = readTreeObservations(response.observations)
          if (observations === undefined) throw new BridgeError('codexWindowOutput', 'observe')
          return { ok: false, reason: safeReasonToken(response.reason), observations }
        }
        if (typeof response.windowId !== 'string' || response.windowId === '') {
          throw new BridgeError('codexWindowOutput', 'observe')
        }
        const observation = readTreeObservations([response.observation])?.[0]
        if (observation === undefined) throw new BridgeError('codexWindowOutput', 'observe')
        return {
          ok: true,
          value: {
            windowId: response.windowId,
            observation,
            ...(typeof response.treeBytes === 'number' ? { treeBytes: response.treeBytes } : {}),
            image: requireCuaImageBlock(response.image, 'observe'),
          },
        }
      },
    })
    return { ok: true, ...value }
  }

  async precheckStage(input: CodexDesktopDriverInput, windowId: string): Promise<CodexDesktopPrefill> {
    const prefill = await this.readWithStability<CodexDesktopPrefill>(input, {
      sinceMono: this.lastOpenMono,
      deadlineMono: this.clock.now() + CODEX_DESKTOP_PRECHECK_TIMEOUT_MS,
      phase: 'precheck',
      attempt: async () => {
        const value = await runCuaStage({
          ctx: this.ctx,
          agent: input.agent,
          stage: 'precheck',
          marker: 'DSH_CODEX_STAGE_PRECHECK ',
          code: buildCodexDesktopPrecheckStageProgram(this.appId, input.receiptText, this.projectLabel, windowId),
          description: 'Re-read the bound Codex window and require a blank composer before the fixed deep link',
          signal: input.signal,
          timeoutMs: this.timeoutMs,
          acceptFailure: true,
        })
        const parsed = readPrefill(value)
        if (parsed === undefined) throw new BridgeError('codexWindowOutput', 'precheck')
        return parsed.ok
          ? { ok: true, value: parsed }
          : { ok: false, reason: parsed.reason, observations: parsed.observations }
      },
    })
    if (!prefill.ok) throw diagnosisError(prefill.reason, 'precheck', prefill.observations)
    if (prefill.windowId !== windowId) throw new BridgeError('codexWindowWindow', 'window-changed')
    return prefill
  }

  async prefillStage(input: CodexDesktopDriverInput, windowId: string): Promise<CuaStagePrefill> {
    const url = buildCodexDesktopUri(input.project, input.receiptText)
    const openMono = this.clock.now()
    this.lastOpenMono = openMono
    try {
      await this.openUrl(url)
    } catch {
      throw new BridgeError('codexWindowDeepLink')
    }
    input.signal.throwIfAborted()
    const value = await this.readWithStability<Omit<Extract<CuaStagePrefill, { ok: true }>, 'ok'>>(input, {
      sinceMono: openMono,
      deadlineMono: openMono + CODEX_DESKTOP_PRECHECK_TIMEOUT_MS,
      phase: 'prefill',
      attempt: async () => {
        const response = await runCuaStage({
          ctx: this.ctx,
          agent: input.agent,
          stage: 'prefill',
          marker: 'DSH_CODEX_STAGE_PREFILL ',
          code: buildCodexDesktopPrefillStageProgram(this.appId, input.receiptText, this.projectLabel, windowId),
          description: 'Re-read the bound Codex window after the fixed deep link and capture the prefilled screenshot',
          signal: input.signal,
          timeoutMs: this.timeoutMs,
          acceptFailure: true,
          image: true,
        })
        if (response.ok === false) {
          const observations = readTreeObservations(response.observations)
          if (observations === undefined) throw new BridgeError('codexWindowOutput', 'prefill')
          return { ok: false, reason: safeReasonToken(response.reason), observations }
        }
        const target = readDesktopTarget(response.target)
        if (target === undefined) throw new BridgeError('codexWindowOutput', 'prefill')
        if (target.windowId !== windowId) {
          return { ok: false, reason: 'window-changed', observations: [] }
        }
        const observation = readTreeObservations([response.observation])?.[0]
        if (observation === undefined) throw new BridgeError('codexWindowOutput', 'prefill')
        return {
          ok: true,
          value: {
            target,
            observation,
            ...(typeof response.treeBytes === 'number' ? { treeBytes: response.treeBytes } : {}),
            image: requireCuaImageBlock(response.image, 'prefill'),
          },
        }
      },
    })
    return { ok: true, ...value }
  }

  async submitStage(input: CodexDesktopDriverInput, target: CodexDesktopTarget): Promise<CuaSubmission> {
    const value = await runCuaStage({
      ctx: this.ctx,
      agent: input.agent,
      stage: 'submit',
      marker: 'DSH_CODEX_STAGE_SUBMIT ',
      code: buildCodexDesktopSubmitStageProgram(this.appId, input.receiptText, this.projectLabel, target),
      description: 'Re-read the bound Codex window, confirm the same target and invoke its own send control once',
      signal: input.signal,
      timeoutMs: this.timeoutMs,
    })
    if (value.dispatched !== true) throw new BridgeError('codexWindowDispatch', 'not-dispatched')
    if (typeof value.windowId === 'string' && value.windowId !== target.windowId) {
      throw new BridgeError('codexWindowOutput', 'submit')
    }
    return {
      windowId: target.windowId,
      via: 'invoke',
      dispatched: true,
      treeBytes: typeof value.treeBytes === 'number' ? value.treeBytes : 0,
    }
  }
}

function readWindowSummaries(value: unknown): CuaPrepare['windows'] | undefined {
  if (!Array.isArray(value) || value.length > 16) return undefined
  const result: CuaPrepare['windows'] = []
  for (const candidate of value) {
    if (!isRecord(candidate) || typeof candidate.windowId !== 'string' || candidate.windowId === '') return undefined
    result.push({
      windowId: candidate.windowId,
      width: typeof candidate.width === 'number' && Number.isFinite(candidate.width) ? candidate.width : 0,
      height: typeof candidate.height === 'number' && Number.isFinite(candidate.height) ? candidate.height : 0,
    })
  }
  return result
}

function readTreeObservations(value: unknown): CodexTreeObservation[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 8) return undefined
  for (const item of value) {
    if (!isRecord(item) || typeof item.treeBytes !== 'number' || !isRecord(item.parse)
        || typeof item.parse.ok !== 'boolean' || !isRecord(item.project) || !isRecord(item.receipt)
        || !Array.isArray(item.editors) || !Array.isArray(item.invokeControls)
        || !isRecord(item.controlTypes)) return undefined
  }
  return value as unknown as CodexTreeObservation[]
}

function readPrefill(value: unknown): CodexDesktopPrefill | undefined {
  if (!isRecord(value) || typeof value.ok !== 'boolean') return undefined
  if (value.ok === true) {
    return typeof value.windowId === 'string' && value.windowId !== ''
      ? { ok: true, windowId: value.windowId }
      : undefined
  }
  const observations = readTreeObservations(value.observations)
  if (observations === undefined) return undefined
  return { ok: false, reason: safeReasonToken(value.reason), observations }
}

function readDesktopTarget(value: unknown): CodexDesktopTarget | undefined {
  if (!isRecord(value) || typeof value.windowId !== 'string' || value.windowId === ''
      || typeof value.editorId !== 'string' || value.editorId === ''
      || typeof value.sendId !== 'string' || value.sendId === '') return undefined
  return { windowId: value.windowId, editorId: value.editorId, sendId: value.sendId }
}

export type CodexDesktopExecutorOptions = {
  driver?: CodexDesktopDriver
  catalog?: CodexDesktopCatalog
  openUrl?: (url: string) => Promise<void>
  clock?: CodexDesktopClock
  codexHome?: string
}

type CodexDesktopStageFlow = {
  sessionId: string
  project: string
  handoffId: string
  phase: 'starting' | 'started' | 'observing' | 'observed'
    | 'preparing' | 'prepared' | 'submitting' | 'submitted'
  startedAt?: string
  windowId: string
  target?: CodexDesktopTarget
  observation?: CodexTreeObservation
}

export class CodexDesktopExecutor {
  private readonly config: Settings['codexDesktop']
  private readonly allowedProjects: Set<string>
  private readonly driver: CodexDesktopDriver
  private readonly catalog: CodexDesktopCatalog
  private stageFlow: CodexDesktopStageFlow | undefined
  private stageBusy = false

  constructor(
    private readonly ctx: Host,
    private readonly gate: CodexWindowGate,
    settings: Settings,
    options: CodexDesktopExecutorOptions = {},
  ) {
    this.config = settings.codexDesktop
    this.allowedProjects = new Set<string>()
    for (const root of this.config.projectRoots) {
      try { this.allowedProjects.add(canonicalProject(root)) } catch { /* An invalid configured root grants nothing. */ }
    }
    this.catalog = options.catalog ?? new LocalCodexCatalog(options.codexHome)
    this.driver = options.driver ?? new CuaCodexDesktopDriver(
      ctx, this.config.appId, this.config.projectLabel, this.config.timeoutMs,
      options.openUrl ?? defaultOpenUrl, options.clock ?? defaultCodexDesktopClock)
  }

  private scope(target: { sessionId?: unknown; project?: unknown }): { sessionId: string; project: string; agent: Agent } {
    if (this.config.enabled !== true) throw new BridgeError('codexWindowHost')
    if (this.config.appId.trim() === '') throw new BridgeError('codexWindowHost')
    if (this.config.projectLabel.trim() === '') throw new BridgeError('codexWindowHost')
    if (typeof target.sessionId !== 'string' || target.sessionId.trim() === '') throw new BridgeError('codexWindowSession')
    const project = canonicalProject(target.project)
    if (!this.allowedProjects.has(project)) throw new BridgeError('codexWindowProject')
    const agent = this.ctx.get('agents')?.get?.(target.sessionId)
    if (agent === undefined || agent.id !== target.sessionId || agent.session?.header?.origin === 'subagent') {
      throw new BridgeError('codexWindowSession')
    }
    if (!sameDirectory(agent.session?.header?.cwd, project)) throw new BridgeError('codexWindowBinding')
    return { sessionId: target.sessionId, project, agent }
  }

  private stageRequest(input: CodexDesktopStageInput): {
    sessionId: string
    project: string
    handoffId: string
    signal: AbortSignal
    request: { sessionId: string; project: string; handoffId: string; action: typeof CODEX_WINDOW_ACTION }
    driverInput: CodexDesktopDriverInput
  } {
    if (input === null || typeof input !== 'object') throw new BridgeError('codexWindowRequest')
    const scope = this.scope(input)
    if (typeof input.handoffId !== 'string' || input.handoffId.trim() === '') {
      throw new BridgeError('codexWindowRequest')
    }
    if (input.signal === undefined || input.signal === null
        || typeof input.signal.throwIfAborted !== 'function') {
      throw new BridgeError('codexWindowRequest')
    }
    input.signal.throwIfAborted()
    const handoffId = input.handoffId
    return {
      sessionId: scope.sessionId,
      project: scope.project,
      handoffId,
      signal: input.signal,
      request: {
        sessionId: scope.sessionId,
        project: scope.project,
        handoffId,
        action: CODEX_WINDOW_ACTION,
      },
      driverInput: {
        ...scope,
        projectLabel: this.config.projectLabel,
        receiptText: this.config.receiptText,
        signal: input.signal,
      },
    }
  }

  async authorizeReceipt(input: { sessionId?: unknown; project?: unknown; signal?: AbortSignal; locale?: unknown }): Promise<CodexWindowStatus> {
    const scope = this.scope(input)
    return this.gate.authorizeReceiptForAuthorized(
      { sessionId: scope.sessionId, project: scope.project },
      this.config.receiptText,
      input.signal,
      input.locale,
    )
  }

  /**
   * Native Codex project selection is checked before any window read and again
   * after the deep link. It is paired with the in-window composer label in
   * selectCodexDesktopTarget; a sidebar label is never enough on its own.
   */
  private async waitForProjectSelected(project: string, signal: AbortSignal): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      signal.throwIfAborted()
      let selected = false
      try {
        selected = await this.catalog.selected(project)
      } catch {
        selected = false
      }
      if (selected) return
      if (attempt < 19) await new Promise<void>(resolve => setTimeout(resolve, 150))
    }
    throw new BridgeError('codexWindowProject')
  }

  async create(input: { sessionId?: unknown; project?: unknown; handoffId?: unknown; signal?: AbortSignal }): Promise<CodexWindowCreation> {
    // The legacy one-shot create path is not part of a P7 stage flow.
    if (this.stageBusy || this.stageFlow !== undefined) throw new BridgeError('codexWindowChanged')
    const scope = this.scope(input)
    if (typeof input.handoffId !== 'string' || input.handoffId.trim() === '') throw new BridgeError('codexWindowRequest')
    const handoffId = input.handoffId
    const signal = input.signal ?? new AbortController().signal
    const receiptText = this.config.receiptText
    const request = {
      sessionId: scope.sessionId,
      project: scope.project,
      handoffId,
      action: CODEX_WINDOW_ACTION,
    } as const
    // Validate owner grant, receipt scope, duplicate/unknown and journal
    // before asking DSH Computer Use to inspect an app.
    this.gate.preflightForAuthorized(request, receiptText)
    const driverInput: CodexDesktopDriverInput = {
      ...scope, projectLabel: this.config.projectLabel, receiptText, signal,
    }
    await this.waitForProjectSelected(scope.project, signal)
    const prepared = await this.driver.prepare(driverInput)
    if (!prepared.prefill.ok) {
      throw diagnosisError(prepared.prefill.reason, 'precheck', prepared.prefill.observations)
    }
    const inspection = await this.driver.inspect(driverInput)
    if (!inspection.ok) {
      throw diagnosisError(inspection.reason, 'prefill', inspection.observations)
    }
    await this.waitForProjectSelected(scope.project, signal)
    const before = await this.catalog.matches(scope.project, receiptText)
    const transport: CodexWindowTransport = async request => {
      const submission = await this.driver.submit({ ...driverInput, ...request }, inspection.target)
      if (submission.dispatched !== true) throw new BridgeError('codexWindowDesktop')
      const threadId = await this.catalog.waitForNew(scope.project, receiptText, before, signal,
        Math.min(this.config.timeoutMs, 120000))
      const proof = await this.catalog.lookup(threadId, scope.project, receiptText)
      if (proof === undefined || !proof.cwdMatches || !proof.projectMatches || !proof.firstUserMessageMatches) {
        throw new BridgeError('codexWindowLookup')
      }
      return { threadId }
    }
    return this.gate.createForAuthorized(
      request,
      transport,
      receiptText,
    )
  }

  /**
   * P7 trusted stage 0. This is the first side-effecting desktop stage: after
   * the owner grant, project binding and duplicate checks it opens exactly one
   * fixed path-only new-session deep link. The driver owns the post-open 2s
   * quiet period, focus/tree readiness retries within 10s and the auditable
   * open timestamp. This stage never types into or submits the draft.
   */
  async start(input: CodexDesktopStageInput): Promise<{ startedAt: string }> {
    const flow = this.stageRequest(input)
    this.gate.preflightForAuthorized(flow.request, this.config.receiptText)
    if (this.stageBusy || this.stageFlow !== undefined) throw new BridgeError('codexWindowChanged')
    if (this.driver.startStage === undefined) throw new BridgeError('codexWindowHost')
    this.stageFlow = {
      sessionId: flow.sessionId,
      project: flow.project,
      handoffId: flow.handoffId,
      phase: 'starting',
      windowId: '',
    }
    this.stageBusy = true
    try {
      await this.waitForProjectSelected(flow.project, flow.signal)
      flow.signal.throwIfAborted()
      this.gate.preflightForAuthorized(flow.request, this.config.receiptText)
      const existing = await this.catalog.matches(flow.project, this.config.receiptText)
      if (!Array.isArray(existing)) throw new BridgeError('codexWindowLookup')
      if (existing.length > 0) throw new BridgeError('codexWindowDuplicate')
      flow.signal.throwIfAborted()
      this.gate.preflightForAuthorized(flow.request, this.config.receiptText)
      const started = await this.driver.startStage(flow.driverInput)
      await this.waitForProjectSelected(flow.project, flow.signal)
      flow.signal.throwIfAborted()
      this.gate.preflightForAuthorized(flow.request, this.config.receiptText)
      if (!isRecord(started) || typeof started.startedAt !== 'string'
          || !Number.isFinite(Date.parse(started.startedAt))) {
        throw new BridgeError('codexWindowOutput', 'start')
      }
      this.stageFlow.startedAt = started.startedAt
      this.stageFlow.phase = 'started'
      return { startedAt: started.startedAt }
    } finally {
      this.stageBusy = false
    }
  }

  /**
   * P7 trusted stage 1. Preflight the existing owner grant, bind one live
   * session/project/handoff started by stage 0 and only then let the model see
   * the bound window's screenshot and sanitized summary. A draft or an already
   * prefilled receipt is still observable here; nothing is prefilled or sent.
   */
  async observe(input: CodexDesktopStageInput): Promise<CodexDesktopStageResult> {
    const flow = this.stageRequest(input)
    this.gate.preflightForAuthorized(flow.request, this.config.receiptText)
    const state = this.stageFlow
    if (this.stageBusy || state === undefined || state.sessionId !== flow.sessionId
        || state.project !== flow.project || state.handoffId !== flow.handoffId
        || state.phase !== 'started') {
      throw new BridgeError('codexWindowChanged')
    }
    if (this.driver.observeStage === undefined) throw new BridgeError('codexWindowHost')
    state.phase = 'observing'
    this.stageBusy = true
    try {
      await this.waitForProjectSelected(flow.project, flow.signal)
      flow.signal.throwIfAborted()
      this.gate.preflightForAuthorized(flow.request, this.config.receiptText)
      const observed = await this.driver.observeStage(flow.driverInput)
      flow.signal.throwIfAborted()
      this.gate.preflightForAuthorized(flow.request, this.config.receiptText)
      if (!observed.ok) throw diagnosisError(observed.reason, 'precheck', observed.observations)
      const observation = readTreeObservations([observed.observation])?.[0]
      if (typeof observed.windowId !== 'string' || observed.windowId === '' || observation === undefined) {
        throw new BridgeError('codexWindowOutput', 'observe')
      }
      const image = requireCuaImageBlock(observed.image, 'observe')
      state.windowId = observed.windowId
      state.observation = observation
      state.phase = 'observed'
      return { image, summary: observation }
    } finally {
      this.stageBusy = false
    }
  }

  /**
   * P7 trusted stage 2. Re-read the same bound window and require a blank
   * composer (no draft, no earlier prefill) before opening the fixed deep
   * link. After prefill the window is re-read and re-selected; only then do
   * the target ids and the second screenshot return to the model.
   */
  async prepare(input: CodexDesktopStageInput): Promise<CodexDesktopStageResult> {
    const flow = this.stageRequest(input)
    this.gate.preflightForAuthorized(flow.request, this.config.receiptText)
    const state = this.stageFlow
    if (this.stageBusy || state === undefined || state.sessionId !== flow.sessionId
        || state.project !== flow.project || state.handoffId !== flow.handoffId
        || state.phase !== 'observed') {
      throw new BridgeError('codexWindowChanged')
    }
    if (this.driver.precheckStage === undefined || this.driver.prefillStage === undefined) {
      throw new BridgeError('codexWindowHost')
    }
    state.phase = 'preparing'
    this.stageBusy = true
    try {
      await this.waitForProjectSelected(flow.project, flow.signal)
      flow.signal.throwIfAborted()
      this.gate.preflightForAuthorized(flow.request, this.config.receiptText)
      const prefill = await this.driver.precheckStage(flow.driverInput, state.windowId)
      flow.signal.throwIfAborted()
      this.gate.preflightForAuthorized(flow.request, this.config.receiptText)
      if (!prefill.ok) throw diagnosisError(prefill.reason, 'precheck', prefill.observations)
      if (prefill.windowId !== state.windowId) throw new BridgeError('codexWindowWindow', 'window-changed')
      const prefilled = await this.driver.prefillStage(flow.driverInput, state.windowId)
      flow.signal.throwIfAborted()
      this.gate.preflightForAuthorized(flow.request, this.config.receiptText)
      if (!prefilled.ok) throw diagnosisError(prefilled.reason, 'prefill', prefilled.observations)
      const target = readDesktopTarget(prefilled.target)
      if (target === undefined) throw new BridgeError('codexWindowOutput', 'prepare')
      if (target.windowId !== state.windowId) throw new BridgeError('codexWindowWindow', 'window-changed')
      const observation = readTreeObservations([prefilled.observation])?.[0]
      if (observation === undefined) throw new BridgeError('codexWindowOutput', 'prepare')
      const image = requireCuaImageBlock(prefilled.image, 'prepare')
      await this.waitForProjectSelected(flow.project, flow.signal)
      flow.signal.throwIfAborted()
      this.gate.preflightForAuthorized(flow.request, this.config.receiptText)
      state.target = target
      state.observation = observation
      state.phase = 'prepared'
      return { image, summary: observation }
    } finally {
      this.stageBusy = false
    }
  }

  /**
   * P7 trusted stage 3. Preflight, re-read the bound window, require the same
   * target/project/receipt/send control and invoke that send exactly once
   * inside the existing creation journal. Unknown outcomes stay frozen and
   * lookup still proves the new thread before this resolves.
   */
  async submit(input: CodexDesktopStageInput): Promise<CodexWindowCreation> {
    const flow = this.stageRequest(input)
    this.gate.preflightForAuthorized(flow.request, this.config.receiptText)
    const state = this.stageFlow
    if (this.stageBusy || state === undefined || state.sessionId !== flow.sessionId
        || state.project !== flow.project || state.handoffId !== flow.handoffId
        || state.phase !== 'prepared' || state.target === undefined
        || state.target.windowId !== state.windowId) {
      throw new BridgeError('codexWindowChanged')
    }
    if (this.driver.submitStage === undefined) throw new BridgeError('codexWindowHost')
    const target = state.target
    const receiptText = this.config.receiptText
    state.phase = 'submitting'
    this.stageBusy = true
    try {
      await this.waitForProjectSelected(flow.project, flow.signal)
      flow.signal.throwIfAborted()
      this.gate.preflightForAuthorized(flow.request, receiptText)
      const before = await this.catalog.matches(flow.project, receiptText)
      if (!Array.isArray(before)) throw new BridgeError('codexWindowLookup')
      // A duplicate receipt that appeared after observe/prepare must refuse
      // before any journal entry or CUA call. Never create a second thread.
      if (before.length > 0) throw new BridgeError('codexWindowDuplicate')
      // Cancellation is rechecked after the last asynchronous read, before
      // the journal can be written and before the one send can be dispatched.
      flow.signal.throwIfAborted()
      const transport: CodexWindowTransport = async request => {
        flow.signal.throwIfAborted()
        const submission = await this.driver.submitStage!({ ...flow.driverInput, ...request }, target)
        if (submission.dispatched !== true) throw new BridgeError('codexWindowDesktop')
        const threadId = await this.catalog.waitForNew(flow.project, receiptText, before, flow.signal,
          Math.min(this.config.timeoutMs, 120000))
        const proof = await this.catalog.lookup(threadId, flow.project, receiptText)
        if (proof === undefined || !proof.cwdMatches || !proof.projectMatches || !proof.firstUserMessageMatches) {
          throw new BridgeError('codexWindowLookup')
        }
        return { threadId }
      }
      const creation = await this.gate.createForAuthorized(flow.request, transport, receiptText)
      state.phase = 'submitted'
      return creation
    } finally {
      this.stageBusy = false
    }
  }

  async lookup(input: { project?: unknown; threadId?: unknown; receiptText?: unknown }): Promise<CodexThreadProof | undefined> {
    if (this.config.enabled !== true) throw new BridgeError('codexWindowHost')
    const project = canonicalProject(input.project)
    if (!this.allowedProjects.has(project)) throw new BridgeError('codexWindowProject')
    if (typeof input.threadId !== 'string' || input.threadId.trim() === '') throw new BridgeError('codexWindowLookup')
    const receiptText = typeof input.receiptText === 'string' ? input.receiptText : this.config.receiptText
    return this.catalog.lookup(input.threadId, project, receiptText)
  }
}

export function createCodexDesktopExecutor(
  ctx: Host,
  gate: CodexWindowGate,
  settings: Settings,
  options: CodexDesktopExecutorOptions = {},
): CodexDesktopExecutor {
  return new CodexDesktopExecutor(ctx, gate, settings, options)
}

export type CodexProjectStateRead =
  | { checked: false; reason: 'lookup' }
  | {
    checked: true
    mapped: boolean
    projectIdMatches: boolean | null
    selection: 'match' | 'conflict' | 'none' | 'unknown'
  }

/**
 * Read-only check that the configured Codex project id maps to the DART root
 * and that the Codex selected-project state points at the same project. The
 * result has only booleans and enums; titles and thread content stay out.
 */
export async function readCodexProjectState(
  project: string,
  expectedProjectId?: string,
  codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'),
): Promise<CodexProjectStateRead> {
  let global: SqliteDatabase | undefined
  try {
    const { DatabaseSync } = await sqlite()
    global = new DatabaseSync(join(codexHome, '.codex-global-state.sqlite'), { readOnly: true })
    const projectId = projectForRoot(global, project)
    const projectIdMatches = expectedProjectId === undefined ? null : expectedProjectId === projectId
    if (projectId === undefined) {
      return { checked: true, mapped: false, projectIdMatches, selection: 'unknown' }
    }
    let sawMatch = false
    let conflict = false
    try {
      const rows = global.prepare(
        "SELECT value FROM settings WHERE scope = 'global' AND key LIKE '%:selected-project:%'",
      ).all() as { value?: unknown }[]
      for (const row of rows) {
        if (typeof row.value !== 'string') {
          conflict = true
          continue
        }
        let value: unknown
        try {
          value = JSON.parse(row.value)
        } catch {
          conflict = true
          continue
        }
        if (value === null) continue
        if (!isRecord(value) || value.type !== 'local' || value.projectId !== projectId) conflict = true
        else sawMatch = true
      }
    } catch {
      return { checked: true, mapped: true, projectIdMatches, selection: 'unknown' }
    }
    return {
      checked: true,
      mapped: true,
      projectIdMatches,
      selection: conflict ? 'conflict' : sawMatch ? 'match' : 'none',
    }
  } catch {
    return { checked: false, reason: 'lookup' }
  } finally {
    try { global?.close() } catch { /* Best effort: read-only handle. */ }
  }
}
