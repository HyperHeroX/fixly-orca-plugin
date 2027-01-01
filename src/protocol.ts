// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.

export const DEFAULT_SERVER = 'https://fixly.ing'
export const DEFAULT_POLL_MINUTES = 1
export const MAX_POLL_MINUTES = 1440
export const DEFAULT_COLLECT_SECONDS = 600
export const DEFAULT_MAX_WAIT_MINUTES = 60
export function validWait(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1440
}
export const MAX_COLLECT_SECONDS = 600

export function validCollectSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_COLLECT_SECONDS
}

export function validPollMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_POLL_MINUTES
}

export type ConnectionState = 'unconfigured' | 'checking' | 'ok' | 'error'

/** Orca's own status names, plus `starting` before the agent reports any. */
export type RunState = 'starting' | 'working' | 'blocked' | 'waiting' | 'done'

export type Checkpoint = { id?: string; reason?: string; mode: string; state: string; step: string; eta: string; evidence: string; urgency: string; expected: string; scheduled?: boolean; returned?: boolean }

export interface QueueCard {
  collection?: { id: number; active: boolean }
  work?: Checkpoint
  id: number
  /** The card's number as the board shows it (`#12`, `FX-12`); null on an older Fixly. */
  key: string | null
  title: string
  listName: string
  /** Milliseconds since the epoch, or null when Fixly did not say. */
  created: number | null
  comments: number
  attachments: number
  url: string
  assignee?: string | null
  blockedReason?: string | null
  dispatched?: boolean
  /** Dispatched in a batch whose agent stopped before this card: goes on by itself, made no progress, or waits for a person. */
  interrupted?: 'continues' | 'stuck' | 'person'
  /** Waiting for a free agent slot, to be started automatically. */
  queued: boolean
  /** Queued, but holding for more new cards until this time. A new card moves it later. */
  startsAt?: number
  sending?: boolean
  failure?: { reason: string; attempts: number; automatic: boolean }
}

/** Eligibility is independent of the card's board position. */
export function canAssign(card: Pick<QueueCard, 'work' | 'assignee' | 'blockedReason' | 'dispatched' | 'collection'> & { queued?: boolean }): boolean {
  return !card.collection?.active && (!card.work || card.work.state === 'unassigned') && !card.assignee && !card.blockedReason && !card.dispatched && !card.queued
}

/** Cards a bulk start would hand over now, including those still holding for more arrivals. */
export function canStart(card: QueueCard): boolean {
  return canAssign(card) || Boolean(card.startsAt)
}

/** Explicit per-card actions only. Never used for bulk or automatic assignment. */
export function isMine(assignee: string | null | undefined, login: string | null): boolean {
  return Boolean(login && !login.endsWith('…') && login === assignee)
}

export type ManualCard = { url: string; owner: string | null; stage: 'open' | 'progress' }

export type AgentName = 'claude' | 'codex'
export type FinishMode = 'comment' | 'resolve'
/** `auto`: Claude Code auto mode (risky actions and prompt injection blocked); `manual`: every action confirmed; `inherit`: Orca's own agent arguments. */
export type PermissionSetting = 'auto' | 'manual' | 'inherit'

/** How one Fixly project's cards are worked on: kept per Fixly server and project id. */
// A type, not an interface: the worker stores it as JSON.
export type BotRoute = { mode: 'single' | 'team'; lead: string; members: string[] }
export type BotOption = { id: string; name: string; paused: boolean }

export type ProjectSettings = {
  bot?: BotRoute
  /** A bot route takes precedence. Older projects without a choice keep per-card dispatch. */
  batch?: boolean
  collectSeconds?: number
  maxWaitMinutes?: number
  reuseBatch?: boolean
  agent: AgentName
  /** Model and reasoning effort per agent; empty keeps the agent's own setting. */
  choices: Record<AgentName, { model: string; effort: string }>
  finish: FinishMode
  permissions: PermissionSetting
  /** New cards in this project are handed to an agent without a press. */
  dailyReview?: boolean
  supervise?: boolean
  /** A fresh agent opens, reviews and merges the pull request of done cards, or of submitted ones with a merge branch. Git projects without a bot only. */
  merge?: boolean
  autoStart: boolean
}

