import type { HostEvent, ToolDefinition, ToolResultContent, ToolRunContext } from './host.js'
import { cuaImageBlocks, readCuaImageBlock } from './codex-visual.js'

/** The four distinct model tools for the P7 handoff, one per increasing step. */
export const P7_START_TOOL_NAME = 'start_codex_desktop'
export const P7_OBSERVE_TOOL_NAME = 'observe_codex_desktop'
export const P7_PREPARE_TOOL_NAME = 'prepare_codex_handoff'
export const P7_SUBMIT_TOOL_NAME = 'submit_codex_handoff'

export type P7Stage = 'start' | 'observe' | 'prepare' | 'submit'
export type P7ToolMode = 'direct' | 'review'

export const P7_STAGE_TOOL_NAMES: Readonly<Record<P7Stage, string>> = {
  start: P7_START_TOOL_NAME,
  observe: P7_OBSERVE_TOOL_NAME,
  prepare: P7_PREPARE_TOOL_NAME,
  submit: P7_SUBMIT_TOOL_NAME,
}

export const P7_TOOL_NAMES: readonly string[] = [
  P7_START_TOOL_NAME,
  P7_OBSERVE_TOOL_NAME,
  P7_PREPARE_TOOL_NAME,
  P7_SUBMIT_TOOL_NAME,
]

const STAGES: readonly P7Stage[] = ['start', 'observe', 'prepare', 'submit']
const MAX_VISUAL_CONCLUSION_CHARS = 2000
const MAX_EVALUATION_CHARS = 6000
const MAX_RECEIPT_CHARS = 500
const INVALID_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function contentText(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length === 0) return undefined
  let text = ''
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') return undefined
    text += block.text
  }
  return text
}

/** Read the text of a user-role prompt message (pre-step payload or Session event). */
export function p7MessageText(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined
  const value = isRecord(message.message) && Array.isArray(message.message.content)
    ? message.message
    : message
  if (value.role !== undefined && value.role !== 'user') return undefined
  return contentText(value.content)
}

function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max
    && !INVALID_CONTROLS.test(value)
}

function exactKeys(row: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const allowed = new Set([...required, ...optional])
  return required.every(key => Object.hasOwn(row, key))
    && Object.keys(row).every(key => allowed.has(key))
}

export type P7StartArguments = Record<string, never>
export type P7ObserveArguments = Record<string, never>
export type P7PrepareArguments = { visualConclusion: string; evaluation?: string }
export type P7SubmitArguments = { project: string; receiptText: string; target: 'send-control' }
export type P7StageArguments = P7StartArguments | P7ObserveArguments | P7PrepareArguments | P7SubmitArguments

/**
 * Strict argument boundary. There is no path, code, command or action field.
 * The only natural-language arguments are a bounded visual conclusion and,
 * in review mode only, a separate bounded evaluation text.
 */
export function p7StageArguments(stage: P7Stage, mode: P7ToolMode, value: unknown): P7StageArguments | undefined {
  if (!isRecord(value)) return undefined
  if (stage === 'start' || stage === 'observe') return exactKeys(value, []) ? {} : undefined
  if (stage === 'prepare') {
    const required = mode === 'review' ? ['visualConclusion', 'evaluation'] : ['visualConclusion']
    if (!exactKeys(value, required)) return undefined
    if (!validText(value.visualConclusion, MAX_VISUAL_CONCLUSION_CHARS)) return undefined
    if (mode === 'review') {
      if (!validText(value.evaluation, MAX_EVALUATION_CHARS)) return undefined
      return { visualConclusion: value.visualConclusion, evaluation: value.evaluation }
    }
    return { visualConclusion: value.visualConclusion }
  }
  if (!exactKeys(value, ['project', 'receiptText', 'target'])) return undefined
  if (typeof value.project !== 'string' || value.project.length === 0 || value.project.length > 120
      || value.project.trim() !== value.project || INVALID_CONTROLS.test(value.project)) return undefined
  if (!validText(value.receiptText, MAX_RECEIPT_CHARS)) return undefined
  if (value.target !== 'send-control') return undefined
  return { project: value.project, receiptText: value.receiptText, target: 'send-control' }
}

function sameParsedStageArguments(left: P7StageArguments, right: P7StageArguments): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/** Compare two argument values after the same stage parser has normalized them. */
export function p7SameStageArguments(
  stage: P7Stage,
  mode: P7ToolMode,
  left: unknown,
  right: unknown,
): boolean {
  const a = p7StageArguments(stage, mode, left)
  const b = p7StageArguments(stage, mode, right)
  return a !== undefined && b !== undefined && sameParsedStageArguments(a, b)
}

