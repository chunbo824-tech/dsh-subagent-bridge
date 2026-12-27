import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexWindowFor } from '../lib/server/codex-window.js'
import {
  buildCodexDesktopObserveStageProgram,
  buildCodexDesktopPrecheckStageProgram,
  buildCodexDesktopPrefillStageProgram,
  buildCodexDesktopStartGuardProgram,
  buildCodexDesktopStartStageProgram,
  buildCodexDesktopSubmitStageProgram,
  createCodexDesktopExecutor,
} from '../lib/server/codex-desktop.js'
import { resolveSettings } from '../lib/server/settings.js'
import { withTurnCua } from '../lib/server/codex-cua.js'

const APP = 'test-codex-app'
const receipt = resolveSettings({}).codexDesktop.receiptText
const q = JSON.stringify
const focusFixture = readFileSync(new URL('./fixtures/codex-focus-138.txt', import.meta.url), 'utf8')

function simulatedClock() {
  const state = {
    mono: 0,
    wall: Date.parse('2026-12-28T00:00:00.000Z'),
    sleeps: [],
    onSleep: undefined,
  }
  const clock = {
    now: () => state.mono,
    isoNow: () => new Date(state.wall + state.mono).toISOString(),
    async sleep(ms, signal) {
      signal.throwIfAborted()
      state.sleeps.push({ at: state.mono, ms })
      if (state.onSleep !== undefined) await state.onSleep(ms, signal, state)
      state.mono += ms
      signal.throwIfAborted()
    },
  }
  return {
    clock,
    state,
    advance(ms) { state.mono += ms },
  }
}

function treeFor(editor, { sendId = '1/4', project = 'DART', focused = true } = {}) {
  return [
    '- [1/1] Window "Codex"',
    '  - [1/9] Group "Composer"',
    ...(project === null ? [] : [`    - [1/6] ComboBox ${q(project)}`]),
    `    - [1/3] Edit ${focused ? 'focused ' : ''}valueWritable=true "Message" = ${q(editor)} patterns=["Value"]`,
    `    - [${sendId}] Button "Send" patterns=["Invoke"]`,
  ].join('\n')
}

async function rejectsCode(run, code) {
  await assert.rejects(async () => { await run() }, (error) => {
    assert.equal(error?.diagnostic?.code, code, error?.message)
    return true
  })
}

async function setup(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-three-desktop-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = await realpath(dir)
  const agent = { id: 's1', status: 'idle', session: { header: { cwd: root } } }
  const agents = new Map([['s1', agent]])
  const simulated = simulatedClock()
  const clock = simulated.clock
  const state = {
    tree: options.tree ?? treeFor('', { project: 'DART' }),
    prefilledTree: options.prefilledTree ?? treeFor(receipt),
    windows: [{ windowId: 'w1', title: 'Codex', isOnScreen: true, bounds: { width: 800, height: 600 } }],
    sessionLocked: false,
    shots: 0,
    omitImage: false,
    screenshotFailure: false,
    treeReads: [],
    treeReadTimes: [],
    windowLookups: [],
    invoked: [],
    urls: [],
    openTimes: [],
    matches: [],
    onMatches: undefined,
  }
  const programs = []
  const outputs = []

  const cua = {
    async getCapabilities() {
      return { platform: 'windows', sessionLocked: state.sessionLocked, methods: ['getApp', 'listApps'] }
    },
    async listApps() { return [{ id: APP, displayName: 'ChatGPT' }] },
    async getApp(id) {
      assert.equal(id, APP)
      return {
        async getWindows() { return state.windows },
        async getWindow(windowId) {
          state.windowLookups.push(windowId)
          return {
            windowId,
            async getAccessibilityTree(treeOptions) {
              assert.equal(treeOptions.details, true)
              state.treeReads.push(windowId)
              state.treeReadTimes.push(clock.now())
              if (options.onTreeRead !== undefined) {
                const tree = await options.onTreeRead({
                  state,
                  clock: simulated,
                  readIndex: state.treeReads.length,
                })
                if (typeof tree === 'string') return tree
              }
              return state.tree
            },
            async getScreenshot() {
              state.shots += 1
              if (state.screenshotFailure) throw new Error('simulated screenshot failure')
              return {
                attachmentId: `att-${state.shots}`,
                path: `C:\\secret\\shot-${state.shots}.png`,
                width: 800,
                height: 600,
              }
            },
            async invoke(sendId) {
              state.invoked.push(sendId)
              return { dispatched: true }
            },
          }
        },
      }
    },
  }

  const tools = {
    getAll: () => [{ name: 'cua_run_code' }],
    async execute(input) {
      const call = input.calls[0]
      const args = JSON.parse(call.arguments)
      const content = []
      const output = []
      const inspect = value => {
        if (value !== null && typeof value === 'object'
            && typeof value.attachmentId === 'string' && typeof value.path === 'string'
            && typeof value.width === 'number' && typeof value.height === 'number') {
          if (state.omitImage) return
          content.push({
            type: 'image',
            attachment: {
              attachmentId: value.attachmentId,
              mediaType: 'image/png',
              bytes: 64,
              width: value.width,
              height: value.height,
            },
          })
          return
        }
        const text = typeof value === 'string' ? value : String(value)
        output.push(text)
        content.push({ type: 'text', text: text + '\n' })
      }
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
      await new AsyncFunction('cua', 'inspect', args.code)(cua, inspect)
      programs.push(args.code)
      outputs.push(output.join('\n'))
      return {
        results: [{ callId: call.id, result: { isError: false, content } }],
        additionalContexts: [],
        concluded: false,
      }
    },
  }

  const host = {
    get(name) {
      if (name === 'agents') return { get: id => agents.get(id) }
      if (name === 'userQuestions') {
        return {
          async ask(request) {
            return {
              answers: request.questions.map(question => ({
                id: question.id,
                selected: [question.intent.approve],
              })),
            }
          },
        }
      }
      if (name === 'tools') return tools
      return undefined
    },
  }
  const settings = resolveSettings({
    workersFile: join(root, 'workers.json'),
    codexDesktop: {
      enabled: true,
      projectRoots: [root],
      projectLabel: 'DART',
      appId: APP,
      receiptText: receipt,
      timeoutMs: 5000,
    },
  })
  const gate = codexWindowFor(host, {}, settings)
  const catalog = {
    async selected() { return true },
    async matches() {
      if (state.onMatches !== undefined) await state.onMatches()
      return state.matches
    },
    async waitForNew() { return 'thread-new' },
    async lookup(id, project, text) {
      return {
        id,
        projectId: 'proj-dart',
        cwdMatches: true,
        projectMatches: true,
        firstUserMessageMatches: true,
        threadSource: 'user',
        title: 'DART',
        createdAt: 1,
        updatedAt: 2,
      }
    },
  }
  const openUrl = async url => {
    state.urls.push(url)
    state.openTimes.push(clock.now())
    if (options.onOpenUrl !== undefined) await options.onOpenUrl(url, state)
    if (new URL(url).searchParams.has('prompt')) state.tree = state.prefilledTree
  }
  const executor = createCodexDesktopExecutor(host, gate, settings, {
    catalog,
    clock,
    ...(options.openUrl === undefined ? { openUrl } : { openUrl: options.openUrl }),
  })
  const runStage = (method, input) =>
    withTurnCua(agent, input.signal, () => executor[method](input))
  return {
    root, agent, host, settings, gate, state, programs, outputs,
    clock, clockState: simulated.state, advanceClock: simulated.advance,
    executor: {
      raw: executor,
      create: input => withTurnCua(agent, input.signal ?? new AbortController().signal, () => executor.create(input)),
    },
    runStage,
    async authorize() {
      await gate.authorize('window-a', { sessionId: 's1', project: root })
      await executor.authorizeReceipt({ sessionId: 's1', project: root })
    },
  }
}

