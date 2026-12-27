import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import {
  checkCodexDesktopObservation,
  checkCodexDesktopPrefill,
  observeCodexAccessibilityTree,
  parseCodexAccessibilityTree,
  selectCodexDesktopTarget,
} from '../lib/server/codex-desktop-tree.js'

const receipt = 'EXAMPLE-P7-RECEIPT-0001：仅回复 ACK。不要使用工具或修改文件。'
const q = JSON.stringify
const focusFixture = readFileSync(new URL('./fixtures/codex-focus-138.txt', import.meta.url), 'utf8')

function tree(overrides = {}) {
  const lines = [
    `- [1/1] Window ${q(overrides.windowTitle ?? 'Codex')}`,
    '  - [1/2] Button "DART"',
    '  - [1/9] Group "Composer"',
    ...(overrides.composerProject === null ? [] : [
      `    - [1/6] ComboBox ${q(overrides.composerProject ?? 'DART')}`,
    ]),
    `    - [1/3] Edit focused valueWritable=true "Message" = ${q(overrides.editor ?? receipt)} patterns=["Value", "Text"]`,
    ...(overrides.send === null ? [] : [
      `    - ${overrides.send ?? '[1/4] Button "Send" patterns=["Invoke"]'}`,
    ]),
    ...(overrides.extra ?? []),
  ]
  return lines.join('\n')
}

function window(overrides = {}) {
  return { windowId: overrides.windowId ?? 'w1', title: overrides.title ?? 'Codex', tree: tree(overrides) }
}

test('selects one focused exact editor and its single send control in the DART window', () => {
  const parsed = parseCodexAccessibilityTree(tree())
  assert.equal(parsed.ok, true)
  assert.equal(parsed.nodes.length, 6)
  const result = selectCodexDesktopTarget([window()], receipt, 'DART')
  assert.equal(result.ok, true)
  assert.deepEqual(result.target, { windowId: 'w1', editorId: '1/3', sendId: '1/4' })
})

test('rejects two candidate windows even if one is much larger', () => {
  const result = selectCodexDesktopTarget([
    window({ windowId: 'small' }),
    window({ windowId: 'large' }),
  ], receipt, 'DART')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'window-target-ambiguous')
})

test('rejects prefix and non-target editor text rather than matching a prefix', () => {
  const result = selectCodexDesktopTarget([window({ editor: receipt.slice(0, -1) })], receipt, 'DART')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'exact-editor-missing')
})

test('rejects historical exact or same-prefix receipt text outside the target editor', () => {
  const exactHistory = `  - [1/8] Text "Previous message" = ${q(receipt)}`
  let result = selectCodexDesktopTarget([window({ extra: [exactHistory] })], receipt, 'DART')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'receipt-text-conflict')

  const prefixHistory = `  - [1/8] Text "Previous message" = ${q(receipt.slice(0, 24) + ' previous')}`
  result = selectCodexDesktopTarget([window({ extra: [prefixHistory] })], receipt, 'DART')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'receipt-text-conflict')
})

test('rejects ambiguous, missing, disabled, or wrongly named send controls', () => {
  let result = selectCodexDesktopTarget([window({
    extra: ['    - [1/5] Button "Send message" patterns=["Invoke"]'],
  })], receipt, 'DART')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'send-control-ambiguous')

  result = selectCodexDesktopTarget([window({ send: null })], receipt, 'DART')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'send-control-missing')

  result = selectCodexDesktopTarget([window({
    send: '[1/4] Button disabled "Send" patterns=["Invoke"]',
  })], receipt, 'DART')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'send-control-unusable')

  result = selectCodexDesktopTarget([window({
    send: '[1/4] Button "Send feedback" patterns=["Invoke"]',
  })], receipt, 'DART')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'send-control-missing')
})

test('rejects a missing DART project context and an ambiguous focus target', () => {
  let result = selectCodexDesktopTarget([window({ composerProject: null })], receipt, 'DART')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'composer-project-context-missing')

  result = selectCodexDesktopTarget([window({
    extra: ['  - [1/5] Button focused "Something" patterns=["Invoke"]'],
  })], receipt, 'DART')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'focus-ambiguous')
})

