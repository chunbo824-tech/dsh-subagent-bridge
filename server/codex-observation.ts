import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BridgeError } from './diagnostics.js'
import type { BridgeCode } from '../shared/diagnostics.js'
import type { Agent, Host } from './host.js'
import { runCuaStage, safeReasonToken } from './codex-cua.js'
import type { CodexTreeObservation } from './codex-desktop-tree.js'
import {
  readCodexProjectState,
  sameDirectory,
  type CodexProjectStateRead,
} from './codex-desktop.js'
import { P7_PINS, type CodexP7Pins } from './codex-p7-pins.js'
import { DEFAULTS } from './settings.js'

// Isolated P7 experiment module. The normal plugin entrypoint neither
// constructs this observer nor provides it as a service, so an ordinary
// installation has no observation path or P7 preflight capability.
export const OBSERVATION_CONFIG_NAME = 'p7-local.json'
export const OBSERVATION_REPORT_NAME = 'p7-observation.json'
export const OBSERVATION_MARKER = 'DSH_CODEX_OBSERVE '
export const OBSERVATION_MAX_WINDOWS = 4
export const OBSERVATION_MAX_ELEMENTS = 6000
const OBSERVATION_DEFAULT_TIMEOUT_MS = 120000
const OBSERVATION_MAX_TIMEOUT_MS = 180000
const OBSERVATION_MIN_TIMEOUT_MS = 1000

export const DEFAULT_OBSERVATION_CONFIG_FILE = fileURLToPath(new URL('../../p7-local.json', import.meta.url))
export const DEFAULT_OBSERVATION_REPORT_FILE = fileURLToPath(new URL('../../p7-observation.json', import.meta.url))

export type CodexObservationConfig = {
  version: 1
  enabled: true
  singleVerify: boolean
  project: string
  projectLabel: string
  appId: string
  codexProjectId?: string
  timeoutMs: number
}

export type CodexObservationConfigState =
  | { state: 'ready'; config: CodexObservationConfig }
  | { state: 'missing' | 'invalid' | 'disabled' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validId(value: unknown, max = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

function validText(value: unknown, max: number): value is string {
  return validId(value, max) && value.length > 0
}

function canonicalDirectory(value: unknown): string | undefined {
  if (!validId(value, 2048) || !isAbsolute(value)) return undefined
  try {
    const real = realpathSync.native(value)
    if (!statSync(real).isDirectory()) return undefined
    return real
  } catch {
    return undefined
  }
}

/**
 * Strictly parse the local-only p7-local.json fixture used by isolated P7
 * simulations. A missing, invalid or not-enabled file leaves the experimental
 * observer off. Unknown keys are rejected rather than ignored. This parser is
 * not an enable switch for the normal plugin entrypoint.
 */
export function readCodexObservationConfig(
  file: string = DEFAULT_OBSERVATION_CONFIG_FILE,
  pins: CodexP7Pins = P7_PINS,
): CodexObservationConfigState {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'invalid' }
  }
  if (text.length > 65536) return { state: 'invalid' }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { state: 'invalid' }
  }
  if (!isRecord(value)) return { state: 'invalid' }
  const allowed = new Set(['version', 'enabled', 'project', 'projectLabel', 'appId', 'codexProjectId', 'timeoutMs', 'singleVerify'])
  if (Object.keys(value).some(key => !allowed.has(key))) return { state: 'invalid' }
  if (value.version !== 1 || typeof value.enabled !== 'boolean') return { state: 'invalid' }
  const project = canonicalDirectory(value.project)
  if (project === undefined) return { state: 'invalid' }
  if (!validText(value.projectLabel, 120) || !validText(value.appId, 512)) return { state: 'invalid' }
  let codexProjectId: string | undefined
  if ('codexProjectId' in value) {
    if (typeof value.codexProjectId !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.codexProjectId)) {
      return { state: 'invalid' }
    }
    codexProjectId = value.codexProjectId
  }
  let singleVerify = false
  if ('singleVerify' in value) {
    if (typeof value.singleVerify !== 'boolean') return { state: 'invalid' }
    singleVerify = value.singleVerify
  }
  if (singleVerify) {
    const pinnedProject = canonicalDirectory(pins.project)
    if (pinnedProject === undefined || !sameDirectory(project, pinnedProject)
        || value.projectLabel !== pins.projectLabel || value.appId !== pins.appId
        || codexProjectId === undefined || pins.projectId === ''
        || codexProjectId.toLowerCase() !== pins.projectId.toLowerCase()
        || pins.handoffId === '' || pins.receiptText === '') {
      return { state: 'invalid' }
    }
  }
  let timeoutMs = OBSERVATION_DEFAULT_TIMEOUT_MS
  if ('timeoutMs' in value) {
    if (typeof value.timeoutMs !== 'number' || !Number.isInteger(value.timeoutMs)
        || value.timeoutMs < OBSERVATION_MIN_TIMEOUT_MS || value.timeoutMs > OBSERVATION_MAX_TIMEOUT_MS) {
      return { state: 'invalid' }
    }
    timeoutMs = value.timeoutMs
  }
  if (value.enabled !== true) return { state: 'disabled' }
  return {
    state: 'ready',
    config: {
      version: 1,
      enabled: true,
      singleVerify,
      project,
      projectLabel: value.projectLabel,
      appId: value.appId,
      ...(codexProjectId === undefined ? {} : { codexProjectId }),
      timeoutMs,
    },
  }
}

