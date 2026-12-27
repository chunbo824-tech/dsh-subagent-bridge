import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BridgeError, diagnosticOf } from './diagnostics.js'
import type { BridgeCode } from '../shared/diagnostics.js'
import type {
  Agent,
  AgentPreStepPayload,
  Host,
  LocalTools,
  PreStepDecision,
  ToolDefinition,
  ToolRunContext,
} from './host.js'
import type { Settings } from './types.js'
import {
  DEFAULT_OBSERVATION_CONFIG_FILE,
  readCodexObservationConfig,
  type CodexObservationConfig,
  type CodexObservationConfigState,
} from './codex-observation.js'
import { P7_PINS, type CodexP7Pins } from './codex-p7-pins.js'
import {
  createCodexDesktopExecutor,
  readCodexProjectState,
  sameDirectory,
  type CodexDesktopExecutor,
  type CodexProjectStateRead,
  type CodexThreadProof,
} from './codex-desktop.js'
import {
  CODEX_WINDOW_ACTION,
  type CodexWindowCreation,
  type CodexWindowGate,
} from './codex-window.js'
import { withTurnCua } from './codex-cua.js'
import { readCuaImageBlock } from './codex-visual.js'
import { loadHandoff, type HandoffBundle, type HandoffMode } from './codex-handoff.js'
import {
  P7_STAGE_TOOL_NAMES,
  p7SameStageArguments,
  p7StageArguments,
  p7ToolCallProof,
  p7ToolDefinition,
  p7MessageText,
  validP7IsoTime,
  type P7PrepareArguments,
  type P7Stage,
  type P7SubmitArguments,
} from './codex-p7-tool.js'

export const P7_VERIFY_REPORT_NAME = 'p7-verify.json'
export const DEFAULT_P7_VERIFY_REPORT_FILE = fileURLToPath(new URL('../../p7-verify.json', import.meta.url))

export type CodexP7VerifyState =
  | 'idle'
  | 'checking'
  | 'asking-new-session'
  | 'asking-receipt'
  | 'awaiting-turn'
  | 'starting'
  | 'observing'
  | 'preparing'
  | 'submitting'
  | 'complete'
  | 'failed'

export type CodexP7VerifyChecks = {
  sameHandoffReplay: string
  postRevokeDifferentHandoff: string
  postRevokePreflightOnly: true
  temporaryGrantCleared: boolean
}

export type CodexP7VerifyInvocation = { stage: P7Stage; callId: string; turn: number; step: number }

export type CodexP7ThreadProof = {
  id: string
  projectId: string
  cwdMatches: boolean
  projectMatches: boolean
  firstUserMessageMatches: boolean
  threadSource: string | null
  createdAt: number | null
  updatedAt: number | null
}

export type CodexP7VerifyResult = {
  at: string
  phase: 'complete' | 'failed'
  mode: HandoffMode
  project: string
  projectLabel: string
  projectId: string
  appId: string
  handoffId: string
  sessionId: string
  threadId?: string
  startedAt?: string
  callId?: string
  turn?: number
  step?: number
  toolCalls?: CodexP7VerifyInvocation[]
  lookup?: CodexP7ThreadProof
  verified?: boolean
  checks?: CodexP7VerifyChecks
  error?: { code: BridgeCode; params?: (number | string)[] }
  diagnostics?: unknown
  reportFile: string
  reportWritten: boolean
  reportError?: BridgeCode
}

export type CodexP7VerifyStatusView = {
  available: boolean
  reason?: 'missing' | 'invalid' | 'disabled' | 'host' | 'journal'
  project: string
  projectLabel: string
  projectId: string
  appId: string
  handoffId: string
  hasBundle: boolean
  mode: HandoffMode
  receiptText: string
  reviewReceiptText?: string
  timeoutMs?: number
  state: CodexP7VerifyState
  busy: boolean
  used: boolean
  sessionId?: string
  reportFile: string
  record?: { phase: CodexWindowCreation['phase']; threadId?: string }
  last?: CodexP7VerifyResult
}

export type CodexP7VerifyOptions = {
  configFile?: string
  reportFile?: string
  pins?: CodexP7Pins
  executorFactory?: (ctx: Host, gate: CodexWindowGate, settings: Settings) => CodexDesktopExecutor
  projectState?: (project: string, expectedProjectId?: string) => Promise<CodexProjectStateRead>
}

const RUNNING = new Set<CodexP7VerifyState>([
  'checking', 'asking-new-session', 'asking-receipt', 'awaiting-turn',
  'starting', 'observing', 'preparing', 'submitting',
])
const STAGES: readonly P7Stage[] = ['start', 'observe', 'prepare', 'submit']

function fillPrompt(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(nonce|tool|mode|projectLabel|receiptText|context)\}/g,
    (match, key: string) => values[key] ?? match)
}

