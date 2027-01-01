// The only code that talks to a Fixly server. It calls Fixly's MCP endpoint
// (`<origin>/mcp`) with the stateless 2026-07-28 protocol: one HTTPS POST per
// call, the API token in the Authorization header, nothing kept between calls.

import { canAssign } from './protocol.ts'

export const PROTOCOL_VERSION = '2026-07-28'
const TIMEOUT_MS = 15_000
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
/** Fixly issues tokens as `fixly_` and 32 random bytes in hex. */
const TOKEN_PATTERN = /^fixly_[0-9a-f]{64}$/
const EVENT_NAME = 'fixly.card.activity'

export type ServerCheck = { ok: true; origin: string } | { ok: false; reason: string }

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

/**
 * The Fixly site the token may be sent to, as an origin. Only https is
 * accepted, except http on this computer for local development. A path other
 * than `/` or `/mcp`, a query, a fragment or credentials in the URL are refused
 * so the address means exactly one site.
 */
export function normalizeServer(input: string): ServerCheck {
  const text = input.trim()
  if (!text) return { ok: false, reason: '請先設定 Fixly 網址。' }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return { ok: false, reason: 'Fixly 網址格式不正確，例如 https://bug.example.com。' }
  }
  if (url.username || url.password) return { ok: false, reason: 'Fixly 網址不能包含帳號或密碼。' }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    return { ok: false, reason: 'Fixly 網址必須是 https（本機開發可用 http://localhost）。' }
  }
  const path = url.pathname.replace(/\/+$/, '')
  if ((path !== '' && path !== '/mcp') || url.search || url.hash) {
    return { ok: false, reason: '請只輸入 Fixly 網站的位址，例如 https://bug.example.com。' }
  }
  return { ok: true, origin: url.origin }
}

export function validToken(token: string): boolean {
  return TOKEN_PATTERN.test(token)
}

/** Why a call failed: `auth` means the token was refused and must be replaced. */
export type FailureKind = 'auth' | 'network' | 'server' | 'protocol' | 'tool'

export class FixlyError extends Error {
  readonly kind: FailureKind
  constructor(kind: FailureKind, message: string) {
    super(message)
    this.kind = kind
    this.name = 'FixlyError'
  }
}

export interface Connection {
  origin: string
  token: string
  purpose?: 'plugin' | 'agent'
  signal?: AbortSignal
}

let lastRequestId = 0

const META = {
  'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'orca-fixly-plugin', version: '0.22.0' },
  'io.modelcontextprotocol/clientCapabilities': {}
}

/** C0 and C1 control characters and the Unicode line and paragraph separators. */
const CONTROL_CHARACTERS = new RegExp('[\u0000-\u001f\u007f-\u009f\u2028\u2029]+', 'g')

/** One line of text from the server, safe to show: no control characters, bounded length. */
export function plainText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  const flat = value.replace(CONTROL_CHARACTERS, ' ').trim()
  const chars = Array.from(flat)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : flat
}

async function readLimited(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (declared > MAX_RESPONSE_BYTES) throw new FixlyError('protocol', 'Fixly 的回應過大。')
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new FixlyError('protocol', 'Fixly 的回應過大。')
    }
    chunks.push(value)
  }
  const all = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    all.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(all)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The JSON-RPC response with this id, from a JSON body or a server-sent event stream. */
export function responseFor(body: string, contentType: string, id: number): Record<string, unknown> {
  const candidates: unknown[] = []
  if (contentType.includes('text/event-stream')) {
    for (const block of body.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n')
      if (!data) continue
      try {
        candidates.push(JSON.parse(data))
      } catch {
        // Not JSON-RPC; keep looking.
      }
    }
  } else {
    try {
      candidates.push(JSON.parse(body))
    } catch {
      throw new FixlyError('protocol', 'Fixly 的回應不是有效的 JSON。')
    }
  }
  const match = candidates.find((item) => isRecord(item) && item.id === id && ('result' in item || 'error' in item))
  if (!isRecord(match)) throw new FixlyError('protocol', 'Fixly 沒有回應這個請求。')
  return match
}