export type P7ToolCallProof = { callId: string; turn: number; step: number; stage: P7Stage }

export type P7ToolCallProofInput = {
  events: readonly HostEvent[]
  nonce: string
  promptText: string
  callId: string
  name: string
  stage: P7Stage
  mode: P7ToolMode
  boundTurn: number | undefined
  boundStep: number | undefined
  /** Actual tool invocation argument object passed to execute. */
  args: unknown
  /** Host execution-context argument object paired with args. */
  execArguments: unknown
}

type CallRow = {
  index: number
  callId: string
  turn: number
  step: number
  name: string
  arguments: string
  parsed: P7StageArguments
  stage: P7Stage
  assistantAt: number
}

type ResultRow = { index: number; message: Record<string, unknown> }

function parseArguments(raw: string): unknown {
  try {
    return raw === '' ? {} : JSON.parse(raw)
  } catch {
    return undefined
  }
}

function stageOfTool(name: unknown): P7Stage | undefined {
  if (typeof name !== 'string') return undefined
  return STAGES.find(stage => P7_STAGE_TOOL_NAMES[stage] === name)
}

type AssistantToolBlock = {
  at: number
  step: number
  id: string
  name: string
  arguments: string
}

/** Every requested model tool block in this turn, including foreign tools. */
function assistantToolBlocks(events: readonly HostEvent[], turn: number): AssistantToolBlock[] | undefined {
  const blocks: AssistantToolBlock[] = []
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    const data: unknown = event?.data
    if (event?.type !== 'assistant/message' || !isRecord(data) || data.turn !== turn) continue
    const message = isRecord(data.message) ? data.message : undefined
    const content = Array.isArray(message?.content) ? message.content : []
    const requested = content.filter(block => isRecord(block) && block.type === 'tool-call')
    if (requested.length === 0) continue
    if (typeof data.step !== 'number') return undefined
    for (const block of content) {
      if (!isRecord(block) || block.type !== 'tool-call') continue
      if (typeof block.id !== 'string' || block.id === '' || typeof block.name !== 'string'
          || block.name === '' || typeof block.arguments !== 'string') return undefined
      blocks.push({
        at: index,
        step: data.step,
        id: block.id,
        name: block.name,
        arguments: block.arguments,
      })
    }
  }
  return blocks
}

function resultRows(events: readonly HostEvent[], callId: string): ResultRow[] {
  const rows: ResultRow[] = []
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    const data: unknown = event?.data
    if (event?.type !== 'tool/result' || !isRecord(data) || !isRecord(data.message)) continue
    if (data.message.toolCallId === callId) rows.push({ index, message: data.message })
  }
  return rows
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

/** A bounded ISO timestamp, as returned by the trusted desktop start stage. */
export function validP7IsoTime(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64
    && ISO_TIME.test(value) && Number.isFinite(Date.parse(value))
}

function successfulStageResult(message: Record<string, unknown>, stage: P7Stage, nonce: string): boolean {
  if (message.isError === true) return false
  const content = Array.isArray(message.content) ? message.content : []
  const imageBlocks = content.filter(block => isRecord(block) && block.type === 'image')
  if (stage === 'start') {
    // The prerequisite start stage returns text only: ok, stage, startedAt and
    // the stage-2 prompt. An image, a missing timestamp or a foreign next
    // prompt never proves a successful start.
    if (imageBlocks.length !== 0 || cuaImageBlocks(content).length !== 0 || content.length === 0) return false
    let successful = false
    for (const block of content) {
      if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') continue
      let value: unknown
      try {
        value = JSON.parse(block.text)
      } catch {
        continue
      }
      if (isRecord(value) && value.ok === true && value.stage === 'start'
          && validP7IsoTime(value.startedAt)
          && typeof value.next === 'string'
          && value.next.includes(nonce)
          && value.next.includes(P7_STAGE_TOOL_NAMES.observe)) successful = true
    }
    return successful
  }
  if (imageBlocks.length !== 1 || cuaImageBlocks(content).length !== 1) return false
  let successful = false
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') continue
    let value: unknown
    try {
      value = JSON.parse(block.text)
    } catch {
      continue
    }
    if (isRecord(value) && value.ok === true && value.stage === stage) successful = true
  }
  return successful
}

