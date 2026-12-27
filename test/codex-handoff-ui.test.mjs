import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import ts from 'typescript'
import { messages, translations } from '../ui/i18n/index.ts'
import { dashboardRoute } from '../lib/server/dashboard.js'

const root = new URL('../', import.meta.url)
const han = /\p{Script=Han}/u
const slots = text => [...text.matchAll(/\{\d+\}/g)].map(match => match[0]).sort()

function pair(key) {
  const value = messages[key]
  assert.ok(Array.isArray(value) && value.length === 2, key)
  const [zh, en] = value
  assert.ok(zh?.trim() && en?.trim(), key)
  assert.doesNotMatch(en, han, key)
  assert.deepEqual(slots(zh), slots(en), key)
  return value
}

test('P7 copy covers both handoff modes, the four model stages and the simulation boundary', () => {
  const [descriptionZh, descriptionEn] = pair('codexP7Description')
  const tools = [
    'start_codex_desktop', 'observe_codex_desktop', 'prepare_codex_handoff', 'submit_codex_handoff',
  ]
  for (const text of [descriptionZh, descriptionEn]) {
    let last = -1
    for (const tool of tools) {
      const index = text.indexOf(tool)
      assert.ok(index > last, tool)
      last = index
    }
    assert.match(text, /CUA/)
    assert.match(text, /step/i)
    assert.match(text, /截图|screenshot/i)
    assert.match(text, /图标变化|icon changes?/i)
    assert.match(text, /硬校验|hard-verif/i)
    assert.match(text, /重试|retr/i)
    assert.match(text, /四阶段|four stages/i)
    assert.match(text, /不填正文|no body/i)
  }
  assert.match(descriptionZh, /先有真实 DSH 模型调用，再有任何 CUA/)
  assert.match(descriptionEn, /before any CUA/)
  assert.match(descriptionZh, /不提交/)
  assert.match(descriptionZh, /桌面 driver/)
  assert.match(descriptionEn, /desktop driver/)

  const [modesZh, modesEn] = pair('codexP7Modes')
  assert.match(modesZh, /默认直接转交/)
  assert.match(modesZh, /只读/)
  assert.match(modesZh, /原件只读/)
  assert.match(modesZh, /锁定/)
  assert.match(modesZh, /不允许自填/)
  assert.match(modesEn, /Direct handoff is the default/)
  assert.match(modesEn, /read-only/)
  assert.match(modesEn, /locked to this request/)
  assert.match(modesEn, /no free text/)
  assert.match(modesEn, /untrusted/)

  const [bundleZh, bundleEn] = pair('codexP7NoBundle')
  assert.match(bundleZh, /固定签收模拟/)
  assert.match(bundleZh, /不是交接/)
  assert.match(bundleEn, /fixed-receipt simulation only, not a handoff/)

  const [receiptZh, receiptEn] = pair('codexP7Receipt')
  assert.match(receiptZh, /实际授权文本/)
  assert.match(receiptEn, /Actual authorization text/)
  assert.equal(pair('codexP7Direct')[0], '直接转交')
  assert.equal(pair('codexP7Review')[0], '评估后转交')
  assert.match(pair('codexP7Path')[0], /选定路径/)
  assert.match(translations.codexWindowP7Input, /mode/)
})

