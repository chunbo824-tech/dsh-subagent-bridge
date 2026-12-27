import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CODEX_WINDOW_ACTION, CodexWindowGate } from '../lib/server/codex-window.js'
import { dashboardRoute } from '../lib/server/dashboard.js'

async function rejectsCode(run, code) {
  await assert.rejects(async () => { await run() }, (error) => {
    assert.equal(error?.diagnostic?.code, code, error?.message)
    return true
  })
}

function host({ hasQuestions = true, answer } = {}) {
  const agents = new Map()
  const asked = []
  return {
    agents,
    asked,
    host: {
      get(name) {
        if (name === 'agents') return { get: id => agents.get(id) }
        if (name === 'userQuestions' && hasQuestions) {
          return {
            async ask(request) {
              asked.push(request)
              if (answer) return answer(request)
              return { answers: [{ id: request.questions[0].id, selected: ['Allow for this DSH window'] }] }
            },
          }
        }
        return undefined
      },
    },
  }
}

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-codex-window-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, root: await realpath(dir), file: join(dir, 'workers.json') }
}

function setup(t, options = {}) {
  const paths = project(t)
  const mock = host(options)
  return paths.then((value) => {
    mock.agents.set('s1', { id: 's1' })
    mock.agents.set('s2', { id: 's2' })
    const gate = new CodexWindowGate(mock.host, { workersFile: value.file })
    return { ...value, ...mock, gate }
  })
}

test('default off and first grant needs the host approval card', async (t) => {
  const h = await setup(t)
  let sent = 0
  await rejectsCode(() => h.gate.create('window-a', {
    sessionId: 's1', project: h.root, handoffId: 'h0',
  }, async () => { sent++; return { threadId: 't0' } }), 'codexWindowRequired')
  assert.equal(sent, 0)
  assert.deepEqual(h.gate.status('window-a'), { available: true })

  const status = await h.gate.authorize('window-a', { sessionId: 's1', project: h.root })
  assert.equal(status.available, true)
  assert.equal(status.grant.sessionId, 's1')
  assert.equal(status.grant.project, h.root)
  assert.equal(status.grant.action, CODEX_WINDOW_ACTION)
  assert.equal(h.asked.length, 1)

  const request = h.asked[0]
  assert.equal(request.agent, h.agents.get('s1'))
  const question = request.questions[0]
  assert.equal(question.intent.kind, 'approval')
  assert.deepEqual(question.options.map(option => option.label), ['Allow for this DSH window', 'Deny'])
  assert.equal(Object.hasOwn(question, 'remember'), false)
  assert.equal(question.intent.remember, undefined)
  assert.ok(question.detail.includes(h.root))
  assert.equal(question.intent.display.question.zh.includes('DSH'), true)

  const sentRequests = []
  const created = await h.gate.create('window-a', {
    sessionId: 's1', project: h.root, handoffId: 'h1',
  }, async (payload) => { sentRequests.push(payload); return { threadId: 'thread-1' } })
  assert.equal(created.phase, 'created')
  assert.equal(created.threadId, 'thread-1')
  assert.deepEqual(sentRequests, [{
    handoffId: 'h1', sessionId: 's1', project: h.root, action: CODEX_WINDOW_ACTION,
  }])
})

test('same window reuses one grant without another prompt', async (t) => {
  const h = await setup(t)
  await h.gate.authorize('window-a', { sessionId: 's1', project: h.root })
  const again = await h.gate.authorize('window-a', { sessionId: 's1', project: h.root })
  assert.ok(again.grant)
  assert.equal(h.asked.length, 1)
  const sends = []
  for (const handoffId of ['h1', 'h2']) {
    const result = await h.gate.create('window-a', { sessionId: 's1', project: h.root, handoffId },
      async payload => { sends.push(payload.handoffId); return { threadId: 'thread-' + handoffId } })
    assert.equal(result.phase, 'created')
  }
  assert.deepEqual(sends, ['h1', 'h2'])
  assert.equal(h.asked.length, 1)
})

test('the host card and accepted answer follow the requested display locale', async (t) => {
  const h = await setup(t, {
    answer: request => ({
      answers: [{ id: request.questions[0].id, selected: [request.questions[0].intent.approve] }],
    }),
  })
  const result = await h.gate.authorize('window-a', { sessionId: 's1', project: h.root }, undefined, 'zh-CN')
  assert.equal(result.grant.sessionId, 's1')
  const question = h.asked[0].questions[0]
  assert.match(question.question, /允许/)
  assert.deepEqual(question.options.map(option => option.label), ['允许此 DSH 窗口', '拒绝'])
  assert.equal(question.intent.approve, question.options[0].label)
  assert.equal(question.intent.reject, question.options[1].label)
})

