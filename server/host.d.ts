// Structural contracts for the subset of DSH 0.2 / 0.3 services used here.
// The host owns all implementations. Optional services are feature-detected.
import type { Model, Usage } from './types.js'
import type { CodexWindowObserver } from './codex-observation.js'
import type { CodexP7Verifier } from './codex-p7.js'

export type Question = {
  id: string
  question: string
  header?: string
  detail?: string
  multiSelect?: boolean
  options?: { label: string; description?: string }[]
  intent?: {
    kind: string
    approve?: string
    reject?: string
    remember?: { approve: string; reject: string }
    subject?: { name: string; icon?: string }
    display?: {
      question: Record<string, string>
      detail?: Record<string, string>
      approve?: Record<string, string>
    }
  }
}
export type QuestionAnswer = { answers: { id: string; selected: string[]; custom?: string }[] }
export type UserQuestionAsk = { agent?: Agent; questions: Question[]; signal?: AbortSignal; timeoutMs?: number }
export type ToolResultContent = { type: string; text?: string; attachment?: unknown }
export type HostContentBlock = ToolResultContent & { id?: string; name?: string; arguments?: string }
export type ToolExecutionResult = {
  isError?: boolean
  value?: unknown
  content?: ToolResultContent[]
}
export type ToolRunContext = {
  callId: string
  rootCallId?: string
  name: string
  arguments: unknown
  agent?: Agent
  signal: AbortSignal
  parent?: unknown
}
export type ToolDefinition = {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render(args: unknown, value: unknown): ToolResultContent[]
    presentationMeta?(args: unknown, value: unknown): unknown
  }
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
  timeoutMs?: number
  isConcurrencySafe?(args: unknown): boolean
}
export type ToolCallBlock = {
  type: 'tool-call'
  id: string
  name: string
  arguments: string
}
export type ToolBatchResult = {
  results: { callId: string; result: ToolExecutionResult }[]
  additionalContexts: unknown[]
  concluded: boolean
}
type Source = { kind?: string; rpcId?: string; speaker?: { role?: string } }
export type HostEvent = {
  seq: number
  type: string
  data: {
    source?: Source
    requestId?: string
    turn?: number
    step?: number
    provider?: string
    model?: string
    usage?: Usage
    header?: { config?: Model }
    reason?: { kind?: string; error?: { code?: string } }
    message?: {
      content?: HostContentBlock[]
      source?: Source
      isError?: boolean
      toolCallId?: string
    }
    id?: string
    role?: string
    content?: HostContentBlock[]
    name?: string
    callId?: string
    arguments?: string | { command?: string; run_in_background?: boolean }
    meta?: { exitCode?: number }
    exitCode?: number
    error?: unknown
  }
}
export type Session = { id: string; seq: number; snapshotEvents(): HostEvent[] }
type SessionItem = { sessionId: string; title?: string; cwd?: string; running: boolean; blank?: boolean; updatedAt?: number }
export type Workspace = {
  id: string
  title: string
  path?: string
  defaultEnvironmentId?: string
  attachSession?(id: string): Promise<void>
}
export type LocalTools = {
  restrict(options: { allow: string[] }): () => void
  getAll(agent: Agent): { name: string }[]
  register?(tool: ToolDefinition): () => void
}
export type QuestionRequest = { agent?: Agent; questions: (Question & { intent?: unknown })[]; signal?: AbortSignal }
export type PreStepMessage = {
  id?: string
  role?: string
  content?: { type?: string; text?: string }[]
  source?: { kind?: string; rpcId?: string }
}
export type PreStepDecision =
  | { kind: 'enter'; messages: unknown[] }
  | { kind: 'reject' }