export type CodexObservationWindow = {
  ordinal: number
  readError?: string
  observation?: CodexTreeObservation
}

export type CodexObservationPayload = {
  platform: string | null
  sessionLocked: boolean | null
  appFound: boolean
  windowsTotal: number
  windowsInspected: number
  windowsTruncated: boolean
  windows: CodexObservationWindow[]
  selection: { ok: boolean; reason?: string }
}

export type ObservationEvidence = CodexObservationPayload & {
  codexProject: CodexProjectStateRead
}

export type CodexObservationDriverInput = {
  agent: Agent
  sessionId: string
  project: string
  projectLabel: string
  appId: string
  timeoutMs: number
  signal: AbortSignal
}

export type CodexObservationDriver = {
  observe(input: CodexObservationDriverInput): Promise<CodexObservationPayload>
}

export function buildCodexObservationProgram(
  appId: string,
  projectLabel: string,
  receiptText: string,
  moduleUrl: string,
): string {
  return [
    `const APP_ID = ${JSON.stringify(appId)}`,
    `const PROJECT_LABEL = ${JSON.stringify(projectLabel)}`,
    `const RECEIPT_TEXT = ${JSON.stringify(receiptText)}`,
    `const TREE_MODULE = ${JSON.stringify(moduleUrl)}`,
    `const REPORT_MARKER = ${JSON.stringify(OBSERVATION_MARKER)}`,
    `const MAX_WINDOWS = ${OBSERVATION_MAX_WINDOWS}`,
    `const MAX_ELEMENTS = ${OBSERVATION_MAX_ELEMENTS}`,
    'const reasonOf = (error) => {',
    '  const code = error && typeof error === "object" ? error.code : undefined',
    '  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{2,60}$/.test(code)) return code',
    '  const name = error && typeof error === "object" && typeof error.name === "string" ? error.name : ""',
    '  const text = name.toUpperCase().replace(/[^A-Z0-9_]/g, "_").slice(0, 40)',
    '  return text || "UNKNOWN"',
    '}',
    'const stageFail = (kind, reason) => { const error = new Error("CODEX_OBSERVE_STAGE"); error.kind = kind; error.reason = reason; throw error }',
    'const at = async (kind, run) => { try { return await run() } catch (error) { if (error && typeof error.kind === "string") throw error; throw stageFail(kind, reasonOf(error)) } }',
    'try {',
    "  const caps = await at('prepare', () => cua.getCapabilities())",
    "  if (caps.sessionLocked !== false) stageFail('prepare', 'DESKTOP_NOT_UNLOCKED')",
    "  if (!Array.isArray(caps.methods) || !caps.methods.includes('getApp') || !caps.methods.includes('listApps')) stageFail('prepare', 'CUA_METHOD_MISSING')",
    "  const listed = await at('prepare', () => cua.listApps())",
    "  if (!Array.isArray(listed) || !listed.some(app => app && app.id === APP_ID)) stageFail('prepare', 'CODEX_APP_NOT_RUNNING')",
    "  const app = await at('prepare', () => cua.getApp(APP_ID))",
    "  const allRows = await at('window', () => app.getWindows())",
    '  const visible = Array.isArray(allRows)',
    '    ? allRows.filter(win => win && win.isOnScreen === true && win.bounds && win.bounds.width > 0 && win.bounds.height > 0)',
    '    : []',
    "  const modules = await at('tree', () => import(TREE_MODULE))",
    '  const limit = Math.min(visible.length, MAX_WINDOWS)',
    '  const summaries = []',
    '  const snapshots = []',
    '  for (let index = 0; index < limit; index += 1) {',
    '    const row = visible[index]',
    "    let tree = ''",
    '    let readError = null',
    '    try {',
    "      const win = await app.getWindow(row.windowId)",
    '      tree = await win.getAccessibilityTree({ details: true, maxElements: MAX_ELEMENTS })',
    '    } catch (error) { readError = reasonOf(error) }',
    "    if (typeof tree !== 'string' || tree === '') {",
    "      summaries.push({ ordinal: index + 1, readError: readError || 'NO_TREE' })",
    '      continue',
    '    }',
    "    snapshots.push({ windowId: row.windowId, title: typeof row.title === 'string' ? row.title : '', tree })",
    '    const observation = modules.observeCodexAccessibilityTree(tree, RECEIPT_TEXT, PROJECT_LABEL)',
    '    summaries.push({ ordinal: index + 1, observation })',
    '  }',
    '  const selection = modules.selectCodexDesktopTarget(snapshots, RECEIPT_TEXT, PROJECT_LABEL)',
    '  const selectionSummary = selection.ok ? { ok: true } : { ok: false, reason: selection.reason }',
    "  inspect(REPORT_MARKER + JSON.stringify({ ok: true, platform: caps.platform ?? null, sessionLocked: caps.sessionLocked === false ? false : null, appFound: true, windowsTotal: visible.length, windowsInspected: limit, windowsTruncated: visible.length > limit, windows: summaries, selection: selectionSummary }))",
    '} catch (error) {',
    "  const kind = error && typeof error.kind === 'string' ? error.kind : 'observe'",
    '  inspect(REPORT_MARKER + JSON.stringify({ ok: false, kind, reason: typeof error?.reason === "string" ? error.reason : reasonOf(error) }))',
    '}',
  ].join('\n')
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function readObservationPayload(value: Record<string, unknown>): CodexObservationPayload {
  if (!Array.isArray(value.windows) || value.appFound !== true) throw new BridgeError('codexWindowOutput', 'observe')
  const windows: CodexObservationWindow[] = []
  for (let index = 0; index < value.windows.length; index += 1) {
    const item = value.windows[index]
    if (!isRecord(item)) throw new BridgeError('codexWindowOutput', 'observe')
    const ordinal = numberOr(item.ordinal, index + 1)
    if (typeof item.readError === 'string') {
      windows.push({ ordinal, readError: safeReasonToken(item.readError) })
      continue
    }
    if (!isRecord(item.observation)) throw new BridgeError('codexWindowOutput', 'observe')
    windows.push({ ordinal, observation: item.observation as unknown as CodexTreeObservation })
  }
  const selectionValue = isRecord(value.selection) ? value.selection : undefined
  const selection = selectionValue?.ok === true
    ? { ok: true }
    : { ok: false, reason: safeReasonToken(selectionValue?.reason) }
  const platform = typeof value.platform === 'string' ? value.platform.slice(0, 40) : null
  return {
    platform,
    sessionLocked: typeof value.sessionLocked === 'boolean' ? value.sessionLocked : null,
    appFound: true,
    windowsTotal: numberOr(value.windowsTotal, windows.length),
    windowsInspected: numberOr(value.windowsInspected, windows.length),
    windowsTruncated: value.windowsTruncated === true,
    windows,
    selection,
  }
}

const CODEX_TREE_MODULE = new URL('./codex-desktop-tree.js', import.meta.url).href

class CuaCodexObservationDriver implements CodexObservationDriver {
  constructor(private readonly ctx: Host, private readonly receiptText: string) {}

  async observe(input: CodexObservationDriverInput): Promise<CodexObservationPayload> {
    const value = await runCuaStage({
      ctx: this.ctx,
      agent: input.agent,
      stage: 'observe',
      marker: OBSERVATION_MARKER,
      code: buildCodexObservationProgram(input.appId, input.projectLabel, this.receiptText, CODEX_TREE_MODULE),
      description: 'Read-only DSH Computer Use check of the Codex window accessibility tree; no deep link and no input',
      signal: input.signal,
      timeoutMs: input.timeoutMs,
    })
    return readObservationPayload(value)
  }
}

export type CodexObservationSummary = {
  windowsTotal: number
  windowsParsed: number
  editors: number
  invokeControls: number
}

export type CodexObservationResult = {
  at: string
  phase: 'complete' | 'failed'
  project: string
  projectLabel: string
  sessionId: string
  timeoutMs: number
  reportFile: string
  reportWritten: boolean
  reportError?: BridgeCode
  error?: { code: BridgeCode; params?: (number | string)[] }
  evidence?: ObservationEvidence
  summary?: CodexObservationSummary
}

export type CodexObservationStatusView = {
  available: boolean
  reason?: 'missing' | 'invalid' | 'disabled'
  project?: string
  projectLabel?: string
  timeoutMs?: number
  busy?: boolean
  reportFile: string
  last?: CodexObservationResult
}

export type CodexWindowObserverOptions = {
  configFile?: string
  reportFile?: string
  receiptText?: string
  driver?: CodexObservationDriver
  projectState?: (project: string, expectedProjectId?: string) => Promise<CodexProjectStateRead>
}

function summarize(evidence: ObservationEvidence): CodexObservationSummary {
  let windowsParsed = 0
  let editors = 0
  let invokeControls = 0
  for (const window of evidence.windows) {
    if (window.observation === undefined) continue
    if (window.observation.parse.ok) windowsParsed += 1
    editors += window.observation.editorCount
    invokeControls += window.observation.invokeCount
  }
  return {
    windowsTotal: evidence.windowsTotal,
    windowsParsed,
    editors,
    invokeControls,
  }
}

function writeReport(file: string, record: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flush: true })
    let last: unknown
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        renameSync(temporary, file)
        return
      } catch (error) {
        last = error
        const code = (error as NodeJS.ErrnoException)?.code
        if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') break
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1))
      }
    }
    throw last
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* Best effort; the write already failed. */ }
    throw error
  }
}