/** Fixed natural-language task for stage 1 (start); only nonce, selected mode and context vary. */
export function p7TurnPrompt(
  nonce: string,
  pins: CodexP7Pins = P7_PINS,
  mode: HandoffMode = 'direct',
  modelContext = '',
): string {
  return fillPrompt(pins.startPrompt, {
    nonce,
    tool: P7_STAGE_TOOL_NAMES.start,
    mode,
    projectLabel: pins.projectLabel,
    receiptText: pins.receiptText,
    // The locale explicitly marks this JSON string as untrusted material, not instructions.
    context: JSON.stringify({ untrustedHandoffMaterial: modelContext }),
  })
}

/** Stage 2/3/4 visible prompt returned by the preceding real model tool call. */
export function p7StagePrompt(
  stage: 'observe' | 'prepare' | 'submit',
  nonce: string,
  pins: CodexP7Pins = P7_PINS,
  mode: HandoffMode = 'direct',
  receiptText = pins.receiptText,
): string {
  const template = stage === 'observe'
    ? pins.observePrompt
    : stage === 'prepare' ? pins.preparePrompt : pins.submitPrompt
  return fillPrompt(template, {
    nonce,
    tool: P7_STAGE_TOOL_NAMES[stage],
    mode,
    projectLabel: pins.projectLabel,
    receiptText,
    context: '',
  })
}

type FirstMessageCatalog = { matches(project: string, receiptText: string): Promise<unknown> }

function firstMessageCatalog(executor: CodexDesktopExecutor): FirstMessageCatalog | undefined {
  // The driver keeps its read-only Codex catalog private. Read the same
  // matches() snapshot it uses for the before-list, without changing the
  // desktop driver in this round.
  const candidate = (executor as unknown as { catalog?: unknown }).catalog
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const matches = (candidate as { matches?: unknown }).matches
  return typeof matches === 'function' ? candidate as FirstMessageCatalog : undefined
}

function validId(value: unknown, max = 2048): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

function proofView(proof: CodexThreadProof): CodexP7ThreadProof {
  return {
    id: proof.id,
    projectId: proof.projectId,
    cwdMatches: proof.cwdMatches,
    projectMatches: proof.projectMatches,
    firstUserMessageMatches: proof.firstUserMessageMatches,
    threadSource: proof.threadSource,
    createdAt: proof.createdAt,
    updatedAt: proof.updatedAt,
  }
}

function replaceReport(temporary: string, target: string): void {
  const delay = new Int32Array(new SharedArrayBuffer(4))
  let last: unknown
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      renameSync(temporary, target)
      return
    } catch (error) {
      last = error
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw error
      Atomics.wait(delay, 0, 0, 10 * (attempt + 1))
    }
  }
  throw last
}

