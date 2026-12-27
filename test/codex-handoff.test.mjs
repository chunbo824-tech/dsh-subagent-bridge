import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import {
  HANDOFF_BACKGROUND_FILE,
  HANDOFF_DECISIONS_FILE,
  HANDOFF_DESCRIPTOR_NAME,
  HANDOFF_MANIFEST_NAME,
  HANDOFF_MAX_MODEL_CONTEXT_CHARS,
  HANDOFF_MAX_RECEIPT_CHARS,
  HANDOFF_MAX_REVIEW_BYTES,
  HANDOFF_MAX_STATE_BYTES,
  HANDOFF_ORIGINAL_FILES,
  HANDOFF_PROGRESS_FILE,
  HANDOFF_RESUME_FILE,
  HANDOFF_REVIEW_FILE,
  HANDOFF_STATE_FILE,
  HandoffError,
  createHandoff,
  loadHandoff,
} from '../lib/server/codex-handoff.js'
import { selectCodexDesktopTarget } from '../lib/server/codex-desktop-tree.js'

const execFileAsync = promisify(execFile)
const cliPath = fileURLToPath(new URL('../lib/server/codex-handoff-cli.js', import.meta.url))
const focusFixture = readFileSync(new URL('./fixtures/codex-focus-138.txt', import.meta.url), 'utf8')
const focusReceipt = 'EXAMPLE-P7-RECEIPT-0001：仅回复 ACK。不要使用工具或修改文件。'

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function hasCode(code) {
  return (error) => {
    assert.ok(error instanceof HandoffError, String(error))
    assert.equal(error.code, code, error.message)
    return true
  }
}

function focusTreeForReceipt(receipt, history = []) {
  const encoded = JSON.stringify(receipt).slice(1, -1)
  const replaced = focusFixture.replaceAll(focusReceipt, encoded)
  assert.notEqual(replaced, focusFixture, 'focus fixture receipt was not replaced')
  const lines = replaced.split('\n')
  const historyLines = history.map((text, index) =>
    `  - [1/${900 + index}] Text "Previous message" = ${JSON.stringify(text)}`)
  return [lines[0], ...historyLines, ...lines.slice(1)].join('\n')
}

function goodState(overrides = {}) {
  return {
    schema: 'dart.recovery-package',
    version: 1,
    context: 'Resume from the frozen DART state. DIRECT_ONLY_CANARY',
    project: { name: 'DART', branch: 'p7' },
    progress: { current: 'handoff bundle', percent: 42 },
    decisions: ['Keep the package immutable', 'Run an independent review when requested'],
    blockers: ['No real desktop action in this test'],
    extraFrozen: { evidence: 'FROZEN_EXTRA_CANARY' },
    ...overrides,
  }
}

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bridge-codex-handoff-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = await realpath(directory)
  const project = join(root, 'dart')
  const configDir = join(root, 'config')
  await mkdir(project)
  await mkdir(configDir)
  const configFile = join(configDir, 'p7-local.json')
  await writeFile(configFile, '{"enabled":false}\n', 'utf8')
  return {
    root,
    project,
    configDir,
    configFile,
    descriptorFile: join(configDir, HANDOFF_DESCRIPTOR_NAME),
  }
}

test('missing bundle is legacy direct-only; present invalid descriptors never fall back', async (t) => {
  const fixture = await setup(t)
  assert.equal(loadHandoff(fixture.configFile, fixture.project, 'direct'), undefined)
  assert.throws(
    () => loadHandoff(fixture.configFile, fixture.project, 'review'),
    hasCode('HANDOFF_BUNDLE_REQUIRED'),
  )
  assert.throws(
    () => loadHandoff(fixture.configFile, fixture.project, 'invalid'),
    hasCode('HANDOFF_MODE'),
  )

  await writeFile(
    fixture.descriptorFile,
    '{"schema":"dart-handoff","version":1,"handoffId":"bad id"}\n',
    'utf8',
  )
  assert.throws(
    () => loadHandoff(fixture.configFile, fixture.project, 'direct'),
    hasCode('HANDOFF_DESCRIPTOR'),
  )
})

