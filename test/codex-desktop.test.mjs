import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexWindowFor } from '../lib/server/codex-window.js'
import { createCodexDesktopExecutor } from '../lib/server/codex-desktop.js'
import { resolveSettings } from '../lib/server/settings.js'
import { withTurnCua } from '../lib/server/codex-cua.js'
import { dashboardRoute } from '../lib/server/dashboard.js'

const defaultReceipt = resolveSettings({}).codexDesktop.receiptText

async function rejectsCode(run, code) {
  await assert.rejects(async () => { await run() }, (error) => {
    assert.equal(error?.diagnostic?.code, code, error?.message)
    return true
  })
}

async function setup(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-codex-desktop-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = await realpath(dir)
  const other = join(root, 'other')
  await mkdir(other)
  const agent = {
    id: 's1',
    status: 'idle',
    session: { header: { cwd: root } },
  }
  const agents = new Map([['s1', agent]])
  const asked = []
  const host = {
    get(name) {
      if (name === 'agents') return { get: id => agents.get(id) }
      if (name === 'userQuestions' && options.hasQuestions !== false) {
        return {
          async ask(request) {
            asked.push(request)
            if (options.answer) return options.answer(request)
            return { answers: request.questions.map(q => ({ id: q.id, selected: [q.intent.approve] })) }
          },
        }
      }
      if (name === 'tools') return options.tools
      return undefined
    },
  }
  const settings = resolveSettings({
    workersFile: join(root, 'workers.json'),
    codexDesktop: {
      enabled: options.enabled !== false,
      projectRoots: options.projectRoots ?? [root],
      projectLabel: options.projectLabel ?? 'DART',
      appId: options.appId ?? 'test-codex-app',
    },
  })
  const state = {}
  const gate = codexWindowFor(host, state, settings)
  const prepared = []
  const created = []
  const driver = options.driver ?? (options.tools !== undefined ? undefined : {
    async prepare(input) {
      prepared.push(input)
      return {
        appId: 'test-codex-app',
        displayName: 'ChatGPT',
        windows: [{ windowId: 'w1', width: 800, height: 600 }],
        prefill: { ok: true, windowId: 'w1' },
      }
    },
    async inspect() {
      return { ok: true, target: { windowId: 'w1', editorId: '1/3', sendId: '1/4' }, treeBytes: 100 }
    },
    async submit(input) {
      created.push(input)
      return { windowId: 'w1', via: 'invoke', dispatched: true, treeBytes: 100 }
    },
  })
  const waited = []
  const lookedUp = []
  const catalog = options.catalog ?? {
    async matches() { return options.before ?? [] },
    async waitForNew(_project, _text, _before, _signal, _timeout) {
      waited.push(true)
      if (options.waitError) throw options.waitError
      return options.threadId ?? 'thread-new'
    },
    async lookup(id, project, text) {
      lookedUp.push({ id, project, text })
      return {
        id,
        projectId: 'proj-dart',
        cwdMatches: true,
        projectMatches: true,
        firstUserMessageMatches: true,
        threadSource: 'user',
        title: 'DART P7',
        createdAt: 1,
        updatedAt: 2,
      }
    },
    async selected() { return options.selected ?? true },
  }
  const urls = []
  const executor = createCodexDesktopExecutor(host, gate, settings, {
    driver,
    catalog,
    openUrl: async url => { urls.push(url) },
  })
  const boundExecutor = {
    create: input => withTurnCua(agent, input.signal ?? new AbortController().signal, () => executor.create(input)),
    authorizeReceipt: input => executor.authorizeReceipt(input),
    lookup: input => executor.lookup(input),
  }
  return { dir, root, other, agent, agents, host, state, settings, gate, executor: boundExecutor, asked, prepared, created, waited, lookedUp, urls }
}

function treeFor(receiptText, options = {}) {
  const project = options.project ?? 'DART'
  const sendName = options.sendName ?? 'Send'
  const editor = options.editor ?? receiptText
  const extra = options.extra ?? []
  return [
    '- [1/1] Window "Codex"',
    `  - [1/2] Button "${project}"`,
    '  - [1/9] Group "Composer"',
    `    - [1/6] ComboBox "${project}"`,
    `    - [1/3] Edit focused valueWritable=true "Message" = ${JSON.stringify(editor)} patterns=["Value"]`,
    ...(sendName === null ? [] : [`    - [1/4] Button "${sendName}" patterns=["Invoke"]`]),
    ...extra.map(line => `  ${line}`),
  ].join('\n')
}

