import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexWindowFor } from '../lib/server/codex-window.js'
import {
  buildCodexDesktopStartUri,
  buildCodexDesktopUri,
  codexThreadMatchesProject,
  createCodexDesktopExecutor,
  runWindowsShellExecute,
  windowsShellExecuteCommand,
} from '../lib/server/codex-desktop.js'
import { resolveSettings } from '../lib/server/settings.js'
import { runCuaStage, withTurnCua } from '../lib/server/codex-cua.js'

const receipt = resolveSettings({}).codexDesktop.receiptText
const q = JSON.stringify

function treeFor(text, project = 'DART') {
  return [
    '- [1/1] Window "Codex"',
    '  - [1/2] Button "DART"',
    '  - [1/9] Group "Composer"',
    ...(project === null ? [] : [`    - [1/6] ComboBox ${q(project)}`]),
    `    - [1/3] Edit focused valueWritable=true "Message" = ${q(text)} patterns=["Value"]`,
    '    - [1/4] Button "Send" patterns=["Invoke"]',
  ].join('\n')
}

function statement(text) {
  const match = text.match(/(DSH_CODEX_[A-Z]+ )/)
  assert.ok(match, 'expected an observation marker')
  return match[1]
}

function resultBatch(call, text) {
  return {
    results: [{ callId: call.id, result: { isError: false, content: [{ type: 'text', text }] } }],
    additionalContexts: [],
    concluded: false,
  }
}

function toolsWith(handler) {
  return {
    getAll: () => [{ name: 'cua_run_code' }],
    async execute(input) {
      const call = input.calls[0]
      const args = JSON.parse(call.arguments)
      const text = handler(statement(args.code), args)
      return resultBatch(call, text)
    },
  }
}

function prepareSuccess() {
  return 'DSH_CODEX_PREPARE ' + q({
    ok: true, appId: 'test-codex-app', displayName: 'ChatGPT', windows: [],
    prefill: { ok: true, windowId: 'w1' },
  })
}

