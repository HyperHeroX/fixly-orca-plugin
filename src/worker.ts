// The plugin's worker. It keeps running while the plugin is enabled (it owns a
// status bar item), polls Fixly for card activity through the MCP Events
// extension, and, when a person presses "交給 agent" in the panel, creates a
// workspace for the card and starts the agent there.
//
// Security notes:
// - The API token lives only in Orca's encrypted secrets, under a key bound to
//   the Fixly origin. Changing the address never sends the old token anywhere.
// - Every request goes to `<origin>/mcp` over https (http only on loopback),
//   without following redirects (src/fixly.ts).
// - Nothing written by a reporter reaches the agent's prompt (src/prompt.ts).
// - Mapped projects can start agents on new cards (autoStart defaults to true)
//   or from a manual request in the panel.
// - Agents started for a card keep their permission checks: arguments that
//   switch them off are removed from those launches (src/launch.ts), unless
//   the person chose to keep Orca's own agent arguments.
import type { HookContinue, OrcaWorkerApi, PluginEvents, PluginHooks } from 'orca/worker'
import { randomUUID } from 'node:crypto'
import * as legacy from './legacy-prompts.ts'
import * as pilot from './prompt.ts'
import { botBrief as pilotBotBrief, gitBotTarget, remoteBotTarget, handOff, sendMail, findBotChat, listBots, openBotChat, priorBotWork, type BotTarget } from './bots.ts'
import { canAssign, isMine, type ManualCard, DEFAULT_POLL_MINUTES, DEFAULT_SERVER, validPollMinutes, DEFAULT_COLLECT_SECONDS, DEFAULT_MAX_WAIT_MINUTES } from './protocol.ts'
import {
  FixlyError,
  callTool,
  cardBranch,
  cardKey,
  listProjects,
  listBoardCards,
  type BoardCards,
  normalizeServer,
  plainText,
  pollEvents,
  receipt,
  type Approval,
  validToken,
  type CardSummary,
  type Connection,
  type EventPage,
  type FixlyProject,
  type Release
} from './fixly.ts'
import {
  mayAskAboutMcp,
  remoteAgentCommand,
  validEffort,
  validModel,
  withAgentChoice,
  withoutPermissionBypass,
  withPermissionMode,
  withSettingsFile,
  type AgentChoice,
  type PermissionMode
} from './launch.ts'
import { cardUrl, mergeMarker, mergeName, mergePrompt, promptMarker, releaseMarker, releaseName, releasePrompt, matchesMarker, workspaceName, type Finish } from './prompt.ts'
import { applyChange, botId, choiceOf, copySettings, defaultProjectSettings, readAllSettings } from './project-settings.ts'
import type {
  BotOption,
  BotRoute,
  ConnectionState,
  Focus,
  HostView,
  Isolation,
  ModelOption,
  Outcome,
  PanelState,
  ProjectSettings,
  QueueCard,
  RunState,
  RunView,
  StaleChats
} from './protocol.ts'
import {
  activateRemoteWorkspace,
  cliRunner,
  codexModels,
  createRemoteWorktree,
  listRemoteProjects,
  openAgentChats,
  orcaCliPath,
  pluginMcpServer,
  projectWorkspace,
  remoteAgentStates,
  RemoteError,
  remoteTerminalOpen,
  startRemoteTerminal,
  workspaceSelector,
  type CliRun,
  type McpCheck
} from './remote.ts'

import { everyAgent } from './codex-mcp.ts'
import { remoteAgents } from './host-agents.ts'
import { localMcp, type LocalMcp } from './local-mcp.ts'
import { leaveOutFile, undecidedServers } from './project-mcp.ts'

let localClient = localMcp
export function useLocalMcp(client: LocalMcp): void {
  localClient = client
}

const STATUS_ITEM = 'queue'
const FULL_REFRESH_MS = 5 * 60_000
/** How long a batch agent may sit still with cards left before it is asked to go on. */
const IDLE_MS = 10 * 60_000
const MIN_BACKOFF_MS = 15_000
const MAX_BACKOFF_MS = 5 * 60_000
const MAX_POLL_PAGES = 5
/** How long after a card is handed over its agent launch is still recognised (setup scripts run first). */
const LAUNCH_WINDOW_MS = 30 * 60_000
const WORKSPACE_CACHE_MS = 15_000
const REMOTE_CACHE_MS = 60_000
const RUNTIME = 'runtime:'
/** How old a host's MCP status may get while Settings is open. A remote check opens a terminal on that host. */
const LOCAL_CHECK_MS = 5 * 60_000
const REMOTE_CHECK_MS = 15 * 60_000

/** The `orca` CLI for remote Orca servers: undefined finds the installed one, null turns remote projects off. */
let cliOverride: CliRun | null | undefined

/** For tests: a stand-in CLI, or null for none. */
export function useOrcaCli(run: CliRun | null | undefined): void {
  cliOverride = run
}

function orcaCli(): CliRun | null {
  if (cliOverride !== undefined) return cliOverride
  const file = orcaCliPath()
  return file ? cliRunner(file) : null
}

type ProjectKind = 'git' | 'folder'

/** The Orca project a Fixly project's cards are worked on in; a project can live on several hosts. */
type Mapping = {
  orcaProjectId: string
  hostId: string | null
  kind: ProjectKind
  /** The project's folder, for a folder project on a remote Orca. */
  path?: string
}

type OrcaProject = {
  key: string
  id: string
  name: string
  kind: ProjectKind
  hostId: string | null
  path: string
  label: string
}

type WorkspaceRow = {
  path: string
  id: string
  kind: 'worktree' | 'folder'
  name: string
  projectId?: string | null
  hostId: string | null
}

const hostOf = (hostId: string | null | undefined) => hostId || 'local'
const projectKey = (id: string, hostId: string | null | undefined) => `${hostOf(hostId)}|${id}`

function hostLabel(hostId: string | null | undefined): string {
  const host = hostOf(hostId)
  if (host === 'local') return '本機'
  if (host.startsWith('ssh:')) return 'SSH'
  if (host.startsWith(RUNTIME)) return '遠端 Orca'
  return host
}

/** The name, plus where it is when not on this computer, and whether it is a folder. */
function projectLabel(name: string, kind: ProjectKind, hostId: string | null | undefined, path: string, hostName?: string): string {
  const where = hostName ? `${hostLabel(hostId)} ${plainText(hostName, 40)}` : hostLabel(hostId)
  const notes = [
    hostOf(hostId) === 'local' ? null : `${where} · ${plainText(path, 80)}`,
    kind === 'folder' ? '資料夾' : null
  ].filter((note): note is string => note !== null)
  return notes.length > 0 ? `${name}（${notes.join('，')}）` : name
}

/** `opus · high`, for logs and the panel; empty when the agent's own settings are used. */
function choiceLabel(choice: AgentChoice): string {
  return [choice.model, choice.effort].filter(Boolean).join(' · ')
}

type Run = {
  /** The cards whose pull request this run reviews and merges. Kept beside the run that wrote the code. */
  merge?: number[]
  /** Set when it releases a version with those cards to production instead. */
  release?: string
  resolved?: true
  batchId?: string
  batchLogin?: string
  anchor?: number
  capacity?: number
  batchState?: string
  /** 1 after the one automatic restart, 2 once a person was told it stopped again. */
  autoResumed?: number
  /** How many cards were left when the agent, which had stopped with its terminal open, was last asked to go on. */
  nudged?: number
  returned?: boolean
  /** Seen in review, so a later return is a new one. */
  reviewing?: true
  /** Sent back after review or acceptance; the original agent has not been told yet. */
  sentBack?: true
  /** Its claim was given up. Fixly moves such a card back to a to-do list. */
  released?: true
  submittedAt?: number
  finishedAt?: number
  // Derived only from the current board. A parked bot retains its chat and workspace.
  parked?: boolean
  botStatus?: RunView['botStatus']
  chat?: { lead: string; subject: string }
  checkout?: { path: string; branch: string | null }
  marker?: string
  claimant?: string
  projectId: number
  cardId: number
  /** The card's number as the board shows it (`#12`, `FX-12`), when Fixly gave one. */
  key?: string
  /** Marked 無法處理 in Fixly and not resumed yet. */
  blocked?: boolean
  title: string
  workspaceId: string
  terminalId: string | null
  agent: string
  /** The model and reasoning effort it was started with, when chosen (e.g. `opus · high`). */
  choice?: string
  state: RunState
  isolation: Isolation
  startedAt: number
  /** Started on a remote Orca through the CLI; its status is read from there. */
  remote?: { environmentId: string }
}

interface Config {
  serverInput: string
  origin: string | null
  serverProblem: string | null
  /**
   * The agent settings Orca's Settings held before they moved to each project
   * (0.7.0): every project known at the upgrade starts from them.
   */
  legacy: ProjectSettings
  /** At most this many agents work on cards at once, over every project. */
  maxAgents: number
  /** List and use projects on paired remote Orca servers through the `orca` CLI. */
  remoteProjects: boolean
  pollMinutes: number
}

/** A card being handed to an agent, to recognise its launch in Orca's hooks. */
type Launch = {
  batchKey?: string
  /** The card's project settings at the time: they decide the launch's permissions and model. */
  settings: ProjectSettings
  marker: string
  branch: RegExp
  workspaceIds: Set<string>
  until: number
}

/** A card waiting for a free agent slot. */
type Queued = {
  // Incoming events must be checked against the visible board before dispatch.
  arrivedAt?: number
  firstAt?: number
  collectionId?: number
  held?: boolean
  urgent?: boolean
  collectUntil?: number
  projectId: number
  cardId: number
  failure?: { reason: string; attempts: number; automatic: boolean }
  /** A verified checkout created by this queue, before attempting delivery. */
  prepared?: { id: string; path: string; branch: string; selector: string; repo: string; host: string }
}
/** A done card whose pull request still has to be handed to an agent. */
type MergeJob = { projectId: number; cardId: number; key?: string; title: string; attempts: number; reason?: string }
const MAX_ATTEMPTS = 4
type StartResult = { ok: boolean; message: string | null; retry: boolean; obsolete?: boolean; hold?: boolean }

const ACTIVE_STATES = new Set<RunState>(['starting', 'working', 'blocked', 'waiting'])

const stopped = (run: Run) => run.release ? 'Fixly：發布的 agent 已結束，請看發布紀錄' : run.merge ? 'Fixly：PR 處理已結束，請看卡片上的結果' : 'Fixly：Agent 已停止，請核對卡片交付狀態'

/** How people name a card: by the number the board shows, else by its id. */
function cardName(card: { cardId: number | null; key?: string | null }): string {
  return card.key ? `卡片 ${card.key}` : `卡片 ID ${card.cardId ?? '?'}`
}
const runKey = (projectId: number, cardId: number) => `${projectId}:${cardId}`
/** Orca adds a number when the name is taken, as it is for a card handed over again. */
const workspaceBranch = (projectId: number, cardId: number) => new RegExp(`(^|/)${workspaceName(projectId, cardId)}(-\\d+)?$`)
const mergeKey = (projectId: number, cardId: number) => `merge:${projectId}:${cardId}`
const mergesKey = (origin: string) => `merges:${origin}`
const releasesKey = (origin: string) => `releases:${origin}`
const submissionsKey = (origin: string) => `submissions:${origin}`
const queueKey = (origin: string) => `queue:${origin}`
const caughtUpKey = (origin: string) => `caughtUp:${origin}`
const tokenKey = (origin: string) => `token:${origin}`
const mcpHostsKey = (origin: string) => `mcpHosts:${origin}`
const hostChecksKey = (origin: string) => `hostChecks:${origin}`
/** The id of the Fixly MCP server this plugin added to Orca, and the chats that lost it. */
const MCP_SERVER_KEY = 'orcaMcpServer'
const cursorKey = (origin: string) => `cursor:${origin}`
const mappingKey = (origin: string) => `mapping:${origin}`
const watchKey = (origin: string) => 'supervision:' + origin
const runsKey = (origin: string) => `runs:${origin}`
const settingsKey = (origin: string) => `projectSettings:${origin}`

type HostCheck = { status: McpCheck['status'] | 'error'; detail: string | null; checkedAt: number }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function positiveId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

class FixlyWorker {
  private config: Config = {
    serverInput: '',
    origin: null,
    serverProblem: null,
    legacy: defaultProjectSettings(),
    maxAgents: 2,
    remoteProjects: true,
    pollMinutes: DEFAULT_POLL_MINUTES
  }
  private token: string | null = null
  private secretsAvailable = true
  private connection: PanelState['connection'] = { state: 'unconfigured', message: null, login: null, checkedAt: null }
  private projects: FixlyProject[] = []
  private cards = new Map<number, BoardCards>()
  private orcaProjects: OrcaProject[] = []
  private localProjects: OrcaProject[] = []
  private remoteList: OrcaProject[] = []
  private remoteAt = 0
  private remoteLoading: Promise<void> | null = null
  private environments = new Map<string, string>()
  private hostChecks = new Map<string, HostCheck>()
  private checkingHosts = new Set<string>()
  /** When each host was last looked at since this worker started: a restart checks again. */
  private hostTriedAt = new Map<string, number>()
  private staleChats: StaleChats | null = null
  private clearingCredentials = false
  private queue: Queued[] = []
  private merges: MergeJob[] = []
  /** The submission of each card that was last queued for merging, so that each is merged once. */
  private submissions: Record<string, string> = {}
  /** Releases Fixly says nobody started, and how often each was tried here. MAX_ATTEMPTS: handed over, or given up. */
  private wanted: Release[] = []
  private releases: Record<string, number> = {}
  /** Cards seen unfinished. The board may be read again before the event that finished one arrives. */
  private seenOpen = new Set<string>()
  /** Projects whose cards already open were queued once. Stored, so a project linked before this existed catches up too. */
  private caughtUp = new Set<number>()
  private batchTimer: ReturnType<typeof setTimeout> | null = null
  private queueWrites = Promise.resolve()
  private attempted = new Set<Queued>()
  private draining: Promise<void> | null = null
  private workspaceCache: { at: number; rows: WorkspaceRow[] } | null = null
  /** Folder launches in progress: the agent's prompt is sent after it starts, so it cannot be matched by text. */
  private folderLaunches: Launch[] = []
  private mapping: Record<string, Mapping> = {}
  /** Agent settings per Fixly project id; null until any were stored for this server (before 0.7.0). */
  private projectSettings: Record<string, ProjectSettings> | null = null
  private runs: Record<string, Run> = {}
  private cursor: string | null = null
  private bots: BotOption[] = []
  private lastPollAt: number | null = null
  private folderStarts = new Set<string>()
  private botWorkspaces = new Set<string>()
  private authFailed = false
  private needsRefresh = true
  private lastRefresh = 0
  private backoffMs = 0
  private nextPollMs: number | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private panelRefresh: Promise<void> | null = null
  private cycling: Promise<void> | null = null
  private loading: Promise<void> | null = null
  private stopped = false
  private abort = new AbortController()
  private starting = new Set<string>()
  private runWrites = Promise.resolve()
  private launches = new Map<string, Launch>()
  private disposables: { dispose(): void }[] = []

  constructor(private readonly orca: OrcaWorkerApi) {}

  start(): void {
    const { orca } = this
    const handle = orca.panels.handle.bind(orca.panels)
    this.disposables.push(
      handle('fixly.state', () => {
        // Opening the panel must not show cards as they were at the last poll of a long interval.
        if (this.lastPollAt && Date.now() - this.lastPollAt > 60_000) void this.cycle()
        return this.panelSnapshot(this.panelRefresh ?? this.settle())
      }),
      handle('fixly.bots', async () => {
        const ok = await this.refreshBots()
        return this.outcome(ok, ok ? null : '無法取得本機 Bot 清單，請檢查 Orca CLI。')
      }),
      handle('fixly.refresh', async () => {
        // Several panels may refresh during the same long remote dispatch.
        this.panelRefresh ??= this.refreshPanel().finally(() => { this.panelRefresh = null })
        const state = await this.panelSnapshot(this.panelRefresh)
        const failed = !state.syncing && state.connection.state === 'error'
        return { ok: !failed, message: failed ? state.connection.message : null, state }
      }),
      handle('fixly.setPollMinutes', async ({ minutes }) => {
        if (!validPollMinutes(minutes)) return this.outcome(false, '請輸入 1 到 1440 的整數。')
        await orca.settings.set('pollMinutes', minutes)
        this.applyPollMinutes(minutes)
        return this.outcome(true, null)
      }),
      handle('fixly.setServer', async ({ url }) => this.setServer(url)),
      handle('fixly.setToken', async ({ token }) => this.setToken(token)),
      handle('fixly.clearToken', async () => this.clearCredentials(false)),
      handle('fixly.forgetServer', async () => this.clearCredentials(true)),
      handle('fixly.focus', async ({ workspaceId }) => this.focus(workspaceId)),
      handle('fixly.mapProject', async ({ projectId, orcaProjectKey }) => this.mapProject(projectId, orcaProjectKey)),
      handle('fixly.projectSettings', async ({ projectId, change }) => this.changeProjectSettings(projectId, change)),
      handle('fixly.start', async ({ projectId, cardId, manual }) => this.startCard(projectId, cardId, manual)),
      handle('fixly.release', async ({ projectId, cardId, manual }) => this.release(projectId, cardId, manual)),
      handle('fixly.chat', async ({ projectId, cardId }) => this.openChat(projectId, cardId)),
      handle('fixly.interrupt', async ({ projectId, cardId, startedAt }) => this.interrupt(projectId, cardId, startedAt)),
      handle('fixly.startAll', async ({ projectId }) => this.startAll(projectId)),
      handle('fixly.resumeBatch', async ({ projectId, cardId, startedAt }) => this.resumeBatch(projectId, cardId, startedAt)),
      handle('fixly.retryFailed', async ({ projectId }) => this.retryFailed(projectId)),
      handle('fixly.cancelQueued', async ({ projectId, cardId }) => {
        await this.settle()
        const project = positiveId(projectId)
        const card = positiveId(cardId)
        if (!project || !card || this.starting.has(runKey(project, card)) || this.activeRun(project, card))
          return this.outcome(false, '卡片狀態已變更，請重新整理。')
        await this.dequeue(project, card)
        return this.outcome(true, null)
      }),
      handle('fixly.mcpCheck', async ({ host }) => this.mcp(host, 'check')),
      handle('fixly.mcpRefresh', async () => {
        await this.loading?.catch(() => undefined)
        this.refreshHosts()
        return null
      }),
      handle('fixly.dismissStaleChats', async () => {
        this.staleChats = null
        const stored = await orca.storage.get(MCP_SERVER_KEY)
        if (isRecord(stored)) await orca.storage.set(MCP_SERVER_KEY, { id: stored.id })
        this.publish()
        return this.outcome(true, null)
      }),
      handle('fixly.mcpSetup', async ({ host, origin }) => this.mcp(host, 'setup', origin)),
      handle('fixly.mcpRemove', async ({ host }) => this.mcp(host, 'remove')),
      handle('fixly.openWorkspace', async ({ projectId, cardId, merge }) => this.openWorkspace(projectId, cardId, merge)),
      handle('fixly.forgetRun', async ({ projectId, cardId, merge }) => this.forgetRun(projectId, cardId, merge)),
      handle('fixly.merge', async ({ projectId, cardId, action }) => this.changeMerge(projectId, cardId, action)),
      orca.commands.register('fixly.refresh', async () => {
        await this.settle()
        this.needsRefresh = true
        this.authFailed = false
        await this.cycle()
        return this.summary()
      }),
      orca.events.on('agent.status.changed', (payload) => this.agentChanged(payload)),
      orca.hooks.on('workspace.create.after', (event) => this.workspaceCreated(event)),
      orca.hooks.on('agent.launch.before', (event, next) => this.guardLaunch(event, next)),
      orca.settings.onDidChange(({ key }) => {
        if (key === 'pollMinutes') {
          void orca.settings.get(key).then(value => {
            this.applyPollMinutes(validPollMinutes(value) ? value : DEFAULT_POLL_MINUTES)
          }).catch(() => orca.log('Unable to read the polling interval'))
        } else {
          void this.reload()
        }
      })
    )
    void this.reload()
    void this.findStaleChats().catch(() => orca.log('Unable to compare the Fixly MCP server with the last start'))
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.abort.abort()
    if (this.batchTimer) clearTimeout(this.batchTimer)
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    for (const disposable of this.disposables) disposable.dispose()
    await this.cycling?.catch(() => undefined)
    await this.draining?.catch(() => undefined)
    await this.queueWrites
  }

