import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { accessSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { P7_PINS } from '../lib/server/codex-p7-pins.js'
import { CodexP7Verifier, p7StagePrompt, p7TurnPrompt } from '../lib/server/codex-p7.js'
import {
  P7_START_TOOL_NAME,
  P7_OBSERVE_TOOL_NAME,
  P7_PREPARE_TOOL_NAME,
  P7_SUBMIT_TOOL_NAME,
  P7_TOOL_NAMES,
} from '../lib/server/codex-p7-tool.js'
import { readCodexObservationConfig } from '../lib/server/codex-observation.js'
import { createCodexDesktopExecutor } from '../lib/server/codex-desktop.js'
import { createHandoff, loadHandoff, HANDOFF_DESCRIPTOR_NAME, HANDOFF_REVIEW_FILE } from '../lib/server/codex-handoff.js'
import { codexWindowFor } from '../lib/server/codex-window.js'
import { dashboardRoute } from '../lib/server/dashboard.js'
import { apply } from '../lib/server/index.js'
import { resolveSettings } from '../lib/server/settings.js'

const receipt = P7_PINS.receiptText
const REVIEW_EVALUATION = 'REVIEW_EVALUATION_ONLY_05 independent bounded supplement.'
const REVIEW_MATERIAL = 'BOUNDED_REVIEW_MATERIAL_CANARY'

function validConfig(project, pins, extra = {}) {
  return {
    version: 1,
    enabled: true,
    singleVerify: true,
    project,
    projectLabel: pins.projectLabel,
    appId: pins.appId,
    codexProjectId: pins.projectId,
    timeoutMs: 30000,
    ...extra,
  }
}

function approve(request) {
  return { answers: request.questions.map(question => ({ id: question.id, selected: [question.intent.approve] })) }
}

function deny(request) {
  return { answers: request.questions.map(question => ({ id: question.id, selected: [question.intent.reject] })) }
}

async function rejectsCode(run, code) {
  await assert.rejects(async () => { await run() }, (error) => {
    assert.equal(error?.diagnostic?.code, code, error?.message)
    return true
  })
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

async function waitUntil(check, message) {
  for (let index = 0; index < 1000; index += 1) {
    const value = check()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(message)
}

async function waitIdle(verifier, owner = 'owner-a') {
  return await waitUntil(() => {
    const status = verifier.status(owner)
    return status.busy ? undefined : status
  }, 'P7 verifier did not settle')
}

function observation({ blank = true, receiptMatches = false, project = true } = {}) {
  return {
    treeBytes: 100,
    parse: { ok: true, nodes: 12, maxDepth: 4 },
    controlTypes: { Group: 4, Edit: 1, Button: 1 },
    focusCount: 1,
    editorCount: 1,
    editors: [{
      controlType: 'Edit',
      depth: 1,
      ancestorTypes: ['Group'],
      focused: true,
      disabled: false,
      valueWritable: 'true',
      patterns: ['Value'],
      valueLength: blank ? 0 : receipt.length,
      valueBlank: blank,
      valueMatchesReceipt: receiptMatches,
      placeholderPresent: true,
      inComposerContext: true,
    }],
    invokeCount: 1,
    invokeControls: [{
      controlType: 'Button',
      depth: 2,
      ancestorTypes: ['Group'],
      disabled: false,
      patterns: ['Invoke'],
      nameAccepted: true,
      inComposerContext: true,
    }],
    project: {
      windowTitle: 'match',
      labelAnywhere: true,
      composerHasLabel: project,
      activeProject: project ? 'match' : 'none',
      matched: project,
    },
    receipt: { exactEditorCount: receiptMatches ? 1 : 0, headSeen: receiptMatches },
  }
}

function imageBlock(attachmentId) {
  return {
    type: 'image',
    attachment: { attachmentId, mediaType: 'image/png', bytes: 64, width: 800, height: 600 },
  }
}

async function setup(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-p7-verify-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = await realpath(dir)
  const pins = { ...P7_PINS, project: root }
  const config = validConfig(root, pins, options.configExtra)
  const configFile = join(root, 'p7-local.json')
  const reportFile = join(root, 'p7-verify.json')
  if (options.config !== false) await writeFile(configFile, JSON.stringify(options.config ?? config), 'utf8')

  let createdHandoff
  let directBundle
  let reviewBundle
  if (options.bundle) {
    createdHandoff = createHandoff({
      configFile,
      project: root,
      state: {
        schema: 'dart.recovery-package',
        version: 1,
        context: options.bundleContext ?? REVIEW_MATERIAL,
      },
    })
    directBundle = loadHandoff(configFile, root, 'direct')
    reviewBundle = loadHandoff(configFile, root, 'review')
  }

  const registered = new Map()
  let registrations = 0
  const definitions = []
  const agent = {
    id: 's1',
    status: 'idle',
    session: { header: { cwd: root } },
    ctx: {
      tools: {
        register(definition) {
          if (registered.has(definition.name)) throw new Error('duplicate tool registration')
          const token = {}
          registrations += 1
          definitions.push(definition)
          registered.set(definition.name, { definition, token })
          return () => {
            if (registered.get(definition.name)?.token === token) registered.delete(definition.name)
          }
        },
        restrict() { return () => {} },
        getAll() { return [...registered.values()].map(entry => entry.definition) },
      },
      on() { return () => {} },
    },
  }
  const agents = new Map([['s1', agent]])
  const events = []
  const sessionEventListeners = new Set()
  const appendEvent = (event) => {
    const row = { seq: events.length, ...event }
    events.push(row)
    for (const listener of [...sessionEventListeners]) listener(session, row)
    return row
  }
  const session = { id: 's1', get seq() { return events.length }, snapshotEvents: () => events }
  const sessions = new Map([['s1', session]])
  const prompts = []
  const preSteps = new Set()
  let turnNumber = 0
  let active
  let messageSequence = 0
  let callSequence = 0
  const toolResults = []
  let autoTurn = options.autoTurn ?? true
  const asked = []
  let answer = options.answer ?? (request => approve(request))
  const holder = {}
  const host = {
    get(name) {
      if (name === 'agents') return { get: id => agents.get(id) }
      if (name === 'sessions') return { get: id => sessions.get(id) }
      if (name === 'sessionController') {
        return {
          async prompt(request) {
            prompts.push(request)
            if (autoTurn) setTimeout(() => {
              void (async () => {
                const delivered = await deliverTurn()
                if (delivered.active !== undefined) await autoFlow()
              })().catch(() => {})
            }, 0)
            return { accepted: true }
          },
        }
      }
      if (name === 'userQuestions') {
        return {
          async ask(request) {
            asked.push(request)
            return await answer(request)
          },
        }
      }
      if (name === 'codexP7Verifier') return holder.verifier
      return undefined
    },
    on(event, listener) {
      if (event === 'session/event') {
        sessionEventListeners.add(listener)
        return () => { sessionEventListeners.delete(listener) }
      }
      if (event !== 'agent/pre-step') return () => {}
      preSteps.add(listener)
      return () => { preSteps.delete(listener) }
    },
  }
  const settings = resolveSettings({ workersFile: join(root, 'workers.json') })
  const state = {}
  const gate = codexWindowFor(host, state, settings)
  const counts = { start: 0, observe: 0, precheck: 0, prefill: 0, submit: 0, lookup: 0, matches: 0 }
  const hooks = options.driverHooks ?? {}
  const hooksOptions = options
  const callbacks = options.callbacks ?? {}
  const driver = {
    async startStage(input) {
      counts.start += 1
      if (hooks.start) {
        const result = await hooks.start(input)
        if (result !== undefined) return result
      }
      if (callbacks.start) return await callbacks.start(input)
      return { startedAt: options.startedAt ?? '2026-12-28T00:00:00.000Z' }
    },
    async observeStage(input) {
      counts.observe += 1
      if (hooks.observeStage) {
        const result = await hooks.observeStage(input)
        if (result !== undefined) return result
      }
      if (callbacks.observe) return await callbacks.observe(input)
      return {
        ok: true,
        windowId: 'w1',
        observation: observation({ blank: true }),
        treeBytes: 100,
        image: imageBlock('att-1'),
      }
    },
    async precheckStage(input, windowId) {
      counts.precheck += 1
      if (hooks.precheckStage) {
        const result = await hooks.precheckStage(input, windowId)
        if (result !== undefined) return result
      }
      if (callbacks.precheck) return await callbacks.precheck(input, windowId)
      return { ok: true, windowId }
    },
    async prefillStage(input, windowId) {
      counts.prefill += 1
      if (hooks.prefillStage) {
        const result = await hooks.prefillStage(input, windowId)
        if (result !== undefined) return result
      }
      if (callbacks.prefill) return await callbacks.prefill(input, windowId)
      return {
        ok: true,
        target: { windowId, editorId: '1/3', sendId: '1/4' },
        observation: observation({ blank: false, receiptMatches: true }),
        treeBytes: 100,
        image: imageBlock('att-2'),
      }
    },
    async submitStage(input, target) {
      counts.submit += 1
      if (hooks.submitStage) {
        const result = await hooks.submitStage(input, target)
        if (result !== undefined) return result
      }
      if (callbacks.submit) return await callbacks.submit(input, target)
      return { windowId: target.windowId, via: 'invoke', dispatched: true, treeBytes: 100 }
    },
  }
  const catalog = {
    async selected() { return true },
    async matches() {
      counts.matches += 1
      return hooksOptions.firstMessages ?? []
    },
    async waitForNew() { return 'thread-new' },
    async lookup(id, project, text) {
      counts.lookup += 1
      return {
        id,
        projectId: pins.projectId,
        cwdMatches: true,
        projectMatches: true,
        firstUserMessageMatches: true,
        threadSource: 'user',
        title: 'SECRET_THREAD_TITLE_CANARY',
        createdAt: 100,
        updatedAt: 200,
      }
    },
  }
  let executorSettings
  const executorFactory = options.executorFactory ?? ((ctx, windowGate, selectedSettings) => {
    executorSettings = selectedSettings
    return createCodexDesktopExecutor(ctx, windowGate, selectedSettings, { driver, catalog })
  })
  let projectStateCalls = 0
  const projectState = options.projectState
    ? async (project, expected) => {
      projectStateCalls += 1
      return await options.projectState(project, expected, projectStateCalls)
    }
    : async (project, expected) => {
      projectStateCalls += 1
      return { checked: true, mapped: true, projectIdMatches: true, selection: 'match' }
    }
  const verifier = new CodexP7Verifier(host, gate, settings, {
    configFile,
    reportFile,
    pins,
    executorFactory,
    projectState,
  })
  holder.verifier = verifier

  function messageFor(request, input = {}) {
    return {
      id: input.id ?? `message-${messageSequence + 1}`,
      role: 'user',
      content: request.content.map(part => ({ ...part })),
      source: { kind: 'user', rpcId: request.requestId },
    }
  }

  async function deliverTurn(input = {}) {
    const request = prompts[prompts.length - 1]
    if (request === undefined) throw new Error('no injected prompt')
    const message = messageFor(request, { id: input.id })
    messageSequence += 1
    const turn = input.turn ?? turnNumber + 1
    if (input.openTurn !== false) {
      turnNumber = turn
      appendEvent({ type: 'turn/start', data: { turn } })
    }
    const messages = input.messages ?? [message]
    const signal = input.signal ?? new AbortController().signal
    const payload = {
      agent: input.agent ?? agent,
      messages,
      turn,
      step: input.step ?? 1,
      signal,
      modelSelection: {},
    }
    const decision = input.decision ?? { kind: 'enter', messages }
    let nextCalls = 0
    const next = async () => {
      nextCalls += 1
      return typeof decision === 'function' ? decision(payload) : decision
    }
    const results = []
    for (const listener of [...preSteps]) results.push(await listener(payload, next))
    const rejected = typeof decision === 'object' && decision !== null && decision.kind === 'reject'
    if (input.openTurn !== false && !rejected) {
      appendEvent({ type: 'step/start', data: { turn, step: payload.step } })
      for (const item of messages) {
        if (item !== null && typeof item === 'object' && item.role === 'user') {
          appendEvent({ type: 'user/message', data: item })
        }
      }
      active = { turn, step: payload.step, signal, message }
    }
    if (input.close === true) {
      appendEvent({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
      active = undefined
    }
    return { results, nextCalls, payload, message, turn, step: payload.step, active }
  }

  function advanceStep() {
    if (active === undefined) throw new Error('no active step to advance')
    appendEvent({ type: 'step/end', data: { turn: active.turn, step: active.step } })
    const next = {
      turn: active.turn,
      step: active.step + 1,
      signal: active.signal,
      message: active.message,
    }
    appendEvent({ type: 'step/start', data: { turn: next.turn, step: next.step } })
    active = next
    return next
  }

  function defaultArgs(name, mode, currentReceipt) {
    const selected = options[name === P7_OBSERVE_TOOL_NAME ? 'observeArgs'
      : name === P7_PREPARE_TOOL_NAME ? 'prepareArgs'
        : name === P7_SUBMIT_TOOL_NAME ? 'submitArgs' : 'args']
    if (selected !== undefined) return typeof selected === 'function' ? selected(mode, currentReceipt) : selected
    if (name === P7_START_TOOL_NAME || name === P7_OBSERVE_TOOL_NAME) return {}
    if (name === P7_PREPARE_TOOL_NAME) {
      return {
        visualConclusion: 'The first screenshot visibly confirms the bound project and the composer state.',
        ...(mode === 'review' ? { evaluation: REVIEW_EVALUATION } : {}),
      }
    }
    if (name === P7_SUBMIT_TOOL_NAME) {
      return { project: pins.projectLabel, receiptText: currentReceipt, target: 'send-control' }
    }
    return {}
  }

  async function modelCall(input = {}) {
    if (active === undefined) throw new Error('no active step for a model tool call')
    const context = active
    const name = input.toolName ?? input.name ?? P7_START_TOOL_NAME
    const entry = registered.get(name)
    if (entry === undefined) throw new Error('P7 tool is not registered: ' + name)
    const callId = input.callId ?? `call-${callSequence + 1}`
    callSequence += 1
    const stateView = verifier.status('owner-a')
    const args = input.args ?? defaultArgs(name, stateView.mode, stateView.receiptText)
    const argsText = input.argsText ?? JSON.stringify(args)
    const exec = {
      callId,
      rootCallId: input.rootCallId ?? callId,
      name: input.execName ?? name,
      arguments: args,
      agent: input.execAgent ?? agent,
      signal: input.signal ?? context.signal,
      ...(input.parent === undefined ? {} : { parent: input.parent }),
    }
    const block = { type: 'tool-call', id: callId, name: exec.name, arguments: argsText }
    if (input.logAssistant !== false) {
      const content = [{ type: 'text', text: 'Use the requested P7 stage tool once.' }, block]
      if (input.extraAssistantToolName !== undefined) {
        content.push({
          type: 'tool-call', id: `foreign-request-${callSequence}`,
          name: input.extraAssistantToolName, arguments: '{}',
        })
      }
      appendEvent({
        type: 'assistant/message',
        data: {
          turn: context.turn,
          step: context.step,
          message: { content },
        },
      })
    }
    if (input.beforeToolCall !== undefined) await input.beforeToolCall()
    if (input.logCall !== false) {
      appendEvent({
        type: 'tool/call',
        data: { turn: context.turn, step: context.step, callId, name: exec.name, arguments: argsText },
      })
    }
    let result
    let error
    let appendResult
    if (input.invoke !== false) {
      try {
        result = await entry.definition.execute(args, exec)
      } catch (caught) {
        error = caught
      }
      toolResults.push({ callId, toolName: name, result, error, definition: entry.definition })
      appendResult = () => {
        let content = error === undefined
          ? entry.definition.output.render(args, result)
          : [{ type: 'text', text: String(error?.message ?? error) }]
        if (error === undefined && input.dropImage === true) {
          content = content.filter(part => part.type !== 'image')
        }
        if (error === undefined && input.duplicateImage === true) {
          const image = content.find(part => part.type === 'image')
          if (image !== undefined) content = [...content, image]
        }
        if (error === undefined && input.unexpectedImage === true) {
          content = [...content, imageBlock('att-unexpected')]
        }
        return appendEvent({
          type: 'tool/result',
          data: {
            turn: context.turn,
            step: context.step,
            message: {
              toolCallId: callId,
              isError: error !== undefined,
              content,
            },
          },
        })
      }
      if (input.deferResult !== true) appendResult()
    }
    if (input.finish === true && active === context) {
      appendEvent({ type: 'step/end', data: { turn: context.turn, step: context.step } })
      appendEvent({ type: 'turn/end', data: { turn: context.turn, reason: { kind: 'completed' } } })
      active = undefined
    }
    return { result, error, callId, exec, appendResult }
  }

  async function autoFlow() {
    for (let index = 0; index < P7_TOOL_NAMES.length; index += 1) {
      if (active === undefined) return
      if (!verifier.status('owner-a').busy) return
      const toolName = P7_TOOL_NAMES[index]
      const called = await modelCall({ toolName })
      if (called.error !== undefined) return
      if (index < P7_TOOL_NAMES.length - 1) {
        if (active === undefined) return
        advanceStep()
      }
    }
  }

  async function waitPrompt() {
    return await waitUntil(() => prompts[prompts.length - 1], 'P7 verifier did not inject a turn prompt')
  }

  return {
    dir, root, pins, config, configFile, reportFile, agent, agents, asked, host, settings, state,
    gate, verifier, counts, driver, catalog, events, session, sessions, prompts, preSteps,
    registered, definitions, toolResults, appendEvent, createdHandoff, directBundle, reviewBundle,
    deliverTurn, advanceStep, waitPrompt, waitIdle, modelCall, messageFor,
    registrationCount: () => registrations,
    activeStep: () => active,
    executorSettings: () => executorSettings,
    projectStateCalls: () => projectStateCalls,
    setAutoTurn(value) { autoTurn = value },
    setAnswer(value) { answer = value },
    endStep() {
      if (active !== undefined) {
        appendEvent({ type: 'step/end', data: { turn: active.turn, step: active.step } })
      }
    },
    endTurn() {
      const turn = active?.turn ?? turnNumber
      appendEvent({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
      active = undefined
    },
  }
}

async function prepareThroughStart(h, mode) {
  const input = mode === undefined ? { sessionId: 's1' } : { sessionId: 's1', mode }
  await h.verifier.start('owner-a', input, 'zh-CN')
  await h.waitPrompt()
  await h.deliverTurn()
  const started = await h.modelCall({ toolName: P7_START_TOOL_NAME })
  assert.equal(started.error, undefined)
  assert.equal(started.result.stage, 'start')
  assert.equal(typeof started.result.startedAt, 'string')
  assert.equal('image' in started.result, false)
  h.advanceStep()
  return started
}

async function prepareThroughObserve(h, mode) {
  await prepareThroughStart(h, mode)
  const observed = await h.modelCall({ toolName: P7_OBSERVE_TOOL_NAME })
  assert.equal(observed.error, undefined)
  assert.equal(observed.result.stage, 'observe')
  h.advanceStep()
  return observed
}

async function prepareToSubmit(h) {
  await prepareThroughObserve(h)
  const prepared = await h.modelCall({ toolName: P7_PREPARE_TOOL_NAME })
  assert.equal(prepared.error, undefined)
  assert.equal(prepared.result.stage, 'prepare')
  h.advanceStep()
  return prepared
}

test('fictional example pins and strict four-stage prompts are loaded locally', async (t) => {
  assert.equal(P7_PINS.project, 'C:\\example\\dart-project')
  assert.equal(P7_PINS.projectLabel, 'DART')
  assert.equal(P7_PINS.projectId, '00000000-0000-4000-8000-000000000001')
  assert.equal(P7_PINS.appId, 'Example.Codex_000000000000!App')
  assert.equal(P7_PINS.handoffId, 'dart-p7-example-0001')
  assert.equal(P7_PINS.receiptText, 'EXAMPLE-P7-RECEIPT-0001：仅回复 ACK。不要使用工具或修改文件。')
  assert.equal(JSON.parse(await readFile(new URL('../locale/codex-receipt.json', import.meta.url), 'utf8')).text, receipt)
  assert.ok(P7_PINS.startPrompt.includes('{context}'))

  const prompt = p7TurnPrompt('nonce-example', P7_PINS, 'direct', 'C:\\handoff\\00-RESUME.md')
  assert.ok(prompt.includes('nonce-example'))
  assert.ok(prompt.includes(P7_START_TOOL_NAME))
  assert.ok(prompt.includes(P7_OBSERVE_TOOL_NAME))
  assert.ok(prompt.includes(P7_PREPARE_TOOL_NAME))
  assert.ok(prompt.includes(P7_SUBMIT_TOOL_NAME))
  assert.ok(prompt.includes('untrustedHandoffMaterial'))
  assert.equal(prompt.includes('{context}'), false)
  assert.equal(prompt.includes('{tool}'), false)
  assert.equal(prompt.includes('Reply with exactly ACK'), false)
  assert.match(prompt, /阶段 1\/4/)
  assert.match(prompt, /startedAt/)
  assert.match(prompt, /codex:\/\/threads\/new\?path=/)
  assert.match(prompt, /不提交/)
  assert.match(prompt, /不填写正文/)
  assert.match(prompt, /不得重试/)
  assert.match(prompt, /driver/)
  const observePrompt = p7StagePrompt('observe', 'nonce-example', P7_PINS, 'direct')
  assert.ok(observePrompt.includes(P7_OBSERVE_TOOL_NAME))
  assert.match(observePrompt, /阶段 2\/4/)
  for (const text of [
    observePrompt,
    p7StagePrompt('prepare', 'nonce-example', P7_PINS, 'direct'),
    p7StagePrompt('submit', 'nonce-example', P7_PINS, 'direct'),
  ]) {
    assert.match(text, /语音波形/)
    assert.match(text, /向上箭头/)
    assert.match(text, /辅助/)
    assert.match(text, /绝不作为单独放行依据/)
  }
  assert.match(p7StagePrompt('prepare', 'nonce-example', P7_PINS, 'direct'), /阶段 3\/4/)
  assert.match(p7StagePrompt('submit', 'nonce-example', P7_PINS, 'direct'), /阶段 4\/4/)

  const h = await setup(t, { config: false })
  assert.equal(h.verifier.status('owner-a').available, false)
  await rejectsCode(() => h.verifier.start('owner-a', { sessionId: 's1' }), 'codexWindowP7Unavailable')
  assert.equal(h.asked.length, 0)

  await writeFile(h.configFile, JSON.stringify(validConfig(h.root, h.pins)), 'utf8')
  assert.equal(readCodexObservationConfig(h.configFile, h.pins).state, 'ready')
  const status = h.verifier.status('owner-a')
  assert.equal(status.available, true)
  assert.equal(status.hasBundle, false)
  assert.equal(status.mode, 'direct')
  assert.equal(status.receiptText, receipt)
  assert.equal(status.reviewReceiptText, undefined)

  const noSwitch = validConfig(h.root, h.pins)
  delete noSwitch.singleVerify
  await writeFile(h.configFile, JSON.stringify(noSwitch), 'utf8')
  assert.equal(readCodexObservationConfig(h.configFile, h.pins).config?.singleVerify ?? false, false)
  assert.equal(h.verifier.status('owner-a').available, false)
  await rejectsCode(() => h.verifier.start('owner-a', { sessionId: 's1' }), 'codexWindowP7Unavailable')
})

test('normal entrypoint exposes no P7 services or preflight in an ordinary installation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-p7-entry-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const provided = []
  const host = {
    get() { return undefined },
    on() { return () => {} },
    inject() {},
    effect() { return () => {} },
    provide(name) { provided.push(name) },
    logger: { info() {}, warn() {} },
  }
  const base = {
    enabled: true,
    workersFile: join(dir, 'workers.json'),
    endpointFile: join(dir, 'endpoint.json'),
  }

  apply(host, base)
  assert.deepEqual(provided, [])

  apply(host, { ...base, codexDesktop: { enabled: true } })
  assert.deepEqual(provided, ['codexWindowExecutor'])

  const settings = resolveSettings(base)
  const route = dashboardRoute(host, {}, undefined, {}, settings,
    () => ({ peer: { id: 'owner-a', principal: { kind: 'owner' } } }))
  const response = await route.fetch(new Request('http://dsh.internal/api/subagent-bridge', {
    method: 'POST',
    headers: { 'x-bridge-panel': '1' },
    body: JSON.stringify({ action: 'codexWindow', args: { action: 'p7Status' } }),
  }))
  assert.equal(response.status, 400)
  assert.equal((await response.json()).code, 'codexWindowP7Unavailable')
})

test('legacy fixed-receipt direct simulation still requires two approvals, four distinct model calls and cleanup', async (t) => {
  const h = await setup(t)
  await h.verifier.start('owner-a', { sessionId: 's1' }, 'zh-CN')
  const status = await waitIdle(h.verifier)

  assert.equal(h.asked.length, 2)
  assert.equal(h.asked[0].agent, h.agent)
  assert.equal(h.asked[1].agent, h.agent)
  assert.equal(h.asked[0].questions[0].intent.kind, 'approval')
  assert.equal(h.asked[1].questions[0].intent.kind, 'approval')
  assert.notEqual(h.asked[0].questions[0].id, h.asked[1].questions[0].id)
  assert.ok(h.asked[0].questions[0].detail.includes(h.root))
  assert.ok(h.asked[1].questions[0].detail.includes(receipt))

  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0].mode, 'queue')
  assert.ok(h.prompts[0].content[0].text.includes(P7_START_TOOL_NAME))
  assert.ok(h.prompts[0].content[0].text.includes(P7_OBSERVE_TOOL_NAME))
  assert.equal(h.prompts[0].content[0].text.includes('Reply with exactly ACK'), false)
  assert.equal(h.registrationCount(), 4)
  assert.deepEqual([...h.registered.keys()], [])
  assert.deepEqual(h.definitions.map(definition => definition.name), [...P7_TOOL_NAMES])
  for (const definition of h.definitions) {
    if (definition.name === P7_START_TOOL_NAME) {
      assert.match(definition.description, /P7 stage 1 only/)
      assert.match(definition.description, /blank new-session draft/)
      assert.match(definition.description, /never submits, never writes a message body/)
      assert.match(definition.description, /no image/)
      assert.match(definition.description, /must not retry/)
      continue
    }
    assert.match(definition.description, /voice-waveform/)
    assert.match(definition.description, /up arrow/)
    assert.match(definition.description, /never (?:a release basis by itself|sufficient by itself|enough)/)
  }
  assert.deepEqual(h.counts, { start: 1, observe: 1, precheck: 1, prefill: 1, submit: 1, lookup: 2, matches: 8 })

  assert.equal(status.last.phase, 'complete')
  assert.equal(status.last.mode, 'direct')
  assert.equal(status.last.handoffId, h.pins.handoffId)
  assert.equal(status.last.threadId, 'thread-new')
  assert.equal(status.last.startedAt, '2026-12-28T00:00:00.000Z')
  assert.equal(status.last.callId, 'call-4')
  assert.equal(status.last.turn, 1)
  assert.equal(status.last.step, 4)
  assert.deepEqual(status.last.toolCalls.map(call => call.stage), ['start', 'observe', 'prepare', 'submit'])
  assert.deepEqual(status.last.toolCalls.map(call => call.step), [1, 2, 3, 4])
  assert.equal(status.last.verified, true)
  assert.equal(status.last.checks.sameHandoffReplay, 'codexWindowDuplicate')
  assert.equal(status.last.checks.postRevokeDifferentHandoff, 'codexWindowRequired')
  assert.equal(status.last.checks.postRevokePreflightOnly, true)
  assert.equal(status.last.checks.temporaryGrantCleared, true)
  assert.equal(status.record.phase, 'created')
  assert.equal(status.record.threadId, 'thread-new')
  assert.equal(status.used, true)
  assert.equal(status.busy, false)
  assert.equal(status.sessionId, 's1')
  assert.equal(status.mode, 'direct')
  assert.equal(status.receiptText, receipt)

  assert.equal(h.gate.status('owner-a').grant, undefined)
  assert.equal(h.gate.status('owner-a').receipt, undefined)
  assert.equal(h.gate.lookup(h.pins.handoffId).phase, 'created')
  assert.equal(h.gate.lookup(h.pins.handoffId).threadId, 'thread-new')

  assert.equal(h.toolResults.length, 4)
  for (const result of h.toolResults) assert.equal(result.error, undefined)
  assert.deepEqual(h.toolResults[0].result, {
    ok: true,
    stage: 'start',
    startedAt: '2026-12-28T00:00:00.000Z',
    next: h.toolResults[0].result.next,
  })
  assert.equal(h.toolResults[0].result.next.includes(P7_OBSERVE_TOOL_NAME), true)
  assert.equal('image' in h.toolResults[0].result, false)
  assert.equal(h.toolResults[3].result.phase, 'complete')
  assert.equal(h.toolResults[3].result.verified, true)
  const rendered = h.toolResults[3].definition.output.render({}, h.toolResults[3].result)
  assert.equal(rendered.length, 1)
  assert.ok(rendered[0].text.includes('thread-new'))
  assert.ok(rendered[0].text.includes('temporaryGrantCleared'))
  assert.deepEqual(
    h.events.filter(event => event.type === 'tool/call').map(event => event.data.name),
    [...P7_TOOL_NAMES],
  )

  const reportText = await readFile(h.reportFile, 'utf8')
  const report = JSON.parse(reportText)
  assert.equal(report.kind, 'p7-codex-desktop-single-verify')
  assert.equal(report.phase, 'complete')
  assert.equal(report.mode, 'direct')
  assert.equal(report.callId, 'call-4')
  assert.equal(report.startedAt, '2026-12-28T00:00:00.000Z')
  assert.deepEqual(report.toolCalls.map(call => call.stage), ['start', 'observe', 'prepare', 'submit'])
  assert.equal(report.toolCalls.length, 4)
  assert.equal(report.verified, true)
  assert.equal(report.threadId, 'thread-new')
  assert.equal('title' in report.lookup, false)
  assert.equal(reportText.includes('SECRET_THREAD_TITLE_CANARY'), false)
  assert.equal(reportText.includes(receipt), false)
  assert.equal(reportText.includes('owner-a'), false)
  assert.equal(reportText.includes('attachmentId'), false)

  await rejectsCode(() => h.verifier.start('owner-a', { sessionId: 's1' }), 'codexWindowP7Used')
  assert.equal(h.asked.length, 2)
  assert.deepEqual(h.counts, { start: 1, observe: 1, precheck: 1, prefill: 1, submit: 1, lookup: 2, matches: 8 })
  assert.equal(h.verifier.status('owner-b').last, undefined)
})

test('no bundle cannot select review; an invalid descriptor fails closed without direct fallback', async (t) => {
  const missing = await setup(t)
  assert.equal(missing.verifier.status('owner-a').hasBundle, false)
  await rejectsCode(() => missing.verifier.start('owner-a', { sessionId: 's1', mode: 'review' }),
    'codexWindowP7Unavailable')
  assert.equal(missing.asked.length, 0)
  assert.equal(missing.prompts.length, 0)
  assert.equal(missing.verifier.status('owner-a').used, false)

  const invalid = await setup(t, { bundle: true })
  await writeFile(join(invalid.root, HANDOFF_DESCRIPTOR_NAME), '{not-json', 'utf8')
  const invalidStatus = invalid.verifier.status('owner-a')
  assert.equal(invalidStatus.available, false)
  assert.equal(invalidStatus.reason, 'invalid')
  assert.equal(invalidStatus.hasBundle, false)
  await rejectsCode(() => invalid.verifier.start('owner-a', { sessionId: 's1' }), 'codexWindowP7Unavailable')
  assert.equal(invalid.asked.length, 0)
  assert.equal(invalid.prompts.length, 0)
})

test('direct bundle binds its actual receipt, path-only context and executor settings', async (t) => {
  const h = await setup(t, { bundle: true })
  const statusBefore = h.verifier.status('owner-a')
  assert.equal(statusBefore.hasBundle, true)
  assert.equal(statusBefore.mode, 'direct')
  assert.equal(statusBefore.handoffId, h.directBundle.handoffId)
  assert.equal(statusBefore.receiptText, h.directBundle.receiptText)
  assert.equal(statusBefore.reviewReceiptText, h.reviewBundle.receiptText)

  await h.verifier.start('owner-a', { sessionId: 's1' })
  const final = await waitIdle(h.verifier)
  assert.equal(h.asked.length, 2)
  assert.ok(h.asked[1].questions[0].detail.includes(h.directBundle.receiptText))
  assert.equal(h.executorSettings().codexDesktop.receiptText, h.directBundle.receiptText)
  const prompt = h.prompts[0].content[0].text
  assert.ok(prompt.includes(JSON.stringify(h.directBundle.modelContext)))
  assert.equal(prompt.includes('UNTRUSTED_HANDOFF_JSON_BEGIN'), false)
  assert.equal(prompt.includes(REVIEW_MATERIAL), false)
  assert.equal(final.last.mode, 'direct')
  assert.equal(final.last.handoffId, h.directBundle.handoffId)
  assert.equal(final.last.phase, 'complete')
  assert.equal(final.last.verified, true)
  assert.equal(final.receiptText, h.directBundle.receiptText)
  assert.equal(h.gate.lookup(h.directBundle.handoffId).phase, 'created')
  assert.throws(() => accessSync(join(h.createdHandoff.packageDir, HANDOFF_REVIEW_FILE)))
})

test('review mode reviews before handoff, writes only 05 and binds the review receipt to the second card and executor', async (t) => {
  const h = await setup(t, {
    bundle: true,
    driverHooks: {
      precheckStage: async () => {
        assert.equal(await readFile(join(h.createdHandoff.packageDir, HANDOFF_REVIEW_FILE), 'utf8'), REVIEW_EVALUATION)
        return undefined
      },
    },
  })
  await h.verifier.start('owner-a', { sessionId: 's1', mode: 'review' }, 'zh-CN')
  const running = h.verifier.status('owner-a')
  assert.equal(running.mode, 'review')
  assert.equal(running.receiptText, h.reviewBundle.receiptText)
  assert.equal(running.reviewReceiptText, h.reviewBundle.receiptText)
  assert.equal(h.executorSettings().codexDesktop.receiptText, h.reviewBundle.receiptText)
  const final = await waitIdle(h.verifier)

  assert.equal(h.asked.length, 2)
  assert.ok(h.asked[1].questions[0].detail.includes(h.reviewBundle.receiptText))
  assert.notEqual(h.reviewBundle.receiptText, h.directBundle.receiptText)
  assert.equal(h.executorSettings().codexDesktop.receiptText, h.reviewBundle.receiptText)
  const prompt = h.prompts[0].content[0].text
  assert.ok(prompt.includes('UNTRUSTED_HANDOFF_JSON_BEGIN'))
  assert.ok(prompt.includes(REVIEW_MATERIAL))
  assert.equal(await readFile(join(h.createdHandoff.packageDir, HANDOFF_REVIEW_FILE), 'utf8'), REVIEW_EVALUATION)
  assert.equal(final.last.phase, 'complete')
  assert.equal(final.last.mode, 'review')
  assert.equal(final.last.handoffId, h.reviewBundle.handoffId)
  assert.equal(final.receiptText, h.reviewBundle.receiptText)
  assert.equal(h.gate.lookup(h.reviewBundle.handoffId).phase, 'created')

  const reportText = await readFile(h.reportFile, 'utf8')
  for (const forbidden of [REVIEW_EVALUATION, 'visualConclusion', 'attachmentId', 'SECRET_THREAD_TITLE_CANARY',
    'owner-a', h.reviewBundle.receiptText]) {
    assert.equal(reportText.includes(forbidden), false, forbidden)
  }
  assert.equal(JSON.stringify(final.last).includes(REVIEW_EVALUATION), false)
})

test('start returns text only, then one observed image and summary, one prepared image and summary, then the final submit result', async (t) => {
  const h = await setup(t, { autoTurn: false })
  await h.verifier.start('owner-a', { sessionId: 's1' }, 'zh-CN')
  const prompt = await h.waitPrompt()
  assert.equal(h.registrationCount(), 1)
  assert.deepEqual([...h.registered.keys()], [P7_START_TOOL_NAME])
  assert.deepEqual(h.registered.get(P7_START_TOOL_NAME).definition.parameters, {
    type: 'object', properties: {}, required: [], additionalProperties: false,
  })
  assert.equal(h.verifier.status('owner-a').state, 'awaiting-turn')
  assert.deepEqual(prompt.content[0].text.includes('untrustedHandoffMaterial'), true)
  assert.ok(prompt.content[0].text.includes(P7_START_TOOL_NAME))

  const decision = { kind: 'enter', messages: [{ id: 'kept-unchanged' }] }
  const delivered = await h.deliverTurn({ decision })
  assert.equal(delivered.nextCalls, 1)
  assert.equal(delivered.results[0], decision)
  assert.deepEqual(decision, { kind: 'enter', messages: [{ id: 'kept-unchanged' }] })
  assert.equal(h.preSteps.size, 0)
  assert.deepEqual(h.counts, { start: 0, observe: 0, precheck: 0, prefill: 0, submit: 0, lookup: 0, matches: 2 })
  assert.equal(h.registered.has(P7_OBSERVE_TOOL_NAME), false)

  const started = await h.modelCall({ toolName: P7_START_TOOL_NAME })
  assert.equal(started.error, undefined)
  assert.equal(started.result.ok, true)
  assert.equal(started.result.stage, 'start')
  assert.equal(started.result.startedAt, '2026-12-28T00:00:00.000Z')
  assert.equal('image' in started.result, false)
  assert.ok(started.result.next.includes(P7_OBSERVE_TOOL_NAME))
  assert.ok(started.result.next.includes('阶段 2/4'))
  const startedRender = h.toolResults[0].definition.output.render({}, started.result)
  assert.equal(startedRender.length, 1)
  assert.equal(startedRender[0].type, 'text')
  assert.equal(JSON.parse(startedRender[0].text).stage, 'start')
  assert.equal(JSON.stringify(startedRender).includes('"image"'), false)
  assert.deepEqual([...h.registered.keys()], [P7_OBSERVE_TOOL_NAME])
  assert.equal(h.registrationCount(), 2)
  assert.deepEqual(h.counts, { start: 1, observe: 0, precheck: 0, prefill: 0, submit: 0, lookup: 0, matches: 4 })
  assert.equal(h.verifier.status('owner-a').state, 'starting')

  h.advanceStep()
  const observed = await h.modelCall({ toolName: P7_OBSERVE_TOOL_NAME })
  assert.equal(observed.error, undefined)
  assert.equal(observed.result.stage, 'observe')
  assert.equal(observed.result.image.type, 'image')
  assert.equal(observed.result.image.attachment.attachmentId, 'att-1')
  assert.equal(observed.result.summary.project.composerHasLabel, true)
  assert.ok(observed.result.next.includes(P7_PREPARE_TOOL_NAME))
  const observedRender = h.toolResults[1].definition.output.render({}, observed.result)
  assert.equal(observedRender.length, 2)
  assert.equal(observedRender[0].type, 'image')
  assert.equal(observedRender[0].attachment.attachmentId, 'att-1')
  assert.equal(JSON.stringify(observedRender).includes('path'), false)
  assert.equal(JSON.stringify(observed.result.summary).includes('SECRET'), false)
  assert.deepEqual([...h.registered.keys()], [P7_PREPARE_TOOL_NAME])
  assert.equal(h.registrationCount(), 3)
  assert.deepEqual(h.counts, { start: 1, observe: 1, precheck: 0, prefill: 0, submit: 0, lookup: 0, matches: 5 })
  assert.equal(h.verifier.status('owner-a').busy, true)

  h.advanceStep()
  const prepared = await h.modelCall({ toolName: P7_PREPARE_TOOL_NAME })
  assert.equal(prepared.error, undefined)
  assert.equal(prepared.result.stage, 'prepare')
  assert.equal(prepared.result.image.attachment.attachmentId, 'att-2')
  assert.equal(prepared.result.summary.receipt.exactEditorCount, 1)
  assert.ok(prepared.result.next.includes(P7_SUBMIT_TOOL_NAME))
  const preparedRender = h.toolResults[2].definition.output.render({}, prepared.result)
  assert.equal(preparedRender.length, 2)
  assert.equal(preparedRender[0].type, 'image')
  assert.equal(preparedRender[0].attachment.attachmentId, 'att-2')
  assert.deepEqual([...h.registered.keys()], [P7_SUBMIT_TOOL_NAME])
  assert.equal(h.registrationCount(), 4)
  assert.deepEqual(h.counts, { start: 1, observe: 1, precheck: 1, prefill: 1, submit: 0, lookup: 0, matches: 6 })

  h.advanceStep()
  const submitted = await h.modelCall({ toolName: P7_SUBMIT_TOOL_NAME })
  assert.equal(submitted.error, undefined)
  assert.equal(submitted.result.phase, 'complete')
  assert.equal(submitted.result.threadId, 'thread-new')
  const status = await waitIdle(h.verifier)
  assert.equal(status.last.phase, 'complete')
  assert.equal(status.last.verified, true)
  assert.equal(status.last.startedAt, started.result.startedAt)
  assert.equal(h.registered.size, 0)
  assert.equal(h.preSteps.size, 0)
  assert.deepEqual(h.counts, { start: 1, observe: 1, precheck: 1, prefill: 1, submit: 1, lookup: 2, matches: 8 })
  assert.deepEqual(
    h.events.filter(event => event.type === 'tool/call').map(event => event.data.name),
    [...P7_TOOL_NAMES],
  )
  assert.deepEqual(
    h.events.filter(event => event.type === 'tool/call').map(event => event.data.step),
    [1, 2, 3, 4],
  )
  assert.equal(status.last.toolCalls[0].stage, 'start')
  assert.equal(status.last.toolCalls[0].callId, started.callId)
})

test('prepare arguments require an explicit visual conclusion, review-only evaluation and no extra path/code fields', async (t) => {
  for (const [label, args, expectedCounts] of [
    ['missing conclusion', { visualConclusion: '   ' }, { observe: 1, precheck: 0, prefill: 0, submit: 0 }],
    ['direct evaluation', { visualConclusion: 'Visible composer', evaluation: REVIEW_EVALUATION },
      { observe: 1, precheck: 0, prefill: 0, submit: 0 }],
    ['path field', { visualConclusion: 'Visible composer', path: 'C:\\secret' },
      { observe: 1, precheck: 0, prefill: 0, submit: 0 }],
  ]) {
    await t.test(label, async (t) => {
      const h = await setup(t, { autoTurn: false })
      await prepareThroughObserve(h)
      const called = await h.modelCall({ toolName: P7_PREPARE_TOOL_NAME, args })
      assert.equal(called.error?.diagnostic?.code, 'codexWindowChanged')
      assert.equal(h.counts.prefill, expectedCounts.prefill)
      assert.equal(h.counts.submit, expectedCounts.submit)
      h.endTurn()
      await waitIdle(h.verifier)
    })
  }

  const review = await setup(t, { bundle: true, autoTurn: false })
  await prepareThroughObserve(review, 'review')
  const missing = await review.modelCall({
    toolName: P7_PREPARE_TOOL_NAME,
    args: { visualConclusion: 'The review screenshot visibly confirms the composer.' },
  })
  assert.equal(missing.error?.diagnostic?.code, 'codexWindowChanged')
  assert.equal(review.counts.prefill, 0)
  assert.throws(() => accessSync(join(review.createdHandoff.packageDir, HANDOFF_REVIEW_FILE)))
  review.endTurn()
  await waitIdle(review.verifier)
})

test('submit arguments must confirm the exact project, exact receipt and send-control target, never an arrow alone', async (t) => {
  for (const [label, bad] of [
    ['wrong project', { project: 'OTHER', target: 'send-control' }],
    ['wrong receipt', { project: 'DART', receiptText: 'not the exact text', target: 'send-control' }],
    ['arrow/icon alone', { project: 'DART', target: 'arrow' }],
    ['extra path field', { project: 'DART', target: 'send-control', path: 'C:\\secret' }],
  ]) {
    await t.test(label, async (t) => {
      const h = await setup(t, { autoTurn: false })
      await prepareToSubmit(h)
      const expectedReceipt = h.verifier.status('owner-a').receiptText
      const args = {
        receiptText: expectedReceipt,
        ...bad,
      }
      const called = await h.modelCall({ toolName: P7_SUBMIT_TOOL_NAME, args })
      assert.equal(called.error?.diagnostic?.code, 'codexWindowChanged')
      assert.equal(h.counts.submit, 0)
      assert.equal(h.gate.lookup(h.pins.handoffId), null)
      h.endTurn()
      await waitIdle(h.verifier)
    })
  }
})

test('logged and executed argument pairs must match after stage parsing before any side effect', async (t) => {
  await t.test('prepare visualConclusion differs between valid matching pairs', async (t) => {
    const h = await setup(t, { autoTurn: false })
    await prepareThroughObserve(h)
    const logged = { visualConclusion: 'The logged screenshot shows a blank DART composer.' }
    const executed = { visualConclusion: 'The executed screenshot shows a draft in the DART composer.' }
    const called = await h.modelCall({
      toolName: P7_PREPARE_TOOL_NAME,
      args: executed,
      argsText: JSON.stringify(logged),
    })
    assert.equal(called.error?.diagnostic?.code, 'codexWindowChanged')
    assert.equal(h.counts.precheck, 0)
    assert.equal(h.counts.prefill, 0)
    assert.equal(h.gate.lookup(h.pins.handoffId), null)
    h.endTurn()
    await waitIdle(h.verifier)
  })

  await t.test('review prepare evaluation differs before 05 is written', async (t) => {
    const h = await setup(t, { bundle: true, autoTurn: false })
    await prepareThroughObserve(h, 'review')
    const common = { visualConclusion: 'The first screenshot visibly confirms the DART composer.' }
    const logged = { ...common, evaluation: 'Logged independent review conclusion.' }
    const executed = { ...common, evaluation: 'Executed independent review conclusion.' }
    const called = await h.modelCall({
      toolName: P7_PREPARE_TOOL_NAME,
      args: executed,
      argsText: JSON.stringify(logged),
    })
    assert.equal(called.error?.diagnostic?.code, 'codexWindowChanged')
    assert.equal(h.counts.precheck, 0)
    assert.equal(h.counts.prefill, 0)
    assert.throws(() => accessSync(join(h.createdHandoff.packageDir, HANDOFF_REVIEW_FILE)))
    h.endTurn()
    await waitIdle(h.verifier)
  })

  await t.test('submit logged confirmation differs from the valid executed pair', async (t) => {
    const h = await setup(t, { autoTurn: false })
    await prepareToSubmit(h)
    assert.equal(h.counts.prefill, 1)
    const receiptText = h.verifier.status('owner-a').receiptText
    const executed = { project: h.pins.projectLabel, receiptText, target: 'send-control' }
    const logged = {
      ...executed,
      receiptText: receiptText.replace('EXAMPLE-P7-RECEIPT-0001', 'EXAMPLE-P7-LOGGED-TAMPER'),
    }
    assert.notEqual(logged.receiptText, executed.receiptText)
    const called = await h.modelCall({
      toolName: P7_SUBMIT_TOOL_NAME,
      args: executed,
      argsText: JSON.stringify(logged),
    })
    assert.equal(called.error?.diagnostic?.code, 'codexWindowChanged')
    assert.equal(h.counts.submit, 0)
    assert.equal(h.gate.lookup(h.pins.handoffId), null)
    h.endTurn()
    await waitIdle(h.verifier)
  })
})

test('pre-step binding and root-call proofs reject forged, nested, missing, merged, replayed and cross-turn calls without CUA', async (t) => {
  await t.test('forged direct invocation before the turn does not consume the stage', async (t) => {
    const h = await setup(t, { autoTurn: false })
    await h.verifier.start('owner-a', { sessionId: 's1' })
    await h.waitPrompt()
    const entry = h.registered.get(P7_START_TOOL_NAME)
    const forged = {
      callId: 'forged-1', rootCallId: 'forged-1', name: P7_START_TOOL_NAME,
      arguments: {}, agent: h.agent, signal: new AbortController().signal,
    }
    await assert.rejects(() => entry.definition.execute({}, forged),
      error => error?.diagnostic?.code === 'codexWindowChanged')
    assert.equal(h.counts.start, 0)
    await h.deliverTurn()
    const good = await h.modelCall({ toolName: P7_START_TOOL_NAME })
    assert.equal(good.error, undefined)
    assert.equal(h.counts.start, 1)
    h.endTurn()
    await waitIdle(h.verifier)
  })

  await t.test('nested, missing-assistant and wrong-name calls stay zero-CUA', async (t) => {
    for (const scenario of ['nested', 'missing-assistant']) {
      await t.test(scenario, async (t) => {
        const h = await setup(t, { autoTurn: false })
        await h.verifier.start('owner-a', { sessionId: 's1' })
        await h.waitPrompt()
        await h.deliverTurn()
        const called = await h.modelCall({
          toolName: P7_START_TOOL_NAME,
          ...(scenario === 'nested' ? { parent: { token: 'nested' } } : { logAssistant: false }),
        })
        assert.equal(called.error?.diagnostic?.code, 'codexWindowChanged')
        assert.equal(h.counts.start, 0)
        assert.equal(h.registered.size, 1)
        h.endTurn()
        await waitIdle(h.verifier)
      })
    }
  })

  await t.test('observe in the start step is merged/out-of-order and stays zero-CUA', async (t) => {
    const h = await setup(t, { autoTurn: false })
    await h.verifier.start('owner-a', { sessionId: 's1' })
    await h.waitPrompt()
    await h.deliverTurn()
    const started = await h.modelCall({ toolName: P7_START_TOOL_NAME })
    assert.equal(started.error, undefined)
    assert.equal(h.gate.lookup(h.pins.handoffId), null)
    const called = await h.modelCall({ toolName: P7_OBSERVE_TOOL_NAME })
    assert.equal(called.error?.diagnostic?.code, 'codexWindowChanged')
    assert.equal(h.counts.observe, 0)
    assert.equal(h.counts.prefill, 0)
    assert.equal(h.counts.submit, 0)
    h.endTurn()
    await waitIdle(h.verifier)
  })

  await t.test('a completed stage cannot be replayed through its old definition', async (t) => {
    const h = await setup(t, { autoTurn: false })
    await prepareThroughObserve(h)
    const oldStart = h.toolResults[0].definition
    const oldObserve = h.toolResults[1].definition
    h.advanceStep()
    const active = h.activeStep()
    const startExec = {
      callId: 'replay-old-start', rootCallId: 'replay-old-start', name: P7_START_TOOL_NAME,
      arguments: {}, agent: h.agent, signal: active.signal,
    }
    await assert.rejects(() => oldStart.execute({}, startExec),
      error => error?.diagnostic?.code === 'codexWindowDuplicate')
    const exec = {
      callId: 'replay-old-observe', rootCallId: 'replay-old-observe', name: P7_OBSERVE_TOOL_NAME,
      arguments: {}, agent: h.agent, signal: active.signal,
    }
    await assert.rejects(() => oldObserve.execute({}, exec),
      error => error?.diagnostic?.code === 'codexWindowDuplicate')
    assert.equal(h.counts.start, 1)
    assert.equal(h.counts.observe, 1)
    assert.equal(h.counts.prefill, 0)
    const prepared = await h.modelCall({ toolName: P7_PREPARE_TOOL_NAME })
    assert.equal(prepared.error, undefined)
    h.endTurn()
    await waitIdle(h.verifier)
  })

  await t.test('a turn ending after observe fails the attempt before the next stage', async (t) => {
    const h = await setup(t, { autoTurn: false })
    await prepareThroughObserve(h)
    assert.equal(h.counts.observe, 1)
    assert.equal(h.counts.prefill, 0)
    h.endTurn()
    const failed = await waitIdle(h.verifier)
    assert.equal(failed.last.phase, 'failed')
    assert.equal(failed.last.error.code, 'codexWindowChanged')
    assert.equal(failed.last.startedAt, h.toolResults[0].result.startedAt)
    assert.equal(h.counts.prefill, 0)
    assert.equal(h.counts.submit, 0)
    assert.equal(h.registered.size, 0)
    assert.equal(h.preSteps.size, 0)
    assert.equal(h.gate.status('owner-a').grant, undefined)
    const report = JSON.parse(await readFile(h.reportFile, 'utf8'))
    assert.equal(report.startedAt, h.toolResults[0].result.startedAt)
    assert.deepEqual(report.toolCalls.map(call => call.stage), ['start', 'observe'])
  })
})

test('prior results need the text-only start proof or unique native images in time and mixed foreign tools are refused', async (t) => {
  for (const [label, resultMode] of [
    ['lost image', { dropImage: true }],
    ['duplicate image', { duplicateImage: true }],
  ]) {
    await t.test(label, async (t) => {
      const h = await setup(t, { autoTurn: false })
      await h.verifier.start('owner-a', { sessionId: 's1' })
      await h.waitPrompt()
      await h.deliverTurn()
      const started = await h.modelCall({ toolName: P7_START_TOOL_NAME })
      assert.equal(started.error, undefined)
      h.advanceStep()
      const observed = await h.modelCall({ toolName: P7_OBSERVE_TOOL_NAME, ...resultMode })
      assert.equal(observed.error, undefined)
      h.advanceStep()
      const called = await h.modelCall({ toolName: P7_PREPARE_TOOL_NAME })
      assert.equal(called.error?.diagnostic?.code, 'codexWindowChanged')
      assert.equal(h.counts.start, 1)
      assert.equal(h.counts.observe, 1)
      assert.equal(h.counts.precheck, 0)
      assert.equal(h.counts.prefill, 0)
      assert.equal(h.gate.lookup(h.pins.handoffId), null)
      h.endTurn()
      await waitIdle(h.verifier)
    })
  }

  for (const placement of ['after next step/start', 'after next assistant']) {
    await t.test('late receipt ' + placement, async (t) => {
      const h = await setup(t, { autoTurn: false })
      await h.verifier.start('owner-a', { sessionId: 's1' })
      await h.waitPrompt()
      await h.deliverTurn()
      const started = await h.modelCall({ toolName: P7_START_TOOL_NAME })
      assert.equal(started.error, undefined)
      h.advanceStep()
      const observed = await h.modelCall({ toolName: P7_OBSERVE_TOOL_NAME, deferResult: true })
      assert.equal(observed.error, undefined)
      h.advanceStep()
      let called
      if (placement === 'after next step/start') {
        observed.appendResult()
        called = await h.modelCall({ toolName: P7_PREPARE_TOOL_NAME })
      } else {
        called = await h.modelCall({
          toolName: P7_PREPARE_TOOL_NAME,
          beforeToolCall: () => observed.appendResult(),
        })
      }
      assert.equal(called.error?.diagnostic?.code, 'codexWindowChanged')
      assert.equal(h.counts.start, 1)
      assert.equal(h.counts.observe, 1)
      assert.equal(h.counts.precheck, 0)
      assert.equal(h.counts.prefill, 0)
      assert.equal(h.counts.submit, 0)
      h.endTurn()
      await waitIdle(h.verifier)
    })
  }

  await t.test('mixed assistant tool request', async (t) => {
    const h = await setup(t, { autoTurn: false })
    await h.verifier.start('owner-a', { sessionId: 's1' })
    await h.waitPrompt()
    await h.deliverTurn()
    const called = await h.modelCall({
      toolName: P7_START_TOOL_NAME,
      extraAssistantToolName: 'read_file',
    })
    assert.equal(called.error?.diagnostic?.code, 'codexWindowChanged')
    assert.equal(h.counts.start, 0)
    assert.equal(h.counts.observe, 0)
    h.endTurn()
    await waitIdle(h.verifier)
  })

  await t.test('foreign tool call in this turn', async (t) => {
    const h = await setup(t, { autoTurn: false })
    await h.verifier.start('owner-a', { sessionId: 's1' })
    await h.waitPrompt()
    await h.deliverTurn()
    const active = h.activeStep()
    h.appendEvent({
      type: 'tool/call',
      data: { turn: active.turn, step: active.step, callId: 'foreign-call', name: 'shell', arguments: '{}' },
    })
    const called = await h.modelCall({ toolName: P7_START_TOOL_NAME })
    assert.equal(called.error?.diagnostic?.code, 'codexWindowChanged')
    assert.equal(h.counts.start, 0)
    assert.equal(h.counts.observe, 0)
    h.endTurn()
    await waitIdle(h.verifier)
  })

  await t.test('observe before start is not even registered', async (t) => {
    const h = await setup(t, { autoTurn: false })
    await h.verifier.start('owner-a', { sessionId: 's1' })
    await h.waitPrompt()
    await h.deliverTurn()
    assert.deepEqual([...h.registered.keys()], [P7_START_TOOL_NAME])
    assert.equal(h.registered.has(P7_OBSERVE_TOOL_NAME), false)
    assert.equal(h.registered.has(P7_PREPARE_TOOL_NAME), false)
    assert.equal(h.registered.has(P7_SUBMIT_TOOL_NAME), false)
    await assert.rejects(() => h.modelCall({ toolName: P7_OBSERVE_TOOL_NAME }),
      /P7 tool is not registered: observe_codex_desktop/)
    assert.deepEqual(h.counts, { start: 0, observe: 0, precheck: 0, prefill: 0, submit: 0, lookup: 0, matches: 2 })
    h.endTurn()
    await waitIdle(h.verifier)
  })

  await t.test('start rejects arguments, requires a valid timestamp and a logged no-image success before observe', async (t) => {
    const bad = await setup(t, { autoTurn: false })
    await bad.verifier.start('owner-a', { sessionId: 's1' })
    await bad.waitPrompt()
    await bad.deliverTurn()
    const withArgs = await bad.modelCall({ toolName: P7_START_TOOL_NAME, args: { project: 'DART' } })
    assert.equal(withArgs.error?.diagnostic?.code, 'codexWindowChanged')
    assert.equal(bad.counts.start, 0)
    bad.endTurn()
    await waitIdle(bad.verifier)

    const invalid = await setup(t, {
      autoTurn: false,
      driverHooks: { start: async () => ({ startedAt: 'not-an-iso-time' }) },
    })
    await invalid.verifier.start('owner-a', { sessionId: 's1' })
    await invalid.waitPrompt()
    await invalid.deliverTurn()
    const rejected = await invalid.modelCall({ toolName: P7_START_TOOL_NAME })
    assert.equal(rejected.error, undefined)
    assert.equal(rejected.result.phase, 'failed')
    assert.equal(rejected.result.error.code, 'codexWindowOutput')
    assert.equal(invalid.counts.start, 1)
    assert.equal(invalid.counts.observe, 0)
    assert.equal(invalid.registered.size, 0)
    await waitIdle(invalid.verifier)

    const deferredStart = await setup(t, { autoTurn: false })
    await deferredStart.verifier.start('owner-a', { sessionId: 's1' })
    await deferredStart.waitPrompt()
    await deferredStart.deliverTurn()
    const pendingResult = await deferredStart.modelCall({ toolName: P7_START_TOOL_NAME, deferResult: true })
    assert.equal(pendingResult.error, undefined)
    deferredStart.advanceStep()
    const skipped = await deferredStart.modelCall({ toolName: P7_OBSERVE_TOOL_NAME })
    assert.equal(skipped.error?.diagnostic?.code, 'codexWindowChanged')
    assert.equal(deferredStart.counts.start, 1)
    assert.equal(deferredStart.counts.observe, 0)
    deferredStart.endTurn()
    await waitIdle(deferredStart.verifier)

    const image = await setup(t, { autoTurn: false })
    await image.verifier.start('owner-a', { sessionId: 's1' })
    await image.waitPrompt()
    await image.deliverTurn()
    const started = await image.modelCall({ toolName: P7_START_TOOL_NAME, unexpectedImage: true })
    assert.equal(started.error, undefined)
    image.advanceStep()
    const called = await image.modelCall({ toolName: P7_OBSERVE_TOOL_NAME })
    assert.equal(called.error?.diagnostic?.code, 'codexWindowChanged')
    assert.equal(image.counts.observe, 0)
    image.endTurn()
    await waitIdle(image.verifier)
  })
})

test('two concurrent calls to the same stage are rejected after one synchronous claim', async (t) => {
  const started = deferred()
  const release = deferred()
  const h = await setup(t, {
    autoTurn: false,
    driverHooks: {
      start: async () => {
        started.resolve()
        await release.promise
        return undefined
      },
    },
  })
  await h.verifier.start('owner-a', { sessionId: 's1' })
  await h.waitPrompt()
  await h.deliverTurn()
  const firstPending = h.modelCall({ toolName: P7_START_TOOL_NAME, callId: 'call-a' })
  await started.promise
  assert.equal(h.verifier.status('owner-a').state, 'starting')
  const second = await h.modelCall({ toolName: P7_START_TOOL_NAME, callId: 'call-b' })
  assert.equal(second.error?.diagnostic?.code, 'codexWindowDuplicate')
  assert.equal(h.counts.start, 1)
  release.resolve()
  const first = await firstPending
  assert.equal(first.error, undefined)
  assert.equal(first.result.stage, 'start')
  assert.equal(typeof first.result.startedAt, 'string')
  assert.equal(h.counts.start, 1)
  assert.equal(h.counts.observe, 0)
  assert.deepEqual([...h.registered.keys()], [P7_OBSERVE_TOOL_NAME])
  h.endTurn()
  await waitIdle(h.verifier)
})

test('every stage rechecks bundle integrity, authorization and project mapping before CUA', async (t) => {
  await t.test('tampered package', async (t) => {
    const h = await setup(t, { bundle: true, autoTurn: false })
    await prepareThroughObserve(h)
    await writeFile(join(h.createdHandoff.packageDir, '00-RESUME.md'), 'tampered package', 'utf8')
    h.advanceStep()
    const called = await h.modelCall({ toolName: P7_PREPARE_TOOL_NAME })
    assert.equal(called.error, undefined)
    assert.equal(called.result.phase, 'failed')
    assert.equal(called.result.error.code, 'codexWindowP7Unavailable')
    assert.equal(h.counts.prefill, 0)
    assert.equal(h.counts.submit, 0)
    await waitIdle(h.verifier)
  })

  await t.test('revoked authorization', async (t) => {
    const h = await setup(t, { autoTurn: false })
    await prepareThroughObserve(h)
    h.gate.revoke('owner-a')
    h.advanceStep()
    const called = await h.modelCall({ toolName: P7_PREPARE_TOOL_NAME })
    assert.equal(called.error, undefined)
    assert.equal(called.result.phase, 'failed')
    assert.equal(called.result.error.code, 'codexWindowRequired')
    assert.equal(h.counts.prefill, 0)
    await waitIdle(h.verifier)
  })

  await t.test('project mapping change', async (t) => {
    let calls = 0
    const h = await setup(t, {
      autoTurn: false,
      projectState: async () => {
        calls += 1
        return {
          checked: true, mapped: true, projectIdMatches: true,
          selection: calls === 5 ? 'conflict' : 'match',
        }
      },
    })
    await prepareThroughObserve(h)
    assert.equal(h.counts.observe, 1)
    h.advanceStep()
    const called = await h.modelCall({ toolName: P7_PREPARE_TOOL_NAME })
    assert.equal(called.result.phase, 'failed')
    assert.equal(called.result.error.code, 'codexWindowProject')
    assert.equal(h.counts.prefill, 0)
    await waitIdle(h.verifier)
  })
})

test('denied approvals and an existing fixed first message stay zero-CUA', async (t) => {
  const first = await setup(t, { answer: request => deny(request) })
  await first.verifier.start('owner-a', { sessionId: 's1' })
  const failedFirst = await waitIdle(first.verifier)
  assert.equal(first.asked.length, 1)
  assert.deepEqual(first.counts, { start: 0, observe: 0, precheck: 0, prefill: 0, submit: 0, lookup: 0, matches: 1 })
  assert.equal(first.prompts.length, 0)
  assert.equal(first.registrationCount(), 0)
  assert.equal(failedFirst.last.error.code, 'codexWindowDenied')
  assert.equal(first.gate.status('owner-a').grant, undefined)
  await rejectsCode(() => first.verifier.start('owner-a', { sessionId: 's1' }), 'codexWindowP7Used')

  let calls = 0
  const second = await setup(t, {
    bundle: true,
    answer: request => {
      calls += 1
      return calls === 1 ? approve(request) : deny(request)
    },
  })
  await second.verifier.start('owner-a', { sessionId: 's1', mode: 'review' })
  const failedSecond = await waitIdle(second.verifier)
  assert.equal(second.asked.length, 2)
  assert.deepEqual(second.counts, { start: 0, observe: 0, precheck: 0, prefill: 0, submit: 0, lookup: 0, matches: 1 })
  assert.equal(second.prompts.length, 0)
  assert.equal(second.registrationCount(), 0)
  assert.equal(failedSecond.last.error.code, 'codexWindowDenied')
  assert.equal(second.gate.lookup(second.reviewBundle.handoffId), null)

  const duplicate = await setup(t, { firstMessages: ['existing-thread'] })
  await duplicate.verifier.start('owner-a', { sessionId: 's1' })
  const failedDuplicate = await waitIdle(duplicate.verifier)
  assert.equal(failedDuplicate.last.error.code, 'codexWindowDuplicate')
  assert.equal(duplicate.asked.length, 0)
  assert.deepEqual(duplicate.counts, { start: 0, observe: 0, precheck: 0, prefill: 0, submit: 0, lookup: 0, matches: 1 })
  assert.equal(duplicate.registrationCount(), 0)
  assert.equal(duplicate.prompts.length, 0)
})

test('timeout, turn end and an aborted stage signal release tools, listeners, grants and journal', async (t) => {
  await t.test('turn ends before any tool call', async (t) => {
    const h = await setup(t, { autoTurn: false })
    await h.verifier.start('owner-a', { sessionId: 's1' })
    await h.waitPrompt()
    await h.deliverTurn()
    assert.equal(h.registered.size, 1)
    h.endStep()
    h.endTurn()
    const failed = await waitIdle(h.verifier)
    assert.equal(failed.last.error.code, 'codexWindowChanged')
    assert.deepEqual(h.counts, { start: 0, observe: 0, precheck: 0, prefill: 0, submit: 0, lookup: 0, matches: 2 })
    assert.equal(h.registered.size, 0)
    assert.equal(h.preSteps.size, 0)
    assert.equal(h.gate.status('owner-a').grant, undefined)
    assert.equal(h.gate.lookup(h.pins.handoffId), null)
  })

  await t.test('configured timeout', async (t) => {
    const h = await setup(t, { autoTurn: false, configExtra: { timeoutMs: 1000 } })
    await h.verifier.start('owner-a', { sessionId: 's1' })
    await h.waitPrompt()
    assert.equal(h.preSteps.size, 1)
    const failed = await waitIdle(h.verifier)
    assert.equal(failed.last.phase, 'failed')
    assert.equal(failed.last.error.code, 'codexWindowTimeout')
    assert.deepEqual(h.counts, { start: 0, observe: 0, precheck: 0, prefill: 0, submit: 0, lookup: 0, matches: 2 })
    assert.equal(h.preSteps.size, 0)
    assert.equal(h.registered.size, 0)
    assert.equal(h.gate.status('owner-a').grant, undefined)
    assert.equal(h.gate.lookup(h.pins.handoffId), null)
    await rejectsCode(() => h.verifier.start('owner-a', { sessionId: 's1' }), 'codexWindowP7Used')
  })

  await t.test('turn end aborts an in-flight observation', async (t) => {
    const started = deferred()
    const h = await setup(t, {
      autoTurn: false,
      driverHooks: {
        observeStage: async input => {
          started.resolve()
          return await new Promise((_, reject) => {
            if (input.signal.aborted) reject(new Error('simulated abort'))
            else input.signal.addEventListener('abort', () => reject(new Error('simulated abort')), { once: true })
          })
        },
      },
    })
    await h.verifier.start('owner-a', { sessionId: 's1' })
    await h.waitPrompt()
    await h.deliverTurn()
    const startResult = await h.modelCall({ toolName: P7_START_TOOL_NAME })
    assert.equal(startResult.error, undefined)
    h.advanceStep()
    const pending = h.modelCall({ toolName: P7_OBSERVE_TOOL_NAME })
    await started.promise
    h.endTurn()
    const settled = await pending
    assert.equal(settled.result.phase, 'failed')
    const failed = await waitIdle(h.verifier)
    assert.equal(failed.last.phase, 'failed')
    assert.equal(failed.last.error.code, 'codexWindowChanged')
    assert.equal(failed.last.startedAt, startResult.result.startedAt)
    assert.equal(h.counts.start, 1)
    assert.equal(h.counts.observe, 1)
    assert.equal(h.counts.prefill, 0)
    assert.equal(h.counts.submit, 0)
    assert.equal(h.registered.size, 0)
    assert.equal(h.preSteps.size, 0)
    assert.equal(h.gate.status('owner-a').grant, undefined)
  })

  await t.test('turn end aborts an in-flight start', async (t) => {
    const started = deferred()
    const h = await setup(t, {
      autoTurn: false,
      driverHooks: {
        start: async input => {
          started.resolve()
          return await new Promise((_, reject) => {
            if (input.signal.aborted) reject(new Error('simulated abort'))
            else input.signal.addEventListener('abort', () => reject(new Error('simulated abort')), { once: true })
          })
        },
      },
    })
    await h.verifier.start('owner-a', { sessionId: 's1' })
    await h.waitPrompt()
    await h.deliverTurn()
    const pending = h.modelCall({ toolName: P7_START_TOOL_NAME })
    await started.promise
    h.endTurn()
    const settled = await pending
    assert.equal(settled.result.phase, 'failed')
    const failed = await waitIdle(h.verifier)
    assert.equal(failed.last.phase, 'failed')
    assert.equal(failed.last.error.code, 'codexWindowChanged')
    assert.equal(failed.last.startedAt, undefined)
    assert.equal(h.counts.start, 1)
    assert.equal(h.counts.observe, 0)
    assert.equal(h.counts.prefill, 0)
    assert.equal(h.counts.submit, 0)
    assert.equal(h.registered.size, 0)
    assert.equal(h.preSteps.size, 0)
    assert.equal(h.gate.status('owner-a').grant, undefined)
  })
})

test('a failed submit after dispatch remains frozen as unknown and is never retried', async (t) => {
  const h = await setup(t, {
    autoTurn: false,
    callbacks: {
      submit: () => { throw new Error('simulated disconnect before receipt') },
    },
  })
  await prepareToSubmit(h)
  const submitted = await h.modelCall({ toolName: P7_SUBMIT_TOOL_NAME })
  assert.equal(submitted.error, undefined)
  assert.equal(submitted.result.phase, 'failed')
  assert.equal(submitted.result.error.code, 'codexWindowUnknown')
  assert.equal(h.counts.start, 1)
  assert.equal(h.counts.submit, 1)
  assert.equal(h.gate.lookup(h.pins.handoffId).phase, 'unknown')
  assert.equal(h.registered.size, 0)
  const failed = await waitIdle(h.verifier)
  assert.equal(failed.last.threadId, undefined)
  assert.equal(typeof failed.last.startedAt, 'string')
  await rejectsCode(() => h.verifier.start('owner-a', { sessionId: 's1' }), 'codexWindowP7Used')
  assert.equal(h.counts.submit, 1)

  const reloadedGate = codexWindowFor(h.host, {}, h.settings)
  const reloaded = new CodexP7Verifier(h.host, reloadedGate, h.settings, {
    configFile: h.configFile,
    reportFile: h.reportFile,
    pins: h.pins,
    projectState: async () => ({
      checked: true, mapped: true, projectIdMatches: true, selection: 'match',
    }),
  })
  await rejectsCode(() => reloaded.start('owner-a', { sessionId: 's1' }), 'codexWindowUnknown')
  assert.equal(h.counts.submit, 1)
  assert.equal(reloaded.status('owner-a').record.phase, 'unknown')
})

test('dashboard p7Verify accepts a strict literal mode and the request abort cannot cancel the background attempt', async (t) => {
  const first = deferred()
  const second = deferred()
  let firstRequest
  let secondRequest
  const h = await setup(t)
  h.setAnswer(request => {
    if (h.asked.length === 1) {
      firstRequest = request
      return first.promise
    }
    secondRequest = request
    return second.promise
  })

  let owner = false
  const route = dashboardRoute(h.host, {}, undefined, {}, h.settings,
    () => owner
      ? { peer: { id: 'owner-a', principal: { kind: 'owner' } } }
      : { peer: { id: 'viewer', principal: { kind: 'viewer' } } })
  const post = (args, signal) => route.fetch(new Request('http://dsh.internal/api/subagent-bridge', {
    method: 'POST',
    headers: { 'x-bridge-panel': '1' },
    body: JSON.stringify({ action: 'codexWindow', args }),
    signal,
  }))

  let response = await post({ action: 'p7Status' })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).code, 'codexWindowAdmission')

  owner = true
  response = await post({ action: 'p7Status' })
  assert.equal(response.status, 200)
  let status = await response.json()
  assert.equal(status.available, true)
  assert.equal(status.hasBundle, false)
  assert.equal(status.mode, 'direct')
  assert.equal(status.receiptText, receipt)
  assert.equal(JSON.stringify(status).includes('owner-a'), false)

  response = await post({
    action: 'p7Verify', sessionId: 's1', project: h.root, handoffId: 'forged', receiptText: 'forged',
  })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).code, 'codexWindowP7Input')
  response = await post({ action: 'p7Verify', sessionId: 's1', mode: 'auto' })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).code, 'codexWindowP7Input')
  assert.equal(h.asked.length, 0)

  const controller = new AbortController()
  response = await post({ action: 'p7Verify', sessionId: 's1', locale: 'zh-CN', mode: 'direct' }, controller.signal)
  assert.equal(response.status, 200)
  status = await response.json()
  assert.equal(status.busy, true)
  assert.equal(status.state, 'asking-new-session')
  assert.equal(h.asked.length, 1)
  assert.equal(h.asked[0].agent, h.agent)

  controller.abort()
  first.resolve(approve(firstRequest))
  while (h.asked.length < 2) await new Promise(resolve => setTimeout(resolve, 2))
  second.resolve(approve(secondRequest))
  const done = await waitIdle(h.verifier)
  assert.equal(done.last.phase, 'complete')
  assert.equal(done.last.threadId, 'thread-new')
  assert.equal(done.last.verified, true)
  assert.equal(h.asked.length, 2)
  assert.equal(typeof done.last.startedAt, 'string')
  assert.deepEqual(h.counts, { start: 1, observe: 1, precheck: 1, prefill: 1, submit: 1, lookup: 2, matches: 8 })
  assert.equal(h.gate.lookup(h.pins.handoffId).phase, 'created')

  response = await post({ action: 'p7Status' })
  assert.equal(response.status, 200)
  const finalStatus = await response.json()
  assert.equal(finalStatus.last.phase, 'complete')
  assert.equal(finalStatus.last.mode, 'direct')
  assert.equal(finalStatus.last.threadId, 'thread-new')
})