function setup(t, options = {}) {
  return (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-codex-stages-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const root = await realpath(dir)
    const other = join(root, 'other')
    await mkdir(other)
    const agent = { id: 's1', status: 'idle', session: { header: { cwd: root } } }
    const agents = new Map([['s1', agent]])
    let tools = options.tools
    const host = {
      get(name) {
        if (name === 'agents') return { get: id => agents.get(id) }
        if (name === 'userQuestions') {
          return {
            async ask(request) {
              return { answers: request.questions.map(question => ({ id: question.id, selected: [question.intent.approve] })) }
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
        enabled: true, projectRoots: [root], projectLabel: 'DART', appId: 'test-codex-app', timeoutMs: 30000,
      },
    })
    const state = {}
    const gate = codexWindowFor(host, state, settings)
    const catalog = options.catalog ?? {
      async selected() { return true },
      async matches() { return [] },
      async waitForNew() { return 'thread-new' },
      async lookup(id, project, text) {
        return {
          id, projectId: 'proj-dart', cwdMatches: true, projectMatches: true,
          firstUserMessageMatches: true, threadSource: 'user', title: 'DART', createdAt: 1, updatedAt: 2,
        }
      },
    }
    const executor = createCodexDesktopExecutor(host, gate, settings, {
      ...(options.driver === undefined ? {} : { driver: options.driver }),
      ...(options.openUrl === undefined ? {} : { openUrl: options.openUrl }),
      catalog,
    })
    await gate.authorize('window-a', { sessionId: 's1', project: root })
    await executor.authorizeReceipt({ sessionId: 's1', project: root })
    // Every real cua_run_code call needs a turn-bound scope; the tests bind one
    // synthetic open turn around the executor and the direct stage calls.
    const boundExecutor = {
      create(input) {
        return withTurnCua(agent, input.signal ?? new AbortController().signal, () => executor.create(input))
      },
      authorizeReceipt: input => executor.authorizeReceipt(input),
      lookup: input => executor.lookup(input),
    }
    return {
      dir, root, other, agent, agents, host, settings, gate, executor: boundExecutor,
      setTools(value) { tools = value },
    }
  })()
}

test('prepare, output, host and timeout failures have sanitized stage codes', async (t) => {
  const h = await setup(t, {
    tools: toolsWith(() => 'DSH_CODEX_PREPARE ' + q({ ok: false, kind: 'prepare', reason: 'DESKTOP_NOT_UNLOCKED' })),
  })
  await assert.rejects(() => h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'prepare-fail' }), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowPrepare')
    assert.deepEqual(error.diagnostic.params, ['DESKTOP_NOT_UNLOCKED'])
    return true
  })
  assert.equal(h.gate.lookup('prepare-fail'), null)

  h.setTools(toolsWith(() => 'not a marker at all'))
  await assert.rejects(() => h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'output-fail' }), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowOutput')
    return true
  })
  assert.equal(h.gate.lookup('output-fail'), null)

  h.setTools({ getAll: () => [], execute: async () => { throw new Error('must not run') } })
  await assert.rejects(() => h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'host-fail' }), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowHost')
    return true
  })
  assert.equal(h.gate.lookup('host-fail'), null)

  const limited = {
    getAll: () => [{ name: 'cua_run_code' }],
    execute(input) {
      return new Promise((_, reject) => {
        input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
  }
  const ctx = { get: name => name === 'tools' ? limited : undefined }
  await assert.rejects(() => withTurnCua(h.agent, new AbortController().signal, () => runCuaStage({
    ctx, agent: h.agent, stage: 'prepare', marker: 'M ', code: 'const x = 1',
    description: 'test', signal: new AbortController().signal, timeoutMs: 25,
  })), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowTimeout')
    assert.deepEqual(error.diagnostic.params, ['prepare'])
    return true
  })

  h.setTools({ getAll: () => [{ name: 'cua_run_code' }], execute: async () => { throw new Error('host call broke') } })
  await assert.rejects(() => h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'host-throw' }), error =>
    error?.diagnostic?.code === 'codexWindowHost')

  h.setTools({
    getAll: () => [{ name: 'cua_run_code' }],
    async execute(input) {
      const call = input.calls[0]
      return resultBatch(call, 'M ' + q({ ok: false, kind: 'window', reason: 'no-visible-window' }))
    },
  })
  await assert.rejects(() => withTurnCua(h.agent, new AbortController().signal, () => runCuaStage({
    ctx: { get: name => name === 'tools' ? h.host.get('tools') : undefined },
    agent: h.agent, stage: 'test', marker: 'M ', code: 'const x = 1', description: 'test',
    signal: new AbortController().signal, timeoutMs: 1000,
  })), error => error?.diagnostic?.code === 'codexWindowWindow')
})

test('deep link, window, tree and project stages are distinct before the creation journal', async (t) => {
  const h = await setup(t, {
    tools: toolsWith(() => prepareSuccess()),
    openUrl: async () => { throw new Error('no browser') },
  })
  await assert.rejects(() => h.executor.create({ sessionId: 's1', project: h.root, handoffId: 'deep' }), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowDeepLink')
    return true
  })
  assert.equal(h.gate.lookup('deep'), null)

  h.setTools(toolsWith(stage => stage === 'DSH_CODEX_PREPARE '
    ? prepareSuccess()
    : 'DSH_CODEX_INSPECT ' + q({ ok: false, reason: 'receipt-prefill-not-found', observations: [] })))
  const linked = await setup(t, {
    tools: toolsWith(stage => stage === 'DSH_CODEX_PREPARE '
      ? prepareSuccess()
      : 'DSH_CODEX_INSPECT ' + q({ ok: false, reason: 'receipt-prefill-not-found', observations: [] })),
    openUrl: async () => {},
  })
  await assert.rejects(() => linked.executor.create({ sessionId: 's1', project: linked.root, handoffId: 'empty' }), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowWindow')
    assert.deepEqual(error.diagnostic.params, ['receipt-prefill-not-found'])
    return true
  })
  assert.equal(linked.gate.lookup('empty'), null)

  const treeStage = await setup(t, {
    tools: toolsWith(stage => stage === 'DSH_CODEX_PREPARE '
      ? prepareSuccess()
      : 'DSH_CODEX_INSPECT ' + q({ ok: false, reason: 'line-format', observations: [] })),
    openUrl: async () => {},
  })
  await assert.rejects(() => treeStage.executor.create({ sessionId: 's1', project: treeStage.root, handoffId: 'bad-tree' }), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowTree')
    return true
  })
  assert.equal(treeStage.gate.lookup('bad-tree'), null)

  const projectStage = await setup(t, {
    tools: toolsWith(stage => stage === 'DSH_CODEX_PREPARE '
      ? prepareSuccess()
      : 'DSH_CODEX_INSPECT ' + q({
        ok: false, reason: 'composer-project-context-missing', observations: [],
      })),
    openUrl: async () => {},
  })
  await assert.rejects(() => projectStage.executor.create({ sessionId: 's1', project: projectStage.root, handoffId: 'wrong-project' }),
    error => error?.diagnostic?.code === 'codexWindowProject')
  assert.equal(projectStage.gate.lookup('wrong-project'), null)
})

