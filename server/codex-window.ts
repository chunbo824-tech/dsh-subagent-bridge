import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute } from 'node:path'
import { BridgeError } from './diagnostics.js'
import type { Agent, Host } from './host.js'
import type { Settings, State } from './types.js'

/** The only Codex desktop action this permission may cover. */
export const CODEX_WINDOW_ACTION = 'codex-desktop/new-session'
/** Separate permission for the one fixed receipt message needed by the desktop UI. */
export const CODEX_WINDOW_RECEIPT_ACTION = 'codex-desktop/new-session-receipt'
const QUESTION_ID = 'subagent-bridge:codex-desktop-new-session'
const RECEIPT_QUESTION_ID = 'subagent-bridge:codex-desktop-new-session-receipt'
const MAX_JOURNAL_ENTRIES = 512
const MAX_RECEIPT_CHARS = 500

// After the journal is marked unknown, a stage-specific BridgeError may still
// tell the caller where the single attempt stopped. The record already blocks
// every replay. Any other failure collapses to the generic unknown outcome.
const STAGE_ERRORS = new Set<string>([
  'codexWindowPrepare',
  'codexWindowTimeout',
  'codexWindowHost',
  'codexWindowOutput',
  'codexWindowDeepLink',
  'codexWindowWindow',
  'codexWindowTree',
  'codexWindowProject',
  'codexWindowDispatch',
  'codexWindowLookup',
])

type Localized = Record<string, string>
type ConsentCopy = {
  question: Localized
  detail: Localized
  allowDescription: Localized
  denyDescription: Localized
  approve: Localized
  deny: Localized
  receiptQuestion: Localized
  receiptDetail: Localized
  receiptAllowDescription: Localized
  receiptDenyDescription: Localized
}

const FALLBACK: ConsentCopy = {
  question: {
    en: 'Allow this DSH window to create Codex desktop sessions for this project?',
  },
  detail: {
    en: 'Scope: DSH session {session}; project {project}. Action: create a new Codex desktop session only. Reuse is limited to this DSH window, session and project until you turn it off, switch to a non-matching target, reload the plugin or close DSH. It does not authorize prompts, edits or other computer actions. Duplicate or unresolved creations must not be retried.',
  },
  allowDescription: {
    en: 'Reuse this permission for the exact session, project and new-session action above until revoked.',
  },
  denyDescription: {
    en: 'Do not grant this permission.',
  },
  approve: {
    en: 'Allow for this DSH window',
  },
  deny: {
    en: 'Deny',
  },
  receiptQuestion: {
    en: 'Allow one fixed receipt message for the new Codex desktop session?',
  },
  receiptDetail: {
    en: 'Separate permission from creating the Codex desktop session. If allowed, the trusted executor may send exactly this one-line message in the new conversation for DSH session {session} and project {project}:\n\n{message}\n\nIt does not authorize any other message or computer action. Revoking the new-session permission also revokes this permission.',
  },
  receiptAllowDescription: {
    en: 'Allow only this exact receipt message after the new-session action is used.',
  },
  receiptDenyDescription: {
    en: 'Do not allow this receipt message. The new-session action may then be unavailable.',
  },
}

let copyCache: ConsentCopy | undefined