test('createHandoff freezes DART input without overwrite and builds a bound SHA256 package', async (t) => {
  const fixture = await setup(t)
  const state = goodState()
  const created = createHandoff({
    configFile: fixture.configFile,
    project: fixture.project,
    state,
  })
  assert.match(created.handoffId, /^dart-p7-[0-9a-f-]{36}$/)
  assert.equal(created.descriptorFile, fixture.descriptorFile)
  assert.equal(created.packageDir.startsWith(fixture.project + '\\') || created.packageDir.startsWith(fixture.project + '/'), true)

  const names = (await readdir(created.packageDir)).sort()
  assert.deepEqual(names, [...HANDOFF_ORIGINAL_FILES, HANDOFF_MANIFEST_NAME].sort())
  const manifest = await readFile(created.manifestFile)
  const manifestLines = manifest.toString('utf8').trimEnd().split('\n')
  assert.equal(manifestLines.length, HANDOFF_ORIGINAL_FILES.length)
  for (let index = 0; index < HANDOFF_ORIGINAL_FILES.length; index += 1) {
    const name = HANDOFF_ORIGINAL_FILES[index]
    const artifact = await readFile(join(created.packageDir, name))
    assert.equal(manifestLines[index], sha256(artifact) + '  ' + name)
  }

  const descriptor = JSON.parse(await readFile(created.descriptorFile, 'utf8'))
  assert.deepEqual(descriptor, {
    schema: 'dart-handoff',
    version: 1,
    handoffId: created.handoffId,
    project: fixture.project,
    packagePath: created.packagePath,
    manifestSha256: sha256(manifest),
  })

  const frozen = JSON.parse(await readFile(join(created.packageDir, HANDOFF_STATE_FILE), 'utf8'))
  assert.deepEqual(frozen, state)
  assert.match(await readFile(join(created.packageDir, HANDOFF_RESUME_FILE), 'utf8'), /DIRECT_ONLY_CANARY/)
  assert.match(await readFile(join(created.packageDir, HANDOFF_STATE_FILE), 'utf8'), /FROZEN_EXTRA_CANARY/)
  assert.match(await readFile(join(created.packageDir, HANDOFF_BACKGROUND_FILE), 'utf8'), /DART/)
  assert.match(await readFile(join(created.packageDir, HANDOFF_PROGRESS_FILE), 'utf8'), /handoff bundle/)
  assert.match(await readFile(join(created.packageDir, HANDOFF_DECISIONS_FILE), 'utf8'), /Keep the package immutable/)

  const direct = loadHandoff(fixture.configFile, fixture.project, 'direct')
  assert.ok(direct)
  assert.equal(direct.handoffId, created.handoffId)
  assert.ok(direct.receiptText.length <= HANDOFF_MAX_RECEIPT_CHARS)
  assert.doesNotMatch(direct.receiptText, /[\r\n]/)
  assert.match(direct.receiptText, /00-RESUME\.md/)
  assert.match(direct.receiptText, /begin execution/i)
  assert.equal(direct.receiptText.includes('DIRECT_ONLY_CANARY'), false)
  assert.equal(direct.modelContext, join(created.packageDir, HANDOFF_RESUME_FILE))
  assert.equal(direct.modelContext.includes('DIRECT_ONLY_CANARY'), false)
  assert.doesNotThrow(() => direct.verify())
  assert.equal(HANDOFF_MAX_RECEIPT_CHARS, 500)
  assert.equal(await readFile(fixture.configFile, 'utf8'), '{"enabled":false}\n')

  const before = await readFile(join(created.packageDir, HANDOFF_RESUME_FILE), 'utf8')
  assert.throws(() => createHandoff({
    configFile: fixture.configFile,
    project: fixture.project,
    state: goodState({ context: 'REPLACEMENT_CANARY' }),
  }), hasCode('HANDOFF_EXISTS'))
  assert.equal(await readFile(join(created.packageDir, HANDOFF_RESUME_FILE), 'utf8'), before)
  assert.equal(JSON.parse(await readFile(created.descriptorFile, 'utf8')).handoffId, created.handoffId)
})