export type AgentPreStepPayload = {
  agent: Agent
  messages: PreStepMessage[]
  turn: number
  step: number
  signal: AbortSignal
  modelSelection?: unknown
}
export type Agent = {
  id: string
  status: string
  session?: { header?: { origin?: string; cwd?: string } }
  ctx?: {
    get?(key: 'tools'): LocalTools | undefined
    tools?: LocalTools
    on(
      event: 'user-questions/request',
      listener: (request: QuestionRequest, next: () => unknown) => unknown,
      options?: { prepend: boolean },
    ): () => void
  }
  model?: { current?(): Model; select?(choice: Model): Promise<void> }
}
export type Services = {
  agents: { get(id: string): Agent | undefined }
  sessions: { get(id: string): Session | undefined }
  sessionTitle: { get(session: Session): { title?: string } | undefined }
  agentTeams: { setEnabled(agent: Agent, enabled: boolean): Promise<void> }
  userQuestions: {
    answer(agent: Agent, callId: string, response: object): boolean
    continued?(agent: Agent): { callId: string }[]
    ask?(request: UserQuestionAsk): Promise<QuestionAnswer>
  }
  agentDefaultModel: { currentSelection?(): Model; saveSelection?: unknown }
  workspaceRegistry: {
    list?(): Workspace[]
    archiveSession?(id: string): Promise<void>
    resolveByPath?(path: string): Promise<Workspace | undefined>
    create?(path: string, title?: string): Promise<Workspace>
    environments?: { mainDirectory(id: string): string }
  }
  sessionQuery: {
    observeSession(id: string, options: { projectionMode: 'none'; signal: AbortSignal }): Promise<{
      cursor: number
      events?: HostEvent[]
      data?: { readEvents(start: number, end: number): Promise<HostEvent[]> }
      [Symbol.dispose]?(): void
    }>
  }
  sessionController: {
    list(query: object, signal?: AbortSignal): Promise<SessionItem[] | { items: SessionItem[] }>
    create(options: { cwd?: string; agentPreset?: string }): Promise<{ sessionId: string }>
    fork(options: { sessionId: string }): Promise<{ sessionId: string }>
    prompt(options: { sessionId: string; requestId: string; mode: string; content: { type: string; text: string }[] }, signal?: AbortSignal): Promise<{ accepted: boolean }>
    cancel?(options: { sessionId: string }): Promise<{ accepted: boolean }>
    resolveAgent?(id: string): Promise<{ agent: Agent }>
    selectModel?(options: { sessionId: string } & Model): Promise<{ selected?: Model }>
    agents?: {
      selectForNextRequest?(agent: Agent, selection: Model): Promise<void>
      serializeImageAdmission?(agent: Agent, select: () => Promise<Model>): Promise<Model>
    }
  }
  llm: {
    listProviders?(): { id: string }[]
    listModels(provider: string): Promise<{ id: string }[]>
    isModelInCatalog?(provider: string, model: string): Promise<boolean>
    resolveCallConfig?(selected: Model): Promise<Model>
  }
  tools: {
    execute(input: {
      calls: readonly ToolCallBlock[]
      signal: AbortSignal
      agent?: Agent
    }): Promise<ToolBatchResult>
    getAll(agent?: Agent): readonly { name: string }[]
  }
  codexWindowObserver?: CodexWindowObserver
  codexP7Verifier?: CodexP7Verifier
}
type TrustHeaders =
  | { host?: string; cookie?: string }
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>
export type Admit = (request: {
  headers: TrustHeaders
  method?: string
  url?: string
  signal?: AbortSignal
  socket?: { destroyed: boolean }
}) => { peer?: { id?: string; principal?: { kind?: string } }; rejection?: number } | undefined
export interface Host {
  get<K extends keyof Services>(key: K): Services[K] | undefined
  on(event: 'session/event', listener: (session: Session, event: HostEvent) => void): () => void
  on(
    event: 'agent/pre-step',
    listener: (payload: AgentPreStepPayload, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>,
    options?: { prepend?: boolean },
  ): () => void
  effect(setup: () => () => void | Promise<void>, label?: string): void
  inject(deps: string[], setup: (ctx: Host) => void): void
  logger?: { info?(message: string): void; warn?(message: string): void }
  provide?<T>(name: string, value: T): () => void
  connection: {
    admit: Admit
    fetch: { register(route: { path: string; fetch(request: Request): Promise<Response> }): () => void }
  }
}