function copy(): ConsentCopy {
  if (copyCache !== undefined) return copyCache
  try {
    const value: unknown = JSON.parse(
      readFileSync(new URL('../../locale/codex-window.json', import.meta.url), 'utf8'),
    )
    if (!isRecord(value)) throw new Error()
    const result = {} as ConsentCopy
    for (const key of [
      'question', 'detail', 'allowDescription', 'denyDescription', 'approve', 'deny',
      'receiptQuestion', 'receiptDetail', 'receiptAllowDescription', 'receiptDenyDescription',
    ] as const) {
      const part = value[key]
      if (!isRecord(part) || typeof part.en !== 'string' || part.en.trim() === '') throw new Error()
      const localized: Localized = {}
      for (const [locale, text] of Object.entries(part)) {
        if (typeof text === 'string' && text.trim() !== '') localized[locale] = text
      }
      result[key] = localized
    }
    copyCache = result
  } catch {
    copyCache = FALLBACK
  }
  return copyCache
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validId(value: unknown, max = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

function fill(template: Localized, session: string, project: string, message = ''): Localized {
  return Object.fromEntries(Object.entries(template).map(([locale, text]) => [
    locale,
    text.replaceAll('{session}', session).replaceAll('{project}', project).replaceAll('{message}', message),
  ]))
}

function pick(template: Localized, locale: unknown): string {
  const value = typeof locale === 'string' && /^zh(?:-|$)/i.test(locale) ? 'zh' : 'en'
  return template[value] ?? template.en
}

function projectOf(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048
      || value.trim() !== value || !isAbsolute(value)) {
    throw new BridgeError('codexWindowProject')
  }
  let canonical: string
  try {
    canonical = realpathSync.native(value)
    if (!statSync(canonical).isDirectory()) throw new Error()
  } catch {
    throw new BridgeError('codexWindowProject')
  }
  if (!validId(canonical, 2048)) throw new BridgeError('codexWindowProject')
  return canonical
}

export type CodexWindowStatus = {
  available: boolean
  reason?: 'host' | 'journal'
  grant?: {
    sessionId: string
    project: string
    action: typeof CODEX_WINDOW_ACTION
    grantedAt: number
  }
  receipt?: {
    action: typeof CODEX_WINDOW_RECEIPT_ACTION
    text: string
    grantedAt: number
  }
}

export type CodexWindowRequest = {
  sessionId: string
  project: string
  handoffId: string
  action?: string
}

export type CodexWindowCreation = {
  handoffId: string
  phase: 'reserved' | 'creating' | 'created' | 'unknown'
  sessionId: string
  project: string
  action: typeof CODEX_WINDOW_ACTION
  threadId?: string
  createdAt: number
  updatedAt: number
}

export type CodexWindowTransport = (request: {
  handoffId: string
  sessionId: string
  project: string
  action: typeof CODEX_WINDOW_ACTION
}) => Promise<{ threadId: string }>

type Grant = {
  sessionId: string
  project: string
  action: typeof CODEX_WINDOW_ACTION
  grantedAt: number
  agent: Agent
  receipt?: { text: string; grantedAt: number }
}

type Entry = CodexWindowCreation & {
  window: string
  fence: string
}

type Pending = { controller: AbortController }

type JournalEntry = Omit<Entry, 'threadId'> & { threadId?: string }

function readEntry(value: unknown): JournalEntry | undefined {
  if (!isRecord(value) || !validId(value.handoffId, 256) || !validId(value.window)
      || !validId(value.sessionId) || !validId(value.project, 2048)
      || value.action !== CODEX_WINDOW_ACTION || !validId(value.fence)
      || !['reserved', 'creating', 'created', 'unknown'].includes(String(value.phase))
      || typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)
      || typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return undefined
  if (value.threadId !== undefined && !validId(value.threadId)) return undefined
  return {
    handoffId: value.handoffId,
    window: value.window,
    sessionId: value.sessionId,
    project: value.project,
    action: CODEX_WINDOW_ACTION,
    phase: value.phase as JournalEntry['phase'],
    fence: value.fence,
    ...(value.threadId === undefined ? {} : { threadId: value.threadId }),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  }
}

function view(entry: Entry): CodexWindowCreation {
  return {
    handoffId: entry.handoffId,
    phase: entry.phase,
    sessionId: entry.sessionId,
    project: entry.project,
    action: entry.action,
    ...(entry.threadId === undefined ? {} : { threadId: entry.threadId }),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  }
}

function approved(answer: unknown, allow: string, questionId = QUESTION_ID): boolean {
  if (!isRecord(answer) || !Array.isArray(answer.answers)) return false
  const item = answer.answers.find(candidate => isRecord(candidate) && candidate.id === questionId)
  if (!isRecord(item) || !Array.isArray(item.selected)) return false
  if (typeof item.custom === 'string' && item.custom.trim() !== '') return false
  return item.selected.length === 1 && item.selected[0] === allow
}

function validReceiptText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_RECEIPT_CHARS
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

// On Windows an immediate atomic replace can briefly fail while the previous
// file is being scanned or closed. The temporary file is complete before the
// rename; retrying only the replace does not rewrite or duplicate a creation.
function replaceJournal(temporary: string, target: string): void {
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

/**
 * The gate is owned by one Bridge process. Grants live only in memory. The
 * creation journal survives a restart so an unknown creation can never be
 * repeated after a fresh authorization.
 */
export class CodexWindowGate {
  private readonly grants = new Map<string, Grant>()
  private readonly revisions = new Map<string, number>()
  private readonly pending = new Map<string, Pending>()
  private readonly entries = new Map<string, Entry>()
  private readonly journalFile?: string
  private journalError = false

  constructor(private readonly ctx: Host, settings: Settings) {
    this.journalFile = typeof settings?.workersFile === 'string' && settings.workersFile !== ''
      ? settings.workersFile + '.codex-window.json'
      : undefined
    this.load()
  }

  private load(): void {
    if (this.journalFile === undefined) return
    try {
      const raw = readFileSync(this.journalFile, 'utf8')
      const value: unknown = JSON.parse(raw)
      if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.entries)) throw new Error()
      for (const candidate of value.entries) {
        const entry = readEntry(candidate)
        if (entry === undefined || this.entries.has(entry.handoffId)) throw new Error()
        this.entries.set(entry.handoffId, entry)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') this.journalError = true
    }
  }

  private persist(): void {
    if (this.journalFile === undefined) return
    const temporary = this.journalFile + '.tmp-' + String(process.pid)
    try {
      mkdirSync(dirname(this.journalFile), { recursive: true, mode: 0o700 })
      writeFileSync(temporary, JSON.stringify({
        version: 1,
        entries: [...this.entries.values()],
      }, null, 2) + '\n', { mode: 0o600, flush: true })
      replaceJournal(temporary, this.journalFile)
      this.journalError = false
    } catch {
      this.journalError = true
      try { unlinkSync(temporary) } catch { /* Best effort; the write already failed. */ }
      throw new BridgeError('codexWindowJournal')
    }
  }

  private capability(): { available: boolean; reason?: 'host' | 'journal' } {
    if (this.journalError) return { available: false, reason: 'journal' }
    const questions = this.ctx.get('userQuestions')
    const agents = this.ctx.get('agents')
    return typeof questions?.ask === 'function' && typeof agents?.get === 'function'
      ? { available: true }
      : { available: false, reason: 'host' }
  }

  private agent(sessionId: string): Agent | undefined {
    if (!validId(sessionId)) return undefined
    try {
      const agent = this.ctx.get('agents')?.get?.(sessionId)
      if (agent === undefined || agent === null || agent.id !== sessionId) return undefined
      if (agent.session?.header?.origin === 'subagent') return undefined
      return agent
    } catch {
      return undefined
    }
  }

  private target(target: unknown): { sessionId: string; project: string } {
    if (!isRecord(target) || !validId(target.sessionId)) throw new BridgeError('codexWindowSession')
    return { sessionId: target.sessionId, project: projectOf(target.project) }
  }

  private activeGrant(window: string): Grant | undefined {
    const grant = this.grants.get(window)
    if (grant === undefined) return undefined
    if (this.agent(grant.sessionId) !== grant.agent) {
      this.grants.delete(window)
      return undefined
    }
    return grant
  }

  status(window: string): CodexWindowStatus {
    if (!validId(window)) throw new BridgeError('codexWindowAdmission')
    const grant = this.activeGrant(window)
    return {
      ...this.capability(),
      ...(grant === undefined ? {} : {
        grant: {
          sessionId: grant.sessionId,
          project: grant.project,
          action: grant.action,
          grantedAt: grant.grantedAt,
        },
        ...(grant.receipt === undefined ? {} : {
          receipt: {
            action: CODEX_WINDOW_RECEIPT_ACTION,
            text: grant.receipt.text,
            grantedAt: grant.receipt.grantedAt,
          },
        }),
      }),
    }
  }

  /** Resolve the unique live owner grant for this DSH conversation and project. */
  private grantWindow(scope: { sessionId: string; project: string }): string | undefined {
    let found: string | undefined
    for (const window of [...this.grants.keys()]) {
      const grant = this.activeGrant(window)
      if (grant === undefined || grant.sessionId !== scope.sessionId || grant.project !== scope.project) continue
      if (found !== undefined) return undefined
      found = window
    }
    return found
  }

  async authorize(window: string, target: unknown, signal?: AbortSignal, locale?: unknown): Promise<CodexWindowStatus> {
    if (!validId(window)) throw new BridgeError('codexWindowAdmission')
    const scope = this.target(target)
    const agent = this.agent(scope.sessionId)
    if (agent === undefined) throw new BridgeError('codexWindowSession')
    const existing = this.activeGrant(window)
    if (existing !== undefined && existing.sessionId === scope.sessionId && existing.project === scope.project) {
      return this.status(window)
    }
    const capability = this.capability()
    if (!capability.available) {
      throw new BridgeError(capability.reason === 'journal' ? 'codexWindowJournal' : 'codexWindowApprovalUnavailable')
    }
    if (this.pending.has(window)) throw new BridgeError('codexWindowBusy')

    const revision = (this.revisions.get(window) ?? 0) + 1
    this.revisions.set(window, revision)
    this.grants.delete(window)
    const pending: Pending = { controller: new AbortController() }
    this.pending.set(window, pending)
    const combined = signal === undefined ? pending.controller.signal : AbortSignal.any([signal, pending.controller.signal])
    try {
      const questions = this.ctx.get('userQuestions')
      if (typeof questions?.ask !== 'function') throw new BridgeError('codexWindowApprovalUnavailable')
      const detail = fill(copy().detail, scope.sessionId, scope.project)
      const description = fill(copy().allowDescription, scope.sessionId, scope.project)
      const refusal = fill(copy().denyDescription, scope.sessionId, scope.project)
      const approveLabel = pick(copy().approve, locale)
      const rejectLabel = pick(copy().deny, locale)
      const asked = await questions.ask({
        agent,
        signal: combined,
        questions: [{
          id: QUESTION_ID,
          question: pick(fill(copy().question, scope.sessionId, scope.project), locale),
          detail: pick(detail, locale),
          options: [
            { label: approveLabel, description: pick(description, locale) },
            { label: rejectLabel, description: pick(refusal, locale) },
          ],
          intent: {
            kind: 'approval',
            approve: approveLabel,
            reject: rejectLabel,
            subject: { name: basename(scope.project) },
            display: {
              question: fill(copy().question, scope.sessionId, scope.project),
              detail,
              approve: fill(copy().approve, scope.sessionId, scope.project),
            },
          },
        }],
      })
      if (this.revisions.get(window) !== revision || this.pending.get(window) !== pending
          || this.agent(scope.sessionId) !== agent) {
        throw new BridgeError('codexWindowChanged')
      }
      if (!approved(asked, approveLabel)) throw new BridgeError('codexWindowDenied')
      this.grants.set(window, {
        sessionId: scope.sessionId,
        project: scope.project,
        action: CODEX_WINDOW_ACTION,
        grantedAt: Date.now(),
        agent,
      })
      return this.status(window)
    } catch (error) {
      if (this.revisions.get(window) !== revision) throw new BridgeError('codexWindowChanged')
      if (error instanceof BridgeError) throw error
      const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
      if (code === 'NO_PROVIDER' || code === 'BAD_INTENT' || code === 'PROVIDER_ERROR') {
        throw new BridgeError('codexWindowApprovalUnavailable')
      }
      if (code === 'CALLER_NOT_LIVE' || code === 'DELEGATED_CALLER') throw new BridgeError('codexWindowSession')
      throw new BridgeError('codexWindowDenied')
    } finally {
      if (this.pending.get(window) === pending) this.pending.delete(window)
    }
  }

  /**
   * Ask for the separate, exact-message permission needed by the desktop
   * transport. The new-session grant must already exist and stays live while
   * this prompt is open. A denial or a changed scope installs nothing.
   */
  async authorizeReceipt(
    window: string,
    target: unknown,
    text: unknown,
    signal?: AbortSignal,
    locale?: unknown,
  ): Promise<CodexWindowStatus> {
    if (!validId(window)) throw new BridgeError('codexWindowAdmission')
    if (!validReceiptText(text)) throw new BridgeError('codexWindowReceiptScope')
    const scope = this.target(target)
    const grant = this.grants.get(window)
    if (grant === undefined || this.activeGrant(window) !== grant
        || grant.sessionId !== scope.sessionId || grant.project !== scope.project) {
      if (this.agent(scope.sessionId) === undefined) throw new BridgeError('codexWindowSession')
      throw new BridgeError('codexWindowRequired')
    }
    if (grant.receipt?.text === text) return this.status(window)
    if (this.pending.has(window)) throw new BridgeError('codexWindowBusy')
    const capability = this.capability()
    if (!capability.available) {
      throw new BridgeError(capability.reason === 'journal' ? 'codexWindowJournal' : 'codexWindowApprovalUnavailable')
    }

    const revision = this.revisions.get(window) ?? 0
    const pending: Pending = { controller: new AbortController() }
    this.pending.set(window, pending)
    const combined = signal === undefined ? pending.controller.signal : AbortSignal.any([signal, pending.controller.signal])
    try {
      const questions = this.ctx.get('userQuestions')
      if (typeof questions?.ask !== 'function') throw new BridgeError('codexWindowApprovalUnavailable')
      const detail = fill(copy().receiptDetail, scope.sessionId, scope.project, text)
      const question = fill(copy().receiptQuestion, scope.sessionId, scope.project, text)
      const description = fill(copy().receiptAllowDescription, scope.sessionId, scope.project, text)
      const refusal = fill(copy().receiptDenyDescription, scope.sessionId, scope.project, text)
      const approveLabel = pick(copy().approve, locale)
      const rejectLabel = pick(copy().deny, locale)
      const asked = await questions.ask({
        agent: grant.agent,
        signal: combined,
        questions: [{
          id: RECEIPT_QUESTION_ID,
          question: pick(question, locale),
          detail: pick(detail, locale),
          options: [
            { label: approveLabel, description: pick(description, locale) },
            { label: rejectLabel, description: pick(refusal, locale) },
          ],
          intent: {
            kind: 'approval',
            approve: approveLabel,
            reject: rejectLabel,
            subject: { name: basename(grant.project) },
            display: {
              question,
              detail,
              approve: fill(copy().approve, scope.sessionId, scope.project, text),
            },
          },
        }],
      })
      if (this.revisions.get(window) !== revision || this.pending.get(window) !== pending
          || this.grants.get(window) !== grant || this.agent(scope.sessionId) !== grant.agent) {
        throw new BridgeError('codexWindowChanged')
      }
      if (!approved(asked, approveLabel, RECEIPT_QUESTION_ID)) throw new BridgeError('codexWindowDenied')
      grant.receipt = { text, grantedAt: Date.now() }
      return this.status(window)
    } catch (error) {
      if (this.revisions.get(window) !== revision || this.grants.get(window) !== grant) {
        throw new BridgeError('codexWindowChanged')
      }
      if (error instanceof BridgeError) throw error
      const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
      if (code === 'NO_PROVIDER' || code === 'BAD_INTENT' || code === 'PROVIDER_ERROR') {
        throw new BridgeError('codexWindowApprovalUnavailable')
      }
      if (code === 'CALLER_NOT_LIVE' || code === 'DELEGATED_CALLER') throw new BridgeError('codexWindowSession')
      throw new BridgeError('codexWindowDenied')
    } finally {
      if (this.pending.get(window) === pending) this.pending.delete(window)
    }
  }

  /** Host-only wrapper: resolve the live owner grant from the exact DSH session and project. */
  async authorizeReceiptForAuthorized(
    target: unknown,
    text: unknown,
    signal?: AbortSignal,
    locale?: unknown,
  ): Promise<CodexWindowStatus> {
    const scope = this.target(target)
    if (this.agent(scope.sessionId) === undefined) throw new BridgeError('codexWindowSession')
    const window = this.grantWindow(scope)
    if (window === undefined) throw new BridgeError('codexWindowRequired')
    return this.authorizeReceipt(window, scope, text, signal, locale)
  }

  revoke(window: string): CodexWindowStatus {
    if (!validId(window)) throw new BridgeError('codexWindowAdmission')
    this.revisions.set(window, (this.revisions.get(window) ?? 0) + 1)
    const pending = this.pending.get(window)
    this.pending.delete(window)
    pending?.controller.abort()
    this.grants.delete(window)
    return this.status(window)
  }

  lookup(handoffId: unknown): CodexWindowCreation | null {
    if (!validId(handoffId, 256)) return null
    const entry = this.entries.get(handoffId)
    return entry === undefined ? null : view(entry)
  }

  /**
   * Reserve, then call the caller-supplied transport exactly once. The
   * reservation is persisted before the transport is invoked. An exception
   * or malformed receipt leaves an `unknown` record and is never retried.
   */
  async create(window: string, request: CodexWindowRequest, transport: CodexWindowTransport): Promise<CodexWindowCreation> {
    if (!validId(window)) throw new BridgeError('codexWindowAdmission')
    if (this.journalError) throw new BridgeError('codexWindowJournal')
    if (!validId(request?.handoffId, 256)) throw new BridgeError('codexWindowRequest')
    if (request.action !== undefined && request.action !== CODEX_WINDOW_ACTION) {
      throw new BridgeError('codexWindowAction')
    }
    const scope = this.target(request)
    const existing = this.entries.get(request.handoffId)
    if (existing !== undefined) {
      throw new BridgeError(existing.phase === 'creating' || existing.phase === 'unknown'
        ? 'codexWindowUnknown'
        : 'codexWindowDuplicate')
    }
    const grant = this.activeGrant(window)
    if (grant === undefined || grant.sessionId !== scope.sessionId || grant.project !== scope.project
        || grant.action !== CODEX_WINDOW_ACTION) {
      if (this.agent(scope.sessionId) === undefined) throw new BridgeError('codexWindowSession')
      throw new BridgeError('codexWindowRequired')
    }
    if (this.entries.size >= MAX_JOURNAL_ENTRIES) throw new BridgeError('codexWindowJournal')
    const now = Date.now()
    const entry: Entry = {
      handoffId: request.handoffId,
      phase: 'reserved',
      sessionId: scope.sessionId,
      project: scope.project,
      action: CODEX_WINDOW_ACTION,
      createdAt: now,
      updatedAt: now,
      window,
      fence: randomUUID(),
    }
    this.entries.set(entry.handoffId, entry)
    this.persist()
    entry.phase = 'creating'
    entry.updatedAt = Date.now()
    this.persist()
    let result: unknown
    try {
      result = await transport({
        handoffId: entry.handoffId,
        sessionId: entry.sessionId,
        project: entry.project,
        action: CODEX_WINDOW_ACTION,
      })
    } catch (error) {
      this.markUnknown(entry)
      if (error instanceof BridgeError && STAGE_ERRORS.has(error.diagnostic.code)) throw error
      throw new BridgeError('codexWindowUnknown')
    }
    const threadId = isRecord(result) ? result.threadId : undefined
    if (!validId(threadId)) {
      this.markUnknown(entry)
      throw new BridgeError('codexWindowReceipt')
    }
    entry.phase = 'created'
    entry.threadId = threadId
    entry.updatedAt = Date.now()
    this.persist()
    return view(entry)
  }

  /**
   * Host-only creation wrapper. It never accepts a window selector from a
   * plugin, model or HTTP body: it resolves the unique owner grant that was
   * installed for the exact live DSH conversation and canonical project, then
   * calls {@link create} with the owner Peer id held by that grant. The fixed
   * receipt message must have its own explicit host approval first.
   */
  async createForAuthorized(
    request: CodexWindowRequest,
    transport: CodexWindowTransport,
    receiptText: string,
  ): Promise<CodexWindowCreation> {
    this.preflightForAuthorized(request, receiptText)
    const window = this.grantWindow(this.target(request))
    if (window === undefined) throw new BridgeError('codexWindowRequired')
    return this.create(window, request, transport)
  }

  /**
   * Read-only preflight for a trusted host before it asks Computer Use to
   * inspect or interact with a desktop app. It validates the same scope,
   * duplicate/unknown and receipt conditions as createForAuthorized without
   * writing a reservation.
   */
  preflightForAuthorized(request: CodexWindowRequest, receiptText: string): void {
    if (this.journalError) throw new BridgeError('codexWindowJournal')
    if (!validId(request?.handoffId, 256)) throw new BridgeError('codexWindowRequest')
    if (request.action !== undefined && request.action !== CODEX_WINDOW_ACTION) {
      throw new BridgeError('codexWindowAction')
    }
    const scope = this.target(request)
    const existing = this.entries.get(request.handoffId)
    if (existing !== undefined) {
      throw new BridgeError(existing.phase === 'creating' || existing.phase === 'unknown'
        ? 'codexWindowUnknown'
        : 'codexWindowDuplicate')
    }
    if (this.agent(scope.sessionId) === undefined) throw new BridgeError('codexWindowSession')
    const window = this.grantWindow(scope)
    if (window === undefined) throw new BridgeError('codexWindowRequired')
    const grant = this.grants.get(window)
    if (grant?.receipt?.text !== receiptText) throw new BridgeError('codexWindowReceiptRequired')
  }

  private markUnknown(entry: Entry): void {
    entry.phase = 'unknown'
    entry.updatedAt = Date.now()
    try { this.persist() } catch { /* The in-memory record still blocks another send. */ }
  }
}

const gates = new WeakMap<State, CodexWindowGate>()

export function codexWindowFor(ctx: Host, state: State, settings: Settings): CodexWindowGate {
  let gate = gates.get(state)
  if (gate === undefined) {
    gate = new CodexWindowGate(ctx, settings)
    gates.set(state, gate)
  }
  return gate
}