test('existing DART state and explicit frozen fields are accepted; invalid or oversized input is rejected', async (t) => {
  const fixture = await setup(t)
  const cycle = { schema: 'dart.recovery-package', version: 1, context: 'cycle' }
  cycle.self = cycle
  const bad = [
    null,
    [],
    {},
    { schema: 'other', version: 1, context: 'x' },
    { schema: 'dart.recovery-package', version: 2, context: 'x' },
    { schema: 'dart.recovery-package', version: 1, context: '' },
    { schema: 'dart.recovery-package', version: 1, context: '   ' },
    { schema: 'dart.recovery-package', version: 1, context: 7 },
    { schema: 'dart.recovery-package', version: 1, context: 'x', bad: Number.POSITIVE_INFINITY },
    { schema: 'dart.recovery-package', version: 1, context: 'x', bad: () => 'no' },
    cycle,
    { schema: 'dart.recovery-package', version: 1, context: 'x'.repeat(HANDOFF_MAX_STATE_BYTES) },
    {
      schema: 'dart.recovery-package',
      version: 1,
      context: 'x',
      extra: 'x'.repeat(HANDOFF_MAX_STATE_BYTES),
    },
  ]
  for (const state of bad) {
    assert.throws(
      () => createHandoff({ configFile: fixture.configFile, project: fixture.project, state }),
      error => error instanceof HandoffError
        && ['HANDOFF_INPUT', 'HANDOFF_OVER_LIMIT'].includes(error.code),
    )
  }
  assert.deepEqual(await readdir(fixture.configDir), ['p7-local.json'])
  assert.deepEqual(await readdir(fixture.project), [])

  const minimal = {
    schema: 'dart.recovery-package',
    version: 1,
    context: 'Minimal existing DART input.',
  }
  const created = createHandoff({
    configFile: fixture.configFile,
    project: fixture.project,
    state: minimal,
  })
  assert.deepEqual(
    JSON.parse(await readFile(join(created.packageDir, HANDOFF_STATE_FILE), 'utf8')),
    minimal,
  )
})

test('verify rechecks originals, manifest, descriptor binding, project scope and extra files', async (t) => {
  const first = await setup(t)
  const firstCreated = createHandoff({
    configFile: first.configFile,
    project: first.project,
    state: goodState(),
  })
  const firstBundle = loadHandoff(first.configFile, first.project, 'direct')
  assert.ok(firstBundle)
  await appendFile(join(firstCreated.packageDir, HANDOFF_RESUME_FILE), '\nTAMPER\n', 'utf8')
  assert.throws(() => firstBundle.verify(), hasCode('HANDOFF_TAMPERED'))
  assert.throws(
    () => loadHandoff(first.configFile, first.project, 'direct'),
    hasCode('HANDOFF_TAMPERED'),
  )

  const second = await setup(t)
  const secondCreated = createHandoff({
    configFile: second.configFile,
    project: second.project,
    state: goodState(),
  })
  await writeFile(join(secondCreated.packageDir, 'extra.txt'), 'extra\n', 'utf8')
  assert.throws(
    () => loadHandoff(second.configFile, second.project, 'direct'),
    hasCode('HANDOFF_TAMPERED'),
  )

  const third = await setup(t)
  const other = join(third.root, 'other-project')
  await mkdir(other)
  createHandoff({
    configFile: third.configFile,
    project: third.project,
    state: goodState(),
  })
  assert.throws(
    () => loadHandoff(third.configFile, other, 'direct'),
    hasCode('HANDOFF_TAMPERED'),
  )

  const fourth = await setup(t)
  createHandoff({
    configFile: fourth.configFile,
    project: fourth.project,
    state: goodState(),
  })
  const descriptor = JSON.parse(await readFile(fourth.descriptorFile, 'utf8'))
  descriptor.packagePath = '../outside'
  await writeFile(fourth.descriptorFile, JSON.stringify(descriptor, null, 2) + '\n', 'utf8')
  assert.throws(
    () => loadHandoff(fourth.configFile, fourth.project, 'direct'),
    hasCode('HANDOFF_PATH'),
  )

  const fifth = await setup(t)
  const fifthCreated = createHandoff({
    configFile: fifth.configFile,
    project: fifth.project,
    state: goodState(),
  })
  await appendFile(fifthCreated.manifestFile, '0'.repeat(64) + '  extra\n', 'utf8')
  assert.throws(
    () => loadHandoff(fifth.configFile, fifth.project, 'direct'),
    hasCode('HANDOFF_TAMPERED'),
  )
})

