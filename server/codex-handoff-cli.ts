import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  HANDOFF_DESCRIPTOR_NAME,
  HANDOFF_MAX_REVIEW_BYTES,
  HANDOFF_MAX_STATE_BYTES,
  createHandoff,
  loadHandoff,
  type HandoffMode,
} from './codex-handoff.js'

const USAGE = [
  'DART P7 local handoff tool (no model calls, no network, no install changes)',
  '',
  'Usage:',
  '  node lib/server/codex-handoff-cli.js create --config <p7-local.json> --project <project-dir> --input <state.json>',
  '  node lib/server/codex-handoff-cli.js verify --config <p7-local.json> --project <project-dir> [--mode direct|review]',
  '  node lib/server/codex-handoff-cli.js write-review --config <p7-local.json> --project <project-dir> --input <review.md>',
  '  node lib/server/codex-handoff-cli.js --help',
  '',
  'The descriptor must live at ' + HANDOFF_DESCRIPTOR_NAME + ' beside --config.',
  'create never overwrites an existing descriptor or package. write-review creates',
  '05-DSH-REVIEW.md once and refuses to replace it.',
].join('\n')

type CliCommand = 'create' | 'verify' | 'write-review'

type CliArguments = {
  command: CliCommand
  configFile: string
  project: string
  inputFile?: string
  mode: HandoffMode
}

class CliError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliError'
  }
}

function usageError(detail: string): never {
  throw new CliError(detail + '\n\n' + USAGE)
}

function parseCli(argv: readonly string[]): CliArguments | undefined {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) return undefined
  const command = argv[0]
  if (command !== 'create' && command !== 'verify' && command !== 'write-review') {
    usageError('Unknown command.')
  }
  const allowed = new Set(['--config', '--project', '--input', '--mode'])
  const values = new Map<string, string>()
  for (let index = 1; index < argv.length; index += 1) {
    const name = argv[index]
    if (!allowed.has(name)) usageError('Unknown argument.')
    if (values.has(name)) usageError('Duplicate argument: ' + name)
    const value = argv[index + 1]
    if (value === undefined || value.length === 0) usageError('Missing value for ' + name)
    values.set(name, value)
    index += 1
  }
  const configFile = values.get('--config')
  const project = values.get('--project')
  if (configFile === undefined) usageError('Missing --config.')
  if (project === undefined) usageError('Missing --project.')
  const inputFile = values.get('--input')
  const rawMode = values.get('--mode')
  if (rawMode !== undefined && rawMode !== 'direct' && rawMode !== 'review') {
    usageError('--mode must be direct or review.')
  }
  if (command === 'create') {
    if (inputFile === undefined) usageError('create requires --input.')
    if (rawMode !== undefined) usageError('create does not accept --mode.')
    return { command, configFile, project, inputFile, mode: 'direct' }
  }
  if (command === 'verify') {
    if (inputFile !== undefined) usageError('verify does not accept --input.')
    return { command, configFile, project, mode: rawMode ?? 'direct' }
  }
  if (inputFile === undefined) usageError('write-review requires --input.')
  if (rawMode !== undefined) usageError('write-review does not accept --mode.')
  return { command, configFile, project, inputFile, mode: 'review' }
}

function readInput(file: string, maxBytes: number, label: string): string {
  let item
  try {
    item = statSync(file)
  } catch {
    throw new CliError(label + ' input file could not be read.')
  }
  if (!item.isFile()) throw new CliError(label + ' input is not a regular file.')
  if (item.size > maxBytes) throw new CliError(label + ' input exceeds the size limit.')
  let buffer: Buffer
  try {
    buffer = readFileSync(file)
  } catch {
    throw new CliError(label + ' input file could not be read.')
  }
  if (buffer.length > maxBytes) throw new CliError(label + ' input exceeds the size limit.')
  return buffer.toString('utf8')
}

function print(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n')
}

/** Run a local command and return its process status. No network or model is used. */
export function runCli(argv: readonly string[]): number {
  try {
    const args = parseCli(argv)
    if (args === undefined) {
      process.stdout.write(USAGE + '\n')
      return 0
    }
    if (args.command === 'create') {
      const text = readInput(args.inputFile!, HANDOFF_MAX_STATE_BYTES, 'state')
      let state: unknown
      try {
        state = JSON.parse(text)
      } catch {
        throw new CliError('state input is not valid JSON.')
      }
      const created = createHandoff({
        configFile: args.configFile,
        project: args.project,
        state: state as Parameters<typeof createHandoff>[0]['state'],
      })
      print({ ok: true, command: args.command, ...created })
      return 0
    }
    if (args.command === 'verify') {
      const bundle = loadHandoff(args.configFile, args.project, args.mode)
      if (bundle === undefined) {
        throw new CliError('No dart-handoff.json bundle is bound beside the config file.')
      }
      bundle.verify()
      print({ ok: true, command: args.command, handoffId: bundle.handoffId, mode: args.mode })
      return 0
    }
    const review = readInput(args.inputFile!, HANDOFF_MAX_REVIEW_BYTES, 'review')
    const bundle = loadHandoff(args.configFile, args.project, 'review')
    if (bundle === undefined) {
      throw new CliError('No dart-handoff.json review bundle is bound beside the config file.')
    }
    bundle.writeReview(review)
    bundle.verify()
    print({ ok: true, command: args.command, handoffId: bundle.handoffId })
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown local handoff error.'
    process.stderr.write(message + '\n')
    return 1
  }
}

const invoked = process.argv[1]
if (invoked !== undefined && pathToFileURL(resolve(invoked)).href === import.meta.url) {
  process.exitCode = runCli(process.argv.slice(2))
}