/**
 * Prove one real model-authored root tool call in the four-stage sequence.
 *
 * The open turn must be the nonce-prompt turn bound by the pre-step. The
 * turn's P7 tool/call sequence must be exactly the expected ordered prefix
 * `start_codex_desktop`, `observe_codex_desktop`, `prepare_codex_handoff`,
 * `submit_codex_handoff`, with strictly increasing step numbers, no
 * merged/parallel call, and one matching assistant tool-call block for each
 * call, with no mixed foreign tool request or call in this turn. Every earlier
 * call must already have one successful, non-error tool/result ordered before
 * the next model assistant message and its step/start: start must be text-only
 * with a valid startedAt and the nonce-bound stage-2 next prompt; observe and
 * prepare must each contain exactly one valid native image attachment. The
 * current call must not have a result yet; its caller supplied logged tool/call
 * arguments, actual invocation arguments and execution-context arguments are
 * parsed by the same stage parser and compared field by field before execution.
 */
export function p7ToolCallProof(input: P7ToolCallProofInput): P7ToolCallProof | undefined {
  const {
    events, nonce, promptText, callId, name, stage, mode, boundTurn, boundStep, args, execArguments,
  } = input
  if (typeof callId !== 'string' || callId === '' || name !== P7_STAGE_TOOL_NAMES[stage]
      || !Number.isSafeInteger(boundTurn) || !boundTurn || boundTurn < 1
      || !Number.isSafeInteger(boundStep) || !boundStep || boundStep < 1) return undefined
  const expectedIndex = STAGES.indexOf(stage)
  if (expectedIndex < 0) return undefined

  let openTurn: number | undefined
  let openStep: number | undefined
  let turnStartAt = -1
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    const data: unknown = event?.data
    if (!isRecord(data)) continue
    if (event?.type === 'turn/start' && typeof data.turn === 'number') {
      openTurn = data.turn
      openStep = undefined
      turnStartAt = index
    } else if (event?.type === 'turn/end' && data.turn === openTurn) {
      openTurn = undefined
      openStep = undefined
      turnStartAt = -1
    } else if (event?.type === 'step/start' && data.turn === openTurn && typeof data.step === 'number') {
      openStep = data.step
    } else if (event?.type === 'step/end' && data.turn === openTurn && data.step === openStep) {
      openStep = undefined
    }
  }
  if (openTurn === undefined || openStep === undefined || openTurn !== boundTurn
      || turnStartAt < 0) return undefined

  const currentCalls: { index: number; data: Record<string, unknown> }[] = []
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    const data: unknown = event?.data
    if (event?.type === 'tool/call' && isRecord(data) && data.callId === callId) {
      currentCalls.push({ index, data })
    }
  }
  if (currentCalls.length !== 1) return undefined
  const currentCall = currentCalls[0]!
  if (currentCall.index < turnStartAt || currentCall.data.turn !== openTurn
      || currentCall.data.step !== openStep || currentCall.data.name !== name
      || typeof currentCall.data.arguments !== 'string') return undefined

  const calls: CallRow[] = []
  const seenCallIds = new Set<string>()
  const stepStarts = new Map<number, number>()
  for (let index = turnStartAt; index < events.length; index += 1) {
    const event = events[index]
    const data: unknown = event?.data
    if (!isRecord(data)) continue
    if (event?.type === 'step/start' && data.turn === openTurn && typeof data.step === 'number') {
      stepStarts.set(data.step, index)
      continue
    }
    if (event?.type !== 'tool/call') continue
    if (data.turn !== openTurn || typeof data.step !== 'number'
        || typeof data.callId !== 'string' || data.callId === ''
        || typeof data.name !== 'string' || typeof data.arguments !== 'string') return undefined
    const callStage = stageOfTool(data.name)
    if (callStage === undefined) return undefined
    if (seenCallIds.has(data.callId)) return undefined
    seenCallIds.add(data.callId)
    let unique = 0
    for (const candidate of events) {
      if (candidate?.type === 'tool/call' && isRecord(candidate.data)
          && candidate.data.callId === data.callId) unique += 1
    }
    if (unique !== 1) return undefined
    const parsed = p7StageArguments(callStage, mode, parseArguments(data.arguments))
    if (parsed === undefined) return undefined
    calls.push({
      index,
      callId: data.callId,
      turn: data.turn,
      step: data.step,
      name: String(data.name),
      arguments: data.arguments,
      parsed,
      stage: callStage,
      assistantAt: -1,
    })
  }

  if (calls.length !== expectedIndex + 1) return undefined
  const blocks = assistantToolBlocks(events, openTurn)
  if (blocks === undefined || blocks.length !== calls.length) return undefined
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index]!
    if (call.stage !== STAGES[index] || call.name !== P7_STAGE_TOOL_NAMES[STAGES[index]!]) return undefined
    if (index === 0 ? call.step !== boundStep : call.step <= calls[index - 1]!.step) return undefined
    const stepStart = stepStarts.get(call.step)
    if (stepStart === undefined || stepStart >= call.index) return undefined
    const matchingBlocks = blocks.filter(block => block.id === call.callId)
    if (matchingBlocks.length !== 1) return undefined
    const block = matchingBlocks[0]!
    if (block.name !== call.name || block.arguments !== call.arguments || block.step !== call.step
        || block.at >= call.index || stepStart >= block.at) return undefined
    call.assistantAt = block.at
  }
  for (const block of blocks) {
    if (!calls.some(call => call.callId === block.id && call.name === block.name
        && call.arguments === block.arguments && call.step === block.step && call.assistantAt === block.at)) {
      return undefined
    }
  }

  // A result belonging to any foreign tool in this turn is also mixed use.
  for (let index = turnStartAt; index < events.length; index += 1) {
    const event = events[index]
    const data: unknown = event?.data
    if (event?.type !== 'tool/result') continue
    if (!isRecord(data) || !isRecord(data.message)) return undefined
    const toolCallId = data.message.toolCallId
    if (typeof toolCallId !== 'string' || !calls.some(call => call.callId === toolCallId)) return undefined
  }

  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index]!
    const results = resultRows(events, call.callId)
    if (index === expectedIndex) {
      if (results.length !== 0) return undefined
      continue
    }
    if (results.length !== 1) return undefined
    const result = results[0]!
    const next = calls[index + 1]!
    const nextStepStart = stepStarts.get(next.step)
    if (nextStepStart === undefined || result.index <= call.index
        || result.index <= call.assistantAt || result.index >= next.assistantAt
        || result.index >= nextStepStart || result.index >= next.index
        || !successfulStageResult(result.message, call.stage, nonce)) return undefined
  }

  let promptAt = -1
  let otherUserPrompt = false
  for (let index = turnStartAt; index < events.length; index += 1) {
    const event = events[index]
    const data: unknown = event?.data
    if (event?.type !== 'user/message' || !isRecord(data)) continue
    const message = isRecord(data.message) && Array.isArray(data.message.content) ? data.message : data
    const source = isRecord(message.source) ? message.source : undefined
    if (source?.kind !== 'user') continue
    const matches = source.rpcId === nonce && p7MessageText(message) === promptText
    if (matches && promptAt === -1) promptAt = index
    else otherUserPrompt = true
  }
  if (promptAt === -1 || otherUserPrompt) return undefined
  const firstBlockAt = calls[0]!.assistantAt
  const firstStepStart = stepStarts.get(calls[0]!.step)
  if (firstStepStart === undefined || !(firstStepStart < promptAt && promptAt < firstBlockAt)) return undefined

  const proven = calls.find(call => call.callId === callId)
  if (proven === undefined || proven.stage !== stage || proven.step !== openStep) return undefined
  const actual = p7StageArguments(stage, mode, args)
  const context = p7StageArguments(stage, mode, execArguments)
  if (actual === undefined || context === undefined
      || !sameParsedStageArguments(proven.parsed, actual)
      || !sameParsedStageArguments(proven.parsed, context)) return undefined
  return { callId, turn: openTurn, step: openStep, stage }
}