test('the reported counterexample is rejected: OTHER title/current-project with only a sidebar DART label', () => {
  const result = selectCodexDesktopTarget([{
    windowId: 'w1',
    title: 'OTHER',
    tree: tree({
      windowTitle: 'OTHER',
      extra: ['  - [1/5] Text "Active project: OTHER"'],
    }),
  }], receipt, 'DART')
  assert.equal(result.ok, false)
  assert.notEqual(result.reason, 'ok')

  const titleOnly = selectCodexDesktopTarget([{
    windowId: 'w2', title: 'OTHER', tree: tree({ composerProject: 'DART' }),
  }], receipt, 'DART')
  assert.equal(titleOnly.ok, false)
  assert.equal(titleOnly.reason, 'window-title-ambiguous')

  const wrongActive = selectCodexDesktopTarget([{
    windowId: 'w3',
    title: 'Codex',
    tree: tree({ extra: ['  - [1/5] Text "Active project: OTHER"'] }),
  }], receipt, 'DART')
  assert.equal(wrongActive.ok, false)
  assert.equal(wrongActive.reason, 'active-project-conflict')
})

test('send control outside the editor composer context is rejected', () => {
  const lines = tree().split('\n')
  const send = lines.findIndex(line => line.includes('Button "Send"'))
  const sendLine = lines.splice(send, 1)[0]
  lines.splice(2, 0, sendLine.replace(/^    /, '  '))
  const result = selectCodexDesktopTarget([{ windowId: 'w1', title: 'Codex', tree: lines.join('\n') }], receipt, 'DART')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'send-control-not-same-editor-area')
})

test('a sidebar, history text or partial label is not project-selection evidence', () => {
  const sidebar = selectCodexDesktopTarget([window({
    composerProject: null,
    extra: ['  - [1/5] Button "DART"', '  - [1/7] Text "DART"'],
  })], receipt, 'DART')
  assert.equal(sidebar.ok, false)
  assert.equal(sidebar.reason, 'composer-project-context-missing')

  const historyInsideComposer = selectCodexDesktopTarget([window({
    composerProject: null,
    extra: ['    - [1/7] Text "DART"'],
  })], receipt, 'DART')
  assert.equal(historyInsideComposer.ok, false)
  assert.equal(historyInsideComposer.reason, 'composer-project-context-missing')

  const partial = selectCodexDesktopTarget([window({ composerProject: 'DART Archive' })], receipt, 'DART')
  assert.equal(partial.ok, false)
  assert.equal(partial.reason, 'composer-project-context-missing')

  const partialActive = selectCodexDesktopTarget([window({
    extra: ['  - [1/5] Text "Active project: DART Archive"'],
  })], receipt, 'DART')
  assert.equal(partialActive.ok, false)
  assert.equal(partialActive.reason, 'active-project-conflict')
})

test('rejects unreadable or truncated trees and malformed rows', () => {
  let parsed = parseCodexAccessibilityTree(tree({ extra: ['  [Child list incomplete.]'] }))
  assert.equal(parsed.ok, false)
  parsed = parseCodexAccessibilityTree(tree().replace('    - [1/3] Edit', '        - [1/3] Edit'))
  assert.equal(parsed.ok, false)
  parsed = parseCodexAccessibilityTree('')
  assert.equal(parsed.ok, false)
})

test('parses JSON-escaped names and values exactly', () => {
  const quoted = tree({ editor: 'say "hello" \\\\ now' })
  const parsed = parseCodexAccessibilityTree(quoted)
  assert.equal(parsed.ok, true)
  const result = selectCodexDesktopTarget([window({ editor: 'say "hello" \\\\ now' })], 'say "hello" \\\\ now', 'DART')
  assert.equal(result.ok, true)
})

test('prefill check accepts a blank editor without a composer project label and rejects drafts', () => {
  const blank = window({ editor: '', composerProject: null })
  assert.deepEqual(checkCodexDesktopPrefill([blank], receipt, 'DART'), { ok: true, windowId: 'w1' })

  const draft = checkCodexDesktopPrefill([window({ editor: 'keep this draft' })], receipt, 'DART')
  assert.equal(draft.ok, false)
  assert.equal(draft.reason, 'draft-present')
  assert.ok(draft.observations.length >= 1)

  const prefilled = checkCodexDesktopPrefill([window()], receipt, 'DART')
  assert.equal(prefilled.ok, false)
  assert.equal(prefilled.reason, 'prefill-already-present')

  const doubled = checkCodexDesktopPrefill([
    window({ windowId: 'w1', editor: '' }),
    window({ windowId: 'w2', editor: '' }),
  ], receipt, 'DART')
  assert.equal(doubled.ok, false)
  assert.equal(doubled.reason, 'window-ambiguous')
})