test('dispatch and lookup failures keep the journal unknown and still block replay', async (t) => {
  const calls = { submit: 0 }
  const dispatch = await setup(t, {
    tools: toolsWith(stage => {
      if (stage === 'DSH_CODEX_PREPARE ') return prepareSuccess()
      if (stage === 'DSH_CODEX_INSPECT ') {
        return 'DSH_CODEX_INSPECT ' + q({
          ok: true, target: { windowId: 'w1', editorId: '1/3', sendId: '1/4' }, treeBytes: 100,
        })
      }
      calls.submit += 1
      return 'DSH_CODEX_SUBMIT ' + q({ ok: false, kind: 'dispatch', reason: 'not-dispatched' })
    }),
    openUrl: async () => {},
  })
  await assert.rejects(() => dispatch.executor.create({ sessionId: 's1', project: dispatch.root, handoffId: 'dispatch-failed' }), error => {
    assert.equal(error?.diagnostic?.code, 'codexWindowDispatch')
    return true
  })
  assert.equal(dispatch.gate.lookup('dispatch-failed').phase, 'unknown')
  assert.equal(calls.submit, 1)
  await assert.rejects(() => dispatch.executor.create({ sessionId: 's1', project: dispatch.root, handoffId: 'dispatch-failed' }),
    error => error?.diagnostic?.code === 'codexWindowUnknown')
  assert.equal(calls.submit, 1)

  const lookup = await setup(t, {
    tools: toolsWith(stage => {
      if (stage === 'DSH_CODEX_PREPARE ') return prepareSuccess()
      if (stage === 'DSH_CODEX_INSPECT ') {
        return 'DSH_CODEX_INSPECT ' + q({
          ok: true, target: { windowId: 'w1', editorId: '1/3', sendId: '1/4' }, treeBytes: 100,
        })
      }
      return 'DSH_CODEX_SUBMIT ' + q({ ok: true, windowId: 'w1', via: 'invoke', dispatched: true, treeBytes: 100 })
    }),
    openUrl: async () => {},
    catalog: {
      async selected() { return true },
      async matches() { return [] },
      async waitForNew() { return 'thread-lookup' },
      async lookup(id, project, text) {
        return {
          id, projectId: 'proj-dart', cwdMatches: true, projectMatches: true,
          firstUserMessageMatches: false, threadSource: 'user', title: 'DART', createdAt: 1, updatedAt: 2,
        }
      },
    },
  })
  await assert.rejects(() => lookup.executor.create({ sessionId: 's1', project: lookup.root, handoffId: 'lookup-failed' }),
    error => error?.diagnostic?.code === 'codexWindowLookup')
  assert.equal(lookup.gate.lookup('lookup-failed').phase, 'unknown')
})