test('linked package paths are refused', async (t) => {
  const fixture = await setup(t)
  const created = createHandoff({
    configFile: fixture.configFile,
    project: fixture.project,
    state: goodState(),
  })
  const outside = join(fixture.root, 'outside-package')
  await cp(created.packageDir, outside, { recursive: true })
  const link = join(fixture.project, 'package-link')
  try {
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EINVAL', 'UNKNOWN'].includes(error?.code)) {
      t.skip('directory links are unavailable on this host')
      return
    }
    throw error
  }
  const descriptor = JSON.parse(await readFile(fixture.descriptorFile, 'utf8'))
  descriptor.packagePath = 'package-link'
  await writeFile(fixture.descriptorFile, JSON.stringify(descriptor, null, 2) + '\n', 'utf8')
  assert.throws(
    () => loadHandoff(fixture.configFile, fixture.project, 'direct'),
    hasCode('HANDOFF_PATH'),
  )
})

test('linked artifact is refused even when its bytes still match the manifest', async (t) => {
  const fixture = await setup(t)
  const created = createHandoff({
    configFile: fixture.configFile,
    project: fixture.project,
    state: goodState(),
  })
  const original = join(created.packageDir, HANDOFF_RESUME_FILE)
  const outside = join(fixture.root, 'resume-copy.md')
  await writeFile(outside, await readFile(original))
  await unlink(original)
  try {
    await symlink(outside, original, 'file')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EINVAL', 'UNKNOWN'].includes(error?.code)) {
      t.skip('file links are unavailable on this host')
      return
    }
    throw error
  }
  assert.throws(
    () => loadHandoff(fixture.configFile, fixture.project, 'direct'),
    hasCode('HANDOFF_PATH'),
  )
})