function input(h, handoffId) {
  return {
    sessionId: 's1',
    project: h.root,
    handoffId,
    signal: new AbortController().signal,
  }
}

test('start, observe and prepare return images only where required, then submit creates exactly one thread', async (t) => {
  const h = await setup(t)
  await h.authorize()

  const started = await h.runStage('start', input(h, 'h-flow'))
  assert.deepEqual(started, { startedAt: '2026-12-28T00:00:00.000Z' })
  assert.equal('image' in started, false)
  assert.equal(h.state.shots, 0)
  assert.equal(h.state.urls.length, 1)
  assert.equal(h.state.openTimes[0], 0)
  assert.equal(new URL(h.state.urls[0]).searchParams.get('path').toLowerCase(), h.root.toLowerCase())
  assert.equal(new URL(h.state.urls[0]).searchParams.has('prompt'), false)
  assert.deepEqual(h.state.treeReadTimes, [2000])
  assert.equal(h.state.invoked.length, 0)
  assert.equal(h.gate.lookup('h-flow'), null)
  assert.equal(h.programs.length, 2)

  const observed = await h.runStage('observe', input(h, 'h-flow'))
  assert.equal(observed.image.type, 'image')
  assert.equal(observed.image.attachment.attachmentId, 'att-1')
  assert.deepEqual(Object.keys(observed.image), ['type', 'attachment'])
  assert.equal('path' in observed.image.attachment, false)
  assert.equal(observed.summary.parse.ok, true)
  assert.equal(observed.summary.editors.find(editor => editor.valueWritable === 'true').valueBlank, true)
  assert.equal(h.state.shots, 1)
  assert.equal(h.state.urls.length, 1)
  assert.equal(h.state.invoked.length, 0)
  assert.equal(h.gate.lookup('h-flow'), null)

  const prepared = await h.runStage('prepare', input(h, 'h-flow'))
  assert.equal(prepared.image.type, 'image')
  assert.equal(prepared.image.attachment.attachmentId, 'att-2')
  assert.equal('path' in prepared.image.attachment, false)
  assert.equal(prepared.summary.receipt.exactEditorCount, 1)
  assert.equal(prepared.summary.project.composerHasLabel, true)
  assert.equal(h.state.shots, 2)
  assert.equal(h.state.urls.length, 2)
  assert.equal(h.state.openTimes[1], 2000)
  assert.equal(new URL(h.state.urls[1]).searchParams.get('prompt'), receipt)
  assert.equal(new URL(h.state.urls[1]).searchParams.get('path').toLowerCase(), h.root.toLowerCase())
  assert.deepEqual(h.state.treeReadTimes, [2000, 2000, 2000, 4000])
  assert.deepEqual(h.clockState.sleeps, [
    { at: 0, ms: 2000 },
    { at: 2000, ms: 2000 },
  ])
  assert.equal(h.state.invoked.length, 0)

  const created = await h.runStage('submit', input(h, 'h-flow'))
  assert.equal(created.phase, 'created')
  assert.equal(created.threadId, 'thread-new')
  assert.equal(created.handoffId, 'h-flow')
  assert.deepEqual(h.state.invoked, ['1/4'])
  assert.equal(h.state.shots, 2)
  assert.equal(h.state.urls.length, 2)
  assert.equal(h.gate.lookup('h-flow').phase, 'created')
  assert.equal(h.programs.length, 6)
  assert.deepEqual(h.state.treeReadTimes, [2000, 2000, 2000, 4000, 4000])

  assert.deepEqual([...new Set(h.state.treeReads)], ['w1'])
  assert.deepEqual([...new Set(h.state.windowLookups)], ['w1'])
  const sent = h.outputs.join('\n')
  assert.equal(sent.includes(receipt), false)
  assert.equal(sent.includes('C:\\secret'), false)
  assert.equal(sent.includes('shot-'), false)
  assert.equal(JSON.stringify(observed.summary).includes(receipt), false)
  assert.equal(JSON.stringify(prepared.summary).includes(receipt), false)
})