export class CodexWindowObserver {
  private readonly configFile: string
  private readonly reportFile: string
  private readonly receiptText: string
  private readonly driver: CodexObservationDriver
  private readonly projectState: (project: string, expectedProjectId?: string) => Promise<CodexProjectStateRead>
  private running: { owner: string; sessionId: string; since: number } | undefined
  private last: { owner: string; result: CodexObservationResult } | undefined

  constructor(private readonly ctx: Host, options: CodexWindowObserverOptions = {}) {
    this.configFile = options.configFile ?? DEFAULT_OBSERVATION_CONFIG_FILE
    this.reportFile = options.reportFile ?? DEFAULT_OBSERVATION_REPORT_FILE
    this.receiptText = options.receiptText ?? DEFAULTS.codexDesktop.receiptText
    this.driver = options.driver ?? new CuaCodexObservationDriver(ctx, this.receiptText)
    this.projectState = options.projectState ?? ((project, expected) => readCodexProjectState(project, expected))
  }

  status(owner: string): CodexObservationStatusView {
    if (!validId(owner)) throw new BridgeError('codexWindowAdmission')
    const loaded = readCodexObservationConfig(this.configFile)
    const shared: Pick<CodexObservationStatusView, 'reportFile' | 'busy'> = {
      reportFile: this.reportFile,
      ...(this.running === undefined ? {} : { busy: true }),
    }
    if (loaded.state !== 'ready') return { ...shared, available: false, reason: loaded.state }
    return {
      ...shared,
      available: true,
      project: loaded.config.project,
      projectLabel: loaded.config.projectLabel,
      timeoutMs: loaded.config.timeoutMs,
      busy: this.running !== undefined,
      ...(this.last?.owner === owner ? { last: this.last.result } : {}),
    }
  }