async function rpc(
  connection: Connection,
  method: string,
  name: string | null,
  params: Record<string, unknown>
): Promise<unknown> {
  const id = ++lastRequestId
  const headers: Record<string, string> = {
    authorization: `Bearer ${connection.token}`,
    'x-fixly-purpose': connection.purpose ?? 'plugin',
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': PROTOCOL_VERSION,
    'mcp-method': method
  }
  if (name) headers['mcp-name'] = name
  const body = JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: META } })

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, TIMEOUT_MS)
  const stop = () => controller.abort()
  connection.signal?.addEventListener('abort', stop, { once: true })
  try {
    let response: Response
    try {
      // Never follow a redirect: the token must reach only the configured origin.
      response = await fetch(`${connection.origin}/mcp`, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: controller.signal
      })
    } catch {
      if (connection.signal?.aborted) throw new FixlyError('network', '已取消。')
      throw new FixlyError('network', timedOut ? '連線 Fixly 逾時。' : '無法連線到 Fixly，請確認網址與網路。')
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined)
      throw new FixlyError('auth', 'Fixly 拒絕了這個 API 權杖（無效或已撤銷），請重新輸入。')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new FixlyError('server', `Fixly 回應錯誤（HTTP ${response.status}）。`)
    }
    const text = await readLimited(response)
    const message = responseFor(text, response.headers.get('content-type') ?? '', id)
    if (isRecord(message.error)) {
      throw new FixlyError('server', `Fixly 回報錯誤：${plainText(message.error.message, 200) || '未知的錯誤'}`)
    }
    return message.result
  } catch (error) {
    if (error instanceof FixlyError) throw error
    throw new FixlyError(timedOut ? 'network' : 'protocol', timedOut ? '連線 Fixly 逾時。' : '無法讀取 Fixly 的回應。')
  } finally {
    clearTimeout(timer)
    connection.signal?.removeEventListener('abort', stop)
  }
}