function toolParameters(stage: P7Stage, mode: P7ToolMode): Record<string, unknown> {
  if (stage === 'start' || stage === 'observe') {
    return { type: 'object', properties: {}, required: [], additionalProperties: false }
  }
  if (stage === 'prepare') {
    const properties: Record<string, unknown> = {
      visualConclusion: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_VISUAL_CONCLUSION_CHARS,
        description: 'Explicit visual conclusion from the first screenshot and sanitized summary: window, '
          + 'project, composer/draft state and target. Do not answer only with a generic approval.',
      },
    }
    if (mode === 'review') {
      properties.evaluation = {
        type: 'string',
        minLength: 1,
        maxLength: MAX_EVALUATION_CHARS,
        description: 'Review mode only: an independent bounded supplementary assessment. The host writes it only '
          + 'to the review 05 supplement; it is not written to the verification report.',
      }
    }
    return {
      type: 'object',
      properties,
      required: mode === 'review' ? ['visualConclusion', 'evaluation'] : ['visualConclusion'],
      additionalProperties: false,
    }
  }
  return {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        minLength: 1,
        maxLength: 120,
        description: 'The exact project label confirmed from the second screenshot and summary.',
      },
      receiptText: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_RECEIPT_CHARS,
        description: 'The exact receipt text confirmed character-for-character from the second screenshot.',
      },
      target: {
        type: 'string',
        enum: ['send-control'],
        description: 'The confirmed role of the target inside the same composer: its own send control.',
      },
    },
    required: ['project', 'receiptText', 'target'],
    additionalProperties: false,
  }
}