test('observe shows an existing draft to the model, but prepare re-reads and refuses without a deep link or send', async (t) => {
  const draft = 'KEEP-THIS-PROJECT-DRAFT'
  const h = await setup(t)
  await h.authorize()
  await h.runStage('start', input(h, 'h-draft'))
  h.state.tree = treeFor(draft, { project: null })

  const observed = await h.runStage('observe', input(h, 'h-draft'))
  const editor = observed.summary.editors.find(item => item.valueWritable === 'true')
  assert.equal(editor.valueBlank, false)
  assert.equal(editor.valueLength, draft.length)
  assert.equal(editor.valueMatchesReceipt, false)
  assert.equal(observed.image.attachment.attachmentId, 'att-1')

  await assert.rejects(() => h.runStage('prepare', input(h, 'h-draft')), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowDraft')
    assert.equal(error?.evidence?.phase, 'precheck')
    assert.equal(error?.evidence?.reason, 'draft-present')
    return true
  })
  assert.equal(h.state.urls.length, 1)
  assert.equal(h.state.invoked.length, 0)
  assert.equal(h.state.shots, 1)
  assert.equal(h.gate.lookup('h-draft'), null)
  assert.equal(h.outputs.join('\n').includes(draft), false)
})

test('the four stages are strictly ordered, scope-bound and separate from the legacy create path', async (t) => {
  const h = await setup(t)
  await h.authorize()

  await rejectsCode(() => h.runStage('observe', input(h, 'h1')), 'codexWindowChanged')
  await rejectsCode(() => h.runStage('prepare', input(h, 'h1')), 'codexWindowChanged')
  await rejectsCode(() => h.runStage('submit', input(h, 'h1')), 'codexWindowChanged')
  assert.equal(h.programs.length, 0)

  await h.runStage('start', input(h, 'h1'))
  assert.equal(h.programs.length, 2)
  assert.equal(h.state.urls.length, 1)
  await rejectsCode(() => h.runStage('start', input(h, 'h1')), 'codexWindowChanged')
  await rejectsCode(() => h.runStage('observe', input(h, 'h2')), 'codexWindowChanged')
  await rejectsCode(() => h.runStage('prepare', input(h, 'h1')), 'codexWindowChanged')
  await rejectsCode(() => h.runStage('submit', input(h, 'h1')), 'codexWindowChanged')
  assert.equal(h.programs.length, 2)
  assert.equal(h.state.urls.length, 1)

  await h.runStage('observe', input(h, 'h1'))
  await rejectsCode(() => h.runStage('observe', input(h, 'h1')), 'codexWindowChanged')
  await rejectsCode(() => h.runStage('prepare', input(h, 'h2')), 'codexWindowChanged')
  await rejectsCode(() => h.runStage('submit', input(h, 'h1')), 'codexWindowChanged')
  assert.equal(h.programs.length, 3)
  await rejectsCode(() => h.executor.raw.create({
    sessionId: 's1', project: h.root, handoffId: 'legacy-mixed', signal: new AbortController().signal,
  }), 'codexWindowChanged')

  await h.runStage('prepare', input(h, 'h1'))
  await rejectsCode(() => h.runStage('prepare', input(h, 'h1')), 'codexWindowChanged')
  await rejectsCode(() => h.runStage('submit', input(h, 'h2')), 'codexWindowChanged')

  const created = await h.runStage('submit', input(h, 'h1'))
  assert.equal(created.phase, 'created')
  assert.deepEqual(h.state.invoked, ['1/4'])
  assert.equal(h.state.urls.length, 2)
  await rejectsCode(() => h.runStage('submit', input(h, 'h1')), 'codexWindowDuplicate')
  assert.deepEqual(h.state.invoked, ['1/4'])
})