async function authorizeBoth(h) {
  await h.gate.authorize('window-a', { sessionId: 's1', project: h.root })
  await h.executor.authorizeReceipt({ sessionId: 's1', project: h.root })
}

test('receipt text is a separate host-granted scope and survives only with its new-session grant', async (t) => {
  const h = await setup(t)
  await rejectsCode(() => h.executor.authorizeReceipt({ sessionId: 's1', project: h.root }), 'codexWindowRequired')
  assert.equal(h.asked.length, 0)
  await h.gate.authorize('window-a', { sessionId: 's1', project: h.root })
  const status = await h.executor.authorizeReceipt({ sessionId: 's1', project: h.root })
  assert.equal(h.asked.length, 2)
  const question = h.asked[1].questions[0]
  assert.notEqual(question.id, h.asked[0].questions[0].id)
  assert.ok(question.detail.includes(h.settings.codexDesktop.receiptText))
  assert.equal(question.intent.kind, 'approval')
  assert.equal(status.receipt.text, h.settings.codexDesktop.receiptText)
  assert.equal(status.receipt.action, 'codex-desktop/new-session-receipt')
  await h.executor.authorizeReceipt({ sessionId: 's1', project: h.root })
  assert.equal(h.asked.length, 2)
  h.gate.revoke('window-a')
  assert.equal(h.gate.status('window-a').receipt, undefined)
})

test('the executor accepts only a grant installed through the admitted owner route', async (t) => {
  const h = await setup(t)
  let owner = true
  const route = dashboardRoute(h.host, {}, undefined, h.state, h.settings,
    () => owner ? { peer: { id: 'owner-window-a', principal: { kind: 'owner' } } } : { peer: { id: 'viewer', principal: { kind: 'viewer' } } })
  const post = body => route.fetch(new Request('http://dsh.internal/api/subagent-bridge', {
    method: 'POST',
    headers: { 'x-bridge-panel': '1' },
    body: JSON.stringify({ action: 'codexWindow', args: body }),
  }))

  owner = false
  let response = await post({ action: 'authorize', sessionId: 's1', project: h.root })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).code, 'codexWindowAdmission')
  owner = true
  response = await post({ action: 'authorize', sessionId: 's1', project: h.root })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).grant.sessionId, 's1')
  assert.equal(h.gate.status('owner-window-a').grant.project.length > 0, true)

  await h.executor.authorizeReceipt({ sessionId: 's1', project: h.root })
  const result = await h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'owner-created' })
  assert.equal(result.phase, 'created')
  assert.equal(result.threadId, 'thread-new')
})

test('create preflight refuses missing receipt, duplicate and revoked scopes before any CUA call', async (t) => {
  const h = await setup(t)
  await h.gate.authorize('window-a', { sessionId: 's1', project: h.root })
  await rejectsCode(() => h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'h1' }),
    'codexWindowReceiptRequired')
  assert.equal(h.prepared.length, 0)
  assert.equal(h.created.length, 0)

  await h.executor.authorizeReceipt({ sessionId: 's1', project: h.root })
  const result = await h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'h1' })
  assert.equal(result.phase, 'created')
  assert.equal(result.threadId, 'thread-new')
  assert.equal(h.prepared.length, 1)
  assert.equal(h.created.length, 1)
  assert.equal(h.waited.length, 1)

  await rejectsCode(() => h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'h1' }),
    'codexWindowDuplicate')
  assert.equal(h.prepared.length, 1)
  assert.equal(h.created.length, 1)

  h.gate.revoke('window-a')
  await rejectsCode(() => h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'h2' }),
    'codexWindowRequired')
  assert.equal(h.prepared.length, 1)
  assert.equal(h.created.length, 1)
})

test('unknown creation is isolated in the journal and never reaches the desktop transport again', async (t) => {
  let sends = 0
  const h = await setup(t, {
    driver: {
      async prepare() {
        return {
          appId: 'test-codex-app', displayName: 'ChatGPT', windows: [],
          prefill: { ok: true, windowId: 'w1' },
        }
      },
      async inspect() { return { ok: true, target: { windowId: 'w1', editorId: '1/3', sendId: '1/4' } } },
      async submit() { sends += 1; throw new Error('isolated simulated disconnect') },
    },
  })
  await authorizeBoth(h)
  // Simulate the loss only in-process: one transport attempt, no network or real window.
  await rejectsCode(() => h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'lost' }),
    'codexWindowUnknown')
  assert.equal(sends, 1)
  await rejectsCode(() => h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'lost' }),
    'codexWindowUnknown')
  assert.equal(sends, 1)
  assert.equal(h.gate.lookup('lost').phase, 'unknown')
})

