import { readFileSync } from 'node:fs'

// Fictional example pins for the retired, isolated P7 experiment. The normal
// plugin entrypoint does not construct, provide or activate P7 services; these
// values exist only so focused simulation tests can exercise the strict loader
// and prompt templates without any real local paths, identifiers or receipts.
export type CodexP7Pins = {
  project: string
  projectLabel: string
  projectId: string
  appId: string
  handoffId: string
  receiptText: string
  startPrompt: string
  observePrompt: string
  preparePrompt: string
  submitPrompt: string
}

const EMPTY: CodexP7Pins = {
  project: '',
  projectLabel: '',
  projectId: '',
  appId: '',
  handoffId: '',
  receiptText: '',
  startPrompt: '',
  observePrompt: '',
  preparePrompt: '',
  submitPrompt: '',
}

function readPins(): CodexP7Pins {
  try {
    const value: unknown = JSON.parse(
      readFileSync(new URL('../../locale/codex-p7.json', import.meta.url), 'utf8'),
    )
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return EMPTY
    const row = value as Record<string, unknown>
    const keys: (keyof CodexP7Pins)[] = [
      'project', 'projectLabel', 'projectId', 'appId', 'handoffId', 'receiptText',
      'startPrompt', 'observePrompt', 'preparePrompt', 'submitPrompt',
    ]
    const result = { ...EMPTY }
    for (const key of keys) {
      const item = row[key]
      if (typeof item !== 'string' || item.length === 0 || item.length > 2048) return EMPTY
      result[key] = item
    }
    for (const key of ['startPrompt', 'observePrompt', 'preparePrompt', 'submitPrompt'] as const) {
      if (!result[key].includes('{nonce}') || !result[key].includes('{tool}')) return EMPTY
    }
    if (!result.startPrompt.includes('{context}')) return EMPTY
    return result
  } catch {
    return EMPTY
  }
}

export const P7_PINS: CodexP7Pins = readPins()