test('a missing native image block or repeated screenshot failures are refused without advancing or repeating the open', async (t) => {
  const h = await setup(t)
  await h.authorize()
  await h.runStage('start', input(h, 'h-no-image'))
  h.state.omitImage = true
  await rejectsCode(() => h.runStage('observe', input(h, 'h-no-image')), 'codexWindowOutput')
  assert.equal(h.state.urls.length, 1)
  assert.equal(h.state.invoked.length, 0)
  await rejectsCode(() => h.runStage('prepare', input(h, 'h-no-image')), 'codexWindowChanged')
  await rejectsCode(() => h.runStage('observe', input(h, 'h-no-image')), 'codexWindowChanged')
  assert.equal(h.programs.length, 3)
  assert.equal(h.state.urls.length, 1)

  const failed = await setup(t)
  await failed.authorize()
  await failed.runStage('start', input(failed, 'h-shot-failed'))
  failed.state.screenshotFailure = true
  await assert.rejects(() => failed.runStage('observe', input(failed, 'h-shot-failed')), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowWindow')
    assert.deepEqual(error?.diagnostic?.params, ['window-capture-failed'])
    assert.equal(error?.evidence?.phase, 'precheck')
    return true
  })
  assert.equal(failed.state.invoked.length, 0)
  assert.equal(failed.state.urls.length, 1)
  assert.equal(failed.clockState.mono, 12000)
  assert.ok(failed.state.shots > 1)
  await rejectsCode(() => failed.runStage('observe', input(failed, 'h-shot-failed')), 'codexWindowChanged')
  assert.equal(failed.state.urls.length, 1)
})

test('submit re-reads text, target and window; any change sends nothing and freezes the journal as unknown', async (t) => {
  const changedText = await setup(t)
  await changedText.authorize()
  await changedText.runStage('start', input(changedText, 'h-text'))
  await changedText.runStage('observe', input(changedText, 'h-text'))
  await changedText.runStage('prepare', input(changedText, 'h-text'))
  changedText.state.tree = treeFor('CHANGED-RECEIPT-TEXT')
  await assert.rejects(() => changedText.runStage('submit', input(changedText, 'h-text')),
    error => error?.diagnostic?.code === 'codexWindowTree')
  assert.deepEqual(changedText.state.invoked, [])
  assert.equal(changedText.gate.lookup('h-text').phase, 'unknown')
  const beforeRetry = changedText.programs.length
  await rejectsCode(() => changedText.runStage('submit', input(changedText, 'h-text')), 'codexWindowUnknown')
  assert.equal(changedText.programs.length, beforeRetry)
  assert.deepEqual(changedText.state.invoked, [])

  const changedSend = await setup(t)
  await changedSend.authorize()
  await changedSend.runStage('start', input(changedSend, 'h-send'))
  await changedSend.runStage('observe', input(changedSend, 'h-send'))
  await changedSend.runStage('prepare', input(changedSend, 'h-send'))
  changedSend.state.tree = treeFor(receipt, { sendId: '1/5' })
  await assert.rejects(() => changedSend.runStage('submit', input(changedSend, 'h-send')),
    error => error?.diagnostic?.code === 'codexWindowTree')
  assert.deepEqual(changedSend.state.invoked, [])
  assert.equal(changedSend.gate.lookup('h-send').phase, 'unknown')

  const changedWindow = await setup(t)
  await changedWindow.authorize()
  await changedWindow.runStage('start', input(changedWindow, 'h-window'))
  await changedWindow.runStage('observe', input(changedWindow, 'h-window'))
  await changedWindow.runStage('prepare', input(changedWindow, 'h-window'))
  changedWindow.state.windows.push({
    windowId: 'w2', title: 'Codex', isOnScreen: true, bounds: { width: 800, height: 600 },
  })
  await assert.rejects(() => changedWindow.runStage('submit', input(changedWindow, 'h-window')),
    error => error?.diagnostic?.code === 'codexWindowWindow')
  assert.deepEqual(changedWindow.state.invoked, [])
  assert.equal(changedWindow.gate.lookup('h-window').phase, 'unknown')
})

test('the sanitized focus fixture replays through start, observe, prepare and one submit without any leak', async (t) => {
  const h = await setup(t, { prefilledTree: focusFixture })
  await h.authorize()

  await h.runStage('start', input(h, 'h-focus'))
  const observed = await h.runStage('observe', input(h, 'h-focus'))
  assert.equal(observed.image.attachment.attachmentId, 'att-1')

  const prepared = await h.runStage('prepare', input(h, 'h-focus'))
  assert.equal(prepared.image.attachment.attachmentId, 'att-2')
  assert.equal(prepared.summary.parse.ok, true)
  assert.equal(prepared.summary.receipt.exactEditorCount, 1)
  assert.equal(prepared.summary.project.composerHasLabel, true)
  assert.equal(prepared.summary.project.matched, true)
  assert.equal(h.state.invoked.length, 0)

  const submitProgram = buildCodexDesktopSubmitStageProgram(APP, receipt, 'DART', {
    windowId: 'w1', editorId: '1/193', sendId: '1/204',
  })
  assert.ok(submitProgram.includes('"editorId":"1/193"'))
  assert.ok(submitProgram.includes('"sendId":"1/204"'))

  const created = await h.runStage('submit', input(h, 'h-focus'))
  assert.equal(created.phase, 'created')
  assert.deepEqual(h.state.invoked, ['1/204'])
  assert.equal(h.gate.lookup('h-focus').phase, 'created')
  assert.equal(h.state.shots, 2)
  const sent = h.outputs.join('\n')
  assert.equal(sent.includes(receipt), false)
  assert.equal(sent.includes('C:\\secret'), false)
})