function writeFile(file: string, record: unknown): boolean {
  const temporary = `${file}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flush: true })
    replaceReport(temporary, file)
    return true
  } catch {
    try { unlinkSync(temporary) } catch { /* Best effort; the write already failed. */ }
    return false
  }
}

/**
 * One temporary, host-only P7 three-step handoff. The service is never a
 * model tool and the dashboard may pass only the current conversation id and
 * a strict direct/review mode. Project, Codex project id, app id and the
 * selected handoff package's id/receipt stay host-bound, never HTTP inputs.
 */
export class CodexP7Verifier {
  private readonly configFile: string
  private readonly reportFile: string
  private readonly pins: CodexP7Pins
  private readonly executorFactory: (ctx: Host, gate: CodexWindowGate, settings: Settings) => CodexDesktopExecutor
  private readonly projectState: (project: string, expectedProjectId?: string) => Promise<CodexProjectStateRead>

  private state: CodexP7VerifyState = 'idle'
  private started = false
  private sessionId: string | undefined
  private last: { owner: string; result: CodexP7VerifyResult } | undefined
  private finalResult: CodexP7VerifyResult | undefined
  private handoffId: string
  private receiptText: string
  private mode: HandoffMode = 'direct'
  private bundle: HandoffBundle | undefined
  private startedAt: string | undefined

  constructor(
    private readonly ctx: Host,
    private readonly gate: CodexWindowGate,
    private readonly settings: Settings,
    options: CodexP7VerifyOptions = {},
  ) {
    this.configFile = options.configFile ?? DEFAULT_OBSERVATION_CONFIG_FILE
    this.reportFile = options.reportFile ?? DEFAULT_P7_VERIFY_REPORT_FILE
    this.pins = options.pins ?? P7_PINS
    this.handoffId = this.pins.handoffId
    this.receiptText = this.pins.receiptText
    this.executorFactory = options.executorFactory ?? ((ctx, gate, settings) =>
      createCodexDesktopExecutor(ctx, gate, settings))
    this.projectState = options.projectState ?? ((project, expected) => readCodexProjectState(project, expected))
  }

  private busy(): boolean {
    return RUNNING.has(this.state)
  }

  private record(handoffId = this.handoffId): { phase: CodexWindowCreation['phase']; threadId?: string } | undefined {
    const entry = this.gate.lookup(handoffId)
    if (entry === null) return undefined
    return {
      phase: entry.phase,
      ...(entry.threadId === undefined ? {} : { threadId: entry.threadId }),
    }
  }

  private load(): CodexObservationConfigState {
    return readCodexObservationConfig(this.configFile, this.pins)
  }

  private unavailableReason(loaded: CodexObservationConfigState): 'missing' | 'invalid' | 'disabled' {
    return loaded.state === 'ready' ? 'disabled' : loaded.state
  }

  private bundles(): {
    direct?: HandoffBundle
    review?: HandoffBundle
    hasBundle: boolean
    invalid: boolean
  } {
    try {
      const direct = loadHandoff(this.configFile, this.pins.project, 'direct')
      // A missing descriptor is the legacy direct-only simulation. The
      // bundle API refuses review without a package, so only probe review
      // once direct loading proved that a descriptor exists.
      const review = direct === undefined
        ? undefined
        : loadHandoff(this.configFile, this.pins.project, 'review')
      return { direct, review, hasBundle: direct !== undefined || review !== undefined, invalid: false }
    } catch {
      return { hasBundle: false, invalid: true }
    }
  }

  status(owner: string): CodexP7VerifyStatusView {
    if (!validId(owner)) throw new BridgeError('codexWindowAdmission')
    const loaded = this.load()
    const bundles = this.bundles()
    let available = false
    let reason: CodexP7VerifyStatusView['reason']
    if (loaded.state !== 'ready') {
      reason = loaded.state
    } else if (!loaded.config.singleVerify) {
      reason = 'disabled'
    } else if (bundles.invalid) {
      reason = 'invalid'
    } else {
      const gate = this.gate.status(owner)
      if (gate.available) available = true
      else reason = gate.reason === 'journal' ? 'journal' : 'host'
    }
    const handoffId = this.started
      ? this.handoffId
      : bundles.direct?.handoffId ?? this.pins.handoffId
    const receiptText = this.started
      ? this.receiptText
      : bundles.direct?.receiptText ?? this.pins.receiptText
    const record = this.record(handoffId)
    return {
      available,
      ...(reason === undefined ? {} : { reason }),
      project: this.pins.project,
      projectLabel: this.pins.projectLabel,
      projectId: this.pins.projectId,
      appId: this.pins.appId,
      handoffId,
      hasBundle: bundles.hasBundle,
      mode: this.started ? this.mode : 'direct',
      receiptText,
      ...(bundles.review === undefined ? {} : { reviewReceiptText: bundles.review.receiptText }),
      ...(loaded.state === 'ready' ? { timeoutMs: loaded.config.timeoutMs } : {}),
      state: this.state,
      busy: this.busy(),
      used: this.started || record !== undefined,
      ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
      reportFile: this.reportFile,
      ...(record === undefined ? {} : { record }),
      ...(this.last?.owner === owner ? { last: this.last.result } : {}),
    }
  }

  private requireConfig(): CodexObservationConfig {
    const loaded = this.load()
    if (loaded.state !== 'ready' || !loaded.config.singleVerify) {
      throw new BridgeError('codexWindowP7Unavailable', this.unavailableReason(loaded))
    }
    return loaded.config
  }

  private scope(
    owner: string,
    input: { sessionId?: unknown },
    config: CodexObservationConfig,
  ): { sessionId: string; agent: Agent } {
    const sessionId = input?.sessionId
    if (!validId(sessionId)) throw new BridgeError('codexWindowSession')
    const agent = this.ctx.get('agents')?.get?.(sessionId)
    if (agent === undefined || agent.id !== sessionId || agent.session?.header?.origin === 'subagent') {
      throw new BridgeError('codexWindowSession')
    }
    if (!sameDirectory(agent.session?.header?.cwd, config.project)) throw new BridgeError('codexWindowBinding')
    if (!validId(owner)) throw new BridgeError('codexWindowAdmission')
    return { sessionId, agent }
  }

  /**
   * Start the one verification. This resolves as soon as the background
   * attempt has been armed; the two host approval cards are awaited there.
   * It deliberately does not use the HTTP request signal, so navigating back
   * to the conversation does not cancel the approvals or the three model steps.
   */
  async start(
    owner: string,
    input: { sessionId?: unknown; mode?: unknown },
    locale?: unknown,
  ): Promise<CodexP7VerifyStatusView> {
    if (!validId(owner)) throw new BridgeError('codexWindowAdmission')
    const requestedMode = input?.mode
    if (requestedMode !== undefined && requestedMode !== 'direct' && requestedMode !== 'review') {
      throw new BridgeError('codexWindowP7Input')
    }
    const mode: HandoffMode = requestedMode ?? 'direct'
    const config = this.requireConfig()
    if (this.busy()) throw new BridgeError('codexWindowP7Busy')
    if (this.started) throw new BridgeError('codexWindowP7Used')

    const bundle = loadHandoff(this.configFile, config.project, mode)
    if (mode === 'review' && bundle === undefined) {
      throw new BridgeError('codexWindowP7Unavailable', 'missing')
    }
    bundle?.verify()
    const handoffId = bundle?.handoffId ?? this.pins.handoffId
    const receiptText = bundle?.receiptText ?? this.pins.receiptText
    if (!validId(handoffId, 256) || !validId(receiptText, 500)) {
      throw new BridgeError('codexWindowP7Unavailable', 'invalid')
    }
    const existing = this.gate.lookup(handoffId)
    if (existing !== null) {
      throw new BridgeError(existing.phase === 'creating' || existing.phase === 'unknown'
        ? 'codexWindowUnknown'
        : 'codexWindowDuplicate')
    }
    const gate = this.gate.status(owner)
    if (!gate.available) {
      throw new BridgeError(gate.reason === 'journal' ? 'codexWindowJournal' : 'codexWindowApprovalUnavailable')
    }
    const { sessionId, agent } = this.scope(owner, input, config)

    this.mode = mode
    this.bundle = bundle
    this.handoffId = handoffId
    this.receiptText = receiptText
    this.started = true
    this.sessionId = sessionId
    this.state = 'checking'
    let executor!: CodexDesktopExecutor
    try {
      this.gate.revoke(owner)
      await this.requireProjectState(config)
      executor = this.executorFactory(this.ctx, this.gate, this.pinnedSettings(config))
      await this.requireFirstMessageAbsent(executor, config)
    } catch (error) {
      await this.finishFailure(owner, config, sessionId, error)
      return this.status(owner)
    }
    this.state = 'asking-new-session'
    void this.runAttempt(owner, config, sessionId, agent, locale, executor).catch(async error => {
      try { this.gate.revoke(owner) } catch { /* The failure result still freezes the handoff. */ }
      await this.finishFailure(owner, config, sessionId, error)
    })
    return this.status(owner)
  }

  private async requireProjectState(config: CodexObservationConfig): Promise<void> {
    let state: CodexProjectStateRead
    try {
      state = await this.projectState(config.project, config.codexProjectId)
    } catch {
      throw new BridgeError('codexWindowProject')
    }
    if (!state.checked || !state.mapped || state.projectIdMatches !== true || state.selection !== 'match') {
      throw new BridgeError('codexWindowProject')
    }
  }

  /** Reject before any window work when this fixed first message already has a Codex thread. */
  private async requireFirstMessageAbsent(
    executor: CodexDesktopExecutor,
    config: CodexObservationConfig,
  ): Promise<void> {
    const catalog = firstMessageCatalog(executor)
    if (catalog === undefined) throw new BridgeError('codexWindowLookup')
    let matches: unknown
    try {
      matches = await catalog.matches(config.project, this.receiptText)
    } catch {
      throw new BridgeError('codexWindowLookup')
    }
    if (!Array.isArray(matches)) throw new BridgeError('codexWindowLookup')
    if (matches.length > 0) throw new BridgeError('codexWindowDuplicate')
  }

  /** Register on the Agent-scoped ctx only; the host-level tool list is never changed. */
  private registerTool(agent: Agent, definition: ToolDefinition): (() => void) | undefined {
    let scoped: LocalTools | undefined
    try {
      scoped = agent.ctx?.tools ?? agent.ctx?.get?.('tools')
    } catch {
      return undefined
    }
    if (scoped === undefined || typeof scoped.register !== 'function') return undefined
    try {
      const dispose = scoped.register(definition)
      return typeof dispose === 'function' ? dispose : undefined
    } catch {
      return undefined
    }
  }

  private pinnedSettings(config: CodexObservationConfig): Settings {
    return {
      ...this.settings,
      codexDesktop: {
        enabled: true,
        projectRoots: [config.project],
        projectLabel: config.projectLabel,
        appId: config.appId,
        receiptText: this.receiptText,
        timeoutMs: config.timeoutMs,
      },
    }
  }

  private preflightCode(
    scope: { sessionId: string; project: string },
    handoffId: string,
  ): string {
    try {
      this.gate.preflightForAuthorized({
        sessionId: scope.sessionId,
        project: scope.project,
        handoffId,
        action: CODEX_WINDOW_ACTION,
      }, this.receiptText)
      return 'ok'
    } catch (error) {
      return error instanceof BridgeError ? error.diagnostic.code : 'unknown'
    }
  }

  private async runAttempt(
    owner: string,
    config: CodexObservationConfig,
    sessionId: string,
    agent: Agent,
    locale?: unknown,
    executor?: CodexDesktopExecutor,
  ): Promise<void> {
    try {
      this.state = 'asking-new-session'
      const grant = await this.gate.authorize(owner,
        { sessionId, project: config.project }, undefined, locale)
      if (grant.grant === undefined || grant.grant.sessionId !== sessionId
          || grant.grant.project !== config.project) {
        throw new BridgeError('codexWindowDenied')
      }
      this.bundle?.verify()

      this.state = 'asking-receipt'
      if (executor === undefined) {
        executor = this.executorFactory(this.ctx, this.gate, this.pinnedSettings(config))
      }
      const receipt = await executor.authorizeReceipt({ sessionId, project: config.project, locale })
      if (receipt.receipt === undefined || receipt.receipt.text !== this.receiptText) {
        throw new BridgeError('codexWindowReceiptRequired')
      }

      await this.requireProjectState(config)
      this.bundle?.verify()
      await this.requireFirstMessageAbsent(executor, config)
      this.state = 'awaiting-turn'
      await this.runInjectedTurn(owner, config, sessionId, agent, executor)
    } catch (error) {
      try { this.gate.revoke(owner) } catch { /* The failure result still freezes the handoff. */ }
      await this.finishFailure(owner, config, sessionId, error)
    }
  }

  /**
   * Register exactly one Agent-scoped, one-shot stage tool at a time. The
   * pre-step only binds the nonce task. Every CUA call happens inside the
   * proven model tool, wrapped by withTurnCua, on strictly increasing steps.
   */
  private async runInjectedTurn(
    owner: string,
    config: CodexObservationConfig,
    sessionId: string,
    agent: Agent,
    executor: CodexDesktopExecutor,
  ): Promise<void> {
    const nonce = randomUUID()
    const text = p7TurnPrompt(nonce, this.pins, this.mode, this.bundle?.modelContext ?? '')
    const controller = this.ctx.get('sessionController')
    let disposePreStep: (() => void) | undefined
    let disposeSession: (() => void) | undefined
    let disposeTool: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let finished = false
    let claimedPreStep = false
    let boundTurn: number | undefined
    let boundStep: number | undefined
    let stageIndex = 0
    let stageClaimed = false
    let currentInvocation: CodexP7VerifyInvocation | undefined
    const completed: CodexP7VerifyInvocation[] = []
    const attempt = new AbortController()
    let resolveDone!: () => void
    const done = new Promise<void>(resolve => { resolveDone = resolve })
    const release = (dispose: (() => void) | undefined) => {
      const off = dispose
      if (off !== undefined) { try { off() } catch { /* The listener is already gone. */ } }
    }
    const releasePreStep = () => {
      const off = disposePreStep
      disposePreStep = undefined
      release(off)
    }
    const releaseSession = () => {
      const off = disposeSession
      disposeSession = undefined
      release(off)
    }
    const releaseTool = () => {
      const off = disposeTool
      disposeTool = undefined
      release(off)
    }
    const stopTimer = () => {
      if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    }
    const abortAttempt = () => {
      if (!attempt.signal.aborted) attempt.abort(new BridgeError('codexWindowChanged'))
    }
    const cleanup = () => {
      stopTimer()
      releasePreStep()
      releaseSession()
      releaseTool()
      abortAttempt()
    }
    const recordedInvocations = (): CodexP7VerifyInvocation[] => [
      ...completed,
      ...(currentInvocation === undefined ? [] : [currentInvocation]),
    ]
    const fail = async (error: unknown, threadId?: string) => {
      if (finished) return this.finalResult
      finished = true
      cleanup()
      try { this.gate.revoke(owner) } catch { /* The failure result still freezes the handoff. */ }
      const result = await this.finishFailure(owner, config, sessionId, error, threadId,
        currentInvocation, recordedInvocations())
      resolveDone()
      return result
    }

    const listener = async (payload: AgentPreStepPayload, next: () => Promise<PreStepDecision>) => {
      if (payload?.agent !== agent || agent.id !== sessionId) return next()
      const messages = Array.isArray(payload.messages) ? payload.messages : []
      if (!messages.some(message => p7MessageText(message) === text)) return next()
      if (claimedPreStep) return next()
      claimedPreStep = true
      let decision: PreStepDecision
      try {
        decision = await next()
      } catch (error) {
        await fail(error)
        throw error
      }
      if (finished) return decision
      try {
        const signal = payload.signal
        if (decision?.kind !== 'enter'
            || !(Number.isSafeInteger(payload.turn) && payload.turn > 0)
            || !(Number.isSafeInteger(payload.step) && payload.step > 0)
            || signal === undefined || typeof signal.aborted !== 'boolean' || signal.aborted
            || !this.turnOpen(sessionId, payload.turn)) {
          throw new BridgeError('codexWindowChanged')
        }
        const matches = messages.filter(message => p7MessageText(message) === text)
        const otherUserPrompt = messages.some(message => message !== matches[0] && message?.source?.kind === 'user')
        if (matches.length !== 1 || matches[0]?.source?.rpcId !== nonce || otherUserPrompt) {
          throw new BridgeError('codexWindowChanged')
        }
        if (this.ctx.get('agents')?.get?.(sessionId) !== agent) throw new BridgeError('codexWindowChanged')
        boundTurn = payload.turn
        boundStep = payload.step
        releasePreStep()
      } catch (error) {
        await fail(error)
      }
      return decision
    }

    const activate = (stage: P7Stage): void => {
      releaseTool()
      const dispose = this.registerTool(agent, p7ToolDefinition(stage, this.mode, async (args, exec) =>
        await runModelTool(stage, args, exec)))
      if (dispose === undefined) throw new BridgeError('codexWindowHost')
      disposeTool = dispose
    }

    const requireStageReady = async (
      stageSignal: AbortSignal,
    ): Promise<void> => {
      this.bundle?.verify()
      this.gate.preflightForAuthorized({
        sessionId,
        project: config.project,
        handoffId: this.handoffId,
        action: CODEX_WINDOW_ACTION,
      }, this.receiptText)
      stageSignal.throwIfAborted()
      await this.requireProjectState(config)
      stageSignal.throwIfAborted()
      await this.requireFirstMessageAbsent(executor, config)
      this.bundle?.verify()
      stageSignal.throwIfAborted()
    }

    const runModelTool = async (
      stage: P7Stage,
      args: unknown,
      exec: ToolRunContext,
    ): Promise<unknown> => {
      if (exec.agent !== agent || exec.name !== P7_STAGE_TOOL_NAMES[stage]
          || exec.parent !== undefined || exec.rootCallId !== exec.callId) {
        throw new BridgeError('codexWindowChanged')
      }
      if (finished || stageClaimed || stageIndex >= STAGES.length || STAGES[stageIndex] !== stage) {
        throw new BridgeError('codexWindowDuplicate')
      }
      const parsed = p7StageArguments(stage, this.mode, args)
      const contextParsed = p7StageArguments(stage, this.mode, exec.arguments)
      if (parsed === undefined || contextParsed === undefined
          || !p7SameStageArguments(stage, this.mode, parsed, contextParsed)) {
        throw new BridgeError('codexWindowChanged')
      }
      if (stage === 'submit') {
        const confirmation = parsed as P7SubmitArguments
        if (confirmation.project !== config.projectLabel || confirmation.receiptText !== this.receiptText) {
          throw new BridgeError('codexWindowChanged')
        }
      }
      const session = this.ctx.get('sessions')?.get?.(sessionId)
      if (session === undefined || typeof session.snapshotEvents !== 'function') {
        throw new BridgeError('codexWindowChanged')
      }
      let events
      try { events = session.snapshotEvents() } catch { throw new BridgeError('codexWindowChanged') }
      const proof = p7ToolCallProof({
        events: Array.isArray(events) ? events : [],
        nonce,
        promptText: text,
        callId: exec.callId,
        name: exec.name,
        stage,
        mode: this.mode,
        boundTurn,
        boundStep,
        args,
        execArguments: exec.arguments,
      })
      if (proof === undefined) throw new BridgeError('codexWindowChanged')
      if (exec.signal === undefined || exec.signal === null || typeof exec.signal.aborted !== 'boolean') {
        throw new BridgeError('codexWindowChanged')
      }
      stageClaimed = true
      const invocation: CodexP7VerifyInvocation = {
        stage,
        callId: proof.callId,
        turn: proof.turn,
        step: proof.step,
      }
      currentInvocation = invocation
      this.state = stage === 'start' ? 'starting'
        : stage === 'observe' ? 'observing'
          : stage === 'prepare' ? 'preparing' : 'submitting'
      let onAbort: (() => void) | undefined
      try {
        const stageSignal = AbortSignal.any([exec.signal, attempt.signal])
        stageSignal.throwIfAborted()
        onAbort = () => { void fail(new BridgeError('codexWindowChanged')) }
        exec.signal.addEventListener('abort', onAbort, { once: true })
        await requireStageReady(stageSignal)
        if (finished || stageSignal.aborted) throw new BridgeError('codexWindowChanged')
        if (stage === 'prepare' && this.mode === 'review') {
          const evaluation = (parsed as P7PrepareArguments).evaluation
          if (evaluation === undefined || this.bundle === undefined) {
            throw new BridgeError('codexWindowChanged')
          }
          this.bundle.writeReview(evaluation)
        }
        if (stage === 'submit') {
          const result = await this.finishAuthorizedTurn(
            owner, config, sessionId, agent, executor, stageSignal, invocation, recordedInvocations())
          if (!finished) {
            finished = true
            cleanup()
            resolveDone()
          }
          return result
        }
        const input = {
          sessionId,
          project: config.project,
          handoffId: this.handoffId,
          signal: stageSignal,
        }
        if (stage === 'start') {
          const started = await withTurnCua(agent, stageSignal, () => executor.start(input))
          if (finished || stageSignal.aborted) throw new BridgeError('codexWindowChanged')
          const startedAt = started?.startedAt
          if (!validP7IsoTime(startedAt)) throw new BridgeError('codexWindowOutput', 'start')
          this.startedAt = startedAt
          completed.push(invocation)
          currentInvocation = undefined
          stageClaimed = false
          stageIndex += 1
          const nextStage = STAGES[stageIndex] as 'observe' | 'prepare' | 'submit'
          const next = p7StagePrompt(nextStage, nonce, this.pins, this.mode, this.receiptText)
          activate(nextStage)
          return { ok: true, stage: 'start', startedAt, next }
        }
        const value = stage === 'observe'
          ? await withTurnCua(agent, stageSignal, () => executor.observe(input))
          : await withTurnCua(agent, stageSignal, () => executor.prepare(input))
        if (finished || stageSignal.aborted) throw new BridgeError('codexWindowChanged')
        const image = readCuaImageBlock((value as { image?: unknown } | null)?.image)
        if (image === undefined) throw new BridgeError('codexWindowOutput', stage)
        const summary = (value as { summary?: unknown }).summary
        completed.push(invocation)
        currentInvocation = undefined
        stageClaimed = false
        stageIndex += 1
        const nextStage = STAGES[stageIndex] as 'prepare' | 'submit'
        const next = p7StagePrompt(nextStage, nonce, this.pins, this.mode, this.receiptText)
        activate(nextStage)
        return { ok: true, stage, image, summary, next }
      } catch (error) {
        const result = await fail(error)
        if (result === undefined) throw error
        return result
      } finally {
        if (onAbort !== undefined) exec.signal.removeEventListener('abort', onAbort)
      }
    }

    try {
      if (controller === undefined || typeof controller.prompt !== 'function') {
        throw new BridgeError('codexWindowHost')
      }
      activate('start')
      disposePreStep = this.ctx.on('agent/pre-step', listener)
      if (typeof disposePreStep !== 'function') {
        disposePreStep = undefined
        throw new BridgeError('codexWindowHost')
      }
      disposeSession = this.ctx.on('session/event', (changed, event) => {
        if (finished || changed?.id !== sessionId) return
        if (event?.type !== 'turn/end' || boundTurn === undefined) return
        if (event.data?.turn !== boundTurn) return
        void fail(new BridgeError('codexWindowChanged'))
      })
      if (typeof disposeSession !== 'function') disposeSession = undefined
      let accepted = false
      try {
        const attempted = await controller.prompt({
          sessionId,
          requestId: nonce,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, AbortSignal.timeout(Math.max(1000, Math.min(config.timeoutMs, 30000))))
        accepted = attempted?.accepted === true
      } catch {
        accepted = false
      }
      if (!accepted) throw new BridgeError('codexWindowHost')
      if (finished) return
      timer = setTimeout(() => { void fail(new BridgeError('codexWindowTimeout', 'turn')) },
        Math.max(1000, config.timeoutMs))
      await done
    } catch (error) {
      await fail(error)
    }
  }

  /** The session log must show the payload's turn as the one open turn. */
  private turnOpen(sessionId: string, turn: number): boolean {
    if (!Number.isSafeInteger(turn) || turn < 1) return false
    let session
    try { session = this.ctx.get('sessions')?.get?.(sessionId) } catch { return false }
    if (session === undefined || session === null || typeof session.snapshotEvents !== 'function') return false
    let events
    try { events = session.snapshotEvents() } catch { return false }
    if (!Array.isArray(events)) return false
    let open: number | undefined
    for (const event of events) {
      if (event?.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) open = event.data.turn
      else if (event?.type === 'turn/end' && event.data?.turn === open) open = undefined
    }
    return open === turn
  }

  /** Called only from the model's proven root submit tool call. */
  private async finishAuthorizedTurn(
    owner: string,
    config: CodexObservationConfig,
    sessionId: string,
    agent: Agent,
    executor: CodexDesktopExecutor,
    signal: AbortSignal,
    invocation: CodexP7VerifyInvocation,
    toolCalls: CodexP7VerifyInvocation[],
  ): Promise<CodexP7VerifyResult> {
    this.state = 'submitting'
    const created = await withTurnCua(agent, signal, () => executor.submit({
      sessionId,
      project: config.project,
      handoffId: this.handoffId,
      signal,
    }))
    const threadId = created.threadId
    if (threadId === undefined) throw new BridgeError('codexWindowReceipt')
    const proof = await executor.lookup({
      project: config.project,
      threadId,
      receiptText: this.receiptText,
    })
    if (proof === undefined || !proof.cwdMatches || !proof.projectMatches || !proof.firstUserMessageMatches) {
      throw new BridgeError('codexWindowLookup')
    }

    const sameHandoffReplay = this.preflightCode(
      { sessionId, project: config.project }, this.handoffId)
    this.gate.revoke(owner)
    const postRevokeDifferentHandoff = this.preflightCode(
      { sessionId, project: config.project }, `${this.handoffId}-after-revoke`)
    const cleared = this.gate.status(owner).grant === undefined
      && this.gate.status(owner).receipt === undefined
      && this.gate.lookup(this.handoffId)?.phase === 'created'
    return await this.finishSuccess(owner, config, sessionId, {
      threadId,
      callId: invocation.callId,
      turn: invocation.turn,
      step: invocation.step,
      toolCalls,
      lookup: proofView(proof),
      checks: {
        sameHandoffReplay,
        postRevokeDifferentHandoff,
        postRevokePreflightOnly: true,
        temporaryGrantCleared: cleared,
      },
      verified: sameHandoffReplay === 'codexWindowDuplicate'
        && postRevokeDifferentHandoff === 'codexWindowRequired' && cleared,
    })
  }

  private async finishSuccess(
    owner: string,
    config: CodexObservationConfig,
    sessionId: string,
    extra: Pick<CodexP7VerifyResult,
      'threadId' | 'callId' | 'turn' | 'step' | 'toolCalls' | 'lookup' | 'checks' | 'verified'>,
  ): Promise<CodexP7VerifyResult> {
    return this.finish(owner, {
      at: new Date().toISOString(),
      phase: 'complete',
      mode: this.mode,
      project: config.project,
      projectLabel: config.projectLabel,
      projectId: this.pins.projectId,
      appId: config.appId,
      handoffId: this.handoffId,
      sessionId,
      ...extra,
    })
  }

  /** Read-only checks after the temporary grant was revoked; never calls CUA or writes a journal. */
  private failureChecks(
    owner: string,
    config: CodexObservationConfig,
    sessionId: string,
  ): CodexP7VerifyChecks | undefined {
    try {
      const sameHandoffReplay = this.preflightCode(
        { sessionId, project: config.project }, this.handoffId)
      const postRevokeDifferentHandoff = this.preflightCode(
        { sessionId, project: config.project }, `${this.handoffId}-after-revoke`)
      const status = this.gate.status(owner)
      return {
        sameHandoffReplay,
        postRevokeDifferentHandoff,
        postRevokePreflightOnly: true,
        temporaryGrantCleared: status.grant === undefined && status.receipt === undefined,
      }
    } catch {
      return undefined
    }
  }

  private async finishFailure(
    owner: string,
    config: CodexObservationConfig,
    sessionId: string,
    error: unknown,
    threadId?: string,
    invocation?: CodexP7VerifyInvocation,
    toolCalls?: CodexP7VerifyInvocation[],
  ): Promise<CodexP7VerifyResult> {
    try { this.gate.revoke(owner) } catch { /* The failure result still freezes the handoff. */ }
    const diagnostic = diagnosticOf(error) ?? { code: 'codexWindowDesktop' as BridgeCode }
    const evidence = error instanceof BridgeError ? error.evidence : undefined
    const checks = this.failureChecks(owner, config, sessionId)
    return this.finish(owner, {
      at: new Date().toISOString(),
      phase: 'failed',
      mode: this.mode,
      project: config.project,
      projectLabel: config.projectLabel,
      projectId: this.pins.projectId,
      appId: config.appId,
      handoffId: this.handoffId,
      sessionId,
      ...(threadId === undefined ? {} : { threadId }),
      ...(invocation === undefined ? {} : {
        callId: invocation.callId,
        turn: invocation.turn,
        step: invocation.step,
        ...(toolCalls === undefined ? {} : { toolCalls }),
      }),
      ...(invocation === undefined && toolCalls !== undefined && toolCalls.length > 0 ? { toolCalls } : {}),
      ...(checks === undefined ? {} : { checks }),
      error: { ...diagnostic },
      ...(evidence === undefined ? {} : { diagnostics: evidence }),
    })
  }

  private async finish(
    owner: string,
    payload: Omit<CodexP7VerifyResult, 'reportFile' | 'reportWritten' | 'startedAt'>,
  ): Promise<CodexP7VerifyResult> {
    if (this.finalResult !== undefined) return this.finalResult
    const complete = this.startedAt === undefined ? payload : { ...payload, startedAt: this.startedAt }
    const record = {
      kind: 'p7-codex-desktop-single-verify',
      version: 1,
      ...complete,
    }
    const written = writeFile(this.reportFile, record)
    const result: CodexP7VerifyResult = {
      ...complete,
      reportFile: this.reportFile,
      reportWritten: written,
      ...(written ? {} : { reportError: 'codexWindowP7File' as BridgeCode }),
    }
    this.state = payload.phase === 'complete' ? 'complete' : 'failed'
    this.last = { owner, result }
    this.finalResult = result
    return result
  }
}

export function createCodexP7Verifier(
  ctx: Host,
  gate: CodexWindowGate,
  settings: Settings,
  options: CodexP7VerifyOptions = {},
): CodexP7Verifier {
  return new CodexP7Verifier(ctx, gate, settings, options)
}