test('focus fixture: ancestor Window focus is allowed and the adjacent title project group selects edit 193 and send 204', () => {
  const parsed = parseCodexAccessibilityTree(focusFixture)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.nodes.length, 217)
  assert.equal(parsed.nodes.filter(node => node.focused).length, 2)

  const selected = selectCodexDesktopTarget(
    [{ windowId: 'w1', title: 'ChatGPT', tree: focusFixture }], receipt, 'DART')
  assert.deepEqual(selected, {
    ok: true,
    target: { windowId: 'w1', editorId: '1/193', sendId: '1/204' },
  })

  const observed = observeCodexAccessibilityTree(focusFixture, receipt, 'DART')
  assert.equal(observed.parse.ok, true)
  assert.equal(observed.focusCount, 2)
  assert.equal(observed.editors.find(editor => editor.controlType === 'Edit').focused, true)
  assert.equal(observed.receipt.exactEditorCount, 1)
  assert.equal(observed.project.composerHasLabel, true)
  assert.equal(observed.project.matched, true)
  assert.equal(observed.project.activeProject, 'none')
  assert.equal(observed.invokeControls.some(item => item.nameAccepted && item.inComposerContext), true)
  assert.deepEqual(
    checkCodexDesktopObservation({ windowId: 'w1', title: 'ChatGPT', tree: focusFixture }, receipt, 'DART'),
    { ok: true, windowId: 'w1' })
})

test('focus fixture negatives: sidebar, history, another area, another window and conflict still fail', () => {
  const noTitle = focusFixture.replace(
    '[1/186] Button expanded=false "DART"', '[1/186] Button expanded=false "OTHER"')
  assert.equal(observeCodexAccessibilityTree(noTitle, receipt, 'DART').project.composerHasLabel, false)
  const sidebar = selectCodexDesktopTarget(
    [{ windowId: 'w1', title: 'ChatGPT', tree: noTitle }], receipt, 'DART')
  assert.equal(sidebar.ok, false)
  assert.equal(sidebar.reason, 'composer-project-context-missing')

  const lines = focusFixture.split('\n')
  const history = [lines[0], `  - [1/999] Text "Previous" = ${q(receipt)}`, ...lines.slice(1)].join('\n')
  const historyResult = selectCodexDesktopTarget(
    [{ windowId: 'w1', title: 'ChatGPT', tree: history }], receipt, 'DART')
  assert.equal(historyResult.ok, false)
  assert.equal(historyResult.reason, 'receipt-text-conflict')

  const conflict = [lines[0], '  - [1/998] Text "Active project: OTHER"', ...lines.slice(1)].join('\n')
  const conflictResult = selectCodexDesktopTarget(
    [{ windowId: 'w1', title: 'ChatGPT', tree: conflict }], receipt, 'DART')
  assert.equal(conflictResult.ok, false)
  assert.equal(conflictResult.reason, 'active-project-conflict')

  const focusResult = selectCodexDesktopTarget([
    { windowId: 'w1', title: 'ChatGPT', tree: focusFixture },
    { windowId: 'w2', title: 'ChatGPT', tree: focusFixture },
  ], receipt, 'DART')
  assert.equal(focusResult.ok, false)
  assert.equal(focusResult.reason, 'window-target-ambiguous')

  const independentFocus = [lines[0], '  - [1/997] Button focused "Other" patterns=["Invoke"]', ...lines.slice(1)].join('\n')
  const focusAmbiguous = selectCodexDesktopTarget(
    [{ windowId: 'w1', title: 'ChatGPT', tree: independentFocus }], receipt, 'DART')
  assert.equal(focusAmbiguous.ok, false)
  assert.equal(focusAmbiguous.reason, 'focus-ambiguous')
})

test('a second independent writable editor is rejected even when it is blank', () => {
  const blankSecond = window({
    extra: ['    - [1/5] Edit valueWritable=true "Other" = "" patterns=["Value"]'],
  })
  const result = selectCodexDesktopTarget([blankSecond], receipt, 'DART')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'writable-editor-ambiguous')
  assert.equal(checkCodexDesktopObservation(blankSecond, receipt, 'DART').ok, false)
})