/** A change to one project's settings: only the fields given change. */
export interface ProjectSettingsChange {
  bot?: BotRoute | null
  batch?: boolean
  collectSeconds?: number
  maxWaitMinutes?: number
  reuseBatch?: boolean
  agent?: AgentName
  /** The model and/or effort of one agent; an empty string keeps that agent's own setting. */
  choice?: { agent: AgentName; model?: string; effort?: string }
  finish?: FinishMode
  permissions?: PermissionSetting
  dailyReview?: boolean
  supervise?: boolean
  merge?: boolean
  autoStart?: boolean
}

/** On the Fixly board, including work started on another machine. Never an Orca launch. */
export interface BoardProgress {
  work?: Checkpoint
  reviewer?: string | null
  projectId: number
  cardId: number
  key: string | null
  title: string
  projectName: string
  listName: string
  assignee: string | null
  blockedReason: string | null
  url: string
}

export interface QueueProject {
  globalPilot?: boolean
  projectId: number
  name: string
  /** The account's role in the project, when Fixly says (`list_projects`); null otherwise. */
  role: string | null
  settings: ProjectSettings
  /** The Orca project (host and project) its cards are worked on in; null until the person picks one. */
  orcaProjectKey: string | null
  orcaProjectLabel: string | null
  /** Mapped, but Orca no longer lists that project (removed, hidden or its host is not connected). */
  orcaProjectMissing: boolean
  cards: QueueCard[]
}

/** `worktree`: a new branch and worktree in a Git project; `folder`: the agent works in a folder project as is. */
export type Isolation = 'worktree' | 'folder'

/** A finished card whose pull request has not been handed to an agent yet. */
export interface MergeView {
  projectId: number
  cardId: number
  key: string | null
  title: string
  /** Why it still waits. */
  reason: string
  /** It no longer retries by itself. */
  failed: boolean
}

export interface RunView {
  /** Reviews and merges the pull request of these cards. The card itself may have its own run. */
  merge?: number[]
  /** It releases a version with those cards to production. */
  release?: true
  delivery?: 'review' | 'resolved' | 'pending' | 'unknown'
  batchId?: string
  batchState?: string
  returned?: boolean
  /** Dispatch observations, in milliseconds since the epoch. */
  finishedAt?: number
  submittedAt?: number
  hasChat?: boolean
  botStatus?: 'pending' | 'sent' | 'claimed' | 'reported' | 'closed' | 'stopped' | 'unknown'
  projectId: number
  cardId: number
  /** The card's number as the board shows it; null when not known. */
  key: string | null
  /**
   * Whether Fixly shows the card as claimed: false while the agent has not yet
   * called claim_card, null when the card lists have not been read.
   */
  claimed: boolean | null
  /** Marked 無法處理 in Fixly (by the agent or a person) and not resumed yet. */
  blocked: boolean
  title: string
  workspaceId: string
  agent: string
  /** The model and reasoning effort it was started with, when chosen. */
  choice: string | null
  state: RunState
  isolation: Isolation
  /** Started on a remote Orca server (an SSH host). */
  remote: boolean
  startedAt: number
  url: string
}

/** A model to pick: what is passed to the agent, and its name. */
export interface ModelOption {
  value: string
  label: string
}

export interface OrcaProjectOption {
  /** `<host>|<project id>`: the same project can be set up on this computer and on SSH hosts. */
  key: string
  /** Name, plus the host and path when it is not on this computer, and whether it is a folder. */
  label: string
}

/** A host agents run on, and whether its agents can reach Fixly through MCP. */
export interface HostView {
  /** `local`, or `runtime:<environment id>` for a remote Orca server. */
  key: string
  label: string
  status: 'unknown' | 'checking' | 'ok' | 'failed' | 'missing' | 'other' | 'error'
  detail: string | null
  /** When that status was found; null before the first check. */
  checkedAt: number | null
}

/** Chats that were open when Orca replaced the plugin's Fixly MCP server: they still call the old one. */
export type StaleChats = {
  at: number
  titles: string[]
}

export interface Focus {
  /** Fixly projects mapped to the Orca project of the focused workspace. */
  projectIds: number[]
  /** That Orca project's label, or null when no workspace is focused or it is not known. */
  label: string | null
}