function toolDescription(stage: P7Stage, mode: P7ToolMode): string {
  if (stage === 'start') {
    return 'P7 stage 1 only. Call exactly once with {} on the model step requested by the host. Runs before any '
      + 'other P7 tool. It only opens or activates the bound isolated project\'s blank new-session draft through the '
      + 'existing trusted Windows codex://threads/new?path=... protocol. It never submits, never writes a message '
      + 'body, and never alters an existing draft. Opening, waiting, the stability window and read-only precheck '
      + 'retries are implemented inside the trusted desktop driver; the model must not retry, repeat the deep link '
      + 'or call this tool again. Success returns only { ok: true, stage: "start", startedAt, next } with no image. '
      + 'Do not call observe_codex_desktop until this call succeeded and the next step prompt arrives.'
  }
  if (stage === 'observe') {
    return 'P7 stage 2 only. Call exactly once with {} on the model step requested by the host, only after '
      + 'start_codex_desktop succeeded. It reads only '
      + 'the bound Codex window and returns one native image content block from the real screenshot plus a bounded '
      + 'sanitized accessibility summary. It performs no prefill, deep link, invoke or file write. Do not retry.'
      + ' A blank composer may show a voice-waveform icon and a filled composer may show an up arrow; '
      + 'that shape is only an auxiliary cue, never a release basis by itself.'
  }
  if (stage === 'prepare') {
    return 'P7 stage 3. Call at most once only after looking at the stage-2 screenshot and deciding the bound '
      + 'project/composer is safe. Requires an explicit visualConclusion. '
      + (mode === 'review'
        ? 'Review mode also requires an independent evaluation text; the host writes it only to the 05 supplement.'
        : 'Direct mode forbids evaluation and every extra field.')
      + ' No path, code, command or arbitrary action fields exist. It rechecks the same window, prefills the fixed '
      + 'receipt only after a blank-composer check, and returns the second native screenshot plus a sanitized '
      + 'summary. Waiting, the stability window, read-only precheck retries and the single fixed deep link stay '
      + 'inside the trusted desktop driver; the model must not retry or repeat the deep link. '
      + 'A blank composer may show a voice-waveform icon and a filled composer may show an up arrow; '
      + 'icon shape is an auxiliary cue only and never sufficient by itself. Do not retry.'
  }
  return 'P7 stage 4. Call at most once only after visually checking the stage-3 screenshot. Required arguments '
    + 'confirm the exact project label, exact receipt text and target role send-control. A blank composer may show '
    + 'a voice-waveform icon and a filled composer may show an up arrow; an icon or arrow alone is never enough. '
    + 'The host re-reads the window and hard-checks the target and text programmatically before '
    + 'one invoke. It returns the sanitized final verification result and never accepts retries or a repeated deep link.'
}

/** Render a native observe/prepare screenshot separately from sanitized JSON text. */
export function p7ToolResultContent(value: unknown): ToolResultContent[] {
  if (!isRecord(value)) return [{ type: 'text', text: JSON.stringify(value) ?? 'null' }]
  const image = readCuaImageBlock(value.image)
  const textValue = Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'image'))
  let text: string
  try {
    text = JSON.stringify(textValue) ?? 'null'
  } catch {
    text = '{"ok":false}'
  }
  return image === undefined
    ? [{ type: 'text', text }]
    : [image, { type: 'text', text }]
}

/** Build the one-shot ToolDefinition registered only on the current Agent's scoped ctx. */
export function p7ToolDefinition(
  stage: P7Stage,
  mode: P7ToolMode,
  execute: (args: unknown, exec: ToolRunContext) => Promise<unknown>,
): ToolDefinition {
  return {
    name: P7_STAGE_TOOL_NAMES[stage],
    description: toolDescription(stage, mode),
    parameters: toolParameters(stage, mode),
    output: {
      schema: { type: 'object' },
      render(_args, value) {
        return p7ToolResultContent(value)
      },
    },
    async execute(args, exec) {
      return await execute(args, exec)
    },
  }
}
