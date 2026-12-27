import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CodexWindowObserver,
  OBSERVATION_MARKER,
  buildCodexObservationProgram,
  readCodexObservationConfig,
} from '../lib/server/codex-observation.js'
import { withTurnCua } from '../lib/server/codex-cua.js'
import { observeCodexAccessibilityTree } from '../lib/server/codex-desktop-tree.js'
import { dashboardRoute } from '../lib/server/dashboard.js'
import { resolveSettings } from '../lib/server/settings.js'

const receipt = resolveSettings({}).codexDesktop.receiptText
const canaries = [
  'SECRET_WINDOW_TITLE_CANARY',
  'SECRET_CHAT_CANARY',
  'SECRET_PLACEHOLDER_CANARY',
  'SECRET_HELP_CANARY',
  'SECRET_BUTTON_CANARY',
]

function canaryTree() {
  return [
    '- [1/1] Window "SECRET_WINDOW_TITLE_CANARY DART"',
    '  - [1/2] Pane "SECRET_CHAT_CANARY"',
    '  - [1/9] Group "Composer"',
    '    - [1/6] ComboBox "DART"',
    '    - [1/3] Edit focused valueWritable=true "Message SECRET_HELP_CANARY" = "hello SECRET_CHAT_CANARY" placeholder="SECRET_PLACEHOLDER_CANARY" helpText="SECRET_HELP_CANARY" patterns=["Value","Text"]',
    '    - [1/4] Button "Send" patterns=["Invoke"]',
    '    - [1/5] Button "SECRET_BUTTON_CANARY" patterns=["Invoke"]',
    '    - [1/7] Text "SECRET_CHAT_CANARY" = "SECRET_CHAT_CANARY" patterns=["Text"]',
  ].join('\n')
}

function validConfig(project, extra = {}) {
  return {
    version: 1,
    enabled: true,
    project,
    projectLabel: 'DART',
    appId: 'OpenAI.Codex_2p2nqsd0c76g0!App',
    timeoutMs: 30000,
    ...extra,
  }
}

async function paths(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-codex-observation-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = await realpath(dir)
  const project = join(root, 'dart')
  await mkdir(project)
  const other = join(root, 'other')
  await mkdir(other)
  return { dir, root, project, other, configFile: join(root, 'p7-local.json'), reportFile: join(root, 'p7-observation.json') }
}

function fakeHost(agent) {
  const agents = new Map([['s1', agent]])
  const state = { value: undefined }
  return {
    agents,
    state,
    host: {
      get(name) {
        if (name === 'agents') return { get: id => agents.get(id) }
        if (name === 'codexWindowObserver') return state.value
        return undefined
      },
    },
  }
}

function fakeCua(appId, tree) {
  const calls = []
  const rows = [{ windowId: 'w1', title: 'SECRET_WINDOW_TITLE_CANARY', isOnScreen: true, bounds: { width: 800, height: 600 } }]
  return {
    calls,
    cua: {
      async getCapabilities() {
        calls.push('getCapabilities')
        return { platform: 'windows', sessionLocked: false, methods: ['getApp', 'listApps'] }
      },
      async listApps() {
        calls.push('listApps')
        return [{ id: appId, displayName: 'ChatGPT' }]
      },
      async getApp(id) {
        calls.push('getApp')
        assert.equal(id, appId)
        return {
          async getWindows() {
            calls.push('getWindows')
            return rows
          },
          async getWindow(windowId) {
            calls.push('getWindow')
            assert.equal(windowId, 'w1')
            return {
              async getAccessibilityTree(options) {
                calls.push('getAccessibilityTree')
                assert.equal(options.details, true)
                return tree
              },
            }
          },
        }
      },
    },
  }
}

function toolsFromCua(cua) {
  return {
    getAll: () => [{ name: 'cua_run_code' }],
    async execute(input) {
      const call = input.calls[0]
      const args = JSON.parse(call.arguments)
      const outputs = []
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
      const run = new AsyncFunction('cua', 'inspect', args.code)
      await run(cua, value => outputs.push(String(value)))
      return {
        results: [{ callId: call.id, result: { isError: false, content: [{ type: 'text', text: outputs.join('\n') }] } }],
        additionalContexts: [],
        concluded: false,
      }
    },
  }
}

test('p7-local.json bypass is default off and strictly validated', async (t) => {
  const p = await paths(t)
  assert.deepEqual(readCodexObservationConfig(p.configFile), { state: 'missing' })

  await writeFile(p.configFile, JSON.stringify(validConfig(p.project)), 'utf8')
  const ready = readCodexObservationConfig(p.configFile)
  assert.equal(ready.state, 'ready')
  assert.equal(ready.config.project, p.project)
  assert.equal(ready.config.projectLabel, 'DART')
  assert.equal(ready.config.timeoutMs, 30000)

  await writeFile(p.configFile, JSON.stringify(validConfig(p.project, { enabled: false })), 'utf8')
  assert.deepEqual(readCodexObservationConfig(p.configFile), { state: 'disabled' })

  for (const bad of [
    validConfig(p.project, { extra: true }),
    validConfig(p.project, { version: 2 }),
    validConfig(p.project, { enabled: 'true' }),
    validConfig(p.project, { timeoutMs: 999 }),
    validConfig(p.project, { timeoutMs: 180001 }),
    validConfig(p.project, { codexProjectId: 'not-a-uuid' }),
    validConfig(p.other, { project: 5 }),
  ]) {
    await writeFile(p.configFile, JSON.stringify(bad), 'utf8')
    assert.deepEqual(readCodexObservationConfig(p.configFile), { state: 'invalid' })
  }
  await writeFile(p.configFile, '{broken', 'utf8')
  assert.deepEqual(readCodexObservationConfig(p.configFile), { state: 'invalid' })
})

