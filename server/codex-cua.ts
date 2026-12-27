import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { BridgeError } from './diagnostics.js'
import type { Agent, Host, ToolExecutionResult } from './host.js'
import { cuaImageBlocks } from './codex-visual.js'

type TurnCuaBinding = { agent: Agent; signal: AbortSignal }
const TURN_CUA = new AsyncLocalStorage<TurnCuaBinding>()

/**
 * Bind real cua_run_code calls to one still-open, approved DSH turn. The
 * model's proven root P7 tool/call owns this scope; its awaited callback keeps
 * the turn open until the whole action settles. Every direct driver call is refused.
 */
export function withTurnCua<T>(agent: Agent, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  if (TURN_CUA.getStore() !== undefined) return Promise.reject(new BridgeError('codexWindowHost'))
  return TURN_CUA.run({ agent, signal }, run)
}

/** A bounded DSH native Computer Use call shared by create and observation. */
export type CuaDeadline = {
  signal: AbortSignal
  timedOut(): boolean
  dispose(): void
}

export function cuaDeadline(signal: AbortSignal | undefined, timeoutMs: number): CuaDeadline {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('codex-window-timeout'))
  }, timeoutMs)
  const abort = () => controller.abort(signal?.reason)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    },
  }
}

export function programText(result: unknown): string {
  if (typeof result !== 'object' || result === null || !Array.isArray((result as { content?: unknown }).content)) return ''
  const content = (result as { content: unknown[] }).content
  return content.flatMap(block => {
    if (typeof block !== 'object' || block === null) return []
    const value = block as { type?: unknown; text?: unknown }
    return value.type === 'text' && typeof value.text === 'string' ? [value.text] : []
  }).join('\n')
}

/** Read one JSON marker line from a cua_run_code result. */
export function readCuaMarker<T>(text: string, marker: string): T | undefined {
  const at = text.indexOf(marker)
  if (at === -1) return undefined
  const line = text.slice(at + marker.length).split(/\r?\n/, 1)[0]!.trim()
  if (line === '') return undefined
  try {
    return JSON.parse(line) as T
  } catch {
    return undefined
  }
}

/** A reason token only: fixed identifiers, no host text and no window content. */
export function safeReasonToken(value: unknown): string {
  if (typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{1,59}$/.test(value)) return value
  return 'unknown'
}

/** Map a safe CUA-program failure kind to the corresponding sanitized error. */
export function codexStageError(kind: unknown, reason: unknown): BridgeError {
  const token = safeReasonToken(reason)
  switch (kind) {
    case 'prepare':
      return new BridgeError('codexWindowPrepare', token)
    case 'window':
      return new BridgeError('codexWindowWindow', token)
    case 'tree':
      return new BridgeError('codexWindowTree', token)
    case 'dispatch':
      return new BridgeError('codexWindowDispatch', token)
    default:
      return new BridgeError('codexWindowDesktop')
  }
}

export type CuaStageInput = {
  ctx: Host
  agent: Agent
  stage: string
  marker: string
  code: string
  description: string
  signal: AbortSignal
  timeoutMs: number
  /** Return a generated `{ok:false}` payload instead of throwing for stage failures. */
  acceptFailure?: boolean
  /**
   * Require exactly one native CUA image content block (a program's
   * `inspect(await win.getScreenshot())`) and return it as `value.image`.
   * The block is the DSH `{ type:'image', attachment }` reference only.
   */
  image?: boolean
}

/**
 * Execute one fixed cua_run_code program with a hard deadline. Errors from the
 * host, the timeout and the output parser stay separate and sanitized. The
 * generated program itself reports expected stage failures with `ok:false`.
 */
export async function runCuaStage(input: CuaStageInput): Promise<Record<string, unknown>> {
  const binding = TURN_CUA.getStore()
  if (binding === undefined || binding.agent !== input.agent || binding.signal.aborted || input.signal.aborted) {
    throw new BridgeError('codexWindowHost')
  }
  const deadline = cuaDeadline(input.signal, input.timeoutMs)
  try {
    const tools = input.ctx.get('tools')
    let available = false
    try {
      available = tools !== undefined && tools.getAll(input.agent).some(tool => tool.name === 'cua_run_code')
    } catch {
      available = false
    }
    if (!available || tools === undefined) throw new BridgeError('codexWindowHost')
    let result: ToolExecutionResult | undefined
    try {
      const batch = await tools.execute({
        calls: [{
          type: 'tool-call',
          id: `dsh-codex-desktop-${randomUUID()}`,
          name: 'cua_run_code',
          arguments: JSON.stringify({
            code: input.code,
            description: input.description,
            timeoutMs: Math.min(input.timeoutMs + 5000, 600_000),
          }),
        }],
        signal: deadline.signal,
        agent: input.agent,
      })
      result = batch?.results?.[0]?.result
    } catch (error) {
      if (deadline.timedOut()) throw new BridgeError('codexWindowTimeout', input.stage)
      if (error instanceof BridgeError) throw error
      throw new BridgeError('codexWindowHost')
    }
    if (deadline.timedOut()) throw new BridgeError('codexWindowTimeout', input.stage)
    if (result === undefined) throw new BridgeError('codexWindowHost')
    if (result.isError === true) throw new BridgeError('codexWindowHost')
    const value = readCuaMarker<Record<string, unknown>>(programText(result), input.marker)
    if (value === undefined || typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new BridgeError('codexWindowOutput', input.stage)
    }
    if (value.ok === false) {
      if (input.acceptFailure === true && typeof value.kind !== 'string') return value
      throw codexStageError(value.kind, value.reason)
    }
    if (input.image === true) {
      const images = cuaImageBlocks(result)
      if (images.length !== 1) throw new BridgeError('codexWindowOutput', input.stage)
      return { ...value, image: images[0] }
    }
    return value
  } finally {
    deadline.dispose()
  }
}