test('real CUA stages refuse calls outside a matching, live turn-bound callback', async () => {
  let executed = 0
  const tools = {
    getAll: () => [{ name: 'cua_run_code' }],
    async execute() { executed += 1; throw new Error('must not run') },
  }
  const ctx = { get: name => name === 'tools' ? tools : undefined }
  const agent = { id: 's1' }
  const stage = signal => runCuaStage({
    ctx, agent, stage: 'prepare', marker: 'M ', code: 'const x = 1',
    description: 'test', signal, timeoutMs: 100,
  })
  await assert.rejects(() => stage(new AbortController().signal), error =>
    error?.diagnostic?.code === 'codexWindowHost')
  await assert.rejects(() => withTurnCua(agent, new AbortController().signal, () => stage(new AbortController().signal)),
    error => error?.diagnostic?.code === 'codexWindowHost')
  assert.equal(executed, 1)
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(() => withTurnCua(agent, aborted.signal, () => stage(new AbortController().signal)), error =>
    error?.diagnostic?.code === 'codexWindowHost')
  await assert.rejects(() => withTurnCua({ id: 'other' }, new AbortController().signal,
    () => stage(new AbortController().signal)), error => error?.diagnostic?.code === 'codexWindowHost')
  assert.equal(executed, 1)
})

test('Windows protocol delivery uses encoded ShellExecute and rejects launch failures', async () => {
  const injected = 'ACK" & calc.exe\nStart-Process calc.exe; \' $(calc)'
  const uri = buildCodexDesktopUri('D:\\DART & Co', injected)
  const startUri = buildCodexDesktopStartUri('D:\\DART & Co')
  const command = windowsShellExecuteCommand(uri)
  assert.equal(command.command.endsWith('System32\\WindowsPowerShell\\v1.0\\powershell.exe'), true)
  assert.deepEqual(command.args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
  assert.equal(command.args.length, 5)
  assert.equal(command.args[4].includes(injected), false)
  assert.equal(command.args[4].includes('calc.exe'), false)
  const script = Buffer.from(command.args[4], 'base64').toString('utf16le')
  assert.ok(script.includes('$psi.FileName = $target'))
  assert.ok(script.includes('$psi.UseShellExecute = $true'))
  assert.ok(script.includes('$null = [System.Diagnostics.Process]::Start($psi)'))
  assert.ok(script.includes("WriteLine('DSH_CODEX_SHELL_EXECUTE_FAILED')"))
  assert.equal(script.includes('calc.exe'), false)
  const encodedTarget = script.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)?.[1]
  assert.ok(encodedTarget)
  assert.equal(Buffer.from(encodedTarget, 'base64').toString('utf8'), uri)
  assert.equal(new URL(uri).searchParams.get('prompt'), injected)
  assert.equal(new URL(startUri).protocol, 'codex:')
  assert.equal(new URL(startUri).hostname, 'threads')
  assert.equal(new URL(startUri).pathname, '/new')
  assert.equal(new URL(startUri).searchParams.get('path'), 'D:\\DART & Co')
  assert.equal(new URL(startUri).searchParams.has('prompt'), false)
  const startCommand = windowsShellExecuteCommand(startUri)
  const startScript = Buffer.from(startCommand.args[4], 'base64').toString('utf16le')
  const encodedStart = startScript.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)?.[1]
  assert.ok(encodedStart)
  assert.equal(Buffer.from(encodedStart, 'base64').toString('utf8'), startUri)
  assert.equal(startScript.includes(injected), false)
  assert.throws(() => windowsShellExecuteCommand('https://example.invalid/'))
  assert.throws(() => windowsShellExecuteCommand('codex://threads/new'))
  assert.throws(() => windowsShellExecuteCommand('codex://threads/new?path='))
  assert.throws(() => windowsShellExecuteCommand('codex://threads/new?path=a&path=b'))
  assert.throws(() => windowsShellExecuteCommand('codex://threads/new?path=a&prompt=b&extra=c'))
  assert.throws(() => windowsShellExecuteCommand(uri + '&extra=1'))
  assert.throws(() => windowsShellExecuteCommand(uri + '#fragment'))

  function fakeLaunch(events) {
    const calls = []
    let killed = 0
    return {
      calls,
      get killed() { return killed },
      launch(...args) {
        calls.push(args)
        const child = new EventEmitter()
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.kill = () => { killed += 1; return true }
        queueMicrotask(() => {
          if (events.error) {
            child.emit('error', new Error('simulated spawn error'))
            return
          }
          if (events.stdout) child.stdout.emit('data', Buffer.from(events.stdout))
          if (events.stderr) child.stderr.emit('data', Buffer.from(events.stderr))
          if (events.close !== undefined) child.emit('close', events.close)
        })
        return child
      },
    }
  }

  const success = fakeLaunch({ stdout: 'DSH_CODEX_SHELL_EXECUTE_OK\n', close: 0 })
  await runWindowsShellExecute(uri, success.launch, 100)
  assert.equal(success.calls.length, 1)
  assert.equal(success.calls[0][0], command.command)
  assert.deepEqual(success.calls[0][1], command.args)
  assert.deepEqual(success.calls[0][2], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false,
  })

  const failed = fakeLaunch({ stderr: 'DSH_CODEX_SHELL_EXECUTE_FAILED\n', close: 1 })
  await assert.rejects(() => runWindowsShellExecute(uri, failed.launch, 100), /shell-execute-failed/)

  const spawnError = fakeLaunch({ error: true, close: 1 })
  await assert.rejects(() => runWindowsShellExecute(uri, spawnError.launch, 100), /shell-execute-error/)

  const timedOut = fakeLaunch({})
  await assert.rejects(() => runWindowsShellExecute(uri, timedOut.launch, 15), /shell-execute-timeout/)
  assert.equal(timedOut.killed, 1)
})