test('the strict title group must be adjacent and unique; other areas and separators never count', () => {
  const strictTitle = [
    '- [1/1] Window "Codex"',
    '  - [1/2] Group "Main"',
    '    - [1/3] Group "Title"',
    '      - [1/4] Button "DART" patterns=["ExpandCollapse"]',
    '    - [1/5] Group "Composer"',
    `      - [1/6] Edit focused valueWritable=true "Message" = ${q(receipt)} patterns=["Value"]`,
    '      - [1/7] Button "Send" patterns=["Invoke"]',
  ].join('\n')
  assert.deepEqual(
    selectCodexDesktopTarget([{ windowId: 'w1', title: 'Codex', tree: strictTitle }], receipt, 'DART'),
    { ok: true, target: { windowId: 'w1', editorId: '1/6', sendId: '1/7' } })
  assert.equal(observeCodexAccessibilityTree(strictTitle, receipt, 'DART').project.composerHasLabel, true)

  const duplicate = strictTitle.replace(
    '      - [1/4] Button "DART" patterns=["ExpandCollapse"]',
    '      - [1/4] Button "DART" patterns=["ExpandCollapse"]\n      - [1/8] Button "DART" patterns=["ExpandCollapse"]')
  const duplicateResult = selectCodexDesktopTarget(
    [{ windowId: 'w1', title: 'Codex', tree: duplicate }], receipt, 'DART')
  assert.equal(duplicateResult.ok, false)
  assert.equal(duplicateResult.reason, 'project-selector-ambiguous')
  assert.equal(observeCodexAccessibilityTree(duplicate, receipt, 'DART').project.composerHasLabel, false)

  const separated = strictTitle.replace(
    '    - [1/5] Group "Composer"',
    '    - [1/8] Group "Separator"\n    - [1/5] Group "Composer"')
  const separatedResult = selectCodexDesktopTarget(
    [{ windowId: 'w1', title: 'Codex', tree: separated }], receipt, 'DART')
  assert.equal(separatedResult.ok, false)
  assert.equal(separatedResult.reason, 'composer-project-context-missing')

  const otherArea = [
    '- [1/1] Window "Codex"',
    '  - [1/2] Group "Main"',
    '    - [1/3] Group "Other area"',
    '      - [1/4] Button "DART" patterns=["ExpandCollapse"]',
    '    - [1/8] Group "Separator"',
    '    - [1/5] Group "Composer"',
    `      - [1/6] Edit focused valueWritable=true "Message" = ${q(receipt)} patterns=["Value"]`,
    '      - [1/7] Button "Send" patterns=["Invoke"]',
  ].join('\n')
  const otherResult = selectCodexDesktopTarget(
    [{ windowId: 'w1', title: 'Codex', tree: otherArea }], receipt, 'DART')
  assert.equal(otherResult.ok, false)
  assert.equal(otherResult.reason, 'composer-project-context-missing')
})

test('observation binding accepts blank and draft composers but requires one focused writable editor', () => {
  assert.deepEqual(
    checkCodexDesktopObservation(window({ editor: '', composerProject: null }), receipt, 'DART'),
    { ok: true, windowId: 'w1' })
  assert.deepEqual(
    checkCodexDesktopObservation(window({ editor: 'KEEP-THIS-DRAFT', composerProject: null }), receipt, 'DART'),
    { ok: true, windowId: 'w1' })
  const noSend = window({ editor: '', composerProject: null, send: null })
  assert.deepEqual(checkCodexDesktopObservation(noSend, receipt, 'DART'), { ok: true, windowId: 'w1' })

  const ambiguous = window({
    editor: '',
    composerProject: null,
    extra: ['    - [1/5] Edit valueWritable=true "Other" = "" patterns=["Value"]'],
  })
  const ambiguousResult = checkCodexDesktopObservation(ambiguous, receipt, 'DART')
  assert.equal(ambiguousResult.ok, false)
  assert.equal(ambiguousResult.reason, 'writable-editor-ambiguous')

  const extraFocus = window({
    editor: '',
    composerProject: null,
    extra: ['  - [1/5] Button focused "Other" patterns=["Invoke"]'],
  })
  const extraFocusResult = checkCodexDesktopObservation(extraFocus, receipt, 'DART')
  assert.equal(extraFocusResult.ok, false)
  assert.equal(extraFocusResult.reason, 'focus-ambiguous')
})

