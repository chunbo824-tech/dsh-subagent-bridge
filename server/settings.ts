import type { Profile, Route } from './types.js'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { MAX_BLOCKING_SECONDS, MAX_RESULT_CHARS, MAX_WAIT_SECONDS } from './constants.js'

// The fixed receipt copy is localized data, not interface copy; it lives in
// locale/ so the i18n guard sees no hardcoded Chinese in server source.
function defaultReceiptText(): string {
  try {
    const value: unknown = JSON.parse(
      readFileSync(new URL('../../locale/codex-receipt.json', import.meta.url), 'utf8'),
    )
    if (typeof value === 'object' && value !== null) {
      const text = (value as { text?: unknown }).text
      if (typeof text === 'string' && text.trim() !== '' && text.length <= 500) return text
    }
  } catch { /* Keep the fixed setting empty; callers cannot send an empty receipt. */ }
  return ''
}

export const DEFAULTS = {
  enabled: true,
  dashboard: false,
  orchestrator: {} as Profile,
  routes: {} as Record<string, Route>,
  projectRoutes: {} as Record<string, Record<string, Route>>,
  prices: {} as Record<string, Record<string, number>>,
  currency: 'USD',
  dailyBudget: null as number | null,
  taskBudget: null as number | null,
  worktreeRoot: join(homedir(), '.codex', 'worktrees'),
  port: 47821,
  endpointFile: join(homedir(), '.dsh', 'bridge', 'endpoint.json'),
  maxResultChars: MAX_RESULT_CHARS,
  readWaitSeconds: 45,
  assumeDefaults: true,
  assumptionPolicy: '',
  taskTimeoutSeconds: MAX_BLOCKING_SECONDS,
  waitTimeoutMs: MAX_BLOCKING_SECONDS * 1000,
  maxWorkers: 12,
  workerTtlMs: 24 * 60 * 60 * 1000,
  maxHops: 1,
  dispatchPerMinute: 10,
  dispatchWindowMs: 60000,
  workersFile: join(homedir(), '.dsh', 'bridge', 'workers.json'),
  codexDesktop: {
    enabled: false,
    projectRoots: [] as string[],
    projectLabel: '',
    appId: '',
    receiptText: defaultReceiptText(),
    timeoutMs: 180000,
  },
}

/** Validate bridge configuration and apply defaults. */

export function resolveSettings(config?: Record<string, unknown>) {
  const merged = { ...DEFAULTS, codexDesktop: { ...DEFAULTS.codexDesktop, projectRoots: [...DEFAULTS.codexDesktop.projectRoots] } }
  for (const [key, value] of Object.entries(config ?? {})) {
    if (key === 'dashboard') merged.dashboard = value === true || value === 'true'
    if (['orchestrator', 'routes', 'projectRoutes', 'prices'].includes(key) && value && typeof value === 'object' && !Array.isArray(value)) Object.assign(merged, { [key]: value })
    if (key === 'currency' && typeof value === 'string' && /^[A-Z]{3}$/.test(value)) merged.currency = value
    if (key === 'worktreeRoot' && typeof value === 'string' && value) merged.worktreeRoot = expandHome(value)
    if ((key === 'dailyBudget' || key === 'taskBudget') && value != null) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(key + ' must be a nonnegative amount')
      merged[key] = value
    }
    if (key === 'port') {
      const port = Number(value)
      if (Number.isInteger(port) && port > 0 && port < 65536) merged.port = port
      continue
    }
    if (key === 'enabled') {
      merged.enabled = value === true || value === 'true'
      continue
    }
    if (key === 'endpointFile' && typeof value === 'string' && value !== '') merged.endpointFile = expandHome(value)
    if (key === 'maxResultChars') {
      const chars = Number(value)
      if (Number.isFinite(chars) && chars > 0) merged.maxResultChars = chars
    }
    if (key === 'readWaitSeconds') {
      const seconds = Number(value)
      if (Number.isFinite(seconds) && seconds >= 0) merged.readWaitSeconds = Math.min(MAX_WAIT_SECONDS, seconds)
    }
    if (key === 'assumeDefaults') {
      merged.assumeDefaults = value === true || value === 'true'
      continue
    }
    if (key === 'assumptionPolicy' && typeof value === 'string') {
      merged.assumptionPolicy = value.trim()
      continue
    }
    if (key === 'workersFile' && typeof value === 'string' && value !== '') merged.workersFile = expandHome(value)
    if (key === 'maxHops') {
      const hops = Number(value)
      if (Number.isInteger(hops) && hops >= 0) merged.maxHops = hops
    }
    if (key === 'dispatchPerMinute') {
      const count = Number(value)
      if (Number.isInteger(count) && count > 0) merged.dispatchPerMinute = count
    }
    if (key === 'dispatchWindowMs') {
      const ms = Number(value)
      if (Number.isFinite(ms) && ms > 0) merged.dispatchWindowMs = ms
    }
    if (key === 'workerTtlMs') {
      const ms = Number(value)
      if (Number.isFinite(ms) && ms > 0) merged.workerTtlMs = ms
    }
    if (key === 'maxWorkers') {
      const count = Number(value)
      if (Number.isInteger(count) && count > 0) merged.maxWorkers = count
    }
    if (key === 'waitTimeoutMs') {
      const ms = Number(value)
      if (Number.isFinite(ms) && ms > 0) merged.waitTimeoutMs = Math.min(MAX_BLOCKING_SECONDS * 1000, Math.max(1000, ms))
    }
    if (key === 'taskTimeoutSeconds') {
      const seconds = Number(value)
      if (Number.isFinite(seconds) && seconds > 0) merged.taskTimeoutSeconds = Math.min(MAX_BLOCKING_SECONDS, seconds)
    }
    if (key === 'codexDesktop' && value && typeof value === 'object' && !Array.isArray(value)) {
      const source = value as Record<string, unknown>
      if (source.enabled !== undefined) merged.codexDesktop.enabled = source.enabled === true || source.enabled === 'true'
      if (Array.isArray(source.projectRoots)) {
        merged.codexDesktop.projectRoots = source.projectRoots
          .filter((root): root is string => typeof root === 'string' && root.trim() !== '')
          .map(root => expandHome(root.trim()))
      }
      if (typeof source.projectLabel === 'string' && source.projectLabel.trim() !== '') {
        merged.codexDesktop.projectLabel = source.projectLabel.trim()
      }
      if (typeof source.appId === 'string' && source.appId.trim() !== '') merged.codexDesktop.appId = source.appId.trim()
      if (typeof source.receiptText === 'string' && source.receiptText.trim() !== '') {
        merged.codexDesktop.receiptText = source.receiptText.trim()
      }
      if (typeof source.timeoutMs === 'number' && Number.isFinite(source.timeoutMs) && source.timeoutMs > 0) {
        merged.codexDesktop.timeoutMs = Math.min(600000, Math.max(1000, Math.floor(source.timeoutMs)))
      }
    }
  }
  if (merged.orchestrator.mode != null && !['auto', 'off', 'manual', 'strict'].includes(merged.orchestrator.mode)) throw new Error('Invalid orchestration mode')
  return merged
}

/**
 * Expand a leading `~`.
 * @param path - configured path.
 * @returns the absolute path.
 */

export function expandHome(path: string) {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}