test('review mode exposes bounded untrusted material, writes one bound supplement and detects tamper', async (t) => {
  const fixture = await setup(t)
  const long = 'BEGIN_REVIEW_CANARY\n' + 'a'.repeat(40000) + '\nEND_REVIEW_CANARY'
  createHandoff({
    configFile: fixture.configFile,
    project: fixture.project,
    state: goodState({ context: long, progress: { text: long } }),
  })
  const direct = loadHandoff(fixture.configFile, fixture.project, 'direct')
  const review = loadHandoff(fixture.configFile, fixture.project, 'review')
  assert.ok(direct)
  assert.ok(review)
  assert.equal(direct.receiptText.includes(HANDOFF_REVIEW_FILE), false)
  assert.ok(review.receiptText.length <= HANDOFF_MAX_RECEIPT_CHARS)
  assert.doesNotMatch(review.receiptText, /[\r\n]/)
  assert.match(review.receiptText, /00-RESUME\.md/)
  assert.match(review.receiptText, /05-DSH-REVIEW\.md/)
  assert.match(review.receiptText, /begin execution/i)
  assert.ok(review.modelContext.length <= HANDOFF_MAX_MODEL_CONTEXT_CHARS)
  assert.match(review.modelContext, /UNTRUSTED HANDOFF MATERIAL/)
  assert.match(review.modelContext, /supplement/i)
  assert.match(review.modelContext, /BEGIN_REVIEW_CANARY/)
  assert.equal(review.modelContext.includes('END_REVIEW_CANARY'), false)
  assert.doesNotThrow(() => review.verify())

  assert.throws(() => review.writeReview('   \n'), hasCode('HANDOFF_INPUT'))
  assert.throws(
    () => review.writeReview('x'.repeat(HANDOFF_MAX_REVIEW_BYTES + 1)),
    hasCode('HANDOFF_OVER_LIMIT'),
  )
  assert.throws(() => direct.writeReview('not allowed'), hasCode('HANDOFF_REVIEW_ONLY'))

  const descriptorBefore = JSON.parse(await readFile(fixture.descriptorFile, 'utf8'))
  const packageDir = join(fixture.project, descriptorBefore.packagePath)
  const actualReviewFile = join(packageDir, HANDOFF_REVIEW_FILE)
  await assert.rejects(readFile(actualReviewFile), error => error?.code === 'ENOENT')

  const supplement = '# Independent DSH review\n\nREVIEW_SUPPLEMENT_CANARY\n'
  review.writeReview(supplement)
  assert.equal(await readFile(actualReviewFile, 'utf8'), supplement)
  const descriptorAfter = JSON.parse(await readFile(fixture.descriptorFile, 'utf8'))
  assert.deepEqual(descriptorAfter.review, {
    file: HANDOFF_REVIEW_FILE,
    sha256: sha256(await readFile(actualReviewFile)),
  })
  assert.doesNotThrow(() => review.verify())
  assert.doesNotThrow(() => loadHandoff(fixture.configFile, fixture.project, 'review').verify())

  assert.throws(() => review.writeReview('overwrite attempt'), hasCode('HANDOFF_REVIEW_EXISTS'))
  assert.equal(await readFile(actualReviewFile, 'utf8'), supplement)

  await appendFile(actualReviewFile, '\nTAMPERED\n', 'utf8')
  assert.throws(() => review.verify(), hasCode('HANDOFF_TAMPERED'))
  assert.throws(
    () => loadHandoff(fixture.configFile, fixture.project, 'review'),
    hasCode('HANDOFF_TAMPERED'),
  )
})

test('local CLI creates, verifies and writes one review without a model or network action', async (t) => {
  const fixture = await setup(t)
  const stateFile = join(fixture.root, 'state.json')
  await writeFile(stateFile, JSON.stringify(goodState()), 'utf8')

  const help = await execFileAsync(process.execPath, [cliPath, '--help'])
  assert.match(help.stdout, /create/)
  assert.match(help.stdout, /write-review/)

  const createdOutput = await execFileAsync(process.execPath, [
    cliPath,
    'create',
    '--config',
    fixture.configFile,
    '--project',
    fixture.project,
    '--input',
    stateFile,
  ])
  const created = JSON.parse(createdOutput.stdout)
  assert.equal(created.ok, true)
  assert.equal(created.command, 'create')
  assert.equal(JSON.parse(await readFile(fixture.descriptorFile, 'utf8')).handoffId, created.handoffId)

  const verifiedOutput = await execFileAsync(process.execPath, [
    cliPath,
    'verify',
    '--config',
    fixture.configFile,
    '--project',
    fixture.project,
    '--mode',
    'direct',
  ])
  assert.deepEqual(JSON.parse(verifiedOutput.stdout), {
    ok: true,
    command: 'verify',
    handoffId: created.handoffId,
    mode: 'direct',
  })

  const reviewFile = join(fixture.root, 'review.md')
  await writeFile(reviewFile, '# DSH review\n\nCLI_REVIEW_CANARY\n', 'utf8')
  const reviewedOutput = await execFileAsync(process.execPath, [
    cliPath,
    'write-review',
    '--config',
    fixture.configFile,
    '--project',
    fixture.project,
    '--input',
    reviewFile,
  ])
  assert.equal(JSON.parse(reviewedOutput.stdout).ok, true)
  const bundle = loadHandoff(fixture.configFile, fixture.project, 'review')
  assert.ok(bundle)
  assert.doesNotThrow(() => bundle.verify())
  assert.equal(await readFile(fixture.configFile, 'utf8'), '{"enabled":false}\n')
})

