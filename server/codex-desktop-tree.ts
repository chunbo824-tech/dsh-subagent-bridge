// Strict parser and selector for DSH Computer Use's Windows accessibility
// tree. Only one unambiguous target window, focused writable editor and its
// unique enabled send control may pass.

export type CuaWindowSnapshot = {
  windowId: string
  title: string
  tree: string
}

export type CuaTreeNode = {
  id: string
  controlType: string
  name: string
  value?: string
  placeholder?: string
  helpText?: string
  automationId?: string
  selectedText?: string
  focused: boolean
  disabled: boolean
  valueWritable?: string
  patterns: string[]
  depth: number
  parent?: number
}

export type CodexDesktopTarget = {
  windowId: string
  editorId: string
  sendId: string
}

export type CodexDesktopPrefill =
  | { ok: true; windowId: string }
  | { ok: false; reason: string; observations: CodexTreeObservation[] }

export type TreeParse =
  | { ok: true; nodes: CuaTreeNode[] }
  | { ok: false; reason: string }

export type TargetSelection =
  | { ok: true; target: CodexDesktopTarget }
  | { ok: false; reason: string }

const failure = (reason: string): { ok: false; reason: string } => ({ ok: false, reason })

function readJsonString(text: string, start: number): { value: string; end: number } | undefined {
  if (text[start] !== '"') return undefined
  let index = start + 1
  while (index < text.length) {
    if (text[index] === '\\') {
      index += 2
      continue
    }
    if (text[index] === '"') {
      try {
        const value = JSON.parse(text.slice(start, index + 1)) as unknown
        return typeof value === 'string' ? { value, end: index + 1 } : undefined
      } catch {
        return undefined
      }
    }
    index += 1
  }
  return undefined
}

function readBracketValue(text: string, start: number): { raw: string; end: number } | undefined {
  if (text[start] !== '[') return undefined
  let index = start + 1
  let quoted = false
  while (index < text.length) {
    const char = text[index]
    if (quoted) {
      if (char === '\\') index += 1
      else if (char === '"') quoted = false
    } else if (char === '"') quoted = true
    else if (char === ']') return { raw: text.slice(start, index + 1), end: index + 1 }
    index += 1
  }
  return undefined
}

type ParsedFields = Omit<CuaTreeNode, 'id' | 'controlType' | 'depth' | 'parent'>

function parseNodeTail(tail: string): { ok: true; value: ParsedFields } | { ok: false; reason: string } {
  let rest = tail
  let focused = false
  let disabled = false
  let valueWritable: string | undefined
  const flag = /^ (disabled|focused|selected=(?:true|false)|expanded=(?:true|false)|valueWritable=(?:true|false|unknown)|selectionWritable=(?:true|false))/
  for (let match = flag.exec(rest); match !== null; match = flag.exec(rest)) {
    const token = match[1]!
    if (token === 'focused') focused = true
    else if (token === 'disabled') disabled = true
    else if (token.startsWith('valueWritable=')) valueWritable = token.slice('valueWritable='.length)
    rest = rest.slice(match[0].length)
  }
  let name = ''
  if (rest.startsWith(' "')) {
    const read = readJsonString(rest, 1)
    if (read === undefined) return failure('name-json')
    name = read.value
    rest = rest.slice(read.end)
  }
  let value: string | undefined
  if (rest.startsWith(' = ')) {
    rest = rest.slice(3)
    if (rest === 'unavailable' || rest.startsWith('unavailable ')) {
      rest = rest.slice('unavailable'.length)
    } else {
      const read = readJsonString(rest, 0)
      if (read === undefined) return failure('value-json')
      value = read.value
      rest = rest.slice(read.end)
    }
  }
  const fields: Partial<ParsedFields> = { name, focused, disabled, valueWritable, patterns: [] }
  if (value !== undefined) fields.value = value
  while (rest.length > 0) {
    if (rest[0] !== ' ') return failure('tail-separator')
    rest = rest.slice(1)
    const stringField = /^(placeholder|helpText|automationId|selectedText)=/.exec(rest)
    if (stringField !== null) {
      rest = rest.slice(stringField[0].length)
      const read = readJsonString(rest, 0)
      if (read === undefined) return failure(`${stringField[1]}-json`)
      const key = stringField[1] as 'placeholder' | 'helpText' | 'automationId' | 'selectedText'
      if (key === 'placeholder' || key === 'helpText' || key === 'automationId' || key === 'selectedText') {
        fields[key] = read.value
      }
      rest = rest.slice(read.end)
      continue
    }
    if (rest.startsWith('selection=')) {
      rest = rest.slice('selection='.length)
      if (rest.startsWith('unavailable')) {
        rest = rest.slice('unavailable'.length)
        continue
      }
      const match = /^\[\d+,\d+\]/.exec(rest)
      if (match === null) return failure('selection')
      rest = rest.slice(match[0].length)
      continue
    }
    if (rest.startsWith('patterns=')) {
      const bracket = readBracketValue(rest, 'patterns='.length)
      if (bracket === undefined) return failure('patterns')
      try {
        const parsed = JSON.parse(bracket.raw) as unknown
        if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string')) return failure('patterns-json')
        fields.patterns = parsed as string[]
      } catch {
        return failure('patterns-json')
      }
      rest = rest.slice(bracket.end)
      continue
    }
    if (rest.startsWith('bounds=')) {
      const bracket = readBracketValue(rest, 'bounds='.length)
      if (bracket === undefined) return failure('bounds')
      rest = rest.slice(bracket.end)
      continue
    }
    return failure('unknown-attribute')
  }
  return { ok: true, value: fields as ParsedFields }
}