test('submit refuses a duplicate receipt that appeared after prepare before any journal entry or CUA call', async (t) => {
  const h = await setup(t)
  await h.authorize()
  await h.runStage('start', input(h, 'h-dup'))
  await h.runStage('observe', input(h, 'h-dup'))
  await h.runStage('prepare', input(h, 'h-dup'))
  h.state.matches = ['thread-existing']
  const before = h.programs.length
  await rejectsCode(() => h.runStage('submit', input(h, 'h-dup')), 'codexWindowDuplicate')
  assert.equal(h.gate.lookup('h-dup'), null)
  assert.equal(h.programs.length, before)
  assert.deepEqual(h.state.invoked, [])
  assert.equal(h.state.shots, 2)
})

test('submit rechecks cancellation after the last catalog read and before the journal can be written', async (t) => {
  const h = await setup(t)
  await h.authorize()
  await h.runStage('start', input(h, 'h-cancel'))
  await h.runStage('observe', input(h, 'h-cancel'))
  await h.runStage('prepare', input(h, 'h-cancel'))
  const controller = new AbortController()
  h.state.onMatches = () => { controller.abort() }
  const before = h.programs.length
  await assert.rejects(
    () => h.runStage('submit', { ...input(h, 'h-cancel'), signal: controller.signal }),
    error => error?.name === 'AbortError')
  assert.equal(h.gate.lookup('h-cancel'), null)
  assert.equal(h.programs.length, before)
  assert.deepEqual(h.state.invoked, [])
})

test('start timestamps the real open, waits 2s before reading, retries focus/tree delays and returns only startedAt', async (t) => {
  const h = await setup(t, {
    onTreeRead: ({ readIndex }) => {
      if (readIndex === 1) throw new Error('simulated tree not ready')
      if (readIndex === 2) return treeFor('', { project: 'DART', focused: false })
      return undefined
    },
  })
  await h.authorize()
  h.advanceClock(5000)
  const expectedStartedAt = new Date(Date.parse('2026-12-28T00:00:00.000Z') + 5000).toISOString()

  const started = await h.runStage('start', input(h, 'h-delayed-start'))
  assert.deepEqual(started, { startedAt: expectedStartedAt })
  assert.equal('image' in started, false)
  assert.equal(h.state.openTimes.length, 1)
  assert.equal(h.state.openTimes[0], 5000)
  assert.equal(new URL(h.state.urls[0]).searchParams.has('prompt'), false)
  assert.equal(new URL(h.state.urls[0]).searchParams.get('path').toLowerCase(), h.root.toLowerCase())
  assert.deepEqual(h.state.treeReadTimes, [7000, 7500, 8000])
  assert.deepEqual(h.clockState.sleeps, [
    { at: 5000, ms: 2000 },
    { at: 7000, ms: 500 },
    { at: 7500, ms: 500 },
  ])
  assert.equal(h.clockState.mono, 8000)
  assert.equal(h.state.shots, 0)
  assert.equal(h.state.invoked.length, 0)
  assert.equal(h.programs.length, 4)
  assert.ok(h.programs[0].includes('DSH_CODEX_STAGE_START_GUARD '))
  assert.equal(h.programs.filter(code => code.includes('DSH_CODEX_STAGE_START ')).length, 3)

  const before = {
    urls: h.state.urls.length,
    reads: h.state.treeReadTimes.length,
    programs: h.programs.length,
  }
  await rejectsCode(() => h.runStage('start', input(h, 'h-delayed-start')), 'codexWindowChanged')
  assert.equal(h.state.urls.length, before.urls)
  assert.equal(h.state.treeReadTimes.length, before.reads)
  assert.equal(h.programs.length, before.programs)
})

test('start retries read-only focus failures until the 10s deadline, then fails once without reopening', async (t) => {
  const h = await setup(t, {
    onTreeRead: () => treeFor('', { project: 'DART', focused: false }),
  })
  await h.authorize()

  await assert.rejects(() => h.runStage('start', input(h, 'h-start-fail')), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowTree')
    assert.deepEqual(error?.diagnostic?.params, ['editor-not-focused'])
    assert.equal(error?.evidence?.phase, 'precheck')
    assert.equal(error?.evidence?.reason, 'editor-not-focused')
    assert.equal(error?.evidence?.startedAt, '2026-12-28T00:00:00.000Z')
    return true
  })
  assert.equal(h.clockState.mono, 10000)
  assert.equal(h.state.treeReadTimes.length, 17)
  assert.equal(h.state.treeReadTimes[0], 2000)
  assert.equal(h.state.treeReadTimes.at(-1), 10000)
  assert.equal(h.state.urls.length, 1)
  assert.equal(h.state.openTimes[0], 0)
  assert.equal(h.state.shots, 0)
  assert.equal(h.state.invoked.length, 0)
  assert.equal(h.programs.length, 18)
  assert.equal(h.gate.lookup('h-start-fail'), null)

  const before = {
    urls: h.state.urls.length,
    reads: h.state.treeReadTimes.length,
    programs: h.programs.length,
  }
  await rejectsCode(() => h.runStage('start', input(h, 'h-start-fail')), 'codexWindowChanged')
  assert.equal(h.state.urls.length, before.urls)
  assert.equal(h.state.treeReadTimes.length, before.reads)
  assert.equal(h.programs.length, before.programs)
})