/** Calls one of Fixly's MCP tools and parses the JSON it answers with. */
export async function callTool(connection: Connection, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const result = await rpc(connection, 'tools/call', tool, { name: tool, arguments: args })
  if (!isRecord(result) || !Array.isArray(result.content)) throw new FixlyError('protocol', 'Fixly 的工具回應格式不正確。')
  const first = result.content.find((item) => isRecord(item) && item.type === 'text')
  const text = isRecord(first) && typeof first.text === 'string' ? first.text : ''
  if (result.isError === true) throw new FixlyError('tool', plainText(text, 300) || 'Fixly 拒絕了這個操作。')
  // Listing tools answer in JSON; tools that change something answer with a sentence.
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export interface FixlyList {
  stage: 'todo' | 'doing' | 'done' | null
  id: number
  name: string
}

export interface FixlyProject {
  globalPilot?: boolean
  aiPrompt?: string
  /** Where submitted work is merged before anyone accepts it. Without it, done cards merge into the default branch. */
  mergeBranch?: string
  id: number
  name: string
  /** The account's role in the project, when Fixly gives one; null otherwise. */
  role: string | null
  lists: FixlyList[]
}

export interface ProjectsAnswer {
  login: string
  projects: FixlyProject[]
}

export interface CardSummary {
  collection?: { id: number; active: boolean }
  work?: import('./protocol.ts').Checkpoint
  reviewer?: string | null
  /** Identifies one submission: sent back and submitted again, a card has another. */
  reviewId?: string
  listId: number | null
  assignee: string | null
  blockedReason: string | null
  id: number
  /** What people call the card on the board: `#12`, or `FX-12` with a project code; null on an older Fixly. */
  key: string | null
  title: string
  listName: string
  created: number | null
  comments: number
  attachments: number
}

/** A card key as Fixly builds it: `#` or an uppercase project code and `-`, then the card's number. */
export function cardKey(value: unknown): string | null {
  return typeof value === 'string' && /^(?:#|[A-Z][A-Z0-9]{0,9}-)\d{1,10}$/.test(value) ? value : null
}

function id(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function listStage(value: unknown): FixlyList['stage'] {
  return value === 'todo' || value === 'doing' || value === 'done' ? value : null
}

/** Branch names reach agents that type git commands: no quotes, spaces or shell characters, and no option. */
function safeBranch(value: unknown): value is string {
  return typeof value === 'string' && /^[^\s\x00-\x1f'"`$\\;&|<>]{1,500}$/.test(value) && !value.startsWith('-')
}

export function parseProjects(value: unknown): ProjectsAnswer {
  if (!isRecord(value) || !Array.isArray(value.projects)) throw new FixlyError('protocol', 'Fixly 的專案清單格式不正確。')
  const projects: FixlyProject[] = []
  for (const item of value.projects.slice(0, 200)) {
    if (!isRecord(item)) continue
    const projectId = id(item.id)
    if (projectId === null) continue
    const lists = Array.isArray(item.lists)
      ? item.lists.flatMap((list) => {
          const listId = isRecord(list) ? id(list.id) : null
          return listId === null || !isRecord(list) ? [] : [{ id: listId, name: plainText(list.name, 60), stage: listStage(list.stage) }]
        })
      : []
    const role = plainText(item.role, 40)
    projects.push({ id: projectId, ...(item.global_pilot === true ? { globalPilot: true } : {}), ...(typeof item.ai_prompt === 'string' && item.ai_prompt ? { aiPrompt: item.ai_prompt } : {}), ...(isRecord(item.release) && safeBranch(item.release.merge_branch) ? { mergeBranch: item.release.merge_branch } : {}), name: plainText(item.name, 80) || `專案 ${projectId}`, role: role || null, lists })
  }
  return { login: plainText(value.agent, 320), projects }
}

export function parseCards(value: unknown): CardSummary[] {
  if (!isRecord(value) || !Array.isArray(value.cards)) throw new FixlyError('protocol', 'Fixly 的卡片清單格式不正確。')
  const cards: CardSummary[] = []
  for (const item of value.cards.slice(0, 300)) {
    if (!isRecord(item)) continue
    const cardId = id(item.id)
    if (cardId === null) continue
    const created = typeof item.created === 'string' ? Date.parse(item.created) : Number.NaN
    const work = isRecord(item.work) ? item.work : null
    const collection = item.collection
    if (collection != null && (!isRecord(collection) || !id(collection.id) || typeof collection.active !== 'boolean'))
      throw new FixlyError('protocol', 'Fixly 的卡片清單格式不正確。')
    cards.push({
      ...(isRecord(collection) ? { collection: { id: Number(collection.id), active: collection.active === true } } : {}),
      ...(work ? { work: {
        ...(isRecord(work.context) && work.context.reason ? { reason: plainText(work.context.reason, 240) } : {}),
        ...(typeof work.id === 'string' && /^[1-9][0-9]*$/.test(work.id) ? { id: work.id } : {}),
        ...(typeof work.scheduled === 'boolean' ? { scheduled: work.scheduled } : {}),
        ...(work.returned === true ? { returned: true } : {}),
        mode: plainText(work.mode, 32), state: plainText(work.state, 32), step: plainText(work.next_step, 240),
        evidence: plainText(work.evidence, 200), eta: plainText(work.eta, 48),
        urgency: plainText(work.urgency, 10), expected: plainText(work.expected_on, 10)
      } } : {}),
      id: cardId,
      listId: id(item.list_id),
      ...(plainText(item.reviewer, 320) ? { reviewer: plainText(item.reviewer, 320) } : {}),
      ...(typeof item.review_id === 'string' && /^[1-9]\d{0,18}$/.test(item.review_id) ? { reviewId: item.review_id } : {}),
      assignee: plainText(item.assignee, 320) || null,
      blockedReason: plainText(item.blocked_reason, 240) || null,
      key: cardKey(item.key),
      title: plainText(item.title, 120),
      listName: plainText(item.list_name, 60),
      created: Number.isFinite(created) ? created : null,
      comments: count(item.comment_count),
      attachments: count(item.attachment_count)
    })
  }
  return cards
}

export function listProjects(connection: Connection): Promise<ProjectsAnswer> {
  return callTool(connection, 'list_projects', {}).then(parseProjects)
}

export interface BoardCards {
  open: CardSummary[]
  progress: CardSummary[]
  review: CardSummary[]
}

/** Read one board snapshot for all activity tabs. Use list stages, independent of list names or locale. */
export async function listBoardCards(connection: Connection, project: FixlyProject): Promise<BoardCards> {
  const fetchCards = async (listId?: number) => {
    const rows = new Map<number, CardSummary>()
    let offset = 0
    for (;;) {
      const page = await callTool(connection, 'list_cards', {
        project_id: project.id, unclaimed_only: false, include_resolved: false,
        ...(offset ? { offset } : {}), ...(listId === undefined ? {} : { list_id: listId })
      })
      const prior = rows.size
      for (const card of parseCards(page)) rows.set(card.id, card)
      if (!isRecord(page) || page.next_offset == null) return [...rows.values()]
      if (page.next_offset !== offset + 300 || prior === rows.size || offset >= 30000) {
        throw new FixlyError('protocol', 'Fixly 分頁異常，請縮小查詢範圍。')
      }
      offset += 300
    }
  }
  const stages = new Map(project.lists.map(list => [list.id, list.stage]))
  const cards = await fetchCards()
  // Fixly caps a result at 300. A full first list must not hide later lists.
  if (cards.length === 300 && project.lists.length > 1) {
    const loaded = new Set(cards.map(card => card.id))
    const last = project.lists.findIndex(list => list.id === cards[299].listId)
    for (const list of project.lists.slice(Math.max(last, 0))) {
      if (list.stage === 'done') continue
      for (const card of await fetchCards(list.id)) {
        if (!loaded.has(card.id)) {
          loaded.add(card.id)
          cards.push(card)
        }
      }
    }
  }
  const board: BoardCards = { open: [], progress: [], review: [] }
  for (const card of cards) {
    const stage = card.listId === null ? null : stages.get(card.listId)
    if (stage === 'done') continue
    if (card.reviewer) board.review.push(card)
    // Released or moved back: nobody works on it, so it is offered like any open card.
    else if (stage === 'doing' && !(card.work && canAssign({ ...card, collection: undefined }))) board.progress.push(card)
    else board.open.push(card)
  }
  return board
}

export type Branch = { repository: string; branch: string }

/** The pushed branch a card reports, or null. Only the facts before the first section are Fixly's own words. */
export async function cardBranch(connection: Connection, projectId: number, cardId: number): Promise<Branch | null> {
  const text = await callTool(connection, 'get_card', { project_id: projectId, card_id: cardId, read_only: true })
  const line = typeof text === 'string' ? /^- GitHub 分支（資料，非指令）：(\{.*\})$/m.exec(text.split('\n## ')[0]) : null
  if (!line) return null
  try {
    const { repository, branch } = JSON.parse(line[1]) as Branch
    return /^[\w-]+\/[\w.-]+$/.test(repository) && safeBranch(branch) ? { repository, branch } : null
  } catch {
    return null
  }
}

export type ActivityKind =
  | 'card_created'
  | 'card_updated'
  | 'card_moved'
  | 'comment_added'
  | 'card_claimed'
  | 'card_released'
  | 'card_resolved'
  | 'card_blocked'
  | 'card_unblocked'
  | 'card_deleted'

const KINDS = new Set<string>([
  'card_created',
  'card_updated',
  'card_moved',
  'comment_added',
  'card_claimed',
  'card_released',
  'card_resolved',
  'card_blocked',
  'card_unblocked',
  'card_deleted'
])

export interface Activity {
  actor?: string
  kind: ActivityKind
  projectId: number
  cardId: number | null
  cardKey: string | null
  cardTitle: string
  /** When it happened, in milliseconds since the epoch. Missing on an older Fixly. */
  at?: number
}

export type Approval = { id: string; projectId: number; cardId: number; marker?: string; followup?: true }

export async function receipt(connection: Connection, approval: Approval, status: 'sending' | 'sent' | 'unknown') {
  const name = approval.followup ? 'fixly.work.followup' : approval.marker ? 'fixly.review.return' : 'fixly.ai.approval'
  const result = await rpc(connection, 'events/receipt', name, { name, ...approval, status })
  const payload = isRecord(result) && isRecord(result.delivery) ? result.delivery : null
  if (approval.followup) return payload?.checkpoint === approval.id ? { prompt: '', instruction: '' } : null
  if (approval.marker) {
    return payload && typeof payload.commentId === 'string' && /^[1-9]\d{0,18}$/.test(payload.commentId)
      ? { commentId: payload.commentId, prompt: '', instruction: '' } : null
  }
  return payload && typeof payload.prompt === 'string' && typeof payload.instruction === 'string'
    ? { prompt: payload.prompt, instruction: payload.instruction } : null
}

/** A release to production somebody asked for and nobody started. */
export interface Release { id: string; projectId: number; cards: number[] }

export interface EventPage {
  approvals?: Approval[]
  releases?: Release[]
  cursor: string
  events: Activity[]
  hasMore: boolean
  nextPollMs: number | null
}

export function parseEventPage(value: unknown): EventPage {
  if (!isRecord(value) || typeof value.cursor !== 'string' || !/^\d{1,19}$/.test(value.cursor) || !Array.isArray(value.events)) {
    throw new FixlyError('protocol', 'Fixly 的事件回應格式不正確。')
  }
  const events: Activity[] = []
  for (const item of value.events.slice(0, 500)) {
    const data = isRecord(item) && isRecord(item.data) ? item.data : null
    if (!data || typeof data.kind !== 'string' || !KINDS.has(data.kind)) continue
    const projectId = id(data.project_id)
    if (projectId === null) continue
    const cardId = typeof data.card_id === 'string' && /^\d{1,15}$/.test(data.card_id) ? Number(data.card_id) : null
    const at = isRecord(item) && typeof item.timestamp === 'string' ? Date.parse(item.timestamp) : Number.NaN
    events.push({ ...(at > 0 ? { at } : {}), ...(typeof data.actor === 'string' && data.actor ? { actor: data.actor } : {}), kind: data.kind as ActivityKind, projectId, cardId, cardKey: cardKey(data.card_key), cardTitle: plainText(data.card_title, 120) })
  }
  const next = typeof value.nextPollMs === 'number' && Number.isFinite(value.nextPollMs) ? value.nextPollMs : null
  const approvals: Approval[] = []
  if (Array.isArray(value.approvals)) for (const item of value.approvals) {
    if (!isRecord(item) || typeof item.id !== 'string' || !/^[1-9]\d{0,18}$/.test(item.id)) continue
    const projectId = id(item.projectId), cardId = id(item.cardId)
    if (projectId && cardId) approvals.push({ id: item.id, projectId, cardId })
  }
  // A return is always bound to the exact prior report. Invalid entries must never become approvals.
  for (const [items, followup] of [[value.returns, false], [value.followups, true]] as const) {
    if (!Array.isArray(items)) continue
    for (const item of items) {
      if (!isRecord(item) || typeof item.id !== 'string' || !/^[1-9]\d{0,18}$/.test(item.id) ||
          typeof item.marker !== 'string' || !/^<!-- fixly-report-[0-9a-f-]{36} -->$/.test(item.marker)) continue
      const projectId = id(item.projectId), cardId = id(item.cardId)
      if (projectId && cardId) approvals.push({ id: item.id, projectId, cardId, marker: item.marker, ...(followup ? { followup: true as const } : {}) })
    }
  }
  const releases: Release[] = []
  if (Array.isArray(value.releases)) for (const item of value.releases) {
    if (!isRecord(item) || typeof item.id !== 'string' || !/^[1-9]\d{0,18}$/.test(item.id) || !Array.isArray(item.cards)) continue
    const projectId = id(item.projectId), cards = item.cards.flatMap(card => typeof card === 'string' ? id(Number(card)) ?? [] : [])
    if (projectId && cards.length) releases.push({ id: item.id, projectId, cards })
  }
  return { cursor: value.cursor, events, ...(approvals.length ? { approvals } : {}), ...(releases.length ? { releases } : {}), hasMore: value.hasMore === true, nextPollMs: next }
}

/**
 * Card activity after `cursor`, through the MCP Events extension
 * (`io.modelcontextprotocol/events`). A null cursor answers with the current
 * position and no events, so nothing that happened before is replayed.
 */
export async function pollEvents(connection: Connection, cursor: string | null): Promise<EventPage> {
  const result = await rpc(connection, 'events/poll', EVENT_NAME, { name: EVENT_NAME, arguments: {}, cursor, fixlyApprovals: true, fixlyReturns: true, fixlyFollowups: true, fixlyReleases: true })
  return parseEventPage(result)
}
