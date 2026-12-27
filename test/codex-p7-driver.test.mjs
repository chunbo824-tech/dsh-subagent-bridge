import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexWindowFor } from '../lib/server/codex-window.js'
import { createCodexDesktopExecutor } from '../lib/server/codex-desktop.js'
import { resolveSettings } from '../lib/server/settings.js'
import { withTurnCua } from '../lib/server/codex-cua.js'

const APP = 'test-codex-app'
const receipt = resolveSettings({}).codexDesktop.receiptText
const filler = 'A'.repeat(4000)

async function rejectsCode(run, code) {
  await assert.rejects(async () => { await run() }, (error) => {
    assert.equal(error?.diagnostic?.code, code, error?.message)
    return true
  })
}

function tree(editor, composerLabel = 'DART', extra = []) {
  return [
    '- [1/1] Window "Codex"',
    '  - [1/2] Button "DART"',
    '  - [1/9] Group "Composer"',
    ...(composerLabel === null ? [] : [`    - [1/6] ComboBox ${JSON.stringify(composerLabel)}`]),
    `    - [1/3] Edit focused valueWritable=true "Message" = ${JSON.stringify(editor)} patterns=["Value"]`,
    '    - [1/4] Button "Send" patterns=["Invoke"]',
    `  - [1/8] Text "SECRET_CHAT_CANARY" = "SECRET_CHAT_CANARY ${filler}"`,
    ...extra,
  ].join('\n')
}