test('start retries an existing draft read-only until 10s, preserves it and never types or submits', async (t) => {
  const draft = 'KEEP-THIS-PROJECT-DRAFT'
  const h = await setup(t, { tree: treeFor(draft, { project: 'DART' }) })
  await h.authorize()

  await assert.rejects(() => h.runStage('start', input(h, 'h-existing-draft')), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowDraft')
    assert.deepEqual(error?.diagnostic?.params, ['draft-present'])
    assert.equal(error?.evidence?.phase, 'precheck')
    assert.equal(error?.evidence?.reason, 'draft-present')
    assert.equal(error?.evidence?.startedAt, '2026-12-28T00:00:00.000Z')
    return true
  })
  assert.equal(h.clockState.mono, 10000)
  assert.equal(h.clockState.sleeps[0].at, 0)
  assert.equal(h.clockState.sleeps[0].ms, 2000)
  assert.equal(h.clockState.sleeps.length, 17)
  assert.equal(h.clockState.sleeps.at(-1).at, 9500)
  assert.equal(h.clockState.sleeps.at(-1).ms, 500)
  assert.equal(h.state.urls.length, 1)
  assert.equal(h.state.treeReadTimes.length, 17)
  assert.equal(h.state.treeReadTimes[0], 2000)
  assert.equal(h.state.treeReadTimes.at(-1), 10000)
  assert.equal(h.state.shots, 0)
  assert.equal(h.state.invoked.length, 0)
  assert.equal(h.programs.length, 18)
  assert.equal(h.outputs.join('\n').includes(draft), false)
  for (const code of h.programs) {
    assert.equal(/pressKey|\.click\(|\.typeText\(|\.paste\(|setValue|sendKeyEvent/.test(code), false)
  }

  const before = { urls: h.state.urls.length, programs: h.programs.length }
  await rejectsCode(() => h.runStage('start', input(h, 'h-existing-draft')), 'codexWindowChanged')
  assert.equal(h.state.urls.length, before.urls)
  assert.equal(h.programs.length, before.programs)
  assert.equal(h.state.invoked.length, 0)
})

test('start retries prefill-already-present read-only until 10s, preserves it and never reopens the draft', async (t) => {
  const h = await setup(t, { tree: treeFor(receipt, { project: 'DART' }) })
  await h.authorize()

  await assert.rejects(() => h.runStage('start', input(h, 'h-already-prefilled')), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowDraft')
    assert.deepEqual(error?.diagnostic?.params, ['prefill-already-present'])
    assert.equal(error?.evidence?.phase, 'precheck')
    assert.equal(error?.evidence?.reason, 'prefill-already-present')
    assert.equal(error?.evidence?.startedAt, '2026-12-28T00:00:00.000Z')
    return true
  })
  assert.equal(h.clockState.mono, 10000)
  assert.equal(h.clockState.sleeps.length, 17)
  assert.deepEqual(h.clockState.sleeps[0], { at: 0, ms: 2000 })
  assert.deepEqual(h.clockState.sleeps.at(-1), { at: 9500, ms: 500 })
  assert.equal(h.state.urls.length, 1)
  assert.equal(h.state.treeReadTimes.length, 17)
  assert.equal(h.state.treeReadTimes[0], 2000)
  assert.equal(h.state.treeReadTimes.at(-1), 10000)
  assert.equal(h.state.invoked.length, 0)
  assert.equal(h.programs.length, 18)

  const before = { urls: h.state.urls.length, programs: h.programs.length }
  await rejectsCode(() => h.runStage('start', input(h, 'h-already-prefilled')), 'codexWindowChanged')
  assert.equal(h.state.urls.length, before.urls)
  assert.equal(h.programs.length, before.programs)
})

test('a window change is retried read-only until 10s without rebinding or reopening the prefill link', async (t) => {
  const h = await setup(t, {
    onOpenUrl: (url, state) => {
      if (new URL(url).searchParams.has('prompt')) {
        state.windows.splice(0, state.windows.length, {
          windowId: 'w2', title: 'Codex', isOnScreen: true, bounds: { width: 800, height: 600 },
        })
      }
    },
  })
  await h.authorize()
  await h.runStage('start', input(h, 'h-window-change'))
  await h.runStage('observe', input(h, 'h-window-change'))

  await assert.rejects(() => h.runStage('prepare', input(h, 'h-window-change')), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowWindow')
    assert.deepEqual(error?.diagnostic?.params, ['window-changed'])
    assert.equal(error?.evidence?.phase, 'prefill')
    assert.equal(error?.evidence?.reason, 'window-changed')
    return true
  })
  assert.equal(h.clockState.mono, 12000)
  assert.deepEqual(h.state.openTimes, [0, 2000])
  assert.equal(h.state.urls.length, 2)
  assert.equal(h.state.treeReadTimes.length, 3)
  assert.equal(h.state.treeReadTimes.at(-1), 2000)
  assert.equal(h.state.shots, 1)
  assert.equal(h.programs.length, 21)
  assert.equal(h.state.windows[0].windowId, 'w2')
  assert.deepEqual(h.state.invoked, [])
  assert.equal(h.gate.lookup('h-window-change'), null)

  const before = { urls: h.state.urls.length, programs: h.programs.length }
  await rejectsCode(() => h.runStage('prepare', input(h, 'h-window-change')), 'codexWindowChanged')
  assert.equal(h.state.urls.length, before.urls)
  assert.equal(h.programs.length, before.programs)
  assert.equal(h.state.windows[0].windowId, 'w2')
  assert.deepEqual(h.state.invoked, [])
})