export interface PanelState {
  /** A bounded read returned before the first poll or an explicit refresh finished. */
  syncing?: boolean
  bots: BotOption[]
  lastPollAt: number | null
  pollMinutes: number
  /** What Settings holds, as typed. */
  serverInput: string
  /** The origin the token is sent to, or null when the address is missing or refused. */
  server: string | null
  serverProblem: string | null
  hasToken: boolean
  /** False when this computer has no OS key store, so no token can be kept. */
  secretsAvailable: boolean
  connection: { state: ConnectionState; message: string | null; login: string | null; checkedAt: number | null }
  /** Codex's own model list on this computer, for the picker. */
  codexModels: ModelOption[]
  /** How many agents may work on cards at once, over every project; more wait in the queue. */
  maxAgents: number
  hosts: HostView[]
  staleChats: StaleChats | null
  /** Projects on paired remote Orca servers are listed through the `orca` CLI. */
  remoteProjects: boolean
  projects: QueueProject[]
  orcaProjects: OrcaProjectOption[]
  review?: BoardProgress[]
  progress?: BoardProgress[]
  merges?: MergeView[]
  runs: RunView[]
}

export interface Outcome {
  ok: boolean
  message: string | null
  state: PanelState
  cleanup?: { removed: number; skipped: number; pending: string[] }
}

declare module 'orca' {
  interface PluginRequests {
    'fixly.state': { output: PanelState }
    'fixly.bots': { output: Outcome }
    'fixly.refresh': { output: Outcome }
    'fixly.setPollMinutes': { input: { minutes: number }; output: Outcome }
    /** Saves the Fixly address (normalized) to Settings. */
    'fixly.setServer': { input: { url: string }; output: Outcome }
    /** Checks the token against the configured Fixly and keeps it only if Fixly accepts it. */
    'fixly.setToken': { input: { token: string }; output: Outcome }
    'fixly.clearToken': { output: Outcome }
    /** Forgets the address and everything kept for it: token, cursor, project mapping and runs. */
    'fixly.forgetServer': { output: Outcome }
    'fixly.mapProject': { input: { projectId: number; orcaProjectKey: string | null }; output: Outcome }
    /** Changes one Fixly project's agent settings. */
    'fixly.projectSettings': { input: { projectId: number; change: ProjectSettingsChange }; output: Outcome }
    /** Which Fixly projects belong to the focused Orca workspace. */
    'fixly.focus': { input: { workspaceId: string | null }; output: Focus }
    /** Creates a workspace for the card and starts the agent there. */
    'fixly.start': { input: { projectId: number; cardId: number; manual?: ManualCard }; output: Outcome }
    'fixly.release': { input: { projectId: number; cardId: number; manual: ManualCard }; output: Outcome }
    'fixly.chat': { input: { projectId: number; cardId: number }; output: Outcome }
    'fixly.interrupt': { input: { projectId: number; cardId: number; startedAt: number }; output: Outcome }
    'fixly.resumeBatch': { input: { projectId: number; cardId: number; startedAt: number }; output: Outcome }
    /** Queues every waiting card of a project; they start as agent slots free up. */
    'fixly.startAll': { input: { projectId: number }; output: Outcome }
    'fixly.retryFailed': { input: { projectId: number }; output: Outcome }
    'fixly.cancelQueued': { input: { projectId: number; cardId: number }; output: Outcome }
    /** Checks whether the agents on a host have a working Fixly MCP server. */
    'fixly.mcpCheck': { input: { host: string }; output: Outcome }
    /** Sent while Settings is open: checks the hosts whose status is old, without waiting for them. */
    'fixly.mcpRefresh': { output: null }
    /** The person has read which chats lost Fixly. */
    'fixly.dismissStaleChats': { output: Outcome }
    /** Sets up the Fixly MCP server for Claude Code, Codex, Pi and Antigravity, whichever the host has, with the plugin's key. */
    'fixly.mcpSetup': { input: { host: string; origin: string }; output: Outcome }
    /** Removes only the selected host's user-scope fixly entry. */
    'fixly.mcpRemove': { input: { host: string }; output: Outcome }
    'fixly.openWorkspace': { input: { projectId: number; cardId: number; merge?: boolean }; output: Outcome }
    'fixly.forgetRun': { input: { projectId: number; cardId: number; merge?: boolean }; output: Outcome }
    /** Hands a waiting, failed or finished pull request job to an agent again, or drops a waiting one. */
    'fixly.merge': { input: { projectId: number; cardId: number; action: 'retry' | 'dismiss' }; output: Outcome }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel whenever anything it shows changes. */
    'fixly.state': PanelState
  }
}