test('starting a switched authorization immediately removes the previous grant', async (t) => {
  let calls = 0
  let release
  const held = new Promise((resolve) => { release = resolve })
  const h = await setup(t, {
    answer: async request => {
      calls += 1
      if (calls === 2) await held
      return { answers: [{ id: request.questions[0].id, selected: [request.questions[0].intent.approve] }] }
    },
  })
  await h.gate.authorize('window-a', { sessionId: 's1', project: h.root })
  const switching = h.gate.authorize('window-a', { sessionId: 's2', project: h.root })
  while (h.asked.length < 2) await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(h.gate.status('window-a').grant, undefined)
  await rejectsCode(() => h.gate.create('window-a', {
    sessionId: 's1', project: h.root, handoffId: 'old-target',
  }, async () => ({ threadId: 'must-not-run' })), 'codexWindowRequired')
  release()
  assert.equal((await switching).grant.sessionId, 's2')
})

test('revoke, session close and target switches invalidate immediately', async (t) => {
  const h = await setup(t)
  const projectB = join(h.dir, 'project-b')
  await mkdir(projectB)
  const rootB = await realpath(projectB)
  await h.gate.authorize('window-a', { sessionId: 's1', project: h.root })
  const noop = async () => { throw new Error('must not send') }

  await rejectsCode(() => h.gate.create('window-b', {
    sessionId: 's1', project: h.root, handoffId: 'other-window',
  }, noop), 'codexWindowRequired')
  await rejectsCode(() => h.gate.create('window-a', {
    sessionId: 's1', project: rootB, handoffId: 'other-project',
  }, noop), 'codexWindowRequired')
  await rejectsCode(() => h.gate.create('window-a', {
    sessionId: 's2', project: h.root, handoffId: 'other-session',
  }, noop), 'codexWindowRequired')
  await rejectsCode(() => h.gate.create('window-a', {
    sessionId: 's1', project: h.root, handoffId: 'other-action', action: 'codex-desktop/edit',
  }, noop), 'codexWindowAction')

  h.gate.revoke('window-a')
  assert.equal(h.gate.status('window-a').grant, undefined)
  await rejectsCode(() => h.gate.create('window-a', {
    sessionId: 's1', project: h.root, handoffId: 'after-revoke',
  }, noop), 'codexWindowRequired')

  await h.gate.authorize('window-a', { sessionId: 's1', project: h.root })
  h.agents.delete('s1')
  assert.equal(h.gate.status('window-a').grant, undefined)
  await rejectsCode(() => h.gate.create('window-a', {
    sessionId: 's1', project: h.root, handoffId: 'after-close',
  }, noop), 'codexWindowSession')

  h.agents.set('s1', { id: 's1' })
  await h.gate.authorize('window-a', { sessionId: 's1', project: h.root })
  await h.gate.authorize('window-a', { sessionId: 's2', project: h.root })
  await rejectsCode(() => h.gate.create('window-a', {
    sessionId: 's1', project: h.root, handoffId: 'after-switch',
  }, noop), 'codexWindowRequired')
})

test('host channel denied, unavailable or malformed grants nothing', async (t) => {
  const paths = await project(t)
  const unavailable = host({ hasQuestions: false })
  unavailable.agents.set('s1', { id: 's1' })
  const noHost = new CodexWindowGate(unavailable.host, { workersFile: paths.file })
  assert.deepEqual(noHost.status('window-a'), { available: false, reason: 'host' })
  await rejectsCode(() => noHost.authorize('window-a', { sessionId: 's1', project: paths.root }),
    'codexWindowApprovalUnavailable')
  assert.equal(noHost.status('window-a').grant, undefined)

  const denied = await setup(t, {
    answer: request => ({ answers: [{ id: request.questions[0].id, selected: ['Deny'] }] }),
  })
  await rejectsCode(() => denied.gate.authorize('window-a', { sessionId: 's1', project: denied.root }),
    'codexWindowDenied')
  assert.equal(denied.gate.status('window-a').grant, undefined)

  const forged = await setup(t, {
    answer: request => ({ answers: [{ id: request.questions[0].id, selected: [], custom: 'Allow' }] }),
  })
  await rejectsCode(() => forged.gate.authorize('window-a', { sessionId: 's1', project: forged.root }),
    'codexWindowDenied')
  assert.equal(forged.gate.status('window-a').grant, undefined)

  const noProvider = await setup(t, {
    answer: async () => { throw Object.assign(new Error('no answerer'), { code: 'NO_PROVIDER' }) },
  })
  await rejectsCode(() => noProvider.gate.authorize('window-a', { sessionId: 's1', project: noProvider.root }),
    'codexWindowApprovalUnavailable')
  assert.equal(noProvider.gate.status('window-a').grant, undefined)
})