test('the P7 panel defaults to direct, locks its selected mode and has no free-form input', async () => {
  const source = await readFile(new URL('ui/features/topology/components/CodexP7Verify.tsx', root), 'utf8')
  const file = ts.createSourceFile('CodexP7Verify.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const tags = new Set()
  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) tags.add(node.tagName.getText(file))
    ts.forEachChild(node, visit)
  }
  visit(file)
  for (const tag of ['input', 'textarea', 'select']) assert.equal(tags.has(tag), false, tag)
  assert.doesNotMatch(source, /contentEditable/)
  assert.doesNotMatch(source, /\bInput\b/)

  assert.match(source, /useState<Mode>\('direct'\)/)
  assert.match(source, /hasBundle: boolean/)
  assert.match(source, /mode: Mode/)
  assert.match(source, /reviewReceiptText\?: string/)
  assert.match(source, /status\.hasBundle \? \(/)
  assert.match(source, /disabled=\{locked\}/)
  assert.match(source, /status\?\.busy === true \|\| status\?\.used === true/)
  assert.match(source, /action: 'p7Verify', sessionId: current\.id, locale: lang, mode: selectedMode/)
  assert.match(source, /t\('codexP7Path'/)
  assert.match(source, /t\('codexP7NoBundle'\)/)
})

function harness() {
  const calls = []
  const verifier = {
    status() {
      return { available: true, hasBundle: true, mode: 'direct' }
    },
    async start(owner, input, locale) {
      calls.push({ owner, input, locale })
      const review = input.mode === 'review'
      return { available: true, hasBundle: true, mode: review ? 'review' : 'direct',
        receiptText: review ? 'review receipt' : 'direct receipt' }
    },
  }
  const host = {
    get(name) {
      return name === 'codexP7Verifier' ? verifier : undefined
    },
  }
  let owner = true
  const route = dashboardRoute(host, {}, Promise.resolve(), {}, {},
    () => owner
      ? { peer: { id: 'owner-a', principal: { kind: 'owner' } } }
      : { peer: { id: 'viewer', principal: { kind: 'viewer' } } })
  const post = args => route.fetch(new Request('http://dsh.internal/api/subagent-bridge', {
    method: 'POST',
    headers: { 'x-bridge-panel': '1' },
    body: JSON.stringify({ action: 'codexWindow', args }),
  }))
  return { calls, post, setOwner(value) { owner = value } }
}

test('dashboard p7 whitelist accepts only action, sessionId, locale and a literal mode', async () => {
  const h = harness()
  h.setOwner(false)
  let response = await h.post({ action: 'p7Verify', sessionId: 's1', mode: 'direct' })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).code, 'codexWindowAdmission')
  assert.equal(h.calls.length, 0)

  h.setOwner(true)
  for (const args of [
    { action: 'p7Status', mode: 'direct' },
    { action: 'p7Verify', sessionId: 's1', mode: 'auto' },
    { action: 'p7Verify', sessionId: 's1', mode: null },
    { action: 'p7Verify', sessionId: 's1', project: 'forged', mode: 'direct' },
    { action: 'p7Verify', sessionId: 's1', handoffId: 'forged', mode: 'direct' },
    { action: 'p7Verify', sessionId: 's1', receiptText: 'forged', mode: 'direct' },
    { action: 'p7Verify', sessionId: 's1', reviewReceiptText: 'forged', mode: 'review' },
  ]) {
    response = await h.post(args)
    assert.equal(response.status, 400, JSON.stringify(args))
    assert.equal((await response.json()).code, 'codexWindowP7Input', JSON.stringify(args))
  }
  assert.equal(h.calls.length, 0)

  response = await h.post({ action: 'p7Verify', sessionId: 's1', locale: 'zh-CN', mode: 'direct' })
  assert.equal(response.status, 200)
  assert.deepEqual(h.calls.at(-1), {
    owner: 'owner-a', input: { sessionId: 's1', mode: 'direct' }, locale: 'zh-CN',
  })
  response = await h.post({ action: 'p7Verify', sessionId: 's1', locale: 'en', mode: 'review' })
  assert.equal(response.status, 200)
  assert.deepEqual(h.calls.at(-1), {
    owner: 'owner-a', input: { sessionId: 's1', mode: 'review' }, locale: 'en',
  })
  response = await h.post({ action: 'p7Verify', sessionId: 's1' })
  assert.equal(response.status, 200)
  assert.deepEqual(h.calls.at(-1), { owner: 'owner-a', input: { sessionId: 's1' }, locale: undefined })
  assert.equal(Object.hasOwn(h.calls.at(-1).input, 'mode'), false)
})

test('Studio client stays within the 96 KiB gzip budget', async () => {
  const client = await readFile(new URL('dist/client.js', root))
  const stamp = client.toString().replaceAll('bridge-source', '0123456789ab')
  const size = gzipSync(stamp).length
  assert.ok(size <= 96 * 1024, `Studio client gzip ${size} exceeds the 96 KiB budget`)
})