test('tree observation keeps only sanitized hierarchy, types and match flags', () => {
  const observed = observeCodexAccessibilityTree(canaryTree(), receipt, 'DART')
  const text = JSON.stringify(observed)
  for (const canary of canaries) assert.equal(text.includes(canary), false, canary)
  assert.equal(observed.parse.ok, true)
  assert.equal(observed.editorCount, 1)
  assert.equal(observed.editors[0].controlType, 'Edit')
  assert.equal(observed.editors[0].focused, true)
  assert.equal(observed.editors[0].valueLength, 'hello SECRET_CHAT_CANARY'.length)
  assert.equal(observed.editors[0].valueMatchesReceipt, false)
  assert.equal(observed.editors[0].placeholderPresent, true)
  assert.deepEqual(observed.editors[0].ancestorTypes, ['Window', 'Group'])
  assert.equal(observed.focusCount, 1)
  assert.equal(observed.invokeCount, 2)
  assert.equal(observed.invokeControls[0].nameAccepted, true)
  assert.equal(observed.invokeControls[1].nameAccepted, false)
  assert.equal(observed.project.windowTitle, 'match')
  assert.equal(observed.project.composerHasLabel, true)
  assert.equal(observed.project.matched, true)
  assert.equal(observed.receipt.headSeen, false)
  assert.ok(observed.controlTypes.Edit >= 1)
})

test('observation program is read-only, opens no deep link and returns no names or values', async () => {
  const appId = 'OpenAI.Codex_2p2nqsd0c76g0!App'
  const program = buildCodexObservationProgram(
    appId, 'DART', receipt, new URL('../lib/server/codex-desktop-tree.js', import.meta.url).href,
  )
  assert.equal(program.includes('codex://'), false)
  assert.equal(program.includes('threads/new'), false)
  for (const forbidden of ['.invoke(', '.click(', '.pressKey(', '.typeText(', '.paste(',
    '.setValue(', '.selectText(', '.scroll(', '.drag(', '.toggleMouse(', '.sendKeyEvent(',
    '.activate(', '.launchApp(', '.getScreenshot(']) {
    assert.equal(program.includes(forbidden), false, forbidden)
  }
  for (const required of ['getCapabilities(', 'listApps(', 'getApp(', 'getWindows(',
    'getAccessibilityTree(', 'observeCodexAccessibilityTree(', 'selectCodexDesktopTarget(']) {
    assert.equal(program.includes(required), true, required)
  }

  const fake = fakeCua(appId, canaryTree())
  const captured = []
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  await new AsyncFunction('cua', 'inspect', program)(fake.cua, value => captured.push(String(value)))
  const text = captured.join('\n')
  const at = text.indexOf(OBSERVATION_MARKER)
  assert.ok(at >= 0)
  const payload = JSON.parse(text.slice(at + OBSERVATION_MARKER.length).split(/\r?\n/, 1)[0])
  assert.equal(payload.ok, true)
  assert.equal(payload.appFound, true)
  assert.equal(payload.windowsTotal, 1)
  assert.equal(payload.windowsInspected, 1)
  assert.equal(payload.windows[0].observation.parse.ok, true)
  assert.equal(payload.windows[0].observation.editorCount, 1)
  assert.equal(payload.windows[0].observation.project.matched, true)
  assert.deepEqual(payload.selection, { ok: false, reason: 'exact-editor-missing' })
  const serialized = JSON.stringify(payload)
  for (const canary of canaries) assert.equal(serialized.includes(canary), false, canary)
  assert.deepEqual(fake.calls, ['getCapabilities', 'listApps', 'getApp', 'getWindows',
    'getWindow', 'getAccessibilityTree'])
})