  // Panel reads have a short budget. Never cancel or replay the underlying
  // operation on timeout. The normal publish path delivers the final state.
  private async panelSnapshot(ready: Promise<void>): Promise<PanelState> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const synced = await Promise.race([
        ready.then(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 350) })
      ])
      return synced ? this.state() : { ...this.state(), syncing: true }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async refreshPanel(): Promise<void> {
    await this.settle()
    if (this.stopped) return
    this.needsRefresh = true
    this.authFailed = false
    await this.cycle()
    await this.drainQueue()
  }

  /** Wait for a consistent state before mutations. */
  private async settle(): Promise<void> {
    await this.loading?.catch(() => undefined)
    await this.cycling?.catch(() => undefined)
    await this.draining?.catch(() => undefined)
  }

  // ---- Configuration -------------------------------------------------------

  // Do not reset the event cursor, retry a rejected key or trigger a new
  // assignment when the only change is the polling interval.
  private applyPollMinutes(minutes: number): void {
    if (this.stopped || this.config.pollMinutes === minutes) return
    this.config.pollMinutes = minutes
    if (!this.cycling) this.schedule()
    this.publish()
  }

  private async readConfig(): Promise<Config> {
    // Some hosts omit manifest defaults. An explicit empty value means “forget
    // this server”. Stay disconnected on settings errors, too.
    const settings = await this.orca.settings.get().catch(() => ({ serverUrl: '' }) as Record<string, unknown>)
    const serverInput = settings.serverUrl === undefined ? DEFAULT_SERVER :
      typeof settings.serverUrl === 'string' ? settings.serverUrl : ''
    const server = serverInput.trim() ? normalizeServer(serverInput) : null
    const agent = settings.agent === 'codex' ? 'codex' : 'claude'
    const finish: Finish = settings.finish === 'resolve' ? 'resolve' : 'comment'
    const permissions: PermissionMode =
      settings.agentPermissions === 'inherit' ? 'inherit' : settings.agentPermissions === 'manual' ? 'manual' : 'auto'
    const autoStart = settings.autoStart !== false
    const agents = typeof settings.maxAgents === 'number' && Number.isFinite(settings.maxAgents) ? settings.maxAgents : 2
    const maxAgents = Math.min(8, Math.max(1, Math.round(agents)))
    const remoteProjects = settings.remoteProjects !== false
    let pollMinutes = validPollMinutes(settings.pollMinutes) ? settings.pollMinutes : DEFAULT_POLL_MINUTES
    // Older installs stored 15–600 seconds. Some hosts supply the new
    // manifest default even before the user has opened Settings.
    const seconds = settings.pollSeconds
    if (typeof seconds === 'number' && seconds >= 15 && seconds <= 600 &&
        !await this.orca.storage.get('pollMinutesMigrated').catch(() => true)) {
      if (pollMinutes === DEFAULT_POLL_MINUTES && seconds > 60) {
        pollMinutes = Math.ceil(seconds / 60)
        await this.orca.settings.set('pollMinutes', pollMinutes)
      }
      await this.orca.storage.set('pollMinutesMigrated', true)
    }
    const choice = (name: string): AgentChoice => {
      const model = settings[`${name}Model`]
      const effort = settings[`${name}Effort`]
      return {
        model: typeof model === 'string' && validModel(model.trim()) ? model.trim() : '',
        effort: validEffort(effort) ? effort : ''
      }
    }
    return {
      serverInput,
      origin: server?.ok ? server.origin : null,
      serverProblem: server && !server.ok ? server.reason : null,
      legacy: { agent, choices: { claude: choice('claude'), codex: choice('codex') }, finish, permissions, autoStart },
      maxAgents,
      remoteProjects,
      pollMinutes
    }
  }

  /** Reads settings, the token for the configured origin and what was stored for it. */
  private reload(): Promise<void> {
    const run = (async () => {
      await this.cycling?.catch(() => undefined)
      await this.draining?.catch(() => undefined)
      const previousToken = this.token
      const previous = this.config.origin
      this.config = await this.readConfig()
      const origin = this.config.origin
      if (origin !== previous) {
        this.projects = []
        this.cards.clear()
        this.cursor = null
        this.nextPollMs = null
        this.backoffMs = 0
        if (origin) {
          this.hostChecks = this.readHostChecks(await this.orca.storage.get(hostChecksKey(origin)).catch(() => null))
          this.hostTriedAt.clear()
        }
      }
      this.authFailed = false
      this.lastPollAt = null
      this.needsRefresh = true
      this.secretsAvailable = await this.orca.host
        .call('secrets.protection')
        .then((answer) => answer.status === 'os-keyring')
        .catch(() => false)
      this.token = null
      this.mapping = {}
      this.projectSettings = null
      this.runs = {}
      this.queue = []
      this.merges = []
      this.submissions = {}
      this.wanted = []
      this.releases = {}
      this.seenOpen.clear()
      if (origin) {
        const token = await this.orca.secrets.get(tokenKey(origin)).catch(() => null)
        this.token = token && validToken(token) ? token : null
        const cursor = await this.orca.storage.get(cursorKey(origin)).catch(() => null)
        this.cursor = typeof cursor === 'string' && /^\d{1,19}$/.test(cursor) ? cursor : null
        this.mapping = this.readMapping(await this.orca.storage.get(mappingKey(origin)).catch(() => null))
        this.projectSettings = readAllSettings(await this.orca.storage.get(settingsKey(origin)).catch(() => null))
        if (Object.values(this.projectSettings ?? {}).some(settings => settings.bot)) await this.refreshBots()
        this.runs = this.readRuns(await this.orca.storage.get(runsKey(origin)).catch(() => null))
        this.queue = this.readQueue(await this.orca.storage.get(queueKey(origin)).catch(() => null))
        const caughtUp = await this.orca.storage.get(caughtUpKey(origin)).catch(() => null)
        this.caughtUp = new Set(Array.isArray(caughtUp) ? caughtUp.flatMap((id) => positiveId(id) ?? []) : [])
        this.merges = this.readMerges(await this.orca.storage.get(mergesKey(origin)).catch(() => null))
        const submissions = await this.orca.storage.get(submissionsKey(origin)).catch(() => null)
        this.submissions = Object.fromEntries(Object.entries(isRecord(submissions) ? submissions : {})
          .flatMap(([key, value]) => typeof value === 'string' ? [[key, value]] : []))
        const releases = await this.orca.storage.get(releasesKey(origin)).catch(() => null)
        this.releases = Object.fromEntries(Object.entries(isRecord(releases) ? releases : {})
          .flatMap(([key, value]) => positiveId(value) ? [[key, value as number]] : []))
      }
      if (!this.token || previousToken !== this.token) {
        this.projects = []
        this.cards.clear()
      }
      await this.loadOrcaProjects()
    })()
      .catch((error) => this.orca.log(`reload failed: ${error instanceof Error ? error.message : 'unknown error'}`))
      .then(() => this.cycle())
    this.loading = run
    return run
  }

  private readQueue(value: unknown): Queued[] {
    if (!Array.isArray(value)) return []
    const seen = new Set<string>()
    return value.flatMap((item) => {
      if (!isRecord(item)) return []
      const projectId = positiveId(item.projectId)
      const cardId = positiveId(item.cardId)
      if (!projectId || !cardId || this.activeRun(projectId, cardId)) return []
      const key = runKey(projectId, cardId)
      if (seen.has(key)) return []
      seen.add(key)
      const queued: Queued = { projectId, cardId }
      for (const field of ['arrivedAt','firstAt','collectionId'] as const) {
        const n = positiveId(item[field])
        if (n) queued[field] = n
      }
      if (item.held === true) queued.held = true
      if (item.urgent === true) queued.urgent = true
      if (typeof item.collectUntil === 'number' && Number.isFinite(item.collectUntil))
        queued.collectUntil = Math.min(item.collectUntil, Date.now() + 600_000)
      const p = item.prepared
      if (isRecord(p) && typeof p.id === 'string' && typeof p.path === 'string' && typeof p.branch === 'string' &&
          typeof p.selector === 'string' && typeof p.repo === 'string' && typeof p.host === 'string') {
        queued.prepared = { id: p.id, path: p.path, branch: p.branch, selector: p.selector, repo: p.repo, host: p.host }
      }
      if (isRecord(item.failure)) {
        const attempts = positiveId(item.failure.attempts) ?? MAX_ATTEMPTS
        queued.failure = { attempts, reason: plainText(item.failure.reason, 250) || '未知的錯誤',
          automatic: item.failure.automatic === true && attempts < MAX_ATTEMPTS }
      }
      return [queued]
    })
  }

  private readMerges(value: unknown): MergeJob[] {
    if (!Array.isArray(value)) return []
    return value.flatMap((item) => {
      const projectId = isRecord(item) ? positiveId(item.projectId) : null
      const cardId = isRecord(item) ? positiveId(item.cardId) : null
      if (!isRecord(item) || !projectId || !cardId) return []
      const key = cardKey(item.key), reason = plainText(item.reason, 250)
      return [{ projectId, cardId, title: plainText(item.title, 120), attempts: positiveId(item.attempts) ?? 0,
        ...(key ? { key } : {}), ...(reason ? { reason } : {}) }]
    })
  }

  private readHostChecks(value: unknown): Map<string, HostCheck> {
    const known = new Set<unknown>(['ok', 'failed', 'missing', 'other', 'error'])
    return new Map(Object.entries(isRecord(value) ? value : {}).flatMap(([host, check]) =>
      isRecord(check) && known.has(check.status) && typeof check.checkedAt === 'number'
        ? [[host, { status: check.status as HostCheck['status'], detail: typeof check.detail === 'string' ? check.detail : null, checkedAt: check.checkedAt }] as const]
        : []))
  }

  private readMapping(value: unknown): Record<string, Mapping> {
    const mapping: Record<string, Mapping> = {}
    if (!isRecord(value)) return mapping
    for (const [projectId, entry] of Object.entries(value)) {
      if (!/^\d{1,9}$/.test(projectId) || !isRecord(entry) || typeof entry.orcaProjectId !== 'string') continue
      mapping[projectId] = {
        orcaProjectId: entry.orcaProjectId,
        hostId: typeof entry.hostId === 'string' ? entry.hostId : null,
        kind: entry.kind === 'folder' ? 'folder' : 'git',
        ...(typeof entry.path === 'string' ? { path: entry.path } : {})
      }
    }
    return mapping
  }

  private readRuns(value: unknown): Record<string, Run> {
    const runs: Record<string, Run> = {}
    if (!isRecord(value)) return runs
    const states = new Set<RunState>(['starting', 'working', 'blocked', 'waiting', 'done'])
    for (const entry of Object.values(value)) {
      if (!isRecord(entry)) continue
      const projectId = positiveId(entry.projectId)
      const cardId = positiveId(entry.cardId)
      if (projectId === null || cardId === null || typeof entry.workspaceId !== 'string') continue
      const merge = Array.isArray(entry.merge) ? entry.merge.map(positiveId).filter((id): id is number => id !== null) : []
      runs[(merge.length ? mergeKey : runKey)(projectId, cardId)] = {
        ...(merge.length ? { merge } : {}),
        ...(merge.length && typeof entry.release === 'string' && /^\d{1,19}$/.test(entry.release) ? { release: entry.release } : {}),
        ...(typeof entry.batchId === 'string' && /^[a-f0-9-]{36}$/.test(entry.batchId) && positiveId(entry.anchor) ? {
          batchId: entry.batchId, anchor: Number(entry.anchor),
          ...(typeof entry.batchLogin === 'string' ? { batchLogin: entry.batchLogin } : {}),
          capacity: Math.min(8, positiveId(entry.capacity) ?? 1),
          ...(positiveId(entry.autoResumed) ? { autoResumed: Number(entry.autoResumed) } : {}),
          ...(positiveId(entry.nudged) ? { nudged: Number(entry.nudged) } : {}),
          ...(typeof entry.batchState === 'string' ? { batchState: plainText(entry.batchState, 48) } : {})
        } : {}),
        ...(entry.resolved === true ? { resolved: true as const } : {}),
        ...(entry.returned === true ? { returned: true } : {}),
        ...(entry.reviewing === true ? { reviewing: true as const } : {}),
        ...(entry.sentBack === true ? { sentBack: true as const } : {}),
        ...(entry.released === true ? { released: true as const } : {}),
        ...(typeof entry.submittedAt === 'number' ? { submittedAt: entry.submittedAt } : {}),
        ...(typeof entry.finishedAt === 'number' ? { finishedAt: entry.finishedAt } : {}),
        projectId,
        cardId,
        ...(cardKey(entry.key) ? { key: cardKey(entry.key) as string } : {}),
        ...(entry.blocked === true ? { blocked: true } : {}),
        ...(typeof entry.botStatus === 'string' ? {
          botStatus: (entry.botStatus === 'pending' ? 'unknown' : entry.botStatus) as RunView['botStatus'],
          ...(isRecord(entry.chat) && botId(entry.chat.lead) && typeof entry.chat.subject === 'string'
            ? { chat: { lead: entry.chat.lead, subject: entry.chat.subject } } : {}),
          ...(isRecord(entry.checkout) && typeof entry.checkout.path === 'string' &&
            (entry.checkout.branch === null || typeof entry.checkout.branch === 'string')
            ? { checkout: { path: entry.checkout.path, branch: entry.checkout.branch } } : {}),
          ...(typeof entry.marker === 'string' ? { marker: entry.marker } : {}),
          ...(typeof entry.claimant === 'string' ? { claimant: entry.claimant } : {})
        } : {}),
        title: plainText(entry.title, 120),
        workspaceId: entry.workspaceId,
        terminalId: typeof entry.terminalId === 'string' ? entry.terminalId : null,
        agent: typeof entry.agent === 'string' ? entry.agent : 'claude',
        ...(typeof entry.choice === 'string' && entry.choice.length <= 120 ? { choice: entry.choice } : {}),
        state: states.has(entry.state as RunState) ? (entry.state as RunState) : 'starting',
        isolation: entry.isolation === 'folder' ? 'folder' : 'worktree',
        startedAt: typeof entry.startedAt === 'number' ? entry.startedAt : 0,
        ...(isRecord(entry.remote) && typeof entry.remote.environmentId === 'string'
          ? { remote: { environmentId: entry.remote.environmentId } }
          : {})
      }
    }
    return runs
  }

  /** Projects Orca's plugin API lists (this computer), plus those on remote Orca servers. */
  private async loadOrcaProjects(): Promise<void> {
    try {
      const answer = await this.orca.host.call('project.list')
      this.localProjects = answer.projects
        .filter((project) => !project.hidden)
        .map((project) => {
          const name = plainText(project.name, 80) || project.id
          const kind: ProjectKind = project.kind === 'git' ? 'git' : 'folder'
          return {
            key: projectKey(project.id, project.hostId),
            id: project.id,
            name,
            kind,
            hostId: project.hostId,
            path: project.path,
            label: projectLabel(name, kind, project.hostId, project.path)
          }
        })
    } catch {
      this.localProjects = []
    }
    this.mergeProjects()
    // The CLI takes seconds per server, so remote projects load in the background, once connected.
    if (this.config.origin && Date.now() - this.remoteAt > REMOTE_CACHE_MS) void this.loadRemoteProjects()
  }

  private mergeProjects(): void {
    const keys = new Set(this.localProjects.map((project) => project.key))
    const remote = this.config.remoteProjects ? this.remoteList.filter((project) => !keys.has(project.key)) : []
    this.orcaProjects = [...this.localProjects, ...remote]
  }

  private loadRemoteProjects(): Promise<void> {
    if (this.remoteLoading) return this.remoteLoading
    const cli = this.config.remoteProjects ? orcaCli() : null
    if (!cli) {
      this.remoteList = []
      this.mergeProjects()
      return Promise.resolve()
    }
    const run = listRemoteProjects(cli)
      .then((projects) => {
        this.environments = new Map(projects.map((project) => [project.environmentId, project.environmentName]))
        this.remoteList = projects.map((project) => {
          const hostId = `${RUNTIME}${project.environmentId}`
          const name = plainText(project.name, 80) || project.repoId
          return {
            key: projectKey(project.repoId, hostId),
            id: project.repoId,
            name,
            kind: project.kind,
            hostId,
            path: project.path,
            label: projectLabel(name, project.kind, hostId, project.path, project.environmentName)
          }
        })
        this.remoteAt = Date.now()
        this.mergeProjects()
        this.publish()
      })
      .catch((error) => this.orca.log(`listing remote Orca projects failed: ${error instanceof Error ? error.message : 'unknown'}`))
      .finally(() => {
        this.remoteLoading = null
      })
    this.remoteLoading = run
    return run
  }

  private connectionInfo(): Connection | null {
    const { origin } = this.config
    return origin && this.token ? { origin, token: this.token, signal: this.abort.signal } : null
  }

  // ---- Polling -------------------------------------------------------------

  /** One round: refresh the card lists when needed, then read new activity. */
  private cycle(): Promise<void> {
    if (this.cycling) return this.cycling
    const run = this.runCycle().finally(() => {
      this.cycling = null
      this.schedule()
      void this.drainQueue().then(() => this.resumeClosed())
    })
    this.cycling = run
    return run
  }

  private pollDue = 0

  /** Cards change while agents work on them, so a longer interval only applies when none does. */
  private pollDelay(): number {
    const busy = Object.values(this.runs).some(run => !run.parked && ACTIVE_STATES.has(run.state))
    return Math.max((busy ? 1 : this.config.pollMinutes) * 60_000, this.backoffMs, this.nextPollMs ?? 0)
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.stopped || !this.connectionInfo() || this.authFailed) return
    const delay = this.pollDelay()
    this.pollDue = Date.now() + delay
    this.timer = setTimeout(() => {
      this.timer = null
      void this.cycle()
    }, delay)
  }

  private async runCycle(): Promise<void> {
    this.attempted.clear()
    if (this.stopped) return
    const connection = this.connectionInfo()
    if (!connection) {
      this.setConnection(
        'unconfigured',
        this.config.serverProblem ??
          (!this.config.origin ? '請先設定 Fixly 網址。' : '請輸入 Fixly 的 API 權杖。'),
        null
      )
      this.publish()
      return
    }
    if (this.authFailed) {
      this.publish()
      return
    }
    try {
      if (this.needsRefresh || Date.now() - this.lastRefresh > FULL_REFRESH_MS) await this.refresh(connection)
      let changed = false
      let approvals: Approval[] = []
      for (let page = 0; page < MAX_POLL_PAGES; page += 1) {
        const firstPoll = this.cursor === null
        const answer = await pollEvents(connection, this.cursor)
        approvals = answer.approvals ?? []
        this.wanted = answer.releases ?? []
        changed = this.absorb(answer, firstPoll) || changed
        if (answer.events.length) {
          await this.saveQueue()
          await this.saveRuns()
          await this.saveMerges()
        }
        this.lastPollAt = Date.now()
        this.cursor = answer.cursor
        this.nextPollMs = answer.nextPollMs
        await this.orca.storage.set(cursorKey(connection.origin), answer.cursor)
        if (!answer.hasMore) break
      }
      // A failed read is repeated: a stale board would show a done card as reopened.
      if (changed) this.needsRefresh = true
      if (changed || this.queue.some(q => q.held || q.arrivedAt)) await this.refresh(connection)
      for (const approval of approvals) await this.continueApproved(connection, approval)
      for (const run of Object.values(this.runs)) {
        if (run.botStatus === 'sent' && run.state === 'working' && Date.now() - run.startedAt > 10 * 60_000) {
          run.state = 'waiting'
          void this.notify('Fixly：Bot 尚未認領，請檢查 Bot 對話與 MCP', cardName(run))
          await this.saveRuns()
        }
      }
      await this.checkRemoteRuns()
      this.backoffMs = 0
      this.setConnection('ok', null, this.connection.login)
    } catch (error) {
      this.failed(error)
    }
    this.publish()
  }

  /** Only an explicit approval or a verified publisher return may wake the original assignment.
   * Claim its delivery after verifying the original destination, never on a comment. */
  private async continueApproved(connection: Connection, approval: Approval): Promise<void> {
    const { projectId, cardId } = approval
    const key = runKey(projectId, cardId)
    const prior = this.runs[key]
    const target = this.mapping[String(projectId)]
    const cli = orcaCli()
    if (!cli || !target || this.starting.has(key)) return
    const run = prior ?? (approval.marker ? undefined : await this.adoptRun(connection, projectId, cardId))
    const refuse = () => { if (!approval.marker) this.warnApproval(approval, run) }
    if (!run) return refuse()
    // A batch that is already working counts as one, whichever of its cards continues.
    const counted = run.batchId && Object.values(this.runs).some(r => r.batchId === run.batchId && !r.parked && ACTIVE_STATES.has(r.state))
    if (run.blocked || ((run.state === 'done' || run.parked) && !counted && this.activeCount() >= this.config.maxAgents)) return
    const host = hostOf(target.hostId)
    const environment = run.remote?.environmentId ?? 'local'
    if (host !== (run.remote ? RUNTIME + environment : 'local') || (run.remote && !this.config.remoteProjects)) return refuse()
    if (Object.values(this.runs).some(other => other !== run && (!run.batchId || other.batchId !== run.batchId) && other.workspaceId === run.workspaceId &&
      other.remote?.environmentId === run.remote?.environmentId && other.state !== 'done')) return refuse()
    const route = this.settingsFor(projectId).bot
    const original = run.chat
    if (approval.followup && (!this.settingsFor(projectId).supervise || !approval.marker ||
        run.botStatus !== 'claimed' || (!run.parked && run.state !== 'working') || !isMine(run.claimant, this.connection.login))) return
    if (approval.marker && (!original || run.marker !== approval.marker)) return
    if (run.claimant && !isMine(run.claimant, this.connection.login)) return refuse()
    if (original ? route?.lead !== original.lead || !['reported', 'claimed', 'stopped', 'unknown'].includes(run.botStatus ?? '')
      : route || run.botStatus) return refuse()
    const current = () => !this.stopped && !this.clearingCredentials && connection.origin === this.config.origin &&
      connection.token === this.token && this.runs[key] === prior && this.mapping[String(projectId)] === target &&
      (!approval.followup || this.settingsFor(projectId).supervise) &&
      JSON.stringify(route) === JSON.stringify(this.settingsFor(projectId).bot)
    let claimed = false
    let delivered = false
    this.starting.add(key)
    try {
      let sender = run.workspaceId
      let chat = ''
      let destination: Awaited<ReturnType<FixlyWorker['batchDestination']>> = null
      if (original) {
        const result = await cli(['worktree', 'show', '--environment', environment, '--worktree', workspaceSelector(run.workspaceId)], 20_000)
        const row = isRecord(result) && isRecord(result.worktree) ? result.worktree : null
        const address = row && isRecord(row.address) ? row.address : null
        const oldBranch = workspaceName(projectId, run.anchor ?? cardId)
        const branch = typeof row?.branch === 'string' ? row.branch.split('/').pop() : null
        const suffix = original.subject.split(' · ')[1]
        if (!row || row.repoId !== target.orcaProjectId || row.id !== run.workspaceId || row.isArchived ||
          (row.hostId && row.hostId !== 'local') || (run.remote && address?.environment !== environment) ||
          (run.checkout && (row.path !== run.checkout.path || (row.branch ?? null) !== run.checkout.branch)) ||
          (!run.checkout && run.isolation === 'worktree' && branch !== oldBranch && branch !== oldBranch + '-' + suffix) ||
          (run.isolation === 'worktree' && (row.isMainWorktree !== false || !row.branch)) ||
          (run.isolation === 'folder' && !run.checkout && (!target.path || row.path !== target.path))) throw new Error('Workspace mismatch')
        if (!(await listBots(cli)).some(b => b.id === original.lead && !b.paused)) throw new Error('Unavailable bot')
        chat = await findBotChat(cli, original.lead, original.subject)
        if (run.remote) {
          const local = (await this.workspaceRows(true)).find(w => hostOf(w.hostId) === 'local' && w.id)
          if (!local) throw new Error('No local sender')
          sender = local.id
        }
      } else {
        destination = await this.batchDestination(run, target, cli, true)
        if (!destination) throw new Error('Workspace mismatch')
      }
      if (!current()) return
      const { projects, login } = await listProjects(connection)
      const project = projects.find(p => p.id === projectId)
      if (!current()) return
      if (approval.followup && (!project || !login || login !== this.connection.login)) throw new Error('Project access changed')
      if (!project) return
      if (approval.followup) {
        // Probe again in the scheduler before consuming the one-shot receipt.
        const board = await this.readBoard(connection, project)
        if (!current()) return
        const card = board?.progress.find(item => item.id === cardId)
        if (!card || card.blockedReason || !isMine(card.assignee, login) || card.work?.id !== approval.id ||
            card.work.mode !== 'team_followup' || card.work.state !== 'due' || !card.work.scheduled) {
          throw new Error('Scheduled checkpoint no longer eligible')
        }
      }
      const { scheduledWork, returnedWork, continuation, scheduleRule, promptMarker: launchMarker } = project.globalPilot ? pilot : legacy
      const payload = await receipt(connection, approval, 'sending')
      if (!payload) return
      claimed = true
      if (!current()) throw new Error('Target changed')
      const marker = '<!-- fixly-report-' + randomUUID() + ' -->'
      const brief = approval.followup ? scheduledWork(connection.origin, projectId, cardId, approval.id, marker)
        : approval.marker
        ? returnedWork(connection.origin, projectId, cardId, payload.commentId!, marker)
        : continuation(connection.origin, projectId, cardId, payload.prompt, payload.instruction, marker, destination?.live === false)
      const subject = 'Fixly ' + projectId + '-' + cardId + (approval.followup ? ' checkpoint ' : approval.marker ? ' return ' : ' approval ') + approval.id
      if (original) {
        delete run.parked
        run.marker = marker
        run.botStatus = 'pending'
        run.state = 'starting'
        await this.saveRuns()
        await handOff(cli, sender, original.lead, subject,
          !approval.followup && this.settingsFor(projectId).supervise ? brief + '\n' + scheduleRule : brief, async () => {
          if (!current()) throw new Error('Target changed')
        }, chat)
        run.botStatus = 'claimed'
        run.claimant = this.connection.login ?? run.claimant
      } else {
        if (destination!.live) await sendMail(cli, environment, run.workspaceId, ['--to', run.terminalId!], subject, brief, async () => {
          if (!current()) throw new Error('Target changed')
        })
        else {
          // The administrator confirmed the earlier work stopped, so its own workspace may be reopened.
          run.terminalId = await this.reopen(run, cardId, destination!, cli, launchMarker(projectId, cardId) + '\n' + brief)
          run.startedAt = Date.now()
        }
        delete run.parked
        delete run.finishedAt
        if (run.batchId) {
          run.batchState = 'working'
          // The whole batch shares one agent; an old handle would later start a second one.
          for (const row of Object.values(this.runs)) if (row.batchId === run.batchId && row.workspaceId === run.workspaceId) row.terminalId = run.terminalId
        }
        this.runs[key] = run
      }
      delivered = true
      run.state = 'working'
      if (!run.batchId) run.startedAt = Date.now()
      await this.saveRuns()
      void this.notify(approval.followup ? 'Fixly：已送回原 Bot 定時續辦' : approval.marker ? 'Fixly：已將退回通知送至原 Bot 對話' : 'Fixly：已將核准內容送至原對話', cardName(run))
    } catch {
      if (claimed && !delivered && original) {
        run.botStatus = 'unknown'
        run.state = 'waiting'
        await this.saveRuns()
      }
      if (!approval.marker && !claimed) refuse()
      else void this.notify(approval.followup && !claimed
        ? 'Fixly：未通過續辦查核，請核對專案、卡片與原工作區'
        : 'Fixly：請確認原對話與核准狀態', cardName(run))
    } finally {
      this.starting.delete(key)
      if (claimed) await receipt(connection, approval, delivered ? 'sent' : 'unknown')
    }
  }

  private warned = new Set<string>()

  /** The approval stays pending and is checked again on every poll, so say it once. */
  private warnApproval(approval: Approval, run?: Run): void {
    if (this.warned.has(approval.id)) return
    this.warned.add(approval.id)
    const card = this.cards.get(approval.projectId)?.progress.find(c => c.id === approval.cardId)
    void this.notify('Fixly：已核准的卡片無法接續，請確認原工作區', cardName(run ?? { cardId: approval.cardId, key: card?.key ?? undefined }))
  }

  /** A batch agent can take on another card in its own chat, which leaves no record here.
   * The branch reported on the card names the batch workspace. */
  private async adoptRun(connection: Connection, projectId: number, cardId: number): Promise<Run | undefined> {
    const card = this.cards.get(projectId)?.progress.find(c => c.id === cardId)
    if (!card) return
    const detail = await callTool(connection, 'get_card', { project_id: projectId, card_id: cardId, read_only: true, schema_version: 2 }).catch(() => null)
    const branch = isRecord(detail) && isRecord(detail.github_branch) ? detail.github_branch.branch : null
    if (typeof branch !== 'string') return
    const source = Object.values(this.runs).filter(r => r.projectId === projectId && r.batchId && r.anchor &&
      r.isolation === 'worktree' && workspaceBranch(projectId, r.anchor).test(branch)).sort((a, b) => b.startedAt - a.startedAt)[0]
    if (!source) return
    const { batchId, batchLogin, anchor, capacity, workspaceId, terminalId, agent, isolation, remote } = source
    return { projectId, cardId, ...(card.key ? { key: card.key } : {}), title: card.title, batchId, batchLogin, anchor, capacity,
      workspaceId, terminalId, agent, isolation, ...(remote ? { remote } : {}), state: 'done', startedAt: Date.now() }
  }

  /** Starts the agent again in its own workspace after its terminal was closed. */
  private async reopen(run: Run, cardId: number, destination: { environment: string; worktreeId: string }, cli: CliRun, prompt: string): Promise<string | null> {
    const settings = { ...this.settingsFor(run.projectId), agent: run.agent as ProjectSettings['agent'] }
    if (run.remote) return startRemoteTerminal(cli, destination.environment, run.workspaceId, 'Fixly batch',
      remoteAgentCommand(settings.agent, prompt, settings.permissions, choiceOf(settings)))
    const id = run.batchId ?? runKey(run.projectId, cardId)
    this.launches.set(id, { settings, batchKey: id, marker: promptMarker(run.projectId, cardId), branch: /^$/,
      workspaceIds: new Set([run.workspaceId, destination.worktreeId]), until: Date.now() + LAUNCH_WINDOW_MS })
    try {
      return (await this.orca.host.call('agent.launch', { workspaceId: run.workspaceId, agent: settings.agent, prompt })).terminalId ?? null
    } catch (error) {
      this.launches.delete(id)
      throw error
    }
  }

  private failed(error: unknown): void {
    if (this.stopped) return
    const message = error instanceof FixlyError ? error.message : '和 Fixly 連線時發生未預期的錯誤。'
    if (error instanceof FixlyError && error.kind === 'auth') {
      // Stop calling with a refused token until the person enters a new one.
      this.authFailed = true
      this.setConnection('error', message, null)
      void this.notify('Fixly 權杖失效', '請在 Fixly 面板的「設定」重新輸入 API 權杖。')
      return
    }
    this.backoffMs = Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, this.backoffMs * 2))
    this.setConnection('error', message, this.connection.login)
  }

  /** New events extend the idle deadline once, only after checking eligibility.
   * Board collections have their own boundary and never advance an idle clock. */
  private collect(next: Map<number, BoardCards>): void {
    const windows = new Map<number, Queued[]>()
    this.queue = this.queue.filter(q => {
      const board = next.get(q.projectId)
      if (!board) return true
      const card = board.open.find(c => c.id === q.cardId)
      if (!card || !canAssign({ ...card, collection: undefined })) return false
      if (q.failure) return true
      if (card.collection) {
        q.held = card.collection.active
        q.collectionId = card.collection.id
        delete q.arrivedAt
        delete q.collectUntil
        return true
      }
      if (q.held) return true // Missing metadata does not constitute a release.
      const settings = this.settingsFor(q.projectId)
      if (!settings.batch || settings.bot) {
        delete q.arrivedAt
        return true
      }
      if (card.work?.urgency === 'urgent') {
        q.urgent = true
        delete q.arrivedAt
        delete q.collectUntil
      } else if (q.arrivedAt || q.collectUntil) {
        const group = windows.get(q.projectId) ?? []
        group.push(q)
        windows.set(q.projectId, group)
      }
      return true
    })
    for (const [projectId, group] of windows) {
      const settings = this.settingsFor(projectId)
      const idle = (settings.collectSeconds ?? DEFAULT_COLLECT_SECONDS) * 1000
      const cap = (settings.maxWaitMinutes ?? DEFAULT_MAX_WAIT_MINUTES) * 60_000
      const last = Math.max(...group.map(q => q.arrivedAt ?? 0))
      if (!last) continue
      const first = Math.min(...group.map(q => q.firstAt ?? q.arrivedAt ?? (q.collectUntil! - idle)))
      for (const q of group) {
        q.firstAt = first
        q.collectUntil = Math.min(last + idle, first + cap)
        delete q.arrivedAt
      }
    }
  }

  /** The idle time of a card queued now, in every dispatch mode. */
  private idleFrom(projectId: number): Pick<Queued, 'arrivedAt' | 'collectUntil'> {
    const arrivedAt = Date.now()
    return { arrivedAt, collectUntil: arrivedAt + (this.settingsFor(projectId).collectSeconds ?? DEFAULT_COLLECT_SECONDS) * 1000 }
  }

  /** Events only announce later cards, so those already open are queued here, once per link or switch to auto-start.
   * They wait out the idle time in every dispatch mode, to let the person finish the settings.
   * A card with an earlier run stays manual, as it does for events. */
  private queueBacklog(next: Map<number, BoardCards>): boolean {
    let changed = false
    for (const [projectId, board] of next) {
      if (this.caughtUp.has(projectId) || !this.settingsFor(projectId).autoStart) continue
      this.caughtUp.add(projectId)
      changed = true
      const added = this.enqueue(board.open
        .filter(card => canAssign({ ...card, collection: undefined }) && !this.runs[runKey(projectId, card.id)])
        .map(card => ({ projectId, cardId: card.id, ...this.idleFrom(projectId) })))
      this.orca.log(`queued ${added} open cards of project ${projectId}`)
      if (added) void this.notify(`Fixly：已排入 ${added} 張已開啟的卡片`,
        `${this.projects.find(p => p.id === projectId)?.name ?? projectId}：等候時間到會自動開工，可在「開啟」分頁查看或取消。`)
    }
    return changed
  }

  /** Reads the board now, queues the project's open cards and says how many wait. */
  private async startBacklog(projectId: number): Promise<string | null> {
    this.caughtUp.delete(projectId)
    await this.cycling // One already running may have read the boards before this change.
    this.needsRefresh = true
    await this.cycle()
    const waiting = this.queue.filter(item => item.projectId === projectId).length
    return waiting ? `已排入 ${waiting} 張已開啟的卡片。到「開啟」分頁可看預計時間或立即開工。` : null
  }

  /** Reads project names and the open cards of every mapped project. */
  private async refresh(connection: Connection): Promise<void> {
    const answer = await listProjects(connection)
    this.projects = answer.projects
    await this.keepProjectSettings(connection.origin)
    this.connection.login = answer.login || null
    const next = new Map<number, BoardCards>()
    for (const project of answer.projects) {
      if (!this.mapping[String(project.id)]) continue
      next.set(project.id, await listBoardCards(connection, project))
    }
    this.cards = next
    // A later claim, review, close or block invalidates even a parked retry.
    const before = JSON.stringify(this.queue)
    const caughtUp = this.queueBacklog(next)
    this.collect(next)
    if (JSON.stringify(this.queue) !== before) await this.saveQueue()
    if (this.queueSubmissions(next)) await this.saveMerges()
    // After the queue: a crash between the two must not lose the cards.
    if (caughtUp) await this.orca.storage.set(caughtUpKey(connection.origin), [...this.caughtUp])
    let finished = false
    // A task can finish without submitting any cards. Only board evidence is
    // authoritative for review. Preserve the first submission across returns.
    for (const [project, board] of next) {
      const doing = this.projects.find(p => p.id === project)?.lists.filter(l => l.stage === 'doing').map(l => l.id)
      for (const c of [...board.open, ...board.progress, ...board.review]) {
        this.seenOpen.add(runKey(project, c.id))
        const prior = this.runs[runKey(project, c.id)]
        if (!prior) continue
        const inReview = board.review.includes(c)
        // Bots get their returns through a receipt. A review that an approval ended is not a return.
        if (!inReview && !prior.botStatus && (prior.resolved || (prior.reviewing && c.work?.returned))) {
          prior.sentBack = true
          finished = true
        }
        if (prior.resolved || !!prior.reviewing !== inReview) {
          delete prior.resolved
          if (inReview) prior.reviewing = true
          else delete prior.reviewing
          finished = true
        }
        if (inReview) delete prior.sentBack
      }
      for (const c of [...board.open, ...board.progress]) {
        const run = this.runs[runKey(project, c.id)]
        if (!run) continue
        // Claimed once, then released after its agent ended: that run must not keep it from being handed over again.
        if (run.state === 'done' && !run.botStatus && !run.sentBack && c.work &&
            (run.released || (c.listId !== null && doing?.includes(c.listId))) &&
            canAssign({ ...c, collection: undefined })) {
          delete this.runs[runKey(project, c.id)]
          finished = true
          continue
        }
        if (c.work?.returned && !run.returned) {
          run.returned = true
          finished = true
        }
        if (!run.batchId) continue
        const held = c.blockedReason || [c.work?.mode, c.work?.state].some(s => s && ['decision','paused','deletion','blocked'].includes(s))
        const state = c.blockedReason ? 'blocked' : held ?
          [c.work?.state, c.work?.mode].find(s => s && ['decision','paused','deletion','blocked'].includes(s)) :
          run.state === 'done' ? 'interrupted' : c.work?.state ?? (c.assignee ? 'working' : 'unassigned')
        if (run.batchState !== state) {
          run.batchState = state
          finished = true
        }
      }
    }
    // Waiting for a decision or a scheduled checkpoint must not starve other work.
    for (const [project, board] of next) for (const card of [...board.progress, ...board.open]) {
      const run = this.runs[runKey(project, card.id)]
      if (!run || run.botStatus !== 'claimed' || run.state === 'done' || !isMine(card.assignee, answer.login)) continue
      if (card.work && ['paused', 'decision', 'team_followup', 'due', 'verify', 'overdue'].includes(card.work.state)
        && (card.work.state !== 'overdue' || card.work.mode === 'team_followup')) {
        run.parked = true
        run.state = 'waiting'
      } else if (card.work?.state === 'working' && run.state === 'waiting') {
        delete run.parked
        run.state = 'working'
      }
    }
    // Reconcile after a restart as well as on events. Review never consumes a work slot.
    for (const [project, board] of next) for (const card of board.review) {
      const run = this.runs[runKey(project, card.id)]
      if (!run || (run.state === 'done' && run.submittedAt && (!run.batchId || run.batchState === 'review') && !run.blocked && (!run.botStatus || run.botStatus === 'reported'))) continue
      run.submittedAt ??= Date.now()
      if (run.batchId) run.batchState = 'review'
      // A real submission on the board is authoritative, including manual
      // review that cleared the assignee's block. Never scan comments for tokens.
      delete run.blocked
      run.state = 'done'
      if (run.botStatus) {
        run.botStatus = 'reported'
        void this.notify('Fixly：Bot 已回報，等待開卡人驗收', cardName(run))
      }
      finished = true
    }
    if (finished) await this.saveRuns()
    this.lastRefresh = Date.now()
    this.needsRefresh = false
    await this.loadOrcaProjects()
    await this.reviewExceptions(connection, next)
  }

  // Read-only triage is independent of the original chat. It can cover legacy
  // assignments but cannot dispatch work or authorize a continuation.
  private async reviewExceptions(connection: Connection, boards: Map<number, BoardCards>): Promise<void> {
    const storage = watchKey(connection.origin)
    const stored = await this.orca.storage.get(storage).catch(() => undefined)
    const last: Record<string, number> = {}
    if (isRecord(stored)) for (const [key, when] of Object.entries(stored)) {
      if (typeof when === 'number' && Date.now() - when < 86_400_000) last[key] = when
    }
    for (const [id, board] of boards) {
      const alerts = [...board.progress, ...board.open].filter(card => card.work &&
        (['missing', 'overdue', 'stalled', 'verify', 'recheck', 'due'].includes(card.work.state)
          || (card.work.state === 'team_followup' && card.work.scheduled === false)))
        .sort((a, b) => Number(!!b.work?.returned) - Number(!!a.work?.returned))
      const mapping = this.mapping[String(id)]
      if (!alerts.length || !mapping || this.stopped || this.clearingCredentials || connection.token !== this.token) continue
      const key = String(id)
      if (!last[key]) {
        last[key] = Date.now()
        void this.notify('Fixly：' + (this.projects.find(p => p.id === id)?.name ?? key) + ' 有 ' + alerts.length + ' 張卡待追蹤',
          alerts.slice(0, 10).map(card => card.key ?? String(card.id)).join('、') + '。請核對進度及阻礙。')
        await this.orca.storage.set(storage, last)
      }
      const lead = this.settingsFor(id).bot?.lead
      const cli = orcaCli()
      const review = 'daily:' + id
      if (!cli || !lead || last[review] || !this.settingsFor(id).dailyReview) continue
      try {
        if (!(await listBots(cli)).some(bot => bot.id === lead && !bot.paused)) continue
        const sender = (await this.workspaceRows(true)).find(w => hostOf(w.hostId) === 'local' && w.id)
        if (!sender) continue
        const current = () => !this.stopped && !this.clearingCredentials && this.mapping[key] === mapping &&
          connection.origin === this.config.origin && connection.token === this.token &&
          this.settingsFor(id).dailyReview && this.settingsFor(id).bot?.lead === lead
        if (!current()) continue
        await handOff(cli, sender.id, lead, 'Fixly daily review ' + id, (this.projects.some(p => p.id === id && p.globalPilot) ? pilot : legacy).reviewBrief(connection.origin, id), async () => {
          if (!current()) throw new Error('Settings changed')
          // Persist before handoff. An uncertain send is never retried this day.
          last[review] = Date.now()
          await this.orca.storage.set(storage, last)
          if (!current()) throw new Error('Settings changed')
        })
      } catch {
        if (last[review]) void this.notify('Fixly：請確認巡檢對話', '專案 ' + id)
      }
    }
  }

  /** Notes what a page of events changes; true when the card lists need reading again. */
  private absorb(page: EventPage, firstPoll: boolean): boolean {
    let changed = false
    for (const event of page.events) {
      const before = event.cardId === null ? undefined : this.runs[runKey(event.projectId, event.cardId)]
      const finishedHere = Boolean(before && !before.resolved)
      this.followRun(event)
      if (!this.mapping[String(event.projectId)]) continue
      changed = true
      this.noteFinished(event, finishedHere)
      if (event.kind === 'card_created' && !firstPoll && event.cardId !== null) {
        const project = this.projects.find((item) => item.id === event.projectId)?.name ?? `專案 ${event.projectId}`
        void this.notify(`Fixly 新卡片：${project}`, [event.cardKey, event.cardTitle].filter(Boolean).join(' ') || cardName(event))
        const settings = this.settingsFor(event.projectId)
        if (settings.autoStart && !this.runs[runKey(event.projectId, event.cardId)]) {
          this.enqueue([{ projectId: event.projectId, cardId: event.cardId,
            // Idle time counts from the card itself, or the poll interval is added to every wait.
            arrivedAt: Math.min(Date.now(), event.at ?? Infinity) }])
        }
      }
    }
    return changed
  }

  /**
   * With a merge branch, submitting a card is enough: its reviewer needs the merged version to try it.
   * Reads the board instead of events, so cards submitted before the setting or during a restart count too.
   */
  private queueSubmissions(next: Map<number, BoardCards>): boolean {
    let changed = false
    for (const [projectId, board] of next) {
      for (const card of [...board.open, ...board.progress]) {
        if (!this.submissions[runKey(projectId, card.id)]) continue
        delete this.submissions[runKey(projectId, card.id)]
        changed = true
      }
      if (!this.mergesFor(projectId) || !this.mergeBranch(projectId)) continue
      for (const card of board.review) {
        const key = runKey(projectId, card.id)
        if (!card.reviewId || this.submissions[key] === card.reviewId) continue
        this.submissions[key] = card.reviewId
        this.merges = this.merges.filter(job => job.projectId !== projectId || job.cardId !== card.id)
        this.merges.push({ projectId, cardId: card.id, ...(card.key ? { key: card.key } : {}), title: card.title, attempts: 0 })
        changed = true
      }
    }
    return changed
  }

  /**
   * A done card's pull request comes next. Agents and reviewers resolve a card;
   * a person may just drag it, which counts only for a card that was still open.
   */
  private noteFinished(event: EventPage['events'][number], dispatched: boolean): void {
    const { projectId, cardId } = event
    if (cardId === null || !this.mergesFor(projectId)) return
    const open = this.seenOpen.has(runKey(projectId, cardId))
    const merged = Object.values(this.runs).some(run => run.projectId === projectId && run.merge?.includes(cardId))
    if (event.kind !== 'card_resolved' && !(event.kind === 'card_moved' && (open || (dispatched && !merged)))) return
    if (this.merges.some(job => job.projectId === projectId && job.cardId === cardId)) return
    this.seenOpen.delete(runKey(projectId, cardId))
    // Accepted as submitted: that version was merged for its review.
    if (merged && this.mergeBranch(projectId) && this.submissions[runKey(projectId, cardId)]) return
    this.merges.push({ projectId, cardId, ...(event.cardKey ? { key: event.cardKey } : {}), title: event.cardTitle, attempts: 0 })
  }

  /** Keeps a run in step with its card being marked 無法處理 or resumed in Fixly. */
  private followRun(event: EventPage['events'][number]): void {
    if (event.cardId === null) return
    const run = this.runs[runKey(event.projectId, event.cardId)]
    if (!run) return
    if (!run.key && event.cardKey) run.key = event.cardKey
    const label = `${cardName(run)}${run.title ? `「${run.title}」` : ''}`
    if (event.kind === 'card_claimed') {
      delete run.released
      // Somebody already took the reopened card.
      delete run.resolved
      delete run.reviewing
      delete run.sentBack
    }
    if (event.kind === 'card_released') run.released = true
    if (event.kind === 'card_resolved') {
      run.resolved = true
      delete run.sentBack
      if (run.botStatus) run.botStatus = 'closed'
      if (run.batchId) run.batchState = 'resolved'
      run.finishedAt ??= Date.now()
      run.state = 'done'
    }
    if (run.botStatus && run.state !== 'done') {
      if (event.kind === 'card_claimed') {
        run.botStatus = 'claimed'
        run.state = 'working'
        run.claimant = event.actor
      } else if (['card_deleted', 'card_released', 'card_blocked'].includes(event.kind)) {
        run.botStatus = 'stopped'
        run.state = 'done'
      }
    }
    if (event.kind === 'card_blocked' && !run.blocked) {
      run.blocked = true
      void this.notify('Fixly：卡片標記為無法處理', `${label}：原因已寫在卡片上，等發布者或管理員補充。`)
    } else if (event.kind === 'card_unblocked' && run.blocked) {
      delete run.blocked
      void this.notify('Fixly：卡片恢復處理', `${label}：開啟工作區請 agent 讀取新的留言後繼續。`)
    }
  }

  private setConnection(state: ConnectionState, message: string | null, login: string | null): void {
    this.connection = { state, message, login, checkedAt: Date.now() }
  }

  // ---- Panel requests ------------------------------------------------------

  private async setServer(url: unknown): Promise<Outcome> {
    await this.settle()
    if (this.clearingCredentials) return this.outcome(false, '正在清理 Fixly MCP。')
    if (typeof url !== 'string') return this.outcome(false, '網址格式不正確。')
    const checked = normalizeServer(url)
    if (!checked.ok) return this.outcome(false, checked.reason)
    await this.orca.settings.set('serverUrl', checked.origin)
    await this.reload()
    return this.outcome(true, this.token ? null : '網址已儲存。這個網址還沒有權杖，請輸入 API 權杖。')
  }

  private async setToken(token: unknown): Promise<Outcome> {
    await this.settle()
    if (this.clearingCredentials) return this.outcome(false, '正在清理 Fixly MCP。')
    const origin = this.config.origin
    if (!origin) return this.outcome(false, this.config.serverProblem ?? '請先設定 Fixly 網址。')
    const value = typeof token === 'string' ? token.trim() : ''
    if (!validToken(value)) return this.outcome(false, 'API 權杖格式不正確：應為 fixly_ 開頭加 64 個十六進位字元。')
    if (!this.secretsAvailable) {
      return this.outcome(false, '這台電腦沒有可用的系統金鑰庫，無法安全保存權杖。')
    }
    try {
      // Keep the token only if Fixly accepts it.
      await listProjects({ origin, token: value, signal: this.abort.signal })
    } catch (error) {
      return this.outcome(false, error instanceof FixlyError ? error.message : '無法確認這個權杖。')
    }
    if (this.clearingCredentials || origin !== this.config.origin || this.abort.signal.aborted) return this.outcome(false, '請先完成連線設定。')
    await this.orca.secrets.set(tokenKey(origin), value)
    await this.reload()
    return this.outcome(true, null)
  }

  private async knownMcpHosts(origin: string): Promise<string[]> {
    const hosts = await this.orca.storage.get(mcpHostsKey(origin))
    return Array.isArray(hosts) ? hosts.filter((id): id is string => typeof id === 'string') : []
  }

  private async saveMcpHosts(origin: string, hosts: string[]): Promise<void> {
    if (hosts.length) await this.orca.storage.set(mcpHostsKey(origin), [...new Set(hosts)])
    else await this.orca.storage.delete(mcpHostsKey(origin))
  }

  private async clearCredentials(forget: boolean): Promise<Outcome> {
    await this.settle()
    const visible = this.hostsView()
    if (this.clearingCredentials || visible.some(host => host.status === 'checking')) {
      return this.outcome(false, '這台主機正在處理其他要求。')
    }
    const origin = this.config.origin
    this.clearingCredentials = true
    try {
      const cleanup: NonNullable<Outcome['cleanup']> = { removed: 0, skipped: 0, pending: [] }
      if (origin) {
        // Remove the local secret even if a host is offline or has no working CLI.
        await this.orca.secrets.delete(tokenKey(origin))
        this.token = null
        // Freeze the visible list at confirmation. Previously recorded hosts that
        // aren't listed are reported as pending, never contacted by stale ID.
        const known = await this.knownMcpHosts(origin)
        const ids = new Set([...visible.map(host => host.key), ...known])
        await Promise.all([...ids].map(async host => {
          try {
            if (!visible.some(item => item.key === host)) throw new RemoteError('offline')
            const result = await (await this.hostMcp(host)).remove(`${origin}/mcp`)
            if (result === 'removed') cleanup.removed++
            if (result === 'other') cleanup.skipped++
            await this.saveHostCheck(origin, host, result === 'other' ? 'other' : 'missing')
          } catch {
            cleanup.pending.push(host)
            await this.saveHostCheck(origin, host, 'error', '無法確認這台主機的 Fixly MCP 已清除。')
          }
        }))
        await this.saveMcpHosts(origin, forget ? [] : cleanup.pending)
        if (forget) {
          for (const key of [cursorKey(origin), mappingKey(origin), settingsKey(origin), runsKey(origin), watchKey(origin), queueKey(origin), caughtUpKey(origin), mergesKey(origin), submissionsKey(origin), hostChecksKey(origin)]) {
            await this.orca.storage.delete(key)
          }
        }
      }
      if (forget) await this.orca.settings.set('serverUrl', '')
      await this.reload()
      return { ...this.outcome(true, null), cleanup }
    } finally {
      this.clearingCredentials = false
    }
  }

  private async mapProject(projectId: unknown, orcaProjectKey: unknown): Promise<Outcome> {
    await this.settle()
    const origin = this.config.origin
    const id = positiveId(projectId)
    if (!origin || id === null) return this.outcome(false, '請先完成連線設定。')
    const previous = this.mapping[String(id)]
    if (orcaProjectKey === null) {
      delete this.mapping[String(id)]
    } else {
      await this.loadOrcaProjects()
      let target = this.orcaProjects.find((project) => project.key === orcaProjectKey)
      if (!target && typeof orcaProjectKey === 'string' && orcaProjectKey.startsWith(RUNTIME)) {
        await this.loadRemoteProjects()
        target = this.orcaProjects.find((project) => project.key === orcaProjectKey)
      }
      if (!target) return this.outcome(false, '找不到這個 Orca 專案。')
      this.mapping[String(id)] = {
        orcaProjectId: target.id,
        hostId: target.hostId,
        kind: target.kind,
        ...(hostOf(target.hostId).startsWith(RUNTIME) ? { path: target.path } : {})
      }
    }
    if (previous && projectKey(previous.orcaProjectId, previous.hostId) !== orcaProjectKey) {
      const settings = copySettings(this.settingsFor(id))
      delete settings.dailyReview
      delete settings.supervise
      delete settings.merge
      this.merges = this.merges.filter(job => job.projectId !== id)
      await this.saveMerges()
      this.projectSettings = { ...(this.projectSettings ?? {}), [String(id)]: settings }
      await this.orca.storage.set(settingsKey(origin), this.projectSettings)
      // An earlier assignment must never migrate to a different checkout.
      this.queue = this.queue.filter(item => item.projectId !== id)
      await this.saveQueue()
    }
    await this.orca.storage.set(mappingKey(origin), this.mapping)
    const relinked = orcaProjectKey !== null && (!previous || projectKey(previous.orcaProjectId, previous.hostId) !== orcaProjectKey)
    if (relinked && this.settingsFor(id).autoStart) return this.outcome(true, await this.startBacklog(id))
    this.needsRefresh = true
    await this.cycle()
    return this.outcome(true, null)
  }

  // ---- Per-project settings ------------------------------------------------

  /** A project's agent settings: stored, else Orca's old shared Settings before the upgrade, else the defaults. */
  private settingsFor(projectId: number): ProjectSettings {
    const stored = this.projectSettings?.[String(projectId)]
    if (stored) return stored
    return this.projectSettings === null ? this.config.legacy : defaultProjectSettings()
  }

  /**
   * The first time projects are listed for a server after the upgrade, every
   * project keeps what Orca's shared Settings said, so nothing changes for
   * the person. Projects that appear later start from the defaults.
   */
  private async keepProjectSettings(origin: string): Promise<void> {
    if (this.projectSettings !== null) return
    const seeded: Record<string, ProjectSettings> = {}
    for (const project of this.projects) seeded[String(project.id)] = this.mapping[String(project.id)] || this.cursor
      ? copySettings(this.config.legacy) : { ...copySettings(this.config.legacy), batch: true, collectSeconds: DEFAULT_COLLECT_SECONDS, maxWaitMinutes: DEFAULT_MAX_WAIT_MINUTES, reuseBatch: true }
    this.projectSettings = seeded
    await this.orca.storage.set(settingsKey(origin), this.projectSettings)
    this.orca.log(`project settings started from the shared settings for ${this.projects.length} project(s)`)
  }

  private async changeProjectSettings(projectId: unknown, change: unknown): Promise<Outcome> {
    await this.settle()
    const origin = this.config.origin
    const id = positiveId(projectId)
    if (!origin || id === null) return this.outcome(false, '請先完成連線設定。')
    if (!this.projects.some((project) => project.id === id)) return this.outcome(false, '找不到這個 Fixly 專案。')
    const previousSettings = JSON.stringify(this.settingsFor(id))
    const result = applyChange(this.settingsFor(id), change)
    if (!result.ok) return this.outcome(false, result.reason)
    if (isRecord(change) && change.merge === true && this.mapping[String(id)]?.kind !== 'git')
      return this.outcome(false, '自動合併需要先對應到 Git 專案。')
    const bot = result.settings.bot
    if (bot && isRecord(change) && change.bot) {
      if (!this.bots.length) await this.refreshBots()
      const previous = this.settingsFor(id).bot
      const retained = previous ? [previous.lead, ...previous.members] : []
      if ([bot.lead, ...bot.members].some(key => key && !retained.includes(key) && !this.bots.some(item => item.id === key && !item.paused))) {
        return this.outcome(false, '選定的 Bot 已暫停或不存在，請重新選擇。')
      }
    }
    let probeMessage: string | null = null
    if (isRecord(change) && (change.supervise === true || change.dailyReview === true)) {
      const connection = this.connectionInfo()
      const target = this.mapping[String(id)]
      const pilot = this.projects.some(p => p.id === id && p.globalPilot)
      const failed = () => this.outcome(false, pilot
        ? 'Schedule unchanged. The plugin could not verify the mapped Fixly project and its cards. Check access and retry.'
        : '排程設定未變更。外掛無法核對對應的 Fixly 專案與卡片，請確認存取權限後重試。')
      if (!connection || !target) return failed()
      try {
        const { projects, login } = await listProjects(connection)
        const project = projects.find(p => p.id === id)
        if (!project || !login || login !== this.connection.login || !await this.readBoard(connection, project) ||
            this.mapping[String(id)] !== target || previousSettings !== JSON.stringify(this.settingsFor(id))) return failed()
      } catch {
        return failed()
      }
      probeMessage = pilot
        ? 'Plugin read the project and card list. Bot access and wake-up are unverified.'
        : '外掛已實讀專案與卡片清單。尚未驗證 Bot 權限及實際喚醒。'
    }
    if (origin !== this.config.origin) return this.outcome(false, '請先完成連線設定。')
    const rerouted = JSON.stringify(this.settingsFor(id).bot) !== JSON.stringify(bot) || !!result.settings.batch !== !!this.settingsFor(id).batch
    const queueOpen = result.settings.autoStart && (rerouted || !this.settingsFor(id).autoStart)
    if (rerouted || !result.settings.autoStart && this.settingsFor(id).autoStart) {
      // With auto-start on they are queued again below, for the new route.
      this.queue = this.queue.filter(item => item.projectId !== id)
      await this.saveQueue()
    }
    this.projectSettings = { ...(this.projectSettings ?? {}), [String(id)]: result.settings }
    await this.orca.storage.set(settingsKey(origin), this.projectSettings)
    if (queueOpen && this.mapping[String(id)]) return this.outcome(true, await this.startBacklog(id) ?? probeMessage)
    this.publish()
    return this.outcome(true, probeMessage)
  }

  private mergesFor(projectId: number): boolean {
    const settings = this.settingsFor(projectId)
    return settings.merge === true && !settings.bot && this.mapping[String(projectId)]?.kind === 'git'
  }

  private mergeBranch(projectId: number): string {
    return this.projects.find(project => project.id === projectId)?.mergeBranch ?? ''
  }

  private async refreshBots(): Promise<boolean> {
    const cli = orcaCli()
    try {
      this.bots = cli ? await listBots(cli) : []
      return Boolean(cli)
    } catch {
      this.bots = []
      return false
    }
  }

  private async startBot(connection: Connection, target: Mapping, projectId: number, card: CardSummary, route: BotRoute, finish: Finish, prompt: string, globalPilot: boolean, manual?: ManualCard) {
    const fail = (message: string, retry = false) => ({ ok: false, message, retry })
    const host = hostOf(target.hostId)
    const environment = host.startsWith(RUNTIME) ? host.slice(RUNTIME.length) : null
    if (host !== 'local' && !environment) return fail('請選擇本機或已配對的遠端 Orca 專案。')
    if (environment && !this.config.remoteProjects) return fail('請先開啟「列出遠端 Orca 主機上的專案」。')
    if (!route.lead || (route.mode === 'team' && !route.members.length)) return fail('請先選擇 Bot，群組至少需要一位協作成員。')
    const cli = orcaCli()
    if (!cli || !await this.refreshBots()) return fail('無法取得本機 Bot 清單，請檢查 Orca CLI。')
    const lead = this.bots.find(item => item.id === route.lead && !item.paused)
    if (!lead || route.members.some(id => !this.bots.some(item => item.id === id && !item.paused))) {
      return fail('選定的 Bot 已暫停或不存在，請重新選擇。')
    }
    const current = () => !this.stopped && !this.clearingCredentials && (!environment || this.config.remoteProjects) &&
      connection.origin === this.config.origin &&
      connection.token === this.token && this.mapping[String(projectId)] === target &&
      JSON.stringify(this.settingsFor(projectId).bot) === JSON.stringify(route)
    if (environment && this.remoteLoading) await this.remoteLoading
    const projects = environment ? this.remoteList : this.localProjects
    const project = projects.find(p => p.id === target.orcaProjectId && hostOf(p.hostId) === host && p.kind === target.kind)
    if (!current() || !project) return fail('找不到這個 Orca 專案。')
    // Only the local bot receives the assignment. A local terminal provides the
    // sender handle, never the location in which the card is worked on.
    let sender: string | null = null
    if (environment) {
      const shown = await cli(['repo', 'show', '--environment', environment, '--repo', 'id:' + project.id], 20_000)
      const repo = isRecord(shown) && isRecord(shown.repo) ? shown.repo : null
      if (!repo || repo.hidden || repo.id !== project.id || repo.kind !== project.kind || repo.path !== project.path ||
          (target.path && target.path !== project.path) || !current()) return fail('無法核對目標專案與工作區，未派送給 Bot。')
      const rows = (await this.workspaceRows(true)).filter(row => hostOf(row.hostId) === 'local' && row.id)
      const root = rows.find(row => this.localProjects.some(p => hostOf(p.hostId) === 'local' && p.id === row.projectId && p.path === row.path))
      sender = (root ?? rows[0])?.id ?? null
      if (!sender) return fail('請先在本機 Orca 開啟一個工作區，供 Bot 傳送派工訊息。')
    }
    if (!current()) return fail('請先完成 Fixly 連線設定。')
    const folder = target.kind === 'folder'
    const key = runKey(projectId, card.id)
    const previous = this.runs[key]
    const queued = this.queue.find(q => q.projectId === projectId && q.cardId === card.id)
    const prepared = queued?.prepared
    if (prepared && (folder || prepared.repo !== project.id || prepared.host !== host))
      return { ...fail('專案設定已變更，請重新整理。'), hold: true }
    try {
      const conflict = await priorBotWork(cli, lead.id, projectId, card.id, project.id, environment ?? 'local', !folder,
        previous?.state === 'done' ? { subject: previous.chat?.subject, workspaceId: previous.workspaceId } : undefined, prepared?.id)
      if (conflict) return { ...fail(conflict), hold: true }
    } catch {
      return fail('無法確認 Bot 對話或工作區，尚未派送。')
    }
    if (!current()) return fail('專案設定已變更，請重新整理。')
    const suffix = randomUUID().slice(0, 8)
    const name = workspaceName(projectId, card.id) + (manual || this.runs[key] ? '-' + suffix : '')
    const isolation = folder ? 'folder' : 'worktree'
    if (folder && this.folderStarts.has(project.key)) return fail('資料夾正在處理其他卡片。', true)
    if (folder) this.folderStarts.add(project.key)
    let reserved: string | null = null
    try {
      let workspaceId: string
      let destination: BotTarget | null
      if (prepared) {
        workspaceId = prepared.id
        destination = environment
          ? await remoteBotTarget(cli, environment, project.id, project.path, prepared)
          : await gitBotTarget(cli, workspaceId, project.id, project.path)
        if (!destination || destination.selector !== prepared.selector || destination.path !== prepared.path ||
            destination.branch !== prepared.branch) return { ...fail('無法核對目標專案與工作區，未派送給 Bot。'), hold: true }
      } else if (environment) {
        const created = folder ? null :
          await createRemoteWorktree(cli, environment, project.id, name, 'skip')
        const id = created ? created.id : await projectWorkspace(cli, environment, project.id, project.path)
        if (!id) return fail('找不到這個資料夾專案的工作區。')
        workspaceId = id
        destination = await remoteBotTarget(cli, environment, project.id, project.path,
          created ?? { id, path: project.path, branch: null }).catch(() => null)
      } else if (folder) {
        const row = (await this.workspaceRows(true)).find(w => w.kind === 'folder' && hostOf(w.hostId) === 'local' && w.projectId === target.orcaProjectId)
        if (!row) return fail('找不到這個資料夾專案的工作區，請先在 Orca 開啟它。')
        workspaceId = row.id
        destination = row.path && row.path === project.path
          ? { projectId: project.id, selector: workspaceSelector(row.id), path: row.path, branch: null }
          : null
      } else {
        const created = await this.orca.host.call('workspace.create', {
          projectId: target.orcaProjectId, hostId: 'local', name, setup: 'skip'
        })
        workspaceId = created.workspaceId
        destination = await gitBotTarget(cli, workspaceId, project.id, project.path).catch(() => null)
      }
      const workspaceKey = projectKey(workspaceId, host)
      const busy = this.botWorkspaces.has(workspaceKey) || Object.values(this.runs).some(run =>
        run.workspaceId === workspaceId && (run.remote?.environmentId ?? null) === environment && run.state !== 'done')
      if (folder && busy) return fail('資料夾正在處理其他卡片。', true)
      if (!destination || !current() || busy) {
        return fail('無法核對目標專案與工作區，未派送給 Bot。')
      }
      reserved = workspaceKey
      this.botWorkspaces.add(workspaceKey)
      if (queued && !prepared && !folder && destination.branch) {
        queued.prepared = { id: workspaceId, path: destination.path, branch: destination.branch,
          selector: destination.selector, repo: project.id, host }
        await this.saveQueue()
      }
      const marker = '<!-- fixly-report-' + randomUUID() + ' -->'
      const run: Run = {
        projectId, cardId: card.id, ...(card.key ? { key: card.key } : {}), title: card.title,
        agent: 'Bot · ' + lead.name, choice: route.mode === 'team' ? '+' + route.members.length : '',
        workspaceId, isolation, terminalId: null, startedAt: Date.now(), state: 'starting',
        ...(environment ? { remote: { environmentId: environment } } : {}),
        checkout: { path: destination.path, branch: destination.branch },
        botStatus: 'pending', marker
      }
      const botBrief = globalPilot ? pilotBotBrief : legacy.botBrief
      const { scheduleRule } = globalPilot ? pilot : legacy
      const brief = botBrief(route, destination, connection.origin, projectId, card.id, finish, isolation, marker, prompt)
        + (this.settingsFor(projectId).supervise ? '\n' + scheduleRule : '')
      const label = project.name.replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 48)
      const subject = `Fixly ${projectId}-${card.id} · ${suffix} · ${label}`
      run.chat = { lead: lead.id, subject }
      // Creating a remote checkout can take minutes. Do not send if another
      // agent has taken the card while we were preparing the workspace.
      const boardProject = this.projects.find(item => item.id === projectId)
      if (!boardProject || !current()) return fail('專案設定已變更，請重新整理。')
      const latest = manual ? await this.manualCard(connection, projectId, card.id, manual)
        : (await this.readBoard(connection, boardProject))?.open.find(item => item.id === card.id && canAssign(item))
      if (!current()) return fail('專案設定已變更，請重新整理。')
      if (!latest) return { ...fail('卡片狀態已變更，請重新整理。'), obsolete: true }
      try {
        await handOff(cli, sender ?? destination.selector, lead.id, subject, brief, async () => {
          if (!current()) throw new Error('Settings changed')
          // Persist before sending. An interrupted handoff must not be retried blindly.
          this.runs[key] = run
          await this.saveRuns()
          if (!current()) throw new Error('Settings changed')
        })
      } catch {
        if (this.runs[key] !== run) return fail('無法建立本機派工終端機，尚未派送。')
        run.botStatus = 'unknown'
        run.state = 'waiting'
        await this.saveRuns()
        this.publish()
        return fail('無法確認 Bot 派送結果。請檢查 Bot 對話與工作區，確認已停止後再標記中斷並重試。')
      }
      if (run.botStatus === 'pending') {
        run.botStatus = 'sent'
        run.state = 'working'
      }
      await this.saveRuns()
      this.publish()
      return { ok: true, message: null, retry: false }
    } finally {
      if (reserved) this.botWorkspaces.delete(reserved)
      if (folder) this.folderStarts.delete(project.key)
    }
  }

  private async readBoard(connection: Connection, project: FixlyProject) {
    const board = await listBoardCards(connection, project)
    if (this.stopped || this.clearingCredentials || connection.origin !== this.config.origin ||
        connection.token !== this.token || !this.mapping[String(project.id)]) return null
    this.cards.set(project.id, board)
    return board
  }

  private async manualCard(connection: Connection, projectId: number, cardId: number, manual: ManualCard) {
    if (manual.url !== cardUrl(connection.origin, projectId, cardId) ||
        (manual.stage !== 'open' && manual.stage !== 'progress') ||
        this.queue.some(q => q.projectId === projectId && q.cardId === cardId)) return null
    const { login, projects } = await listProjects(connection)
    const project = projects.find(p => p.id === projectId)
    if (!project || login !== this.connection.login) return null
    const board = await this.readBoard(connection, project)
    const card = board?.[manual.stage].find(c => c.id === cardId)
    if (card?.work && ['decision', 'paused', 'deletion'].includes(card.work.state)) return null
    if (!card || card.collection?.active || card.blockedReason || card.assignee !== manual.owner || this.running(projectId, cardId)) return null
    return isMine(card.assignee, login) || (manual.stage === 'progress' && !card.assignee) ? card : null
  }

  private async release(projectId: number, cardId: number, manual: ManualCard): Promise<Outcome> {
    await this.settle()
    const connection = this.connectionInfo()
    const key = runKey(projectId, cardId)
    const stale = () => this.outcome(false, '卡片狀態已變更，請重新整理。')
    if (!positiveId(projectId) || !positiveId(cardId) || !manual?.owner || this.starting.has(key) ||
        !connection || this.authFailed || this.running(projectId, cardId)) return stale()
    this.starting.add(key)
    try {
      const card = await this.manualCard(connection, projectId, cardId, manual)
      if (!card || !isMine(card.assignee, this.connection.login)) return stale()
      // Only this explicitly confirmed operation uses shared MCP permissions.
      // The server checks card.claim and assignee_id in the update itself.
      await callTool({ ...connection, purpose: 'agent' }, 'release_card', { project_id: projectId, card_id: cardId })
      // Consume the release event before a new dispatch so the next run
      // cannot be mistaken for the one that was just released.
      await this.cycling?.catch(() => undefined)
      const prior = this.runs[key]
      if (prior && !prior.botStatus) {
        delete this.runs[key]
        await this.saveRuns()
      }
      const again = Boolean(this.settingsFor(projectId).autoStart && this.enqueue([{ projectId, cardId, ...this.idleFrom(projectId) }]))
      if (again) await this.saveQueue()
      this.needsRefresh = true
      await this.cycle()
      return this.outcome(true, this.connection.state !== 'ok' ? '已解除指派，請重新整理看板。'
        : again ? '已解除指派，等候閒置時間後會自動重新派給 agent。到「開啟」分頁可立即開工。'
          : '已解除指派。到「開啟」分頁可重新派工。')
    } catch (error) {
      if (error instanceof FixlyError && error.kind === 'auth') {
        return this.outcome(false, '請在 Fixly「我的 API Key」確認金鑰有效並啟用 MCP 共用。')
      }
      return this.outcome(false, '無法確認解除指派，請重新整理並檢查認領權限。')
    } finally {
      this.starting.delete(key)
      this.publish()
    }
  }

  private async startCard(projectId: unknown, cardId: unknown, manual?: ManualCard): Promise<Outcome> {
    await this.settle()
    const result = await this.startCardNow(projectId, cardId, manual)
    const project = positiveId(projectId)
    const card = positiveId(cardId)
    if (result.ok && project !== null && card !== null) await this.dequeue(project, card)
    return this.outcome(result.ok, result.message)
  }

  /** Starts a card at once; `retry` means it can be tried again later (its folder is busy). */
  private async startCardNow(projectId: unknown, cardId: unknown, manual?: ManualCard): Promise<StartResult> {
    const fail = (message: string, retry = false) => ({ ok: false, message, retry })
    const fixlyProject = positiveId(projectId)
    const card = positiveId(cardId)
    const connection = this.connectionInfo()
    if (fixlyProject === null || card === null) return fail('卡片編號不正確。')
    if (!connection || this.authFailed) return fail('請先完成 Fixly 連線設定。')
    const target = this.mapping[String(fixlyProject)]
    if (!target) return fail('請先在「專案」分頁為這個 Fixly 專案選擇 Orca 專案。')
    const key = runKey(fixlyProject, card)
    if (this.starting.has(key) || this.activeRun(fixlyProject, card) ||
        (this.settingsFor(fixlyProject).batch && this.queue.some(q => q.projectId === fixlyProject && q.cardId === card && q.failure))) {
      return fail('這張卡片已經交給 agent 了。')
    }
    this.starting.add(key)
    try {
      this.publish()
      // Read the list again: the card may have been claimed since the panel drew it.
      const project = this.projects.find(item => item.id === fixlyProject)
      if (!project) return fail('請先完成 Fixly 連線設定。')
      const summary = manual
        ? await this.manualCard(connection, fixlyProject, card, manual)
        : (await this.readBoard(connection, project))?.open.find(item => item.id === card && canAssign(item))
      if (this.mapping[String(fixlyProject)] !== target) return fail('請先完成 Fixly 連線設定。')
      if (!summary) {
        this.publish()
        return { ...fail(manual ? '卡片狀態已變更，請重新整理。' : '這張卡片已被認領、已結案或不存在。'), obsolete: true }
      }
      // Recognise this card's agent launch, which may come after setup runs.
      const settings = copySettings(this.settingsFor(fixlyProject))
      const latest = (await listProjects(connection)).projects.find(p => p.id === fixlyProject)
      if (!latest || this.mapping[String(fixlyProject)] !== target || this.token !== connection.token) return fail('專案設定已變更，請重新整理。')
      const { agentPrompt } = latest.globalPilot ? pilot : legacy
      const prompt = latest.aiPrompt ?? ''
      if (manual && !settings.bot) return fail('請先選擇 Bot。')
      if (!settings.bot && this.activeCount() > this.config.maxAgents) return fail('已達同時處理上限，請稍後再試。', true)
      if (settings.bot) {
        if (this.activeCount() > this.config.maxAgents) return fail('已達同時處理上限，請稍後再試。', true)
        return await this.startBot(connection, target, fixlyProject, summary, settings.bot, settings.finish, prompt, !!latest.globalPilot, manual)
      }
      const launch: Launch = {
        settings,
        marker: promptMarker(fixlyProject, card),
        branch: workspaceBranch(fixlyProject, card),
        workspaceIds: new Set(),
        until: Date.now() + LAUNCH_WINDOW_MS
      }
      this.launches.set(key, launch)
      const started = hostOf(target.hostId).startsWith(RUNTIME)
        ? await this.launchRemote(target, fixlyProject, card, connection.origin, settings, prompt, !!latest.globalPilot)
        : target.kind === 'folder'
          ? await this.launchInFolder(target, launch, agentPrompt(connection.origin, fixlyProject, card, settings.finish, 'folder', prompt))
          : await this.orca.host.call('workspace.create', {
              projectId: target.orcaProjectId,
              ...(target.hostId ? { hostId: target.hostId } : {}),
              name: workspaceName(fixlyProject, card),
              agent: settings.agent,
              prompt: agentPrompt(connection.origin, fixlyProject, card, settings.finish, 'worktree', prompt, this.mergesFor(fixlyProject), this.mergeBranch(fixlyProject))
            })
      if ('refused' in started) {
        this.launches.delete(key)
        return fail(started.refused, started.busy === true)
      }
      this.runs[key] = {
        projectId: fixlyProject,
        cardId: card,
        ...(summary.key ? { key: summary.key } : {}),
        title: summary.title,
        workspaceId: started.workspaceId,
        terminalId: started.terminalId ?? null,
        agent: settings.agent,
        ...(choiceLabel(choiceOf(settings)) ? { choice: choiceLabel(choiceOf(settings)) } : {}),
        state: 'starting',
        isolation: target.kind === 'folder' ? 'folder' : 'worktree',
        startedAt: Date.now()
      }
      if ('environmentId' in started && typeof started.environmentId === 'string') {
        this.runs[key].remote = { environmentId: started.environmentId }
      }
      launch.workspaceIds.add(started.workspaceId)
      await this.saveRuns()
      this.publish()
      return { ok: true, message: null, retry: false }
    } catch (error) {
      this.launches.delete(key)
      if (error instanceof RemoteError) {
        this.orca.log(`remote start failed: ${error.message}`)
        return fail(`遠端 Orca 無法建立工作區或啟動 agent：${error.message}`)
      }
      if (error instanceof FixlyError) {
        if (error.kind === 'auth') this.failed(error)
        return fail(error.message)
      }
      const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
      const remote = hostOf(target.hostId) !== 'local'
      const reason =
        code === 'consent_required' || code === 'capability_denied'
          ? '外掛尚未取得建立工作區或啟動 agent 的權限。'
          : remote
            ? `Orca 無法在${hostLabel(target.hostId)}主機上建立工作區或啟動 agent，請確認主機已連線。`
            : 'Orca 無法建立工作區或啟動 agent。'
      this.orca.log(`starting an agent failed: ${code || 'unknown'}`)
      return fail(reason)
    } finally {
      this.starting.delete(key)
    }
  }

  /**
   * A card for a project on a remote Orca: a worktree there (or the folder
   * project's own folder), then a terminal running the agent with a command
   * this plugin builds, so the remote Orca's agent arguments never apply.
   */
  private async launchRemote(
    target: Mapping,
    projectId: number,
    cardId: number,
    origin: string,
    settings: ProjectSettings,
    rules: string,
    globalPilot: boolean,
    batch?: string,
    name = workspaceName(projectId, cardId)
  ): Promise<{ workspaceId: string; terminalId: string; environmentId: string } | { refused: string; busy?: boolean }> {
    const cli = this.config.remoteProjects ? orcaCli() : null
    if (!cli) return { refused: '找不到 Orca CLI，無法使用遠端 Orca 的專案。' }
    const environmentId = hostOf(target.hostId).slice(RUNTIME.length)
    const { agentPrompt } = globalPilot ? pilot : legacy
    const title = `Fixly #${cardId}`
    if (target.kind === 'folder') {
      const folder = target.path ?? this.orcaProjects.find((project) => project.key === projectKey(target.orcaProjectId, target.hostId))?.path
      if (!folder) return { refused: '找不到這個資料夾專案的位置，請在「專案」分頁重新選擇 Orca 專案。' }
      const workspaceId = await projectWorkspace(cli, environmentId, target.orcaProjectId, folder)
      if (!workspaceId) return { refused: '找不到這個資料夾專案的工作區。' }
      const busy = Object.values(this.runs).find((run) => run.workspaceId === workspaceId && run.state !== 'done')
      if (busy) return { refused: `這個資料夾已有 agent 在處理${cardName(busy)}，完成後再交給下一張。`, busy: true }
      const prompt = batch ?? agentPrompt(origin, projectId, cardId, settings.finish, 'folder', rules)
      const command = remoteAgentCommand(settings.agent, prompt, settings.permissions, choiceOf(settings))
      const terminalId = await startRemoteTerminal(cli, environmentId, workspaceId, title, command)
      return { workspaceId, terminalId, environmentId }
    }
    const worktree = await createRemoteWorktree(cli, environmentId, target.orcaProjectId, name)
    const prompt = batch ?? agentPrompt(origin, projectId, cardId, settings.finish, 'worktree', rules, this.mergesFor(projectId), this.mergeBranch(projectId))
    try {
      const command = remoteAgentCommand(settings.agent, prompt, settings.permissions, choiceOf(settings))
      const terminalId = await startRemoteTerminal(cli, environmentId, worktree.id, title, command)
      return { workspaceId: worktree.id, terminalId, environmentId }
    } catch (error) {
      const reason = error instanceof Error ? error.message : '未知的錯誤'
      throw new RemoteError(`已建立工作區 ${name}，但無法啟動 agent（${reason}）`)
    }
  }

  /**
   * Remote agents send no status events here, so each round reads them from
   * the remote Orca: the agent's state by its terminal, or done once that
   * terminal is closed.
   */
  private async checkRemoteRuns(): Promise<void> {
    const open = Object.values(this.runs).filter((run) => run.remote && run.state !== 'done' && run.terminalId)
    const cli = open.length > 0 && this.config.remoteProjects ? orcaCli() : null
    if (!cli) return
    let ended = false
    let changed = false
    const asking = new Map<string, Run[]>()
    const byEnvironment = new Map<string, Run[]>()
    for (const run of open) byEnvironment.set(run.remote!.environmentId, [...(byEnvironment.get(run.remote!.environmentId) ?? []), run])
    for (const [environmentId, runs] of byEnvironment) {
      const states = await remoteAgentStates(cli, environmentId).catch(() => null)
      if (!states) continue // The remote Orca is not reachable right now; check again next round.
      for (const run of runs) {
        let next: RunState | undefined = states.get(run.terminalId!)
        if (!next) {
          const running = await remoteTerminalOpen(cli, environmentId, run.terminalId!).catch(() => true)
          next = running ? (run.state === 'starting' ? 'working' : run.state) : 'done'
        }
        if (next === run.state) continue
        run.state = next
        if (next === 'done') {
          ended = true
          run.finishedAt ??= Date.now()
          if (run.batchId) run.batchState = 'interrupted'
        }
        changed = true
        if (run.batchId) {
          if (next === 'blocked' || next === 'waiting') asking.set(run.batchId, [...(asking.get(run.batchId) ?? []), run])
          continue
        }
        const label = `${cardName(run)}${run.title ? `「${run.title}」` : ''}`
        if (next === 'done') void this.notify(stopped(run), label)
        if (next === 'blocked' || next === 'waiting') void this.notify('Fixly：agent 需要你回應', label)
      }
    }
    for (const rows of asking.values()) void this.notify('Fixly：agent 需要你回應', rows.map(cardName).join('、'))
    if (changed) await this.saveRuns()
    const connection = this.connectionInfo()
    if (ended && connection) await this.refresh(connection)
  }

  /**
   * A folder project has no branches to give the card its own worktree, so the
   * agent starts in the project's folder workspace, one card at a time.
   */
  private async launchInFolder(
    target: Mapping,
    launch: Launch,
    prompt: string
  ): Promise<{ workspaceId: string; terminalId: string | null } | { refused: string; busy?: boolean }> {
    const rows = await this.workspaceRows(true)
    const workspace = rows.find(
      (row) => row.kind === 'folder' && row.projectId === target.orcaProjectId && hostOf(row.hostId) === hostOf(target.hostId)
    )
    if (!workspace) return { refused: '找不到這個資料夾專案的工作區，請先在 Orca 開啟它。' }
    const busy = Object.values(this.runs).find((run) => run.workspaceId === workspace.id && run.state !== 'done')
    if (busy) return { refused: `這個資料夾已有 agent 在處理${cardName(busy)}，完成後再交給下一張。`, busy: true }
    launch.workspaceIds.add(workspace.id)
    this.folderLaunches.push(launch)
    try {
      const started = await this.orca.host.call('agent.launch', { workspaceId: workspace.id, agent: launch.settings.agent, prompt })
      return { workspaceId: workspace.id, terminalId: started.terminalId }
    } finally {
      this.folderLaunches = this.folderLaunches.filter((item) => item !== launch)
    }
  }

  private async workspaceRows(fresh = false): Promise<WorkspaceRow[]> {
    const cached = this.workspaceCache
    if (!fresh && cached && Date.now() - cached.at < WORKSPACE_CACHE_MS) return cached.rows
    const answer = await this.orca.host.call('workspace.list')
    const rows: WorkspaceRow[] = answer.workspaces.map((row) => ({
      id: row.id,
      path: row.path,
      kind: row.kind,
      name: row.name,
      projectId: row.projectId ?? null,
      hostId: row.hostId
    }))
    this.workspaceCache = { at: Date.now(), rows }
    return rows
  }

  /** The Fixly projects mapped to the Orca project of a workspace, for "跟隨目前工作區". */
  private async focus(workspaceId: unknown): Promise<Focus> {
    if (typeof workspaceId !== 'string' || !workspaceId) return { projectIds: [], label: null }
    let row = (await this.workspaceRows().catch(() => [])).find((item) => item.id === workspaceId)
    // A workspace created after the cached list was read.
    if (!row) row = (await this.workspaceRows(true).catch(() => [])).find((item) => item.id === workspaceId)
    if (!row?.projectId) return { projectIds: [], label: null }
    const orcaProject = this.orcaProjects.find((project) => project.key === projectKey(row.projectId as string, row.hostId))
    const projectIds = Object.entries(this.mapping)
      .filter(([, mapped]) => mapped.orcaProjectId === row.projectId && hostOf(mapped.hostId) === hostOf(row.hostId))
      .map(([id]) => Number(id))
    return { projectIds, label: orcaProject?.label ?? row.name }
  }

  // ---- Queue ---------------------------------------------------------------

  private activeCount(): number {
    const keys = new Set(this.starting)
    const batches = new Map<string, number>()
    for (const [key, run] of Object.entries(this.runs)) if (!run.parked && ACTIVE_STATES.has(run.state)) {
      if (run.batchId) batches.set(run.batchId, run.capacity ?? 1)
      else keys.add(key)
    }
    return keys.size + [...batches.values()].reduce((a,b) => a + b, 0)
  }

  private enqueue(items: Queued[]): number {
    let added = 0
    for (const item of items) {
      const key = runKey(item.projectId, item.cardId)
      if (this.queue.some((queued) => runKey(queued.projectId, queued.cardId) === key)) continue
      if (this.activeRun(item.projectId, item.cardId)) continue
      this.queue.push(item)
      added += 1
    }
    return added
  }

  private async dequeue(projectId: number, cardId: number): Promise<void> {
    const before = this.queue.length
    this.queue = this.queue.filter((item) => item.projectId !== projectId || item.cardId !== cardId)
    if (this.queue.length !== before) await this.saveQueue()
  }

  private async saveQueue(): Promise<void> {
    const origin = this.config.origin
    if (!origin) return
    const snapshot = this.queue.map(item => ({ ...item }))
    const write = this.queueWrites.then(() => this.orca.storage.set(queueKey(origin), snapshot))
    this.queueWrites = write.catch(() => undefined)
    await write
  }

  /**
   * Starts queued cards while fewer than `maxAgents` agents are working. A card
   * claimed elsewhere leaves the queue. A busy folder costs no attempt.
   * Bot failures before dispatch stay visible. An uncertain send belongs
   * exclusively to the persisted run and must never be sent again here.
   */
  private drainQueue(): Promise<void> {
    if (this.draining) return this.draining
    if (this.stopped || this.cycling || !this.connectionInfo() || this.authFailed) return Promise.resolve()
    const run = this.drainNow().finally(() => {
      this.draining = null
      this.scheduleBatch()
      this.publish()
    })
    this.draining = run
    return run
  }

  // Poll again at the earliest persisted idle or maximum-wait deadline.
  private scheduleBatch(): void {
    if (this.batchTimer) clearTimeout(this.batchTimer)
    this.batchTimer = null
    if (this.stopped || this.authFailed || this.backoffMs || !this.connectionInfo()) return
    const now = Date.now()
    const deadline = this.queue.reduce((at, q) =>
      q.collectUntil && q.collectUntil > now ? Math.min(at, q.collectUntil) : at, Infinity)
    if (!Number.isFinite(deadline)) return
    this.batchTimer = setTimeout(() => {
      this.batchTimer = null
      // Collect events that arrived since the first card, including later pages.
      if (!this.stopped) void this.cycle()
    }, deadline - now)
  }

  /** Held back only to gather more new cards, so a person may start it now. */
  private collecting(q: Queued): boolean {
    return Boolean(!q.failure && !q.held && (q.collectUntil ?? 0) > Date.now() && !this.planner(q.projectId))
  }

  private planner(projectId: number): Run | undefined {
    const settings = this.settingsFor(projectId)
    if (!settings.batch || settings.bot || settings.reuseBatch === false) return
    return Object.values(this.runs).find(run =>
      run.projectId === projectId && run.batchId && run.agent === settings.agent &&
      (run.state === 'working' || run.state === 'starting') && !run.blocked && !run.parked &&
      !['decision','paused','deletion','interrupted','blocked'].includes(run.batchState ?? ''))
  }

  /** Validate identity again before addressing the original process, locally or over SSH. */
  private async batchDestination(run: Run, target: Mapping, cli: CliRun, resume: boolean) {
    if (run.batchId && (!run.batchLogin || run.batchLogin !== this.connection.login)) return null
    const anchor = run.anchor ?? run.cardId
    const environment = run.remote?.environmentId ?? 'local'
    if (hostOf(target.hostId) !== (run.remote ? RUNTIME + environment : 'local') ||
        (run.remote && !this.config.remoteProjects) || !run.workspaceId ||
        (target.kind === 'folder') !== (run.isolation === 'folder')) return null
    const result = await cli(['worktree', 'show', '--environment', environment, '--worktree', workspaceSelector(run.workspaceId)], 20_000)
    const row = isRecord(result) && isRecord(result.worktree) ? result.worktree : null
    const address = row && isRecord(row.address) ? row.address : null
    const branch = typeof row?.branch === 'string' ? row.branch.split('/').pop() : null
    // Orca can give the plugin an identity selector but the terminal a repo::path id.
    const sameIdentity = run.workspaceId.startsWith('identity:') && address?.worktree === run.workspaceId &&
      address.environment === environment
    if (!row || typeof row.id !== 'string' || !row.id || (row.id !== run.workspaceId && !sameIdentity) ||
        row.repoId !== target.orcaProjectId || row.isArchived ||
        (row.hostId && row.hostId !== 'local') || (run.remote && address?.environment !== environment) ||
        (target.kind === 'git' && (row.isMainWorktree !== false || !workspaceBranch(run.projectId, anchor).test(branch ?? ''))) ||
        (target.kind === 'folder' && row.path !== (target.path ?? this.orcaProjects.find(p =>
          p.key === projectKey(target.orcaProjectId, target.hostId))?.path))) return null
    const stopped = { environment, live: false, closed: false, worktreeId: row.id }
    if (!run.terminalId) return resume ? stopped : null
    let response: unknown
    try {
      response = await cli(['terminal', 'show', '--environment', environment, '--terminal', run.terminalId], 20_000)
    } catch (error) {
      if (!resume || !(error instanceof RemoteError) ||
          !/not found|unknown terminal|no such terminal|terminal_not_found|terminal_handle_stale/i.test(error.message)) throw error
      // Restarting Orca gives a surviving terminal a new handle. Another running agent there means somebody may be writing.
      const listed = await cli(['terminal', 'list', '--environment', environment, '--worktree', workspaceSelector(run.workspaceId)], 20_000)
      if (!isRecord(listed) || !Array.isArray(listed.terminals) || listed.truncated) return null
      const agents = listed.terminals.filter(isRecord).filter(t => t.connected === true && t.agentIdentity)
      if (!agents.length) return stopped
      const [found] = agents
      if (agents.length > 1 || found.agentIdentity !== run.agent || found.orphaned || typeof found.handle !== 'string' ||
          !found.handle.startsWith('term_') || (found.worktreeId !== run.workspaceId && found.worktreeId !== row.id)) return null
      const old = run.terminalId
      for (const item of [run, ...Object.values(this.runs)])
        if (item.terminalId === old && item.workspaceId === run.workspaceId) item.terminalId = found.handle
      return { environment, live: true, closed: false, worktreeId: row.id }
    }
    const term = isRecord(response) && isRecord(response.terminal) ? response.terminal : null
    if (!term || term.handle !== run.terminalId ||
        (term.worktreeId !== run.workspaceId && term.worktreeId !== row.id)) return null
    const closed = term.exited || term.closed || (term.connected === false &&
      isRecord(term.exitCause) && term.exitCause.kind === 'operator_close')
    if (!closed && (term.orphaned || term.connected === false)) return null
    return closed ? { ...stopped, closed: true } : { environment, live: true, closed: false, worktreeId: row.id }
  }

  private async sendBatch(cli: CliRun, run: Run, environment: string, prompt: string, beforeSend = async () => {}): Promise<void> {
    await sendMail(cli, environment, run.workspaceId, ['--to', run.terminalId!], 'Fixly batch ' + (run.batchId ?? runKey(run.projectId, run.cardId)), prompt, beforeSend)
  }

  private async dispatchBatch(items: Queued[], slots: number, prior?: Run): Promise<void> {
    const projectId = items[0].projectId
    const target = this.mapping[String(projectId)]
    const settings = this.settingsFor(projectId)
    const connection = this.connectionInfo()
    if (!connection || !target || !settings.batch || settings.bot) return
    const current = () => !this.stopped && !this.clearingCredentials && this.config.origin === connection.origin &&
      this.token === connection.token && this.mapping[String(projectId)] === target &&
      JSON.stringify(this.settingsFor(projectId)) === JSON.stringify(settings)
    const keys = items.map(q => runKey(projectId, q.cardId))
    for (const key of keys) this.starting.add(key)
    let reserved = false
    let marker = ''
    try {
      const latest = await listProjects(connection)
      const project = latest.projects.find(p => p.id === projectId)
      if (!project || !current() || !latest.login || latest.login !== this.connection.login) return
      const cli = orcaCli()
      const destination = prior && cli ? await this.batchDestination(prior, target, cli, true) : null
      const board = await this.readBoard(connection, project)
      if (!board || !current()) return
      const eligible = new Map(board.open.filter(canAssign).map(c => [c.id, c]))
      const cards: CardSummary[] = []
      for (const q of items) {
        const card = eligible.get(q.cardId)
        if (card && this.queue.includes(q) && !this.activeRun(projectId, q.cardId)) cards.push(card)
      }
      const remove = (all: boolean) => {
        this.queue = this.queue.filter(q => !items.includes(q) || (!all && eligible.has(q.cardId)))
      }
      remove(false)
      if (!cards.length) { await this.saveQueue(); return }
      if (prior?.isolation === 'worktree' && destination && !destination.live) {
        // Its terminal is gone. New cards get their own worktree on the next poll; a shared folder still waits for a person.
        for (const run of Object.values(this.runs)) if (run.batchId === prior.batchId && run.state !== 'done') {
          run.state = 'done'
          run.batchState = 'interrupted'
          run.finishedAt ??= Date.now()
        }
        await this.saveRuns()
        return
      }
      if (prior && (!destination?.live || !cli || this.planner(projectId) !== prior ||
          ![...board.open, ...board.progress].some(c => c.id === prior.cardId && !c.blockedReason &&
            (!c.assignee || isMine(c.assignee, latest.login)) &&
            ![c.work?.mode, c.work?.state].some(s => s && ['decision','paused','deletion','blocked'].includes(s))))) {
        // Keep new arrivals queued. A missing receipt or an unverified workspace
        // never authorizes a competing writer.
        void this.notify('Fixly：請核對原批次工作區', project.name)
        return
      }
      const isolation = target.kind === 'folder' ? 'folder' : 'worktree'
      if (!prior && isolation === 'folder' && Object.values(this.runs).some(r =>
        r.state !== 'done' && this.mapping[String(r.projectId)]?.orcaProjectId === target.orcaProjectId &&
        hostOf(this.mapping[String(r.projectId)]?.hostId) === hostOf(target.hostId))) return
      const anchor = prior?.anchor ?? cards[0].id
      const batchId = prior?.batchId ?? randomUUID()
      const capacity = prior?.capacity ?? Math.min(slots, cards.length, isolation === 'folder' ? 1 : 8)
      const prompt = (project.globalPilot ? pilot : legacy).batchPrompt(connection.origin, projectId, cards.map(c => c.id), capacity,
        settings.finish, isolation, project.aiPrompt ?? '', prior ? 'append' : 'start', this.mergesFor(projectId), this.mergeBranch(projectId))
      // Persist *before* sending. On a crash only a human can clear this hold.
      const reserve = async () => {
        if (!current()) throw new Error('Settings changed')
        for (const q of items) q.failure = { attempts: 1, automatic: false, reason: '批次派送未確認，請先核對原工作區。' }
        reserved = true
        await this.saveQueue()
      }
      let workspaceId: string, terminalId: string | null, remote = prior?.remote
      if (prior && cli && destination) {
        // Failing before the send leaves the cards queued for the next poll.
        await this.sendBatch(cli, prior, destination.environment, prompt, reserve)
        workspaceId = prior.workspaceId
        terminalId = prior.terminalId
      } else {
        await reserve()
        marker = runKey(projectId, anchor)
        const launch: Launch = {
          settings, batchKey: marker, marker: promptMarker(projectId, anchor),
          branch: workspaceBranch(projectId, anchor),
          workspaceIds: new Set(), until: Date.now() + LAUNCH_WINDOW_MS
        }
        this.launches.set(marker, launch)
        const started = hostOf(target.hostId).startsWith(RUNTIME)
          ? await this.launchRemote(target, projectId, anchor, connection.origin, settings, '', !!project.globalPilot, prompt)
          : isolation === 'folder'
            ? await this.launchInFolder(target, launch, prompt)
            : await this.orca.host.call('workspace.create', {
                projectId: target.orcaProjectId, ...(target.hostId ? { hostId: target.hostId } : {}),
                name: workspaceName(projectId, anchor), agent: settings.agent, prompt
              })
        if ('refused' in started) {
          this.launches.delete(marker)
          if (started.busy) for (const q of items) delete q.failure
          else for (const q of items) q.failure!.reason = started.refused
          await this.saveQueue()
          return
        }
        workspaceId = started.workspaceId
        terminalId = started.terminalId ?? null
        if ('environmentId' in started && typeof started.environmentId === 'string') remote = { environmentId: started.environmentId }
        launch.workspaceIds.add(workspaceId)
      }
      const startedAt = Date.now()
      for (const card of cards) this.runs[runKey(projectId, card.id)] = {
        projectId, cardId: card.id, ...(card.key ? { key: card.key } : {}), title: card.title,
        batchId, batchLogin: latest.login, anchor, capacity, workspaceId, terminalId, isolation, startedAt, agent: settings.agent,
        ...(remote ? { remote } : {}), state: prior?.state ?? 'starting'
      }
      await this.saveRuns()
      remove(true)
      await this.saveQueue()
      void this.notify(prior ? 'Fixly：已通知原主 Agent' : 'Fixly：已交給主 Agent 規劃', project.name + ' · ' + cards.length)
    } catch (error) {
      if (marker) this.launches.delete(marker)
      if (error instanceof FixlyError && error.kind === 'auth') this.failed(error)
      this.orca.log('batch dispatch failed ' + (reserved ? 'after' : 'before') + ' sending: ' + (error instanceof Error ? error.message : 'unknown'))
      void this.notify(reserved ? 'Fixly：批次派送未確認，請先核對原工作區。' : 'Fixly：無法核對批次，保留佇列。', String(projectId))
    } finally {
      for (const key of keys) this.starting.delete(key)
    }
  }

  private resuming = new Set<string>()

  private canResume(card: CardSummary, login: string | null): boolean {
    return !card.blockedReason && !card.collection?.active &&
      ![card.work?.state, card.work?.mode].some(s => s && ['paused','decision','deletion','blocked','review'].includes(s)) &&
      (canAssign(card) || isMine(card.assignee, login))
  }

  /** An unfinished batch the plugin still continues by itself. */
  private continues(run: Run): boolean {
    const settings = this.settingsFor(run.projectId)
    return settings.autoStart && settings.batch === true && !settings.bot && settings.agent === run.agent &&
      (run.autoResumed ?? 0) < 2 && Date.now() - (run.finishedAt ?? run.startedAt) <= 86_400_000
  }

  /** Continues sent back cards, and an unfinished batch whose agent stopped or whose terminal was closed. */
  private async resumeClosed(): Promise<void> {
    if (this.stopped || this.authFailed || this.connection.state !== 'ok') return
    const seen = new Set<string>()
    for (const run of Object.values(this.runs)) {
      const board = this.cards.get(run.projectId)
      if (run.sentBack && !run.blocked && this.settingsFor(run.projectId).autoStart &&
          [...board?.open ?? [], ...board?.progress ?? []].some(c => c.id === run.cardId && this.canResume(c, this.connection.login))) {
        if (run.batchId) seen.add(run.batchId)
        const result = await this.resumeBatch(run.projectId, run.cardId, run.startedAt, 'returned')
        const key = 'returned:' + runKey(run.projectId, run.cardId)
        if (result.ok) this.warned.delete(key)
        else if (result.message && !this.warned.has(key)) {
          this.warned.add(key)
          void this.notify('Fixly：退回的卡片無法自動續辦，請確認原工作區', cardName(run))
        }
        continue
      }
      if (!run.batchId || seen.has(run.batchId) || run.submittedAt || run.resolved || run.blocked ||
          !this.continues(run) ||
          ![...board?.open ?? [], ...board?.progress ?? []].some(c => c.id === run.cardId && this.canResume(c, this.connection.login))) continue
      seen.add(run.batchId)
      await this.resumeBatch(run.projectId, run.cardId, run.startedAt, 'stopped')
    }
  }

  private async resumeBatch(projectId: number, cardId: number, startedAt: number, automatic?: 'stopped' | 'returned'): Promise<Outcome> {
    await this.settle()
    const source = this.findRun(projectId, cardId)
    const returned = automatic === 'returned'
    // A card started on its own continues like a batch of one.
    const id = source?.batchId ?? (returned ? runKey(projectId, cardId) : undefined)
    const target = this.mapping[String(projectId)]
    const settings = this.settingsFor(projectId)
    const connection = this.connectionInfo()
    const cli = orcaCli()
    const fail = () => this.outcome(false, '請先核對原批次工作區與執行狀態。')
    if (!id || !source || (source.batchId && !source.anchor) || !target || !connection || !cli || this.resuming.size ||
        source.startedAt !== startedAt || (source.batchId && !settings.batch) || settings.bot ||
        settings.agent !== source.agent) return fail()
    this.resuming.add(id)
    let sent = false
    try {
      const destination = await this.batchDestination(source, target, cli, true)
      // A terminal that merely cannot be found may still have a writer: only a person may decide that.
      // Returned work was finished, so as with an approval it is enough that no agent runs in the workspace.
      // An open one gets time first: an agent may end its turn to wait for a build or a helper.
      const idle = source.state === 'done' && Date.now() - (source.finishedAt ?? 0) >= IDLE_MS
      if (!destination || (automatic === 'stopped' && !destination.closed && !(destination.live && idle)) || (returned && !source.terminalId)) return fail()
      const all = Object.values(this.runs)
      const batchOf = (r: Run) => r.batchId ?? runKey(r.projectId, r.cardId)
      if (all.some(r => batchOf(r) !== id && r.state !== 'done' && r.workspaceId === source.workspaceId &&
        r.remote?.environmentId === source.remote?.environmentId)) return fail()
      const group = all.filter(r => batchOf(r) === id && r.projectId === projectId && r.workspaceId === source.workspaceId)
      const available = this.config.maxAgents - this.activeCount() +
        (group.some(r => r.state !== 'done' && !r.parked) ? source.capacity ?? 1 : 0)
      // A full house is no problem to report: the card waits for the next check.
      if (available < 1) return returned ? this.outcome(false, null) : fail()
      const latest = await listProjects(connection)
      const project = latest.projects.find(p => p.id === projectId)
      if (!project || !latest.login || latest.login !== this.connection.login) return fail()
      const board = await this.readBoard(connection, project)
      if (!board || this.mapping[String(projectId)] !== target || JSON.stringify(this.settingsFor(projectId)) !== JSON.stringify(settings) ||
        this.runs[runKey(projectId, cardId)] !== source) return fail()
      const safe = [...board.open, ...board.progress].filter(c => this.canResume(c, latest.login ?? null))
      // A running agent hears only about the returned cards; a new one takes all that is unfinished.
      const rows = group.filter(r => safe.some(c => c.id === r.cardId) && (!returned || !destination.live || r.sentBack))
      if (!rows.includes(source)) return this.outcome(false, '原批次目前沒有可續辦的卡片。')
      const capacity = Math.min(available, source.capacity ?? 1)
      const prompt = (project.globalPilot ? pilot : legacy).batchPrompt(connection.origin, projectId, rows.map(r => r.cardId),
        capacity, settings.finish, source.isolation, project.aiPrompt ?? '', returned ? 'returned' : 'resume', this.mergesFor(projectId), this.mergeBranch(projectId))
      if (automatic === 'stopped' && destination.live) {
        // As often as it takes, but only while fewer cards are left each time.
        const stuck = rows.every(row => row.nudged !== undefined && rows.length >= row.nudged)
        for (const row of stuck ? group : rows) {
          if (stuck) row.autoResumed = 2
          else row.nudged = rows.length
        }
        await this.saveRuns()
        void this.notify(stuck ? 'Fixly：主 Agent 接續後沒有進展，請開啟工作區確認' : 'Fixly：主 Agent 停下了，已請它接續其餘卡片', project.name + ' · ' + rows.length)
        if (stuck) return fail()
      } else if (automatic === 'stopped') {
        const again = Boolean(source.autoResumed)
        for (const row of group) row.autoResumed = again ? 2 : 1
        await this.saveRuns()
        void this.notify(again ? 'Fixly：整批作業再次中斷，請開啟工作區確認' : 'Fixly：整批作業已關閉，正在自動續辦', rows.map(cardName).join('、'))
        if (again) return fail()
      } else for (const row of group) {
        delete row.autoResumed
        delete row.nudged
      }
      // Saved before sending: an uncertain send is never repeated.
      for (const row of rows) delete row.sentBack
      await this.saveRuns()
      sent = true
      let terminal = source.terminalId
      if (destination.live) await this.sendBatch(cli, source, destination.environment, prompt)
      else terminal = await this.reopen(source, rows[0].cardId, destination, cli, prompt)
      // Also the cards still in review, or their return would start a second agent beside this one.
      for (const row of group) row.terminalId = terminal
      for (const row of rows) {
        if (!destination.live) row.startedAt = Date.now()
        row.capacity = capacity
        row.state = 'working'
        row.batchState = 'working'
        delete row.finishedAt
        delete row.parked
      }
      await this.saveRuns()
      if (returned) void this.notify('Fixly：退回的卡片已交回原 agent 續辦', rows.map(cardName).join('、'))
      return this.outcome(true, '已送出原批次續辦指令。')
    } catch {
      return sent ? this.outcome(false, '續辦結果未確認，請先核對原工作區。') : fail()
    } finally {
      this.resuming.delete(id)
    }
  }

  // ---- Pull requests of submitted or done cards ----------------------------

  private async saveMerges(): Promise<void> {
    if (!this.config.origin) return
    await this.orca.storage.set(mergesKey(this.config.origin), this.merges.map(job => ({ ...job })))
    await this.orca.storage.set(submissionsKey(this.config.origin), { ...this.submissions })
  }

  /** Cards whose work is not ready to merge. Before acceptance only a merge branch may take it. */
  private unfinished(projectId: number): CardSummary[] {
    const board = this.cards.get(projectId)
    return board ? [...board.open, ...board.progress, ...(this.mergeBranch(projectId) ? [] : board.review)] : []
  }

  /** What a pull request still waits for. Cards of one batch share a branch, so none may be unfinished. */
  private mergeHold(job: MergeJob): string | null {
    const batch = this.runs[runKey(job.projectId, job.cardId)]?.batchId
    const open = this.unfinished(job.projectId).filter(card =>
      batch && this.runs[runKey(job.projectId, card.id)]?.batchId === batch)
    if (open.length) return `等同一批的 ${open.slice(0, 5).map(card => card.key ?? `#${card.id}`).join('、')} 完成。`
    return this.merging(job.projectId) ? '等這個專案的上一個 PR 處理完。' : null
  }

  /** One at a time, so each review sees the base it merges into. A release takes its turn too. */
  private merging(projectId: number): boolean {
    return Object.values(this.runs).some(run => run.merge && run.projectId === projectId && run.state !== 'done')
  }

  /**
   * One fresh agent for each release somebody asked for. Fixly lets only the first agent begin,
   * and a release that failed or whose result is unknown never comes back here.
   */
  private async startReleases(): Promise<void> {
    if (this.connection.state !== 'ok' || this.needsRefresh) return
    const before = JSON.stringify(this.releases)
    this.releases = Object.fromEntries(Object.entries(this.releases).filter(([id]) => this.wanted.some(release => release.id === id)))
    for (const { id, projectId, cards } of this.wanted) {
      const connection = this.connectionInfo()
      if (this.stopped || this.authFailed || !connection) break
      const tried = this.releases[id] ?? 0
      if (tried >= MAX_ATTEMPTS || !this.mergesFor(projectId) || this.merging(projectId) || this.activeCount() >= this.config.maxAgents) continue
      const run = { projectId, cardId: cards[0], title: '發布正式版', merge: cards, release: id }
      try {
        const project = (await listProjects(connection)).projects.find(item => item.id === projectId)
        if (!project || this.stopped || this.token !== connection.token || !this.mergesFor(projectId)) continue
        await this.launchBeside(connection, project, run, releasePrompt(connection.origin, projectId, id, project.aiPrompt ?? ''),
          releaseMarker(projectId, id), releaseName(projectId, id) + (tried ? '-' + randomUUID().slice(0, 8) : ''))
        this.releases[id] = MAX_ATTEMPTS
        void this.notify('Fixly：已交給 agent 發布正式版', project.name)
      } catch (error) {
        if (error instanceof FixlyError && error.kind === 'auth') this.failed(error)
        this.releases[id] = tried + 1
        this.orca.log(`release ${id} of ${projectId} not started: ${error instanceof Error ? error.message : 'unknown'}`)
        if (tried + 1 >= MAX_ATTEMPTS) void this.notify('Fixly：無法啟動發布，請到發布紀錄取消後再試', this.projects.find(item => item.id === projectId)?.name ?? '')
      }
    }
    if (JSON.stringify(this.releases) !== before && this.config.origin) await this.orca.storage.set(releasesKey(this.config.origin), { ...this.releases })
  }

  private async startMerges(): Promise<void> {
    if (this.connection.state !== 'ok' || this.needsRefresh) return
    const before = JSON.stringify(this.merges)
    // Reopened, sent back or switched off. A card comes back once it is submitted or done again.
    this.merges = this.merges.filter(job => {
      const keep = this.mergesFor(job.projectId) && !this.unfinished(job.projectId).some(card => card.id === job.cardId)
      if (!keep) delete this.submissions[runKey(job.projectId, job.cardId)]
      return keep
    })
    const unpushed: MergeJob[] = []
    for (const job of [...this.merges]) {
      const connection = this.connectionInfo()
      if (this.stopped || this.authFailed || !connection) break
      if (!this.merges.includes(job) || job.attempts >= MAX_ATTEMPTS || !this.cards.has(job.projectId)) continue
      const hold = this.mergeHold(job)
      if (hold) { job.reason = hold; continue }
      if (this.activeCount() >= this.config.maxAgents) { job.reason = '等待可用的 agent 名額。'; continue }
      try {
        await this.startMerge(connection, job, unpushed)
      } catch (error) {
        if (error instanceof FixlyError && error.kind === 'auth') this.failed(error)
        job.attempts += 1
        job.reason = error instanceof FixlyError || error instanceof RemoteError ? error.message : 'Orca 無法建立工作區或啟動 agent。'
        this.orca.log(`pull request for ${job.projectId}:${job.cardId} not started: ${error instanceof Error ? error.message : 'unknown'}`)
        if (job.attempts >= MAX_ATTEMPTS) void this.notify('Fixly：PR 沒有開始，請到外掛重試', cardName(job))
      }
    }
    if (unpushed.length) void this.notify('Fixly：找不到可合併的分支', unpushed.map(cardName).join('、'))
    if (JSON.stringify(this.merges) !== before) await this.saveMerges()
  }

  private async startMerge(connection: Connection, job: MergeJob, unpushed: MergeJob[]): Promise<void> {
    const { projectId, cardId } = job
    const target = this.mapping[String(projectId)]
    const project = (await listProjects(connection)).projects.find(item => item.id === projectId)
    const source = await cardBranch(connection, projectId, cardId)
    if (!project || !source) {
      // Most cards closed without a branch never had code to merge. Ask only about work started here.
      if (project && !this.runs[runKey(projectId, cardId)]) this.merges = this.merges.filter(item => item !== job)
      else {
        job.attempts = MAX_ATTEMPTS
        job.reason = '卡片沒有回報已推送的 GitHub 分支，無法建立 PR。'
        unpushed.push(job)
      }
      return
    }
    const group = [job]
    for (const other of this.merges) {
      if (other === job || other.projectId !== projectId || this.mergeHold(other)) continue
      const same = await cardBranch(connection, projectId, other.cardId)
      if (same?.repository === source.repository && same.branch === source.branch) group.push(other)
    }
    if (this.stopped || this.token !== connection.token || this.mapping[String(projectId)] !== target || !this.mergesFor(projectId)) return
    const ids = group.map(item => item.cardId)
    const prompt = mergePrompt(connection.origin, projectId, ids, source, project.aiPrompt ?? '', project.mergeBranch)
    const name = mergeName(projectId, cardId) + (this.runs[mergeKey(projectId, cardId)] || job.attempts ? '-' + randomUUID().slice(0, 8) : '')
    await this.launchBeside(connection, project, { projectId, cardId, ...(job.key ? { key: job.key } : {}), title: job.title, merge: ids },
      prompt, mergeMarker(projectId, cardId), name)
    // A crash before this repeats the job, which then finds its pull request.
    this.merges = this.merges.filter(item => !group.includes(item))
    void this.notify('Fixly：已交給 agent 建立並審閱 PR', group.map(cardName).join('、'))
  }

  /** Starts a fresh agent in its own worktree, beside the runs that wrote the code. */
  private async launchBeside(connection: Connection, project: FixlyProject, job: Pick<Run, 'projectId' | 'cardId' | 'key' | 'title' | 'merge' | 'release'>,
    prompt: string, marker: string, name: string): Promise<void> {
    const { projectId, cardId } = job
    const target = this.mapping[String(projectId)]
    const settings = copySettings(this.settingsFor(projectId))
    const key = mergeKey(projectId, cardId)
    const launch: Launch = {
      settings, batchKey: key, marker,
      branch: new RegExp(`(^|/)${name}$`), workspaceIds: new Set(), until: Date.now() + LAUNCH_WINDOW_MS
    }
    this.launches.set(key, launch)
    this.starting.add(key)
    try {
      const started = hostOf(target.hostId).startsWith(RUNTIME)
        ? await this.launchRemote(target, projectId, cardId, connection.origin, settings, '', !!project.globalPilot, prompt, name)
        : await this.orca.host.call('workspace.create', {
            projectId: target.orcaProjectId, ...(target.hostId ? { hostId: target.hostId } : {}), name, agent: settings.agent, prompt
          })
      if ('refused' in started) throw new RemoteError(started.refused)
      launch.workspaceIds.add(started.workspaceId)
      this.runs[key] = {
        ...job, workspaceId: started.workspaceId, terminalId: started.terminalId ?? null, agent: settings.agent,
        ...(choiceLabel(choiceOf(settings)) ? { choice: choiceLabel(choiceOf(settings)) } : {}),
        ...('environmentId' in started && typeof started.environmentId === 'string' ? { remote: { environmentId: started.environmentId } } : {}),
        state: 'starting', isolation: 'worktree', startedAt: Date.now()
      }
      await this.saveRuns()
    } catch (error) {
      this.launches.delete(key)
      throw error
    } finally {
      this.starting.delete(key)
    }
  }

  private async changeMerge(projectId: unknown, cardId: unknown, action: unknown): Promise<Outcome> {
    await this.settle()
    const project = positiveId(projectId), card = positiveId(cardId)
    const job = this.merges.find(item => item.projectId === project && item.cardId === card)
    const run = this.findRun(project, card, true)
    if (!project || !card || (action !== 'retry' && action !== 'dismiss') || (!job && (action === 'dismiss' || run?.state !== 'done' || run.release)))
      return this.outcome(false, '卡片狀態已變更，請重新整理。')
    if (action === 'dismiss') this.merges = this.merges.filter(item => item !== job)
    else {
      if (!this.mergesFor(project)) return this.outcome(false, '請先在專案設定開啟自動合併。')
      if (job) { job.attempts = 0; delete job.reason }
      else for (const id of run!.merge!) {
        const own = this.runs[runKey(project, id)] ?? (id === card ? run! : undefined)
        if (!this.merges.some(item => item.projectId === project && item.cardId === id))
          this.merges.push({ projectId: project, cardId: id, ...(own?.key ? { key: own.key } : {}), title: own?.title ?? '', attempts: 0 })
      }
    }
    await this.saveMerges()
    await this.drainQueue()
    this.publish()
    return this.outcome(true, null)
  }

  private async drainNow(): Promise<void> {
    await this.startReleases()
    await this.startMerges()
    const deferred = new Set<Queued>()
    const notified = new Set<string>()
    while (!this.stopped && !this.authFailed) {
      const slots = this.config.maxAgents - this.activeCount()
      const ready = this.queue.filter(q => !deferred.has(q) && !q.failure && !q.held && !q.arrivedAt &&
        ((q.collectUntil ?? 0) <= Date.now() || !!this.planner(q.projectId)) &&
        !this.resuming.size && this.settingsFor(q.projectId).batch && !this.settingsFor(q.projectId).bot)
      const first = ready.find(q => q.urgent && (slots > 0 || this.planner(q.projectId))) ??
        ready.find(q => slots > 0 || this.planner(q.projectId))
      if (first) {
        const group = ready.filter(q => q.projectId === first.projectId && q.collectionId === first.collectionId)
          .sort((a,b) => Number(!!b.urgent) - Number(!!a.urgent))
        for (const q of group) deferred.add(q)
        await this.dispatchBatch(group, slots, this.planner(first.projectId))
        continue
      }
      if (slots <= 0) break
      // Only independent Git bot handoffs can overlap. Keep a folder's single
      // writer and the launch hooks for ordinary agents serialized.
      const batch: Queued[] = []
      for (const item of this.queue) {
        if (item.held || item.arrivedAt || this.collecting(item)) continue
        if (this.settingsFor(item.projectId).batch && !this.settingsFor(item.projectId).bot) continue
        if (deferred.has(item) || this.attempted.has(item) || item.failure?.automatic === false) continue
        const parallel = this.mapping[String(item.projectId)]?.kind === 'git' && this.settingsFor(item.projectId).bot
        if (!parallel && batch.length) break
        batch.push(item)
        if (!parallel || batch.length >= slots) break
      }
      if (!batch.length) break
      // Keep each card in the persisted queue until its own outcome is known.
      // A persisted pending handoff prevents a second send after a restart.
      await Promise.all(batch.map(async next => {
        const result = await this.startCardNow(next.projectId, next.cardId)
        if (!this.queue.includes(next)) return
        if (result.retry) {
          deferred.add(next)
          return
        }
        const bot = this.settingsFor(next.projectId).bot
        if (!result.ok && bot && !result.obsolete && !this.activeRun(next.projectId, next.cardId)) {
          const attempts = (next.failure?.attempts ?? 0) + 1
          next.failure = { reason: result.message ?? '未知的錯誤', attempts, automatic: !result.hold && attempts < MAX_ATTEMPTS }
          this.attempted.add(next)
          deferred.add(next)
        } else {
          this.queue = this.queue.filter(item => item !== next)
        }
        await this.saveQueue()
        this.publish()
        if (result.ok) {
          const run = this.runs[runKey(next.projectId, next.cardId)]
          void this.notify(run?.botStatus ? 'Fixly：已自動交給 Bot' : 'Fixly：已自動交給 agent', cardName(run ?? next))
        } else {
          const notice = next.projectId + ':' + result.message
          if (bot && !result.obsolete && (!next.failure || (!notified.has(notice) && (next.failure.attempts === 1 || !next.failure.automatic)))) {
            notified.add(notice)
            void this.notify('Fixly：未確認 Bot 派送', cardName(next) + ' · ' + result.message)
          }
          this.orca.log(`queued card ${next.projectId}:${next.cardId} not started: ${result.message ?? 'unknown'}`)
        }
      }))
    }
  }

  private async retryFailed(projectId: unknown): Promise<Outcome> {
    await this.settle()
    const project = positiveId(projectId)
    if (!project || !this.mapping[String(project)] || !this.settingsFor(project).bot)
      return this.outcome(false, '專案設定已變更，請重新整理。')
    for (const item of this.queue) {
      if (item.projectId !== project || !item.failure) continue
      delete item.failure
      this.attempted.delete(item)
    }
    await this.saveQueue()
    this.publish()
    await this.drainQueue()
    return this.queueOutcome(project, null)
  }

  private queueOutcome(project: number, message: string | null): Outcome {
    const failed = this.queue.filter(item => item.projectId === project && item.failure).length
    if (failed) return this.outcome(false, `有 ${failed} 張派送失敗，已保留在佇列。`)
    if (Object.values(this.runs).some(run => run.projectId === project && run.botStatus === 'unknown' && run.state !== 'done'))
      return this.outcome(false, '無法確認 Bot 派送結果。請檢查 Bot 對話與工作區，確認已停止後再標記中斷並重試。')
    return this.outcome(true, message)
  }

  private async startAll(projectId: unknown): Promise<Outcome> {
    await this.settle()
    const project = positiveId(projectId)
    if (project === null || !this.mapping[String(project)]) return this.outcome(false, '請先在「專案」分頁為這個 Fixly 專案選擇 Orca 專案。')
    const cards = (this.cards.get(project)?.open ?? []).filter(card => canAssign(card) && !this.activeRun(project, card.id))
    const added = this.enqueue(cards.map((card) => ({ projectId: project, cardId: card.id,
      ...(card.collection ? { collectionId: card.collection.id } : {}) })))
    const waiting = this.queue.filter(item => item.projectId === project && this.collecting(item))
    for (const item of this.queue) if (item.projectId === project) delete item.collectUntil
    await this.saveQueue()
    await this.drainQueue()
    const settings = this.settingsFor(project)
    if (!added && waiting.length && settings.batch && !settings.bot) return waiting.some(item => this.queue.includes(item))
      ? this.outcome(false, '尚未派送，卡片仍在排隊。請核對名額與原批次工作區。')
      : this.outcome(true, '已停止等候新卡片並開始派工。')
    return this.queueOutcome(project, added + waiting.length > 0 ? `已排入 ${added + waiting.length} 張卡片，最多同時 ${this.config.maxAgents} 個 agent 處理。` : '沒有可排入的卡片。')
  }

  // ---- Fixly MCP on agent hosts ----------------------------------------------

  private hostsView(): HostView[] {
    const keys = ['local', ...[...this.environments.keys()].map((id) => `${RUNTIME}${id}`)]
    return keys.map((key) => {
      const check = this.hostChecks.get(key)
      const label = key === 'local' ? '本機' : `遠端 Orca ${this.environments.get(key.slice(RUNTIME.length)) ?? ''}`.trim()
      const checking = this.checkingHosts.has(key)
      return { key, label, status: checking ? 'checking' : check?.status ?? 'unknown', detail: checking ? null : check?.detail ?? null,
        checkedAt: check?.checkedAt ?? null }
    })
  }

  private async saveHostCheck(origin: string | null, host: string, status: HostCheck['status'], detail: string | null = null): Promise<void> {
    // A result for the previous server says nothing about this one.
    if (origin !== this.config.origin) return
    this.hostChecks.set(host, { status, detail, checkedAt: Date.now() })
    if (origin) await this.orca.storage.set(hostChecksKey(origin), Object.fromEntries(this.hostChecks))
      .catch(() => this.orca.log('Unable to store the MCP status of a host'))
  }

  /** The open Settings view asks for this every minute, so nothing runs on a host while nobody looks. */
  private refreshHosts(): void {
    if (!this.config.origin || !this.token) return
    for (const { key } of this.hostsView()) {
      const age = Date.now() - (this.hostTriedAt.get(key) ?? 0)
      if (!this.checkingHosts.has(key) && age >= (key === 'local' ? LOCAL_CHECK_MS : REMOTE_CHECK_MS)) void this.mcp(key, 'check')
    }
  }

  /**
   * Turning the plugin off removes the Fixly MCP server it adds to Orca, and turning it on adds a new
   * one at another address. A chat open in a terminal keeps the old address and cannot be moved, so
   * the person is told which ones. An update keeps the server. Orca starts this worker again after
   * each of these, so comparing once per start is enough.
   */
  private async findStaleChats(): Promise<void> {
    const stored = await this.orca.storage.get(MCP_SERVER_KEY)
    const last = isRecord(stored) ? stored : {}
    const stale = isRecord(last.stale) ? last.stale : null
    if (stale && typeof stale.at === 'number' && Array.isArray(stale.titles))
      this.staleChats = { at: stale.at, titles: stale.titles.filter((title): title is string => typeof title === 'string') }
    await this.loading?.catch(() => undefined)
    const cli = orcaCli()
    if (!cli || this.config.origin !== DEFAULT_SERVER) return
    // Orca may add the server a moment after it starts this worker.
    for (let attempt = 0; attempt < 6 && !this.stopped; attempt++) {
      const id = await pluginMcpServer(cli).catch(() => null)
      if (id === last.id) return
      const titles = id && (last.id ? await openAgentChats(cli).catch(() => null) : [])
      if (id && titles && !this.stopped) {
        this.staleChats = titles.length ? { at: Date.now(), titles: titles.slice(0, 20).map(title => plainText(title, 80)) } : null
        if (this.staleChats) void this.notify('Fixly：已開啟的 AI 對話需要重新開啟', this.staleChats.titles.join('、'))
        await this.orca.storage.set(MCP_SERVER_KEY, { id, ...(this.staleChats ? { stale: this.staleChats } : {}) })
        this.publish()
        return
      }
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 10_000)
        this.abort.signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
    }
  }

  private async hostMcp(host: string): Promise<LocalMcp> {
    if (host === 'local') return localClient
    const cli = orcaCli()
    if (!cli) throw new RemoteError('找不到 Orca CLI。')
    const env = host.slice(RUNTIME.length)
    const project = this.remoteList.find((item) => hostOf(item.hostId) === host)
    const workspace = project && await projectWorkspace(cli, env, project.id, project.path)
    if (!workspace) throw new RemoteError('這台主機上沒有可以執行設定的工作區。')
    return everyAgent(await remoteAgents(cli, env, workspace))
  }

  private async mcp(host: unknown, action: 'check' | 'setup' | 'remove', targetOrigin?: unknown): Promise<Outcome> {
    await this.settle()
    if (this.clearingCredentials) return this.outcome(false, '正在清理 Fixly MCP。')
    const origin = this.config.origin
    if (typeof host !== 'string' || !this.hostsView().some((item) => item.key === host)) return this.outcome(false, '找不到這台主機。')
    if (this.checkingHosts.has(host)) return this.outcome(false, '這台主機正在處理其他要求。')
    const setup = action === 'setup'
    const credential = this.token
    if ((action !== 'remove' && (!origin || !credential)) || (setup && targetOrigin !== origin)) {
      return this.outcome(false, '請先完成 Fixly 連線設定。')
    }
    this.checkingHosts.add(host)
    this.hostTriedAt.set(host, Date.now())
    this.publish()
    let result: McpCheck
    try {
      if (setup && origin && credential) {
        try {
          await listProjects({ origin, token: credential, purpose: 'agent', signal: this.abort.signal })
        } catch (error) {
          if (error instanceof FixlyError && error.kind === 'auth') {
            throw new RemoteError('請在 Fixly「我的 API Key」確認金鑰有效並啟用 MCP 共用。')
          }
          throw error
        }
      }
      const client = await this.hostMcp(host)
      if (action === 'remove') {
        const removed = await client.remove(origin ? `${origin}/mcp` : null)
        if (removed === 'other') throw new RemoteError('Fixly MCP 指向其他站台，已保留原設定。')
        if (origin) await this.saveMcpHosts(origin, (await this.knownMcpHosts(origin)).filter(id => id !== host))
        this.checkingHosts.delete(host)
        await this.saveHostCheck(origin, host, 'missing')
        this.publish()
        return this.outcome(true, removed === 'absent' ? '這台主機沒有使用者層級的 Fixly MCP，無須移除。' : '已移除這台主機的使用者層級 Fixly MCP 與該處的權杖。')
      }
      if (!origin || !credential || credential !== this.token || origin !== this.config.origin || this.clearingCredentials) throw new RemoteError('請先完成 Fixly 連線設定。')
      const url = `${origin}/mcp`
      // Track only IDs, including setups whose terminal times out after writing the entry.
      if (setup) await this.saveMcpHosts(origin, [...await this.knownMcpHosts(origin), host])
      result = setup
        ? await client.setup(url, credential)
        : await client.check(url)
    } catch (error) {
      const message = error instanceof Error ? error.message : '未知的錯誤'
      this.checkingHosts.delete(host)
      await this.saveHostCheck(origin, host, 'error', message)
      this.publish()
      return this.outcome(false, `無法${action === 'remove' ? '移除' : setup ? '設定' : '檢查'} Fixly MCP：${message}`)
    }
    this.checkingHosts.delete(host)
    await this.saveHostCheck(origin, host, result.status, result.detail)
    this.publish()
    const messages: Record<McpCheck['status'], string> = {
      ok: setup ? '已設定 Fixly MCP，連線正常。' : 'Fixly MCP 連線正常。',
      failed: `Fixly MCP 已設定，但連不上 Fixly（${result.detail ?? '未知原因'}）。請確認這台主機能連到 ${origin}。`,
      missing: '這台主機還有 agent 沒有設定 Fixly MCP。',
      other: 'Fixly MCP 指向其他站台，已保留原設定。'
    }
    return this.outcome(result.status === 'ok', messages[result.status])
  }

  private async openWorkspace(projectId: unknown, cardId: unknown, merge?: boolean): Promise<Outcome> {
    const run = this.findRun(projectId, cardId, merge)
    if (!run) return this.outcome(false, '找不到這張卡片的工作區紀錄。')
    if (run.remote) {
      const cli = orcaCli()
      if (!cli) return this.outcome(false, '找不到 Orca CLI，無法開啟遠端工作區。')
      try {
        await activateRemoteWorkspace(cli, run.remote.environmentId, run.workspaceId)
        return this.outcome(true, '已請遠端 Orca 開啟這個工作區。')
      } catch {
        return this.outcome(false, '無法開啟遠端工作區，它可能已被移除或主機未連線。')
      }
    }
    try {
      await this.orca.host.call('workspace.open', { workspaceId: run.workspaceId })
      return this.outcome(true, null)
    } catch {
      return this.outcome(false, '無法開啟工作區，它可能已被移除。')
    }
  }

  private async openChat(projectId: number, cardId: number): Promise<Outcome> {
    const run = this.findRun(projectId, cardId)
    const cli = orcaCli()
    try {
      if (!run?.chat || !cli) throw new Error('No stored chat')
      await openBotChat(cli, run.chat.lead, run.chat.subject)
      return this.outcome(true, null)
    } catch {
      return this.outcome(false, '找不到唯一對應的 Bot 對話，請到 Orca 的 Bot 分頁查看。')
    }
  }

  private async interrupt(projectId: number, cardId: number, startedAt: number): Promise<Outcome> {
    await this.settle()
    const run = this.findRun(projectId, cardId)
    if (!run?.botStatus || run.startedAt !== startedAt || run.state === 'done' ||
        run.botStatus === 'pending' || this.starting.has(runKey(projectId, cardId))) {
      return this.outcome(false, '卡片狀態已變更，請重新整理。')
    }
    run.state = 'done'
    run.botStatus = 'stopped'
    await this.saveRuns()
    this.publish()
    return this.outcome(true, '已標記中斷，可回到卡片重新派送。')
  }

  private async forgetRun(projectId: unknown, cardId: unknown, merge?: boolean): Promise<Outcome> {
    const run = this.findRun(projectId, cardId, merge)
    if (run?.batchId && run.batchState !== 'resolved') return this.outcome(false, '請先核對原批次工作區與執行狀態。')
    if (run?.botStatus && run.state !== 'done') return this.outcome(false, '請先確認 Bot 已停止並標記中斷。')
    if (run) {
      delete this.runs[(run.merge ? mergeKey : runKey)(run.projectId, run.cardId)]
      await this.saveRuns()
      this.publish()
    }
    return this.outcome(true, null)
  }

  private findRun(projectId: unknown, cardId: unknown, merge?: boolean): Run | null {
    const project = positiveId(projectId)
    const card = positiveId(cardId)
    return project === null || card === null ? null : (this.runs[(merge ? mergeKey : runKey)(project, card)] ?? null)
  }

  private async saveRuns(): Promise<void> {
    const origin = this.config.origin
    if (!origin) return
    // Commit pending and final receipts in order even when several bots start at once.
    const runs = this.runs
    const write = this.runWrites.then(() => this.orca.storage.set(runsKey(origin), runs))
    this.runWrites = write.catch(() => undefined)
    await write
    if (this.timer && this.pollDue - Date.now() > this.pollDelay()) this.schedule()
  }

  // ---- Agent launches ------------------------------------------------------

  /** Orca does not wait for this hook: it only notes the workspace a card's branch got. */
  private workspaceCreated(event: PluginHooks['workspace.create.after']['event']): void {
    for (const launch of this.liveLaunches()) {
      if (launch.branch.test(event.branch)) launch.workspaceIds.add(event.workspaceId)
    }
  }

  /**
   * Runs before Orca starts any agent, so it must decide quickly and leave
   * every launch this plugin did not start untouched.
   */
  private async guardLaunch(
    event: PluginHooks['agent.launch.before']['event'],
    next: (event?: PluginHooks['agent.launch.before']['event']) => HookContinue
  ): Promise<HookContinue | void> {
    const ours =
      this.liveLaunches().find(
        (launch) =>
          event.workspaceId !== null && launch.workspaceIds.size > 0
            ? launch.workspaceIds.has(event.workspaceId)
            : matchesMarker(event.command, launch.marker)
      ) ??
      // A folder launch sends its prompt after the agent starts; while one is in flight, a folder launch of the same agent is it.
      (event.workspaceKind === 'folder' ? this.folderLaunches.find((launch) => launch.settings.agent === event.agent) : undefined)
    if (!ours) return
    // The launch hook can arrive after agent.launch returns. Consume it only once.
    if (ours.batchKey) {
      if (event.agent !== ours.settings.agent) return
      this.launches.delete(ours.batchKey)
    }
    // The card's own project decides the permissions and the model.
    const mode = ours.settings.permissions
    const choice = choiceOf(ours.settings)
    const orcaMcpOnly = !!ours.batchKey && this.config.origin === DEFAULT_SERVER
    const permitted = mode === 'inherit' ? event.command : withPermissionMode(event.command, event.agent, mode, orcaMcpOnly)
    const command = await this.withoutMcpQuestion(withAgentChoice(permitted, event.agent, choice), ours)
    if (command === event.command) return
    const label = choiceLabel(choice)
    this.orca.log(`set ${mode} permission mode${label ? ` and ${label}` : ''} for an agent started for a Fixly card`)
    return next({ ...event, command })
  }

  /** The launch without the question about project MCP servers, which would stop it before it reads its card. */
  private async withoutMcpQuestion(command: string, launch: Launch): Promise<string> {
    if (!mayAskAboutMcp(command)) return command
    try {
      const folder = (await this.workspaceRows(true)).find(row => hostOf(row.hostId) === 'local' &&
        (launch.workspaceIds.has(row.id) || launch.branch.test(row.path.replace(/\\/g, '/'))))?.path
      const servers = folder ? undecidedServers(folder, withoutPermissionBypass(command) !== command) : []
      if (!servers.length) return command
      this.orca.log(`left ${servers.length} undecided project MCP servers out of a launch`)
      return withSettingsFile(command, leaveOutFile(servers))
    } catch {
      return command // The agent may stop at the question; its status then notifies the person.
    }
  }

  private codexModelList: { at: number; options: ModelOption[] } | null = null

  /** Codex's model list on this computer, read again every few minutes. */
  private codexModels(): ModelOption[] {
    if (!this.codexModelList || Date.now() - this.codexModelList.at > FULL_REFRESH_MS) {
      this.codexModelList = { at: Date.now(), options: codexModels() }
    }
    return this.codexModelList.options
  }

  private liveLaunches(): Launch[] {
    const now = Date.now()
    for (const [key, launch] of this.launches) {
      if (launch.until < now) this.launches.delete(key)
    }
    return [...this.launches.values()]
  }

  // ---- Agent status --------------------------------------------------------

  private async agentChanged(payload: PluginEvents['agent.status.changed']): Promise<void> {
    if (!payload.terminalId) return
    const linked = Object.values(this.runs).filter(item => item.batchId && item.terminalId === payload.terminalId &&
      !item.remote && !['review','resolved'].includes(item.batchState ?? ''))
    if (linked.length) {
      const asks = (payload.state === 'blocked' || payload.state === 'waiting') && linked.some(row => row.state !== payload.state)
      for (const row of linked) {
        // The time of the last stop: an agent may end many turns.
        if (payload.state !== 'done') delete row.finishedAt
        else if (row.state !== 'done') row.finishedAt = Date.now()
        row.state = payload.state
        if (payload.state === 'done') {
          row.batchState = 'interrupted'
          row.finishedAt ??= Date.now()
        }
      }
      await this.saveRuns()
      this.publish()
      if (asks) void this.notify('Fixly：agent 需要你回應', linked.map(cardName).join('、'))
      if (payload.state === 'done') {
        this.needsRefresh = true
        await this.cycle()
      }
      return
    }
    const run = Object.values(this.runs).find((item) => item.terminalId === payload.terminalId)
    if (!run || run.batchId || run.state === payload.state || this.cards.get(run.projectId)?.review.some(card => card.id === run.cardId)) return
    run.state = payload.state
    if (run.state === 'done') run.finishedAt ??= Date.now()
    await this.saveRuns()
    this.publish()
    const label = `${cardName(run)}${run.title ? `「${run.title}」` : ''}`
    if (payload.state === 'done') void this.notify(stopped(run), label)
    if (payload.state === 'blocked' || payload.state === 'waiting') void this.notify('Fixly：agent 需要你回應', label)
    if (payload.state === 'done') {
      this.needsRefresh = true
      await this.cycle()
    }
  }

  // ---- Output --------------------------------------------------------------

  private openCount(): number {
    let total = 0
    for (const [projectId, cards] of this.cards) {
      if (this.mapping[String(projectId)]) total += cards.open.length
    }
    return total
  }

  /** An agent may still be writing for this card. */
  private running(projectId: number, cardId: number): boolean {
    const run = this.runs[runKey(projectId, cardId)]
    return Boolean(run && run.state !== 'done')
  }

  private activeRun(projectId: number, cardId: number): boolean {
    const run = this.runs[runKey(projectId, cardId)]
    return Boolean(run && (run.state !== 'done' || (run.batchId && run.batchState !== 'resolved' && run.batchState !== 'review')))
  }

  /** A batch card left over when its agent stopped, and whether the plugin goes on by itself. */
  private interruption(projectId: number, card: CardSummary): Pick<QueueCard, 'interrupted'> {
    const run = this.runs[runKey(projectId, card.id)]
    if (!run?.batchId || run.state !== 'done' || run.resolved || !this.canResume(card, this.connection.login)) return {}
    return { interrupted: this.continues(run) ? 'continues' : run.autoResumed === 2 ? 'stuck' : 'person' }
  }

  private summary(): string {
    if (this.connection.state === 'error') return `Fixly：${this.connection.message ?? '連線失敗'}`
    if (this.connection.state === 'unconfigured') return `Fixly：${this.connection.message ?? '尚未設定'}`
    return `Fixly：${this.openCount()} 張開啟的卡片`
  }

  state(): PanelState {
    const origin = this.config.origin
    const boardCard = (project: FixlyProject, card: CardSummary) => ({
      projectId: project.id, projectName: project.name, cardId: card.id,
      key: card.key, title: card.title, listName: card.listName,
      assignee: card.assignee, blockedReason: card.blockedReason,
      ...(card.work ? { work: card.work } : {}),
      url: origin ? cardUrl(origin, project.id, card.id) : ''
    })
    const projects = this.projects.map((project) => {
      const mapped = this.mapping[String(project.id)]
      const key = mapped ? projectKey(mapped.orcaProjectId, mapped.hostId) : null
      const orcaProject = key ? this.orcaProjects.find((item) => item.key === key) : undefined
      return {
      projectId: project.id,
      globalPilot: project.globalPilot ?? false,
      name: project.name,
      role: project.role,
      settings: copySettings(this.settingsFor(project.id)),
      orcaProjectKey: key,
      orcaProjectLabel: mapped ? (orcaProject?.label ?? `${mapped.orcaProjectId}（${hostLabel(mapped.hostId)}）`) : null,
      orcaProjectMissing: Boolean(mapped && !orcaProject),
      cards: (this.cards.get(project.id)?.open ?? []).map((card) => {
        const queued = this.queue.find(item => item.projectId === project.id && item.cardId === card.id)
        return {
          ...card,
          dispatched: this.activeRun(project.id, card.id),
          ...this.interruption(project.id, card),
          url: origin ? cardUrl(origin, project.id, card.id) : '',
          queued: Boolean(queued),
          ...(queued && this.collecting(queued) ? { startsAt: queued.collectUntil } : {}),
          sending: this.starting.has(runKey(project.id, card.id)),
          // The panel bridge only accepts JSON, including for cards with no dispatch error.
          ...(queued?.failure ? { failure: queued.failure } : {})
        }
      })
      }
    })
    const review = this.projects.flatMap(project =>
      this.mapping[String(project.id)] ? (this.cards.get(project.id)?.review ?? []).map(card => ({ ...boardCard(project, card), reviewer: card.reviewer })) : []
    )
    const progress = this.projects.flatMap(project =>
      this.mapping[String(project.id)] ? (this.cards.get(project.id)?.progress ?? []).map(card => boardCard(project, card)) : []
    )
    const runs: RunView[] = Object.values(this.runs)
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((run) => {
        const board = this.cards.get(run.projectId)
        const listed = board?.open.find(card => card.id === run.cardId) ?? board?.progress.find(card => card.id === run.cardId)
        return {
        ...(run.merge ? { merge: run.merge } : {}),
        ...(run.release ? { release: true as const } : {}),
        projectId: run.projectId,
        cardId: run.cardId,
        key: run.key ?? listed?.key ?? null,
        // Terminal completion is not delivery. Absence can mean loss of access.
        delivery: this.connection.state !== 'ok' || !board ? 'unknown'
          : listed ? 'pending' : board.review.some(c => c.id === run.cardId) ? 'review'
          : run.resolved ? 'resolved' : 'unknown',
        ...(run.batchId ? { batchId: run.batchId, batchState: run.batchState ?? listed?.work?.state ?? 'unassigned' } : {}),
        ...(run.submittedAt ? { submittedAt: run.submittedAt } : {}),
        ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
        ...(run.returned ? { returned: true } : {}),
        ...(run.botStatus ? { botStatus: run.botStatus, hasChat: Boolean(run.chat) } : {}),
        claimed: run.botStatus ? Boolean(run.claimant) : listed ? Boolean(listed.assignee) : board ? true : null,
        blocked: Boolean(run.blocked),
        title: run.title,
        workspaceId: run.workspaceId,
        agent: run.agent,
        choice: run.choice ?? null,
        state: run.state,
        isolation: run.isolation,
        remote: Boolean(run.remote),
        startedAt: run.startedAt,
        url: !origin ? '' : run.release ? `${origin}/projects/${run.projectId}/releases` : cardUrl(origin, run.projectId, run.cardId)
        }
      })
    return {
      progress, review,
      merges: this.merges.filter(job => this.mergesFor(job.projectId)).map(job => ({
        projectId: job.projectId, cardId: job.cardId, key: job.key ?? null, title: job.title,
        reason: job.reason ?? '等待交給 agent。', failed: job.attempts >= MAX_ATTEMPTS
      })),
      bots: [...this.bots],
      lastPollAt: this.lastPollAt,
      pollMinutes: this.config.pollMinutes,
      serverInput: this.config.serverInput,
      server: origin,
      serverProblem: this.config.serverProblem,
      hasToken: Boolean(this.token),
      secretsAvailable: this.secretsAvailable,
      connection: { ...this.connection },
      codexModels: this.codexModels(),
      maxAgents: this.config.maxAgents,
      hosts: this.hostsView(),
      staleChats: this.staleChats,
      remoteProjects: this.config.remoteProjects,
      projects,
      orcaProjects: this.orcaProjects.map(({ key, label }) => ({ key, label })),
      runs
    }
  }

  private outcome(ok: boolean, message: string | null): Outcome {
    return { ok, message, state: this.state() }
  }

  private publish(): void {
    if (this.stopped) return
    this.orca.panels.post('fixly.state', this.state())
    void this.updateStatusBar()
  }

  private async updateStatusBar(): Promise<void> {
    const waiting = this.openCount()
    const needsPerson = [...this.cards.values()].some(board => board.open.some(c => c.blockedReason) || board.progress.some(c => c.blockedReason)) ||
      Object.values(this.runs).some(run => run.state === 'blocked' || run.state === 'waiting' || run.blocked)
    const state = this.connection.state
    const tone =
      state === 'error' ? 'danger' : needsPerson ? 'warning' : state === 'ok' && waiting > 0 ? 'accent' : 'neutral'
    const text = state === 'ok' ? `Fixly ${waiting}` : state === 'error' ? 'Fixly 連線失敗' : 'Fixly 未設定'
    try {
      await this.orca.host.call('statusBar.update', { id: STATUS_ITEM, text, tone, tooltip: this.summary(), visible: true })
    } catch {
      // The status bar exists only in the desktop app.
    }
  }

  private async notify(title: string, body: string): Promise<void> {
    try {
      await this.orca.host.call('notifications.show', { title: plainText(title, 80), body: plainText(body, 160) })
    } catch {
      // Notifications are a convenience; the panel shows the same thing.
    }
  }
}

let current: FixlyWorker | null = null

export default function activate(orca: OrcaWorkerApi): void {
  current = new FixlyWorker(orca)
  current.start()
}

export async function deactivate(): Promise<void> {
  await current?.stop()
  current = null
}