export function parseCodexAccessibilityTree(text: string): TreeParse {
  if (typeof text !== 'string' || text.trim() === '') return failure('empty-tree')
  const nodes: CuaTreeNode[] = []
  const stack: number[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line === '') continue
    if (line.startsWith('Diff too large.')
        || line.includes('[Child list incomplete.]')
        || line.includes('[One child could not be read.]')
        || line.includes('[truncated:')
        || line.includes('[menu contents omitted')) {
      return failure('unreadable-or-truncated')
    }
    const match = /^( *)(?:- )\[([0-9]+(?:\/[0-9]+)*)\] ([A-Za-z][A-Za-z0-9]*)(.*)$/.exec(line)
    if (match === null) return failure('line-format')
    const spaces = match[1]!.length
    if (spaces % 2 !== 0) return failure('indent')
    const depth = spaces / 2
    if (depth > stack.length) return failure('depth-gap')
    if (depth === 0 && nodes.length > 0) return failure('multiple-roots')
    stack.length = depth
    const tail = parseNodeTail(match[4]!)
    if (!tail.ok) return failure(tail.reason)
    const id = match[2]!
    const controlType = match[3]!
    nodes.push({ id, controlType, ...tail.value, depth, ...(depth === 0 ? {} : { parent: stack[depth - 1] }) })
    stack.push(nodes.length - 1)
  }
  if (nodes.length === 0) return failure('empty-tree')
  return { ok: true, nodes }
}