test('duplicate and lost creation responses never send a second time, including after reload', async (t) => {
  const h = await setup(t)
  await h.gate.authorize('window-a', { sessionId: 's1', project: h.root })
  let sends = 0
  const success = await h.gate.create('window-a', {
    sessionId: 's1', project: h.root, handoffId: 'h1',
  }, async () => { sends++; return { threadId: 'thread-1' } })
  assert.equal(success.threadId, 'thread-1')
  await rejectsCode(() => h.gate.create('window-a', {
    sessionId: 's1', project: h.root, handoffId: 'h1',
  }, async () => { sends++; return { threadId: 'thread-1' } }), 'codexWindowDuplicate')
  assert.equal(sends, 1)

  await rejectsCode(() => h.gate.create('window-a', {
    sessionId: 's1', project: h.root, handoffId: 'h2',
  }, async () => { sends++; throw new Error('response lost') }), 'codexWindowUnknown')
  assert.equal(sends, 2)
  assert.deepEqual(h.gate.lookup('h2'), {
    handoffId: 'h2',
    phase: 'unknown',
    sessionId: 's1',
    project: h.root,
    action: CODEX_WINDOW_ACTION,
    createdAt: h.gate.lookup('h2').createdAt,
    updatedAt: h.gate.lookup('h2').updatedAt,
  })
  await rejectsCode(() => h.gate.create('window-a', {
    sessionId: 's1', project: h.root, handoffId: 'h2',
  }, async () => { sends++; return { threadId: 'must-not-run' } }), 'codexWindowUnknown')
  assert.equal(sends, 2)

  h.gate.revoke('window-a')
  await h.gate.authorize('window-a', { sessionId: 's1', project: h.root })
  await rejectsCode(() => h.gate.create('window-a', {
    sessionId: 's1', project: h.root, handoffId: 'h2',
  }, async () => { sends++; return { threadId: 'must-not-run' } }), 'codexWindowUnknown')
  assert.equal(sends, 2)

  const reloaded = new CodexWindowGate(h.host, { workersFile: h.file })
  assert.equal(reloaded.status('window-a').grant, undefined)
  assert.equal(reloaded.lookup('h1').phase, 'created')
  assert.equal(reloaded.lookup('h2').phase, 'unknown')
  await reloaded.authorize('window-a', { sessionId: 's1', project: h.root })
  await rejectsCode(() => reloaded.create('window-a', {
    sessionId: 's1', project: h.root, handoffId: 'h2',
  }, async () => { sends++; return { threadId: 'must-not-run' } }), 'codexWindowUnknown')
  assert.equal(sends, 2)
  assert.equal(JSON.parse(await readFile(h.file + '.codex-window.json', 'utf8')).entries.length, 2)
})

test('the dashboard route enforces admitted owner window scope', async (t) => {
  const paths = await project(t)
  const mock = host()
  mock.agents.set('s1', { id: 's1' })
  let admit = () => ({ peer: { id: 'window-route', principal: { kind: 'owner' } } })
  const route = dashboardRoute(mock.host, {}, undefined, {}, { workersFile: paths.file }, input => admit(input))
  const post = (args) => route.fetch(new Request('http://dsh.internal/api/subagent-bridge', {
    method: 'POST',
    headers: { 'x-bridge-panel': '1' },
    body: JSON.stringify({ action: 'codexWindow', args }),
  }))

  let response = await post({ action: 'status' })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { available: true })

  response = await post({ action: 'authorize', sessionId: 's1', project: paths.root })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).grant.sessionId, 's1')
  assert.equal(mock.asked.length, 1)

  admit = () => ({ peer: { id: 'window-route', principal: { kind: 'viewer' } } })
  response = await post({ action: 'status' })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).code, 'codexWindowAdmission')

  admit = () => ({ peer: { id: 'window-route', principal: { kind: 'owner' } } })
  response = await post({ action: 'revoke' })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).grant, undefined)
  response = await post({ action: 'bogus' })
  assert.equal((await response.json()).code, 'unknownAction')
})

test('an unreadable creation journal fails closed', async (t) => {
  const paths = await project(t)
  const mock = host()
  mock.agents.set('s1', { id: 's1' })
  await writeFile(paths.file + '.codex-window.json', '{not-json', 'utf8')
  const gate = new CodexWindowGate(mock.host, { workersFile: paths.file })
  assert.deepEqual(gate.status('window-a'), { available: false, reason: 'journal' })
  await rejectsCode(() => gate.authorize('window-a', { sessionId: 's1', project: paths.root }),
    'codexWindowJournal')
  const reloaded = new CodexWindowGate(mock.host, { workersFile: paths.file })
  await rejectsCode(() => reloaded.create('window-a', {
    sessionId: 's1', project: paths.root, handoffId: 'blocked',
  }, async () => ({ threadId: 'never' })), 'codexWindowJournal')
})