test('prefill waits 2s after its single deep link, retries a transient focus failure and returns the successful image once', async (t) => {
  let prefillReads = 0
  const h = await setup(t, {
    onTreeRead: ({ state }) => {
      if (state.urls.length === 2 && new URL(state.urls[1]).searchParams.has('prompt')) {
        prefillReads += 1
        if (prefillReads === 1) return treeFor(receipt, { project: 'DART', focused: false })
        return treeFor(receipt, { project: 'DART', focused: true })
      }
      return undefined
    },
  })
  await h.authorize()
  await h.runStage('start', input(h, 'h-slow-prefill'))
  await h.runStage('observe', input(h, 'h-slow-prefill'))

  const prepared = await h.runStage('prepare', input(h, 'h-slow-prefill'))
  assert.equal(prepared.image.type, 'image')
  assert.equal(prepared.image.attachment.attachmentId, 'att-2')
  assert.equal(prepared.summary.receipt.exactEditorCount, 1)
  assert.equal(h.state.urls.length, 2)
  assert.deepEqual(h.state.openTimes, [0, 2000])
  assert.deepEqual(h.state.treeReadTimes, [2000, 2000, 2000, 4000, 4500])
  assert.deepEqual(h.clockState.sleeps, [
    { at: 0, ms: 2000 },
    { at: 2000, ms: 2000 },
    { at: 4000, ms: 500 },
  ])
  assert.equal(h.clockState.mono, 4500)
  assert.equal(prefillReads, 2)
  assert.equal(h.state.shots, 2)
  assert.deepEqual(h.state.invoked, [])

  const before = { urls: h.state.urls.length, programs: h.programs.length }
  await rejectsCode(() => h.runStage('prepare', input(h, 'h-slow-prefill')), 'codexWindowChanged')
  assert.equal(h.state.urls.length, before.urls)
  assert.equal(h.programs.length, before.programs)
  assert.deepEqual(h.state.invoked, [])
})

test('prefill retries read-only target failures until the 10s deadline without opening a second deep link', async (t) => {
  const h = await setup(t, { prefilledTree: treeFor(receipt, { project: 'DART', focused: false }) })
  await h.authorize()
  await h.runStage('start', input(h, 'h-prefill-fail'))
  await h.runStage('observe', input(h, 'h-prefill-fail'))

  await assert.rejects(() => h.runStage('prepare', input(h, 'h-prefill-fail')), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowTree')
    assert.deepEqual(error?.diagnostic?.params, ['editor-not-focused'])
    assert.equal(error?.evidence?.phase, 'prefill')
    assert.equal(error?.evidence?.reason, 'editor-not-focused')
    return true
  })
  assert.equal(h.clockState.mono, 12000)
  assert.equal(h.state.urls.length, 2)
  assert.deepEqual(h.state.openTimes, [0, 2000])
  assert.equal(h.state.treeReadTimes[0], 2000)
  assert.equal(h.state.treeReadTimes.at(-1), 12000)
  assert.deepEqual(h.state.invoked, [])
  assert.equal(h.gate.lookup('h-prefill-fail'), null)

  const before = { urls: h.state.urls.length, programs: h.programs.length }
  await rejectsCode(() => h.runStage('prepare', input(h, 'h-prefill-fail')), 'codexWindowChanged')
  assert.equal(h.state.urls.length, before.urls)
  assert.equal(h.programs.length, before.programs)
  assert.deepEqual(h.state.invoked, [])
})

test('revocation blocks start before CUA, and a mid-wait revoke refuses success without allowing a retry open', async (t) => {
  const revoked = await setup(t)
  await revoked.authorize()
  revoked.gate.revoke('window-a')
  await rejectsCode(() => revoked.runStage('start', input(revoked, 'h-revoked')), 'codexWindowRequired')
  assert.equal(revoked.state.urls.length, 0)
  assert.equal(revoked.programs.length, 0)
  assert.equal(revoked.clockState.mono, 0)

  const h = await setup(t)
  await h.authorize()
  h.clockState.onSleep = () => { h.gate.revoke('window-a') }
  await rejectsCode(() => h.runStage('start', input(h, 'h-mid-revoke')), 'codexWindowRequired')
  assert.equal(h.state.urls.length, 1)
  assert.equal(h.programs.length, 2)
  assert.equal(h.state.shots, 0)
  assert.equal(h.state.invoked.length, 0)
  const before = { urls: h.state.urls.length, programs: h.programs.length }
  await rejectsCode(() => h.runStage('start', input(h, 'h-mid-revoke')), 'codexWindowRequired')
  assert.equal(h.state.urls.length, before.urls)
  assert.equal(h.programs.length, before.programs)
})

test('a lock screen after the open stops start immediately and still reports the ISO open time', async (t) => {
  const h = await setup(t, {
    onOpenUrl: (_url, state) => { state.sessionLocked = true },
  })
  await h.authorize()

  await assert.rejects(() => h.runStage('start', input(h, 'h-locked')), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowPrepare')
    assert.deepEqual(error?.diagnostic?.params, ['DESKTOP_NOT_UNLOCKED'])
    assert.equal(error?.evidence?.startedAt, '2026-12-28T00:00:00.000Z')
    return true
  })
  assert.equal(h.clockState.mono, 2000)
  assert.deepEqual(h.clockState.sleeps, [{ at: 0, ms: 2000 }])
  assert.equal(h.state.urls.length, 1)
  assert.equal(h.state.treeReadTimes.length, 0)
  assert.equal(h.programs.length, 2)
  assert.equal(h.state.invoked.length, 0)

  const before = { urls: h.state.urls.length, programs: h.programs.length }
  await rejectsCode(() => h.runStage('start', input(h, 'h-locked')), 'codexWindowChanged')
  assert.equal(h.state.urls.length, before.urls)
  assert.equal(h.programs.length, before.programs)
})