function containsWholeLabel(text: string, label: string): boolean {
  if (label === '') return false
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}([^\\p{L}\\p{N}]|$)`, 'iu').test(text)
}

function exactProjectLabel(text: string, label: string): boolean {
  return text.trim().toLowerCase() === label.trim().toLowerCase()
}

function isProjectSelector(node: CuaTreeNode): boolean {
  return node.controlType === 'ComboBox'
    || node.controlType === 'ComboBoxItem'
    || node.controlType === 'ListItem'
}

function isSendControlName(name: string): boolean {
  return /^(?:send|send message|send prompt|send now|submit|发送|发送消息|发送提示|提交)$/i.test(name.trim())
}

function textFields(node: CuaTreeNode): string[] {
  return [node.name, node.placeholder, node.helpText, node.automationId, node.selectedText]
    .filter((value): value is string => typeof value === 'string' && value !== '')
    .concat(node.value === undefined ? [] : [node.value])
}

function ancestors(nodes: readonly CuaTreeNode[], start: number): number[] {
  const result: number[] = []
  let parent = nodes[start]?.parent
  while (parent !== undefined) {
    result.push(parent)
    parent = nodes[parent]?.parent
  }
  return result
}

function lowestCommonAncestor(nodes: readonly CuaTreeNode[], left: number, right: number): number | undefined {
  const fromLeft = new Set<number>([left, ...ancestors(nodes, left)])
  let current: number | undefined = right
  while (current !== undefined) {
    if (fromLeft.has(current)) return current
    current = nodes[current]?.parent
  }
  return undefined
}

function subtree(nodes: readonly CuaTreeNode[], root: number): number[] {
  const result: number[] = []
  for (let index = 0; index < nodes.length; index += 1) {
    let current: number | undefined = index
    while (current !== undefined) {
      if (current === root) {
        result.push(index)
        break
      }
      current = nodes[current]?.parent
    }
  }
  return result
}

function countOccurrences(text: string, part: string): number {
  if (part === '') return 0
  let count = 0
  let from = 0
  for (;;) {
    const at = text.indexOf(part, from)
    if (at === -1) return count
    count += 1
    from = at + 1
  }
}

/**
 * A focused Window (or another container that owns the editor) is not a
 * competing focus target. Only a focused node outside the editor's strict
 * ancestor chain makes focus ambiguous.
 */
function focusedOutsideEditor(nodes: readonly CuaTreeNode[], editorIndex: number): boolean {
  const editorAncestors = new Set(ancestors(nodes, editorIndex))
  for (let index = 0; index < nodes.length; index += 1) {
    if (index === editorIndex || !nodes[index]!.focused) continue
    if (!editorAncestors.has(index)) return true
  }
  return false
}

type ComposerProjectMatch = 'match' | 'ambiguous' | 'none'

/**
 * The main composer can show the project on a title row: the Group directly
 * above the composer Group must own exactly one exact project
 * ExpandCollapse Button. A sidebar, history row or any other area is not
 * adjacent in this chain and never counts.
 */
function strictComposerProject(
  nodes: readonly CuaTreeNode[],
  composerIndex: number,
  projectLabel: string,
): ComposerProjectMatch {
  const composer = nodes[composerIndex]
  if (composer === undefined || composer.parent === undefined) return 'none'
  const mainIndex = composer.parent
  const main = nodes[mainIndex]
  if (main === undefined || main.controlType === 'Window') return 'none'
  const siblings: number[] = []
  for (let index = 0; index < nodes.length; index += 1) {
    if (nodes[index]!.parent === mainIndex) siblings.push(index)
  }
  const at = siblings.indexOf(composerIndex)
  if (at <= 0) return 'none'
  const titleIndex = siblings[at - 1]!
  if (nodes[titleIndex]!.controlType !== 'Group') return 'none'
  let matches = 0
  for (const index of subtree(nodes, titleIndex)) {
    const node = nodes[index]!
    if (node.controlType === 'Button' && node.patterns.includes('ExpandCollapse')
        && exactProjectLabel(node.name, projectLabel)) matches += 1
  }
  if (matches === 0) return 'none'
  return matches === 1 ? 'match' : 'ambiguous'
}

function activeProjectValue(text: string): string | undefined {
  const match = /^(?:active|current|selected)\s+project\s*[:=\-–—]\s*(.+)$/iu.exec(text.trim())
    ?? /^(?:当前|已选|活动)项目\s*[:：=\-–—]\s*(.+)$/u.exec(text.trim())
  return match?.[1]?.trim()
}

function neutralWindowTitle(title: string, projectLabel: string): boolean {
  return containsWholeLabel(title, projectLabel)
    || /\b(?:codex|chatgpt|openai|new (?:chat|thread)|chat)\b/iu.test(title)
    || /新对话|新会话|新聊天/u.test(title)
}

/**
 * Select one target only when the visible candidate windows, the focused
 * writable editor with the exact receipt text, and its single send control
 * are unambiguous in the same window.
 */
export function selectCodexDesktopTarget(
  windows: readonly CuaWindowSnapshot[],
  receiptText: string,
  projectLabel: string,
): TargetSelection {
  if (typeof receiptText !== 'string' || receiptText.trim() === '') return failure('empty-receipt')
  if (typeof projectLabel !== 'string' || projectLabel.trim() === '') return failure('empty-project-label')
  if (windows.length === 0) return failure('no-candidate-window')
  const head = receiptText.slice(0, Math.min(24, receiptText.length))
  const targets: CodexDesktopTarget[] = []
  for (const window of windows) {
    if (typeof window.windowId !== 'string' || window.windowId === '' || typeof window.title !== 'string') {
      return failure('window-identity')
    }
    const parsed = parseCodexAccessibilityTree(window.tree)
    if (!parsed.ok) return failure('tree-parse')
    const nodes = parsed.nodes
    const editors = nodes.filter(node => (node.controlType === 'Edit' || node.controlType === 'Document')
      && node.valueWritable === 'true' && node.value === receiptText && !node.disabled)
    if (editors.length !== 1) return failure(editors.length === 0 ? 'exact-editor-missing' : 'editor-ambiguous')
    const editor = editors[0]!
    const editorIndex = nodes.indexOf(editor)
    if (!editor.focused) return failure('editor-not-focused')
    if (focusedOutsideEditor(nodes, editorIndex)) return failure('focus-ambiguous')
    // Two independent writable editors are ambiguous even when the second is
    // blank: it could receive text or become the destination of a later action.
    if (nodes.filter(node => (node.controlType === 'Edit' || node.controlType === 'Document')
      && node.valueWritable === 'true' && !node.disabled).length !== 1) {
      return failure('writable-editor-ambiguous')
    }
    const allSendLike = nodes.filter(node => node.patterns.includes('Invoke') && isSendControlName(node.name))
    if (allSendLike.length !== 1) return failure(allSendLike.length === 0 ? 'send-control-missing' : 'send-control-ambiguous')
    const send = allSendLike[0]!
    const sendIndex = nodes.indexOf(send)
    if (send.controlType !== 'Button' || send.disabled) return failure('send-control-unusable')
    if (!neutralWindowTitle(window.title, projectLabel)) return failure('window-title-ambiguous')

    // The send control must belong to a proper sub-container that also owns
    // this editor. A root-level common ancestor with only a sidebar project
    // label is not enough evidence of the active project/editor context.
    const composer = lowestCommonAncestor(nodes, editorIndex, sendIndex)
    if (composer === undefined) return failure('send-control-not-same-editor-area')
    const composerNode = nodes[composer]
    if (composer === 0 || composerNode?.controlType === 'Window') {
      return failure('send-control-not-same-editor-area')
    }
    const composerIndexes = new Set(subtree(nodes, composer))
    if (!composerIndexes.has(editorIndex) || !composerIndexes.has(sendIndex)) {
      return failure('send-control-not-same-editor-area')
    }
    if (nodes.filter((node, index) => composerIndexes.has(index)
      && (node.controlType === 'Edit' || node.controlType === 'Document')
      && node.valueWritable === 'true' && !node.disabled).length !== 1) {
      return failure('writable-editor-ambiguous')
    }

    let composerProject = false
    for (const index of composerIndexes) {
      const node = nodes[index]!
      for (const field of textFields(node)) {
        if (node === editor && field === editor.value) continue
        if (isProjectSelector(node) && exactProjectLabel(field, projectLabel)) composerProject = true
        const active = activeProjectValue(field)
        if (active !== undefined && !exactProjectLabel(active, projectLabel)) {
          return failure('active-project-conflict')
        }
      }
    }
    const titleProject = strictComposerProject(nodes, composer, projectLabel)
    if (titleProject === 'ambiguous') return failure('project-selector-ambiguous')
    if (titleProject === 'match') composerProject = true
    if (!composerProject) return failure('composer-project-context-missing')
    // An explicit current-project marker anywhere in the window must agree
    // with the composer's project. A sidebar project label alone cannot act as
    // that marker.
    for (const node of nodes) {
      for (const field of textFields(node)) {
        if (node === editor && field === editor.value) continue
        const active = activeProjectValue(field)
        if (active !== undefined && !exactProjectLabel(active, projectLabel)) {
          return failure('active-project-conflict')
        }
      }
    }
    // The editor's own descendant Text mirrors the editor value in the
    // accessibility tree. Its read-only ancestor Document can also aggregate
    // the same value into one larger page text. Allow only that one value
    // field when it contains exactly one complete exact receipt and the head
    // appears exactly once in it. All other fields/nodes/prefixes still fail.
    const editorSubtree = new Set(subtree(nodes, editorIndex))
    const editorAncestors = new Set(ancestors(nodes, editorIndex))
    const receiptMirrors: number[] = []
    for (const index of editorAncestors) {
      const node = nodes[index]!
      if (node.controlType !== 'Document' || node.valueWritable !== 'false') continue
      const value = node.value
      if (typeof value !== 'string' || value === '') continue
      if (countOccurrences(value, receiptText) === 1 && countOccurrences(value, head) === 1) {
        receiptMirrors.push(index)
      }
    }
    if (receiptMirrors.length > 1) return failure('receipt-text-conflict')
    const receiptMirror = receiptMirrors[0]
    for (let index = 0; index < nodes.length; index += 1) {
      if (editorSubtree.has(index)) continue
      const node = nodes[index]!
      const fields: [string, string | undefined][] = [
        ['name', node.name],
        ['placeholder', node.placeholder],
        ['helpText', node.helpText],
        ['automationId', node.automationId],
        ['selectedText', node.selectedText],
        ...(node.value === undefined ? [] : [['value', node.value] as [string, string]]),
      ]
      for (const [kind, field] of fields) {
        if (field === undefined) continue
        if (kind === 'value' && index === receiptMirror) continue
        if (field.includes(head) || receiptText.startsWith(field) && field.length >= head.length) {
          return failure('receipt-text-conflict')
        }
      }
    }
    targets.push({ windowId: window.windowId, editorId: editor.id, sendId: send.id })
  }
  if (targets.length !== 1) return failure('window-target-ambiguous')
  return { ok: true, target: targets[0]! }
}

/**
 * Before opening the fixed deep link, require the current window to be the
 * only visible one and every writable editor to be empty. Any non-blank
 * writable editor, or an already-prefilled receipt, refuses so a project
 * draft is never overwritten. The caller separately proves the native
 * selected-project state; the in-window project label is only accepted
 * inside the composer after the prefill (see selectCodexDesktopTarget).
 */
export function checkCodexDesktopPrefill(
  windows: readonly CuaWindowSnapshot[],
  receiptText: string,
  projectLabel: string,
): CodexDesktopPrefill {
  if (windows.length === 0) return { ok: false, reason: 'no-visible-window', observations: [] }
  if (windows.length !== 1) {
    return {
      ok: false,
      reason: windows.length > 4 ? 'window-count-exceeded' : 'window-ambiguous',
      observations: windows.slice(0, 4).map(window =>
        observeCodexAccessibilityTree(window?.tree ?? '', receiptText, projectLabel)),
    }
  }
  const window = windows[0]!
  if (typeof window.windowId !== 'string' || window.windowId === ''
      || typeof window.title !== 'string') {
    return { ok: false, reason: 'window-identity', observations: [] }
  }
  const observation = observeCodexAccessibilityTree(window.tree, receiptText, projectLabel)
  if (!observation.parse.ok) {
    return { ok: false, reason: observation.parse.reason ?? 'tree-parse', observations: [observation] }
  }
  if (observation.receipt.exactEditorCount > 0) {
    return { ok: false, reason: 'prefill-already-present', observations: [observation] }
  }
  const writable = observation.editors.filter(editor =>
    editor.valueWritable === 'true' && !editor.disabled)
  if (writable.some(editor => !editor.valueBlank)) {
    return { ok: false, reason: 'draft-present', observations: [observation] }
  }
  if (writable.length === 0) return { ok: false, reason: 'composer-missing', observations: [observation] }
  if (writable.length !== 1) {
    return { ok: false, reason: 'writable-editor-ambiguous', observations: [observation] }
  }
  if (!neutralWindowTitle(window.title, projectLabel)
      || observation.project.windowTitle === 'other') {
    return { ok: false, reason: 'window-title-ambiguous', observations: [observation] }
  }
  if (observation.project.activeProject === 'conflict') {
    return { ok: false, reason: 'active-project-conflict', observations: [observation] }
  }
  return { ok: true, windowId: window.windowId }
}

export type CodexDesktopObservationCheck =
  | { ok: true; windowId: string }
  | { ok: false; reason: string; observations: CodexTreeObservation[] }

/**
 * Bind the unique pre-stage window without judging the composer's content.
 * Blank editors, drafts and an already prefilled receipt all remain
 * observable so the model can inspect the screenshot and sanitized summary
 * first. Only one focused writable editor and no conflicting project marker
 * can be bound.
 */
export function checkCodexDesktopObservation(
  window: CuaWindowSnapshot,
  receiptText: string,
  projectLabel: string,
): CodexDesktopObservationCheck {
  if (typeof window.windowId !== 'string' || window.windowId === ''
      || typeof window.title !== 'string') {
    return { ok: false, reason: 'window-identity', observations: [] }
  }
  const observation = observeCodexAccessibilityTree(window.tree, receiptText, projectLabel)
  if (!observation.parse.ok) {
    return { ok: false, reason: observation.parse.reason ?? 'tree-parse', observations: [observation] }
  }
  const parsed = parseCodexAccessibilityTree(window.tree)
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason ?? 'tree-parse', observations: [observation] }
  }
  const nodes = parsed.nodes
  const writable = nodes.flatMap((node, index) =>
    (node.controlType === 'Edit' || node.controlType === 'Document')
      && node.valueWritable === 'true' && !node.disabled ? [index] : [])
  if (writable.length === 0) {
    return { ok: false, reason: 'composer-missing', observations: [observation] }
  }
  if (writable.length !== 1) {
    return { ok: false, reason: 'writable-editor-ambiguous', observations: [observation] }
  }
  const editorIndex = writable[0]!
  if (!nodes[editorIndex]!.focused) {
    return { ok: false, reason: 'editor-not-focused', observations: [observation] }
  }
  if (focusedOutsideEditor(nodes, editorIndex)) {
    return { ok: false, reason: 'focus-ambiguous', observations: [observation] }
  }
  if (!neutralWindowTitle(window.title, projectLabel) || observation.project.windowTitle === 'other') {
    return { ok: false, reason: 'window-title-ambiguous', observations: [observation] }
  }
  if (observation.project.activeProject === 'conflict') {
    return { ok: false, reason: 'active-project-conflict', observations: [observation] }
  }
  return { ok: true, windowId: window.windowId }
}

// ---------------------------------------------------------------------------
// Read-only observation evidence.
//
// The default create path keeps the full tree in host memory because it must
// select an exact editor and send control. The read-only observation path
// returns only this sanitized summary to DSH (and to the local diagnostic
// file). Every string copied from the tree is a control type or a UI
// Automation pattern name; names, values, placeholders, help text and titles
// never leave the program.

export type CodexObservedEditor = {
  controlType: string
  depth: number
  ancestorTypes: string[]
  focused: boolean
  disabled: boolean
  valueWritable: string | null
  patterns: string[]
  valueLength: number
  valueBlank: boolean
  valueMatchesReceipt: boolean
  placeholderPresent: boolean
  inComposerContext: boolean
}

export type CodexObservedInvoke = {
  controlType: string
  depth: number
  ancestorTypes: string[]
  disabled: boolean
  patterns: string[]
  nameAccepted: boolean
  inComposerContext: boolean
}

export type CodexTreeObservation = {
  treeBytes: number
  parse: { ok: boolean; reason?: string; nodes: number; maxDepth: number }
  controlTypes: Record<string, number>
  focusCount: number
  editorCount: number
  editors: CodexObservedEditor[]
  invokeCount: number
  invokeControls: CodexObservedInvoke[]
  project: {
    windowTitle: 'match' | 'neutral' | 'other' | 'unknown'
    labelAnywhere: boolean
    composerHasLabel: boolean
    activeProject: 'none' | 'match' | 'conflict'
    matched: boolean
  }
  receipt: { exactEditorCount: number; headSeen: boolean }
}

const TOKEN_NAME = /^[A-Za-z][A-Za-z0-9]{0,39}$/

function safeToken(value: string): string {
  return TOKEN_NAME.test(value) ? value : 'Other'
}

function safePatterns(patterns: readonly string[]): string[] {
  const result: string[] = []
  for (const pattern of patterns) {
    if (!TOKEN_NAME.test(pattern) || result.includes(pattern)) continue
    result.push(pattern)
    if (result.length >= 16) break
  }
  return result
}

function ancestorTypes(nodes: readonly CuaTreeNode[], index: number): string[] {
  return ancestors(nodes, index).reverse().map(parent => safeToken(nodes[parent]!.controlType))
}

function emptyObservation(treeBytes: number, reason?: string): CodexTreeObservation {
  return {
    treeBytes,
    parse: { ok: false, ...(reason === undefined ? {} : { reason }), nodes: 0, maxDepth: -1 },
    controlTypes: {},
    focusCount: 0,
    editorCount: 0,
    editors: [],
    invokeCount: 0,
    invokeControls: [],
    project: {
      windowTitle: 'unknown',
      labelAnywhere: false,
      composerHasLabel: false,
      activeProject: 'none',
      matched: false,
    },
    receipt: { exactEditorCount: 0, headSeen: false },
  }
}

/**
 * Summarize one already-read accessibility tree without retaining titles,
 * element names, chat content, field values, placeholders or help text.
 */
export function observeCodexAccessibilityTree(
  tree: string,
  receiptText: string,
  projectLabel: string,
): CodexTreeObservation {
  const text = typeof tree === 'string' ? tree : ''
  const treeBytes = new TextEncoder().encode(text).byteLength
  const parsed = parseCodexAccessibilityTree(text)
  if (!parsed.ok) return emptyObservation(treeBytes, parsed.reason)

  const nodes = parsed.nodes
  const receipt = typeof receiptText === 'string' ? receiptText : ''
  const label = typeof projectLabel === 'string' ? projectLabel : ''
  const head = receipt.slice(0, Math.min(24, receipt.length))
  const editorIndexes = nodes.flatMap((node, index) =>
    node.controlType === 'Edit' || node.controlType === 'Document' ? [index] : [])
  const writableEditorIndexes = editorIndexes.filter(index => {
    const node = nodes[index]!
    return node.valueWritable === 'true' && !node.disabled
  })
  const invokeIndexes = nodes.flatMap((node, index) =>
    node.patterns.includes('Invoke') ? [index] : [])
  const sendIndexes = invokeIndexes.filter(index => isSendControlName(nodes[index]!.name))

  // The composer is the deepest proper subtree that contains both a writable
  // editor and a send-like Invoke control.
  let composerRoot: number | undefined
  for (const editorIndex of writableEditorIndexes) {
    for (const sendIndex of sendIndexes) {
      const lca = lowestCommonAncestor(nodes, editorIndex, sendIndex)
      if (lca === undefined || lca === 0 || nodes[lca]!.controlType === 'Window') continue
      if (composerRoot === undefined || nodes[lca]!.depth > nodes[composerRoot]!.depth) composerRoot = lca
    }
  }
  if (composerRoot === undefined && writableEditorIndexes.length > 0) {
    const parent = nodes[writableEditorIndexes[0]!]!.parent
    if (parent !== undefined && nodes[parent]!.controlType !== 'Window') composerRoot = parent
  }
  const composerIndexes = composerRoot === undefined ? new Set<number>() : new Set(subtree(nodes, composerRoot))
  const strictProject = composerRoot === undefined
    ? 'none'
    : strictComposerProject(nodes, composerRoot, label)

  let labelAnywhere = false
  let composerHasLabel = false
  let activeState: 'none' | 'match' | 'conflict' = 'none'
  let headSeen = false
  let exactEditorCount = 0
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]!
    const editable = node.controlType === 'Edit' || node.controlType === 'Document'
    if (editable && node.valueWritable === 'true' && !node.disabled && node.value === receipt && receipt !== '') {
      exactEditorCount += 1
    }
    for (const field of textFields(node)) {
      if (editable && field === node.value) continue
      if (containsWholeLabel(field, label)) {
        labelAnywhere = true
      }
      if (isProjectSelector(node) && composerIndexes.has(index) && exactProjectLabel(field, label)) {
        composerHasLabel = true
      }
      const active = activeProjectValue(field)
      if (active !== undefined) {
        if (exactProjectLabel(active, label)) activeState = activeState === 'conflict' ? 'conflict' : 'match'
        else activeState = 'conflict'
      }
      if (head !== '' && field.includes(head)) headSeen = true
    }
  }
  if (strictProject === 'match') composerHasLabel = true

  const rootName = nodes.find(node => node.depth === 0)?.name
    ?? nodes.find(node => node.depth === 0)?.value
    ?? ''
  const windowTitle: CodexTreeObservation['project']['windowTitle'] = rootName === ''
    ? 'unknown'
    : containsWholeLabel(rootName, label)
      ? 'match'
      : neutralWindowTitle(rootName, label)
        ? 'neutral'
        : 'other'

  const counts = new Map<string, number>()
  let focusCount = 0
  let maxDepth = 0
  for (const node of nodes) {
    const key = safeToken(node.controlType)
    counts.set(key, (counts.get(key) ?? 0) + 1)
    if (node.focused) focusCount += 1
    if (node.depth > maxDepth) maxDepth = node.depth
  }
  const controlTypes = Object.fromEntries(
    [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).slice(0, 24),
  )

  const editorOrder = [...editorIndexes].sort((left, right) => {
    const leftNode = nodes[left]!
    const rightNode = nodes[right]!
    return Number(rightNode.valueWritable === 'true') - Number(leftNode.valueWritable === 'true')
      || Number(rightNode.focused) - Number(leftNode.focused)
      || left - right
  })
  const editors: CodexObservedEditor[] = editorOrder.slice(0, 16).map(index => {
    const node = nodes[index]!
    return {
      controlType: safeToken(node.controlType),
      depth: node.depth,
      ancestorTypes: ancestorTypes(nodes, index),
      focused: node.focused,
      disabled: node.disabled,
      valueWritable: node.valueWritable ?? null,
      patterns: safePatterns(node.patterns),
      valueLength: node.value?.length ?? 0,
      valueBlank: (node.value ?? '').trim() === '',
      valueMatchesReceipt: receipt !== '' && node.value === receipt,
      placeholderPresent: typeof node.placeholder === 'string' && node.placeholder !== '',
      inComposerContext: composerIndexes.has(index),
    }
  })

  // Keep the composer's own Invoke controls in the bounded summary even when
  // a large sidebar has many earlier Invoke nodes.
  const orderedInvokes = [...invokeIndexes].sort((left, right) =>
    Number(composerIndexes.has(right)) - Number(composerIndexes.has(left)))
  const invokeControls: CodexObservedInvoke[] = orderedInvokes.slice(0, 24).map(index => {
    const node = nodes[index]!
    return {
      controlType: safeToken(node.controlType),
      depth: node.depth,
      ancestorTypes: ancestorTypes(nodes, index),
      disabled: node.disabled,
      patterns: safePatterns(node.patterns),
      nameAccepted: isSendControlName(node.name),
      inComposerContext: composerIndexes.has(index),
    }
  })

  return {
    treeBytes,
    parse: { ok: true, nodes: nodes.length, maxDepth },
    controlTypes,
    focusCount,
    editorCount: editorIndexes.length,
    editors,
    invokeCount: invokeIndexes.length,
    invokeControls,
    project: {
      windowTitle,
      labelAnywhere,
      composerHasLabel,
      activeProject: activeState,
      matched: composerHasLabel && windowTitle !== 'other' && activeState !== 'conflict',
    },
    receipt: { exactEditorCount, headSeen },
  }
}