test('observer requires the live same conversation, owner scope, and writes a sanitized report', async (t) => {
  const p = await paths(t)
  await writeFile(p.configFile, JSON.stringify(validConfig(p.project)), 'utf8')
  const appId = 'OpenAI.Codex_2p2nqsd0c76g0!App'
  const fake = fakeCua(appId, canaryTree())
  const agent = { id: 's1', status: 'idle', session: { header: { cwd: p.project } } }
  const hostState = fakeHost(agent)
  hostState.host.get = (name) => {
    if (name === 'agents') return { get: id => hostState.agents.get(id) }
    if (name === 'tools') return toolsFromCua(fake.cua)
    return undefined
  }
  const observer = new CodexWindowObserver(hostState.host, {
    configFile: p.configFile,
    reportFile: p.reportFile,
    receiptText: receipt,
    projectState: async () => ({ checked: true, mapped: true, projectIdMatches: true, selection: 'match' }),
  })
  hostState.state.value = observer

  const status = observer.status('owner-a')
  assert.equal(status.available, true)
  assert.equal(status.project, p.project)
  assert.equal(status.reportFile, p.reportFile)
  assert.equal(status.last, undefined)

  const result = await withTurnCua(agent, new AbortController().signal,
    () => observer.observe('owner-a', { sessionId: 's1' }))
  assert.equal(result.phase, 'complete')
  assert.equal(result.reportWritten, true)
  assert.deepEqual(result.summary, { windowsTotal: 1, windowsParsed: 1, editors: 1, invokeControls: 2 })
  assert.equal(result.evidence.codexProject.selection, 'match')
  assert.equal(observer.status('owner-a').last.phase, 'complete')
  assert.equal(observer.status('owner-b').last, undefined)

  const report = await readFile(p.reportFile, 'utf8')
  const parsed = JSON.parse(report)
  assert.equal(parsed.kind, 'p7-codex-window-observation')
  assert.equal(parsed.phase, 'complete')
  assert.equal(parsed.sessionId, 's1')
  assert.equal(parsed.evidence.windows[0].observation.editorCount, 1)
  for (const canary of canaries) assert.equal(report.includes(canary), false, canary)

  await assert.rejects(() => observer.observe('owner-a', { sessionId: 'missing' }), error =>
    error?.diagnostic?.code === 'codexWindowSession')
  hostState.agents.set('s2', { id: 's2', status: 'idle', session: { header: { cwd: p.other } } })
  await assert.rejects(() => observer.observe('owner-a', { sessionId: 's2' }), error =>
    error?.diagnostic?.code === 'codexWindowBinding')
  hostState.agents.set('s3', { id: 's3', status: 'idle', session: { header: { cwd: p.project, origin: 'subagent' } } })
  await assert.rejects(() => observer.observe('owner-a', { sessionId: 's3' }), error =>
    error?.diagnostic?.code === 'codexWindowSession')

  await writeFile(p.configFile, JSON.stringify(validConfig(p.project, { enabled: false })), 'utf8')
  assert.equal(observer.status('owner-a').available, false)
  await assert.rejects(() => observer.observe('owner-a', { sessionId: 's1' }), error =>
    error?.diagnostic?.code === 'codexWindowObservationUnavailable')
})

test('one observation at a time and owner admission for the owner-only route', async (t) => {
  const p = await paths(t)
  await writeFile(p.configFile, JSON.stringify(validConfig(p.project)), 'utf8')
  let release
  const held = new Promise(resolve => { release = resolve })
  const driver = {
    async observe() {
      await held
      return {
        platform: 'windows', sessionLocked: false, appFound: true,
        windowsTotal: 0, windowsInspected: 0, windowsTruncated: false, windows: [],
        selection: { ok: false, reason: 'no-candidate-window' },
      }
    },
  }
  const agent = { id: 's1', status: 'idle', session: { header: { cwd: p.project } } }
  const hostState = fakeHost(agent)
  const observer = new CodexWindowObserver(hostState.host, {
    configFile: p.configFile,
    reportFile: p.reportFile,
    receiptText: receipt,
    driver,
    projectState: async () => ({ checked: false, reason: 'lookup' }),
  })
  hostState.state.value = observer

  const first = observer.observe('owner-a', { sessionId: 's1' })
  await assert.rejects(() => observer.observe('owner-a', { sessionId: 's1' }), error =>
    error?.diagnostic?.code === 'codexWindowObservationBusy')
  release()
  const done = await first
  assert.equal(done.phase, 'complete')
  assert.equal(done.summary.windowsTotal, 0)

  const settings = resolveSettings({ workersFile: join(p.root, 'workers.json') })
  let admitOwner = false
  const route = dashboardRoute(hostState.host, {}, undefined, {}, settings,
    () => admitOwner
      ? { peer: { id: 'owner-a', principal: { kind: 'owner' } } }
      : { peer: { id: 'viewer', principal: { kind: 'viewer' } } })
  const post = args => route.fetch(new Request('http://dsh.internal/api/subagent-bridge', {
    method: 'POST',
    headers: { 'x-bridge-panel': '1' },
    body: JSON.stringify({ action: 'codexWindow', args }),
  }))

  let response = await post({ action: 'observation' })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).code, 'codexWindowAdmission')

  admitOwner = true
  response = await post({ action: 'observation' })
  assert.equal(response.status, 200)
  const status = await response.json()
  assert.equal(status.available, false)
  assert.equal(status.reason, 'disabled')

  admitOwner = true
  response = await post({ action: 'observe', sessionId: 's1' })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).code, 'codexWindowObservationUnavailable')
  admitOwner = false
  response = await post({ action: 'observe', sessionId: 's1' })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).code, 'codexWindowAdmission')
})