test('Codex thread binding rejects a populated project id that conflicts with the assignment', () => {
  assert.equal(codexThreadMatchesProject('proj-dart', 'proj-dart', 'proj-dart'), true)
  assert.equal(codexThreadMatchesProject('proj-dart', undefined, 'proj-dart'), true)
  assert.equal(codexThreadMatchesProject(null, 'proj-dart', 'proj-dart'), true)
  assert.equal(codexThreadMatchesProject('proj-other', 'proj-dart', 'proj-dart'), false)
  assert.equal(codexThreadMatchesProject('proj-dart', 'proj-other', 'proj-dart'), false)
  assert.equal(codexThreadMatchesProject('proj-other', 'proj-other', 'proj-dart'), false)
  assert.equal(codexThreadMatchesProject(null, undefined, 'proj-dart'), false)
})

test('runCuaStage exposes one validated native image block only when requested', async () => {
  const agent = { id: 's1' }
  const markerValue = 'M ' + q({ ok: true, n: 1 })
  const image = {
    type: 'image',
    attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 3, width: 2, height: 2 },
  }
  let content = [{ type: 'text', text: markerValue }]
  const tools = {
    getAll: () => [{ name: 'cua_run_code' }],
    async execute(input) {
      const call = input.calls[0]
      return {
        results: [{ callId: call.id, result: { isError: false, content } }],
        additionalContexts: [],
        concluded: false,
      }
    },
  }
  const ctx = { get: name => name === 'tools' ? tools : undefined }
  const run = extra => withTurnCua(agent, new AbortController().signal, () => runCuaStage({
    ctx, agent, stage: 'test', marker: 'M ', code: 'x', description: 'test',
    signal: new AbortController().signal, timeoutMs: 1000, ...extra,
  }))

  const plain = await run({})
  assert.equal('image' in plain, false)
  assert.equal(plain.n, 1)

  content = [{ type: 'image', attachment: image.attachment }, { type: 'text', text: markerValue }]
  const withImage = await run({ image: true })
  assert.deepEqual(withImage.image, image)
  assert.equal('path' in withImage.image.attachment, false)

  content = [{ type: 'text', text: markerValue }]
  await assert.rejects(() => run({ image: true }), error =>
    error?.diagnostic?.code === 'codexWindowOutput')

  content = [
    {
      type: 'image',
      attachment: { ...image.attachment, path: 'C:\\secret\\shot.png' },
    },
    { type: 'text', text: markerValue },
  ]
  const sanitized = await run({ image: true })
  assert.deepEqual(sanitized.image, image)
  assert.equal('path' in sanitized.image.attachment, false)

  content = [
    { type: 'image', attachment: { attachmentId: 'att-1' } },
    { type: 'image', attachment: { attachmentId: 'att-2' } },
    { type: 'text', text: markerValue },
  ]
  await assert.rejects(() => run({ image: true }), error =>
    error?.diagnostic?.code === 'codexWindowOutput')

  content = [{ type: 'text', text: 'M ' + q({ ok: false, kind: 'tree', reason: 'line-format' }) }]
  await assert.rejects(() => run({ image: true }), error =>
    error?.diagnostic?.code === 'codexWindowTree')
})