function aggregateMirrorTree(options = {}) {
  const document = options.document ?? 'Document valueWritable=false'
  const value = options.value ?? `${'x'.repeat(20)}${receipt}${'y'.repeat(20)}`
  const documentName = options.documentName ?? 'ChatGPT'
  return [
    '- [1/1] Window "Codex"',
    `  - [1/2] ${document} ${q(documentName)} = ${q(value)} patterns=["Value", "Text"]`,
    '    - [1/3] Group "Main"',
    '      - [1/4] Group "Title"',
    '        - [1/5] Button "DART" patterns=["ExpandCollapse"]',
    '      - [1/6] Group "Composer"',
    `        - [1/7] Edit focused valueWritable=true "Message" = ${q(receipt)} patterns=["Value"]`,
    '        - [1/8] Button "Send" patterns=["Invoke"]',
  ].join('\n')
}

test('the read-only ancestor Document aggregate mirror is accepted only once with one exact receipt and no duplicate head', () => {
  const base = aggregateMirrorTree()
  assert.deepEqual(
    selectCodexDesktopTarget([{ windowId: 'w1', title: 'Codex', tree: base }], receipt, 'DART'),
    { ok: true, target: { windowId: 'w1', editorId: '1/7', sendId: '1/8' } })

  for (const value of [
    `x${receipt.slice(0, -1)}y`,
    `x${receipt.slice(0, 24)}y`,
    `x${receipt}y${receipt}`,
    `x${receipt}y${receipt.slice(0, 24)}`,
  ]) {
    const result = selectCodexDesktopTarget(
      [{ windowId: 'w1', title: 'Codex', tree: aggregateMirrorTree({ value }) }], receipt, 'DART')
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'receipt-text-conflict')
  }

  const nonAncestor = aggregateMirrorTree().replace(
    '        - [1/8] Button "Send" patterns=["Invoke"]',
    '        - [1/8] Button "Send" patterns=["Invoke"]\n'
      + `  - [1/9] Document valueWritable=false "Other" = ${q(`x${receipt}y`)} patterns=["Value", "Text"]`)
  const nonAncestorResult = selectCodexDesktopTarget(
    [{ windowId: 'w1', title: 'Codex', tree: nonAncestor }], receipt, 'DART')
  assert.equal(nonAncestorResult.ok, false)
  assert.equal(nonAncestorResult.reason, 'receipt-text-conflict')

  const otherFieldResult = selectCodexDesktopTarget(
    [{ windowId: 'w1', title: 'Codex', tree: aggregateMirrorTree({ documentName: receipt }) }], receipt, 'DART')
  assert.equal(otherFieldResult.ok, false)
  assert.equal(otherFieldResult.reason, 'receipt-text-conflict')

  const nonDocumentResult = selectCodexDesktopTarget(
    [{ windowId: 'w1', title: 'Codex', tree: aggregateMirrorTree({ document: 'Group valueWritable=false' }) }],
    receipt, 'DART')
  assert.equal(nonDocumentResult.ok, false)
  assert.equal(nonDocumentResult.reason, 'receipt-text-conflict')

  const writableResult = selectCodexDesktopTarget(
    [{ windowId: 'w1', title: 'Codex', tree: aggregateMirrorTree({ document: 'Document valueWritable=true' }) }],
    receipt, 'DART')
  assert.equal(writableResult.ok, false)

  const aggregate = `x${receipt}y`
  const duplicateAncestors = [
    '- [1/1] Window "Codex"',
    `  - [1/2] Document valueWritable=false "ChatGPT" = ${q(aggregate)} patterns=["Value", "Text"]`,
    `    - [1/3] Document valueWritable=false "ChatGPT" = ${q(aggregate)} patterns=["Value", "Text"]`,
    '      - [1/4] Group "Main"',
    '        - [1/5] Group "Title"',
    '          - [1/6] Button "DART" patterns=["ExpandCollapse"]',
    '        - [1/7] Group "Composer"',
    `          - [1/8] Edit focused valueWritable=true "Message" = ${q(receipt)} patterns=["Value"]`,
    '          - [1/9] Button "Send" patterns=["Invoke"]',
  ].join('\n')
  const duplicateResult = selectCodexDesktopTarget(
    [{ windowId: 'w1', title: 'Codex', tree: duplicateAncestors }], receipt, 'DART')
  assert.equal(duplicateResult.ok, false)
  assert.equal(duplicateResult.reason, 'receipt-text-conflict')
})