test('an unconfirmed invoke is frozen as unknown without any Enter fallback or replay', async (t) => {
  let submits = 0
  const h = await setup(t, {
    driver: {
      async prepare() {
        return {
          appId: 'test-codex-app', displayName: 'ChatGPT', windows: [],
          prefill: { ok: true, windowId: 'w1' },
        }
      },
      async inspect() { return { ok: true, target: { windowId: 'w1', editorId: '1/3', sendId: '1/4' } } },
      async submit() {
        submits += 1
        return { windowId: 'w1', via: 'invoke', dispatched: false, treeBytes: 100 }
      },
    },
  })
  await authorizeBoth(h)
  await rejectsCode(() => h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'unconfirmed' }),
    'codexWindowUnknown')
  assert.equal(submits, 1)
  await rejectsCode(() => h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'unconfirmed' }),
    'codexWindowUnknown')
  assert.equal(submits, 1)
})

test('the executor requires the canonical allowlisted project and the live DSH conversation cwd', async (t) => {
  const h = await setup(t)
  await authorizeBoth(h)
  await rejectsCode(() => h.executor.create({ sessionId: 's1', project: h.other, handoffId: 'other' }),
    'codexWindowProject')
  h.agents.set('s2', { id: 's2', status: 'idle', session: { header: { cwd: h.other } } })
  await h.gate.authorize('window-b', { sessionId: 's2', project: h.root })
  await rejectsCode(() => h.executor.authorizeReceipt({ sessionId: 's2', project: h.root }),
    'codexWindowBinding')
  assert.equal(h.prepared.length, 0)
})

test('default DSH Computer Use driver submits a fixed prefilled codex deep link and consumes the thread by catalog proof', async (t) => {
  const executed = []
  const tools = {
    getAll: () => [{ name: 'cua_run_code' }],
    async execute(input) {
      const call = input.calls[0]
      executed.push({ name: call.name, agent: input.agent, args: JSON.parse(call.arguments) })
      const code = JSON.parse(call.arguments).code
      const text = code.includes('DSH_CODEX_PREPARE')
        ? 'DSH_CODEX_PREPARE ' + JSON.stringify({
          appId: 'test-codex-app', displayName: 'ChatGPT',
          windows: [{ windowId: 'w1', width: 800, height: 600 }],
          prefill: { ok: true, windowId: 'w1' },
        })
        : code.includes('DSH_CODEX_INSPECT')
          ? 'DSH_CODEX_INSPECT ' + JSON.stringify({
            ok: true,
            target: { windowId: 'w1', editorId: '1/3', sendId: '1/4' },
            treeBytes: 123,
          })
          : 'DSH_CODEX_SUBMIT ' + JSON.stringify({
            ok: true, windowId: 'w1', via: 'invoke', dispatched: true, treeBytes: 123,
          })
      return { results: [{ callId: call.id, result: { isError: false, content: [{ type: 'text', text }] } }], additionalContexts: [], concluded: false }
    },
  }
  const h = await setup(t, { tools })
  await authorizeBoth(h)
  const created = await h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'desktop-1' })
  assert.equal(created.threadId, 'thread-new')
  assert.equal(executed.length, 3)
  assert.ok(executed.every(call => call.name === 'cua_run_code' && call.agent === h.agent))
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  for (const call of executed) {
    assert.doesNotThrow(() => new AsyncFunction('cua', 'inspect', `return (async () => {\n${call.args.code}\n})()`))
    assert.equal(/pressKey|Enter/.test(call.args.code), false)
  }
  assert.equal(h.urls.length, 1)
  const url = new URL(h.urls[0])
  assert.equal(url.protocol, 'codex:')
  assert.equal(url.host, 'threads')
  assert.equal(url.pathname, '/new')
  assert.equal(url.searchParams.get('path').toLowerCase(), h.root.toLowerCase())
  assert.equal(url.searchParams.get('prompt'), h.settings.codexDesktop.receiptText)
  assert.equal(h.gate.lookup('desktop-1').threadId, 'thread-new')
})

test('missing CUA tool fails before the gate reserves a creation', async (t) => {
  const h = await setup(t, { tools: { getAll: () => [], execute: async () => { throw new Error('must not run') } } })
  await authorizeBoth(h)
  await rejectsCode(() => h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'no-tool' }),
    'codexWindowHost')
  assert.equal(h.gate.lookup('no-tool'), null)
})