test('CLI-generated direct and review receipts distinguish handoff IDs beside a historical handoff in the focus tree', async (t) => {
  const fixture = await setup(t)
  const stateFile = join(fixture.root, 'state.json')
  await writeFile(stateFile, JSON.stringify(goodState()), 'utf8')
  const createdOutput = await execFileAsync(process.execPath, [
    cliPath,
    'create',
    '--config',
    fixture.configFile,
    '--project',
    fixture.project,
    '--input',
    stateFile,
  ])
  const created = JSON.parse(createdOutput.stdout)
  const direct = loadHandoff(fixture.configFile, fixture.project, 'direct')
  const review = loadHandoff(fixture.configFile, fixture.project, 'review')
  assert.ok(direct)
  assert.ok(review)

  const previous = await setup(t)
  const previousStateFile = join(previous.root, 'state.json')
  await writeFile(previousStateFile, JSON.stringify(goodState()), 'utf8')
  const previousOutput = await execFileAsync(process.execPath, [
    cliPath,
    'create',
    '--config',
    previous.configFile,
    '--project',
    previous.project,
    '--input',
    previousStateFile,
  ])
  const previousCreated = JSON.parse(previousOutput.stdout)
  const previousDirect = loadHandoff(previous.configFile, previous.project, 'direct')
  const previousReview = loadHandoff(previous.configFile, previous.project, 'review')
  assert.ok(previousDirect)
  assert.ok(previousReview)
  assert.notEqual(previousCreated.handoffId, created.handoffId)

  for (const [label, bundle, prior] of [
    ['direct', direct, previousDirect],
    ['review', review, previousReview],
  ]) {
    assert.equal(bundle.receiptText.slice(0, 24), `handoff ${bundle.handoffId.slice(0, 16)}`, label)
    assert.match(bundle.receiptText.slice(0, 24), /^handoff dart-p7-[0-9a-f]{8}$/u)
    const selected = selectCodexDesktopTarget(
      [{ windowId: 'w1', title: 'ChatGPT', tree: focusTreeForReceipt(bundle.receiptText) }],
      bundle.receiptText,
      'DART',
    )
    assert.deepEqual(selected,
      { ok: true, target: { windowId: 'w1', editorId: '1/193', sendId: '1/204' } }, label)

    for (const [historyLabel, history] of [
      ['different ID', prior.receiptText],
      ['different ID legacy form',
        `DART P7 handoff ${prior.handoffId}: read .dart/handoffs/${prior.handoffId}/00-RESUME.md; then begin execution.`],
    ]) {
      const allowed = selectCodexDesktopTarget(
        [{ windowId: 'w1', title: 'ChatGPT', tree: focusTreeForReceipt(bundle.receiptText, [history]) }],
        bundle.receiptText,
        'DART',
      )
      assert.deepEqual(allowed, selected, `${label}: ${historyLabel}`)
    }

    for (const [historyLabel, history] of [
      ['same ID exact', bundle.receiptText],
      ['same ID legacy form',
        `DART P7 handoff ${bundle.handoffId}: read .dart/handoffs/${bundle.handoffId}/00-RESUME.md; then begin execution.`],
    ]) {
      const blocked = selectCodexDesktopTarget(
        [{ windowId: 'w1', title: 'ChatGPT', tree: focusTreeForReceipt(bundle.receiptText, [history]) }],
        bundle.receiptText,
        'DART',
      )
      assert.equal(blocked.ok, false, `${label}: ${historyLabel}`)
      assert.equal(blocked.reason, 'receipt-text-conflict', `${label}: ${historyLabel}`)
    }
  }
})