test('cancellation during the start or prefill quiet period aborts read-only waits without repeating the deep link', async (t) => {
  const start = await setup(t)
  await start.authorize()
  const startController = new AbortController()
  start.clockState.onSleep = () => { startController.abort() }
  await assert.rejects(
    () => start.runStage('start', { ...input(start, 'h-cancel-start'), signal: startController.signal }),
    error => error?.name === 'AbortError')
  assert.equal(start.state.urls.length, 1)
  assert.equal(start.state.treeReadTimes.length, 0)
  assert.equal(start.programs.length, 1)
  assert.equal(start.state.invoked.length, 0)
  const beforeStart = { urls: start.state.urls.length, programs: start.programs.length }
  await rejectsCode(() => start.runStage('start', input(start, 'h-cancel-start')), 'codexWindowChanged')
  assert.equal(start.state.urls.length, beforeStart.urls)
  assert.equal(start.programs.length, beforeStart.programs)

  const prefill = await setup(t)
  await prefill.authorize()
  await prefill.runStage('start', input(prefill, 'h-cancel-prefill'))
  await prefill.runStage('observe', input(prefill, 'h-cancel-prefill'))
  const prefillController = new AbortController()
  prefill.clockState.onSleep = () => { prefillController.abort() }
  await assert.rejects(
    () => prefill.runStage('prepare', { ...input(prefill, 'h-cancel-prefill'), signal: prefillController.signal }),
    error => error?.name === 'AbortError')
  assert.equal(prefill.state.urls.length, 2)
  assert.equal(prefill.state.treeReadTimes.length, 3)
  assert.deepEqual(prefill.state.invoked, [])
  const beforePrefill = { urls: prefill.state.urls.length, programs: prefill.programs.length }
  await rejectsCode(() => prefill.runStage('prepare', input(prefill, 'h-cancel-prefill')), 'codexWindowChanged')
  assert.equal(prefill.state.urls.length, beforePrefill.urls)
  assert.equal(prefill.programs.length, beforePrefill.programs)
  await rejectsCode(() => prefill.runStage('submit', input(prefill, 'h-cancel-prefill')), 'codexWindowChanged')
  assert.deepEqual(prefill.state.invoked, [])
})

test('P7 stage programs only read the bound window, inspect its screenshot and keep invoke out of read-only stages', () => {
  const startGuard = buildCodexDesktopStartGuardProgram(APP)
  const start = buildCodexDesktopStartStageProgram(APP, receipt, 'DART')
  const observe = buildCodexDesktopObserveStageProgram(APP, receipt, 'DART')
  const precheck = buildCodexDesktopPrecheckStageProgram(APP, receipt, 'DART', 'w1')
  const prefill = buildCodexDesktopPrefillStageProgram(APP, receipt, 'DART', 'w1')
  const submit = buildCodexDesktopSubmitStageProgram(APP, receipt, 'DART', {
    windowId: 'w1', editorId: '1/193', sendId: '1/204',
  })
  for (const code of [startGuard, start, observe, precheck, prefill, submit]) {
    assert.equal(/pressKey|\.click\(|\.typeText\(|\.paste\(|setValue|sendKeyEvent|activate\(|launchApp\(/.test(code), false)
    assert.equal(code.includes('codex://'), false)
  }
  assert.equal(startGuard.includes('getAccessibilityTree'), false)
  assert.equal(startGuard.includes('.getScreenshot()'), false)
  assert.equal(startGuard.includes('.invoke('), false)

  for (const code of [start, observe, precheck, prefill, submit]) {
    assert.equal(code.includes('getAccessibilityTree'), true)
    assert.equal(code.includes('visible.length !== 1'), true)
  }
  assert.equal(start.includes('checkCodexDesktopObservation'), true)
  assert.equal(start.includes('checkCodexDesktopPrefill'), true)
  assert.equal(start.includes('.getScreenshot()'), false)
  assert.equal(start.includes('.invoke('), false)

  assert.equal(observe.includes('checkCodexDesktopObservation'), true)
  assert.equal(observe.includes('.getScreenshot()'), true)
  assert.equal(observe.includes('inspect(shot)'), true)
  assert.equal(observe.includes('.invoke('), false)
  assert.equal(observe.includes('checkCodexDesktopPrefill'), false)
  assert.equal(observe.includes('draft-present'), false)

  assert.equal(precheck.includes('checkCodexDesktopPrefill'), true)
  assert.equal(precheck.includes('.getScreenshot()'), false)
  assert.equal(precheck.includes('.invoke('), false)

  assert.equal(prefill.includes('selectCodexDesktopTarget'), true)
  assert.equal(prefill.includes('.getScreenshot()'), true)
  assert.equal(prefill.includes('inspect(shot)'), true)
  assert.equal(prefill.includes('.invoke('), false)

  assert.equal(submit.includes('selectCodexDesktopTarget'), true)
  assert.equal(submit.includes('.getScreenshot()'), false)
  assert.equal(submit.includes('.invoke(TARGET.sendId)'), true)
})