async function setup(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-p7-driver-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = await realpath(dir)
  const agent = { id: 's1', status: 'idle', session: { header: { cwd: root } } }
  const agents = new Map([['s1', agent]])
  const asked = []
  const state = { mode: 'blank' }
  const treeReads = { prepare: 0, inspect: 0, submit: 0 }
  let currentStage = ''
  const blank = options.blank ?? tree('')
  const prefilled = options.prefilled ?? tree(receipt)
  const windows = options.windows === 2
    ? [
      { windowId: 'w1', title: 'Codex', isOnScreen: true, bounds: { width: 800, height: 600 } },
      { windowId: 'w2', title: 'Codex', isOnScreen: true, bounds: { width: 800, height: 600 } },
    ]
    : [{ windowId: 'w1', title: 'Codex', isOnScreen: true, bounds: { width: 800, height: 600 } }]
  const invoked = []
  const openUrls = []
  const programs = []
  const outputs = []

  const cua = {
    async getCapabilities() {
      return { platform: 'windows', sessionLocked: false, methods: ['getApp', 'listApps'] }
    },
    async listApps() { return [{ id: APP, displayName: 'ChatGPT' }] },
    async getApp(id) {
      assert.equal(id, APP)
      return {
        async getWindows() { return windows },
        async getWindow() {
          return {
            async getAccessibilityTree(treeOptions) {
              assert.equal(treeOptions.details, true)
              treeReads[currentStage] += 1
              if (currentStage === 'inspect' && options.failSecondTreeRead && treeReads.inspect === 2) {
                throw new Error('simulated second tree read failure')
              }
              return state.mode === 'prefilled' ? prefilled : blank
            },
            async invoke(sendId) {
              invoked.push(sendId)
              if (options.invokeThrows) throw new Error('simulated invoke failure')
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
      const local = []
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
      currentStage = args.code.includes('DSH_CODEX_PREPARE ')
        ? 'prepare'
        : args.code.includes('DSH_CODEX_INSPECT ') ? 'inspect' : 'submit'
      const run = new AsyncFunction('cua', 'inspect', args.code)
      await run(cua, value => local.push(String(value)))
      const text = local.join('\n')
      programs.push(args.code)
      outputs.push(text)
      return {
        results: [{ callId: call.id, result: { isError: false, content: [{ type: 'text', text }] } }],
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
            asked.push(request)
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
    async matches() { return [] },
    async waitForNew() { return 'thread-new' },
    async lookup(id, project, text) {
      return {
        id,
        projectId: 'proj-dart',
        cwdMatches: true,
        projectMatches: true,
        firstUserMessageMatches: true,
        threadSource: 'user',
        title: 'SECRET_THREAD_TITLE_CANARY',
        createdAt: 1,
        updatedAt: 2,
      }
    },
  }
  const openUrl = options.openUrl ?? (async url => {
    openUrls.push(url)
    state.mode = 'prefilled'
  })
  const executor = createCodexDesktopExecutor(host, gate, settings, {
    catalog,
    openUrl,
  })
  const boundExecutor = {
    create: input => withTurnCua(agent, input.signal ?? new AbortController().signal, () => executor.create(input)),
  }
  return {
    root, agent, asked, invoked, openUrls, programs, outputs, state, gate, executor: boundExecutor,
    treeReads,
    async authorize() {
      await gate.authorize('window-a', { sessionId: 's1', project: root })
      await executor.authorizeReceipt({ sessionId: 's1', project: root })
    },
  }
}

test('CUA parses the tree itself, returns only sanitized evidence plus target ids, and invokes once', async (t) => {
  const h = await setup(t)
  await h.authorize()
  const created = await h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'h-success' })
  assert.equal(created.phase, 'created')
  assert.equal(created.threadId, 'thread-new')
  assert.equal(h.openUrls.length, 1)
  assert.equal(new URL(h.openUrls[0]).searchParams.get('prompt'), receipt)
  assert.equal(new URL(h.openUrls[0]).searchParams.get('path').toLowerCase(), h.root.toLowerCase())
  assert.deepEqual(h.invoked, ['1/4'])
  assert.equal(h.programs.length, 3)

  const sent = h.outputs.join('\n')
  assert.equal(sent.includes('SECRET_CHAT_CANARY'), false)
  assert.equal(sent.includes('A'.repeat(200)), false)
  assert.equal(sent.includes(receipt), false)
  assert.equal(sent.includes('SECRET_THREAD_TITLE_CANARY'), false)
  assert.ok(sent.length < 4000)
  for (const code of h.programs) {
    assert.equal(/pressKey|Enter|\.click\(|\.typeText\(|\.paste\(|setValue|sendKeyEvent/.test(code), false)
    assert.equal(code.includes('getAccessibilityTree'), true)
  }
  const submits = h.programs.filter(code => code.includes('DSH_CODEX_SUBMIT'))
  assert.equal(submits.length, 1)
  assert.equal((submits[0].match(/\.invoke\(/g) || []).length, 1)
  assert.equal(h.gate.lookup('h-success').phase, 'created')
})

test('a non-blank composer draft is refused before the deep link and never overwritten', async (t) => {
  const h = await setup(t, { blank: tree('KEEP-THIS-PROJECT-DRAFT') })
  await h.authorize()
  await assert.rejects(() => h.executor.create({
    sessionId: 's1', project: h.root, handoffId: 'h-draft',
  }), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowDraft')
    assert.equal(error?.evidence?.phase, 'precheck')
    assert.equal(error?.evidence?.reason, 'draft-present')
    assert.equal(error?.evidence?.observations.length, 1)
    assert.equal(error?.evidence?.observations[0].editors[0].valueLength, 'KEEP-THIS-PROJECT-DRAFT'.length)
    return true
  })
  assert.equal(h.openUrls.length, 0)
  assert.equal(h.invoked.length, 0)
  assert.equal(h.gate.lookup('h-draft'), null)
  assert.equal(h.outputs.join('\n').includes('KEEP-THIS-PROJECT-DRAFT'), false)
})

test('the post-prefill window needs a composer project label, one send control and one visible window', async (t) => {
  const noLabel = await setup(t, { prefilled: tree(receipt, null) })
  await noLabel.authorize()
  await assert.rejects(() => noLabel.executor.create({
    sessionId: 's1', project: noLabel.root, handoffId: 'h-no-label',
  }), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowProject')
    assert.equal(error?.evidence?.phase, 'prefill')
    assert.equal(error?.evidence?.reason, 'composer-project-context-missing')
    assert.equal(error?.evidence?.observations.length, 1)
    return true
  })
  assert.equal(noLabel.openUrls.length, 1)
  assert.equal(noLabel.invoked.length, 0)
  assert.equal(noLabel.gate.lookup('h-no-label'), null)

  const ambiguousSend = await setup(t, {
    prefilled: tree(receipt, 'DART', ['    - [1/5] Button "Send message" patterns=["Invoke"]']),
  })
  await ambiguousSend.authorize()
  await rejectsCode(() => ambiguousSend.executor.create({
    sessionId: 's1', project: ambiguousSend.root, handoffId: 'h-send',
  }), 'codexWindowTree')
  assert.equal(ambiguousSend.invoked.length, 0)
  assert.equal(ambiguousSend.gate.lookup('h-send'), null)

  const multiple = await setup(t, { windows: 2 })
  await multiple.authorize()
  await assert.rejects(() => multiple.executor.create({
    sessionId: 's1', project: multiple.root, handoffId: 'h-windows',
  }), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowWindow')
    assert.equal(error?.evidence?.phase, 'precheck')
    assert.equal(error?.evidence?.reason, 'window-ambiguous')
    return true
  })
  assert.equal(multiple.openUrls.length, 0)
  assert.equal(multiple.invoked.length, 0)
  assert.equal(multiple.gate.lookup('h-windows'), null)
})

test('an unconfirmed invoke freezes the journal as unknown and replay never runs CUA again', async (t) => {
  const h = await setup(t, { invokeThrows: true })
  await h.authorize()
  await rejectsCode(() => h.executor.create({
    sessionId: 's1', project: h.root, handoffId: 'h-unknown',
  }), 'codexWindowDispatch')
  assert.deepEqual(h.invoked, ['1/4'])
  assert.equal(h.gate.lookup('h-unknown').phase, 'unknown')
  const programs = h.programs.length
  await rejectsCode(() => h.executor.create({
    sessionId: 's1', project: h.root, handoffId: 'h-unknown',
  }), 'codexWindowUnknown')
  assert.equal(h.programs.length, programs)
  assert.deepEqual(h.invoked, ['1/4'])
})

test('inspect reads at most twice and keeps the first valid sanitized observation when the second read fails', async (t) => {
  const h = await setup(t, {
    openUrl: async () => {},
    failSecondTreeRead: true,
  })
  await h.authorize()
  await assert.rejects(() => h.executor.create({
    sessionId: 's1', project: h.root, handoffId: 'h-bounded-inspect',
  }), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowWindow')
    assert.deepEqual(error?.diagnostic?.params, ['receipt-prefill-not-found'])
    assert.equal(error?.evidence?.phase, 'prefill')
    assert.equal(error?.evidence?.reason, 'receipt-prefill-not-found')
    assert.equal(error?.evidence?.observations.length, 1)
    assert.equal(error?.evidence?.observations[0]?.parse?.ok, true)
    assert.equal(error?.evidence?.observations[0]?.receipt?.exactEditorCount, 0)
    return true
  })
  assert.equal(h.treeReads.prepare, 1)
  assert.equal(h.treeReads.inspect, 2)
  assert.equal(h.programs.filter(code => code.includes('DSH_CODEX_INSPECT ')).length, 1)
  assert.equal(h.invoked.length, 0)
  assert.equal(h.gate.lookup('h-bounded-inspect'), null)
  const output = h.outputs.join('\n')
  assert.equal(output.includes('SECRET_CHAT_CANARY'), false)
  assert.equal(output.includes(receipt), false)
})