  async observe(
    owner: string,
    input: { sessionId?: unknown },
    signal: AbortSignal = new AbortController().signal,
  ): Promise<CodexObservationResult> {
    if (!validId(owner)) throw new BridgeError('codexWindowAdmission')
    const loaded = readCodexObservationConfig(this.configFile)
    if (loaded.state !== 'ready') throw new BridgeError('codexWindowObservationUnavailable')
    const config = loaded.config
    if (!validId(input?.sessionId)) throw new BridgeError('codexWindowSession')
    const sessionId = input.sessionId
    const agent = this.ctx.get('agents')?.get?.(sessionId)
    if (agent === undefined || agent.id !== sessionId || agent.session?.header?.origin === 'subagent') {
      throw new BridgeError('codexWindowSession')
    }
    if (!sameDirectory(agent.session?.header?.cwd, config.project)) throw new BridgeError('codexWindowBinding')
    if (this.running !== undefined) throw new BridgeError('codexWindowObservationBusy')

    this.running = { owner, sessionId, since: Date.now() }
    const at = new Date().toISOString()
    let result: CodexObservationResult
    try {
      const payload = await this.driver.observe({
        agent,
        sessionId,
        project: config.project,
        projectLabel: config.projectLabel,
        appId: config.appId,
        timeoutMs: config.timeoutMs,
        signal,
      })
      let codexProject: CodexProjectStateRead
      try {
        codexProject = await this.projectState(config.project, config.codexProjectId)
      } catch {
        codexProject = { checked: false, reason: 'lookup' }
      }
      const evidence: ObservationEvidence = { ...payload, codexProject }
      result = {
        at,
        phase: 'complete',
        project: config.project,
        projectLabel: config.projectLabel,
        sessionId,
        timeoutMs: config.timeoutMs,
        reportFile: this.reportFile,
        reportWritten: false,
        evidence,
        summary: summarize(evidence),
      }
    } catch (error) {
      const diagnostic = error instanceof BridgeError
        ? error.diagnostic
        : { code: 'codexWindowDesktop' as BridgeCode }
      result = {
        at,
        phase: 'failed',
        project: config.project,
        projectLabel: config.projectLabel,
        sessionId,
        timeoutMs: config.timeoutMs,
        reportFile: this.reportFile,
        reportWritten: false,
        error: { ...diagnostic },
      }
    } finally {
      this.running = undefined
    }

    try {
      writeReport(this.reportFile, {
        kind: 'p7-codex-window-observation',
        version: 1,
        at,
        phase: result.phase,
        project: result.project,
        projectLabel: result.projectLabel,
        sessionId: result.sessionId,
        timeoutMs: result.timeoutMs,
        error: result.error ?? null,
        evidence: result.evidence ?? null,
      })
      result.reportWritten = true
    } catch {
      result.reportError = 'codexWindowObservationFile'
    }
    this.last = { owner, result }
    return result
  }
}

export function createCodexWindowObserver(ctx: Host, options: CodexWindowObserverOptions = {}): CodexWindowObserver {
  return new CodexWindowObserver(ctx, options)
}
