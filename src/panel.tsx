// The Fixly sidebar panel. It only shows what the worker reports and forwards
// presses to it; the worker does all talking to Fixly and to Orca.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  Field,
  Heading,
  IconButton,
  Input,
  on,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  settings,
  shell,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import { EFFORTS, validModel } from './launch.ts'
import { englishMessage } from './english.ts'
import { canAssign, canStart, isMine, type ManualCard, DEFAULT_SERVER, validPollMinutes, DEFAULT_COLLECT_SECONDS, validCollectSeconds } from './protocol.ts'
import type {
  AgentName,
  BoardProgress,
  MergeView,
  Focus,
  HostView,
  ModelOption,
  Outcome,
  PanelState,
  ProjectSettingsChange,
  QueueCard,
  QueueProject,
  RunState,
  RunView
} from './protocol.ts'

const state = atom<PanelState | null>(null)
const workerUnavailable = atom(false)
let stateRevision = 0

function receiveState(next: PanelState): void {
  stateRevision++
  set(workerUnavailable, false)
  set(state, next)
}

async function requestState(): Promise<void> {
  const revision = stateRevision
  try {
    const next = await plugin.request('fixly.state')
    if (revision === stateRevision) receiveState(next)
  } catch {
    // A newer push proves that the worker is alive, even if startup timed out.
    if (revision === stateRevision) set(workerUnavailable, true)
  }
}
/** The tab shown: `queue`, `runs`, `review` or `projects`. Before 0.7.0 `settings` was a tab too; it now falls back to `queue`. */
const tab = atom('tab', 'queue', { persist: 'plugin' })
const TABS = new Set(['queue', 'runs', 'review', 'projects'])
/** The connection and MCP settings are open in place of the tabs (the gear button); remembered like the tab. */
const settingsOpen = atom('settingsOpen', false, { persist: 'plugin' })
/** The Fixly project open in the 專案 tab: 0 or one not listed opens the first one, null none. */
const openProject = atom<number | null>('openProject', 0, { persist: 'plugin' })
const notice = atom<{ ok: boolean; text: string } | null>(null)
/** The action in progress, so a second press waits for the first. */
const busy = atom<string | null>(null)
const language = atom('language', '', { persist: 'plugin' })
function panelLocale() {
  const chosen = read(language)
  const projects = read(state)?.projects
  return chosen || (projects?.length && projects.every(project => project.globalPilot) ? 'en' : 'zh-TW')
}
const confirmAction = atom<string | null>(null)

function t(zh: string, en: string): string {
  return panelLocale() !== 'zh-TW' ? en : zh
}

function diagnostic(text: string): string {
  return panelLocale() !== 'zh-TW' ? englishMessage(text) : text
}

function projectLabel(label: string): string {
  if (panelLocale() === 'zh-TW') return label
  return label.replace(/（遠端 Orca /, '（Remote Orca ').replace(/([（，])資料夾）$/, '$1Folder）')
}
const serverDraft = atom<string | null>(null)
const pollDraft = atom<string | null>(null)
const collectDraft = atom<{ projectId: number; origin: string | null; seconds: string } | null>(null)
const waitDraft = atom<{ projectId: number; origin: string | null; minutes: string } | null>(null)

function parseMinutes(input: string): number | null {
  const minutes = Number(input.trim())
  return /^\d+$/.test(input.trim()) && validPollMinutes(minutes) ? minutes : null
}

function saveInterval(input: string): void {
  const minutes = parseMinutes(input)
  if (!minutes || minutes === read(state)?.pollMinutes) return
  void act('pollInterval', () => plugin.request('fixly.setPollMinutes', { minutes })).then(ok => {
    if (ok) set(pollDraft, null)
  })
}
/** A model name being typed, per project and agent, and whether "其他模型" is open while nothing is saved yet. */
const modelDraft = atom<Record<string, string>>({})
const customModel = atom<Record<string, boolean>>({})
/** The project mapping choice for "don't list this project"; Orca's Select needs a non-empty value. */
const NOT_MAPPED = '__none__'
/** Never persisted: the token goes straight to the worker and Orca's encrypted secrets. */
const tokenDraft = atom('')
const setupTarget = atom<{ host: string; origin: string } | null>(null)
/** Which projects the panel shows: the focused workspace's, all of them, or one Fixly project id. */
const VIEW_AUTO = 'auto'
const VIEW_ALL = 'all'
const view = atom('view', VIEW_AUTO, { persist: 'plugin' })
const focusedWorkspace = atom<string | null>(null)
const focus = atom<Focus | null>(null)

async function act(key: string, run: () => Promise<Outcome>): Promise<boolean> {
  if (read(busy)) return false
  set(busy, key)
  set(notice, null)
  try {
    const outcome = await run()
    receiveState(outcome.state)
    if (outcome.message) set(notice, { ok: outcome.ok, text: outcome.message })
    return outcome.ok
  } catch {
    set(notice, { ok: false, text: t('外掛沒有回應，請稍後再試。', 'The plugin did not respond. Try again later.') })
    return false
  } finally {
    set(busy, null)
  }
}

function refresh(): void {
  void act('refresh', () => plugin.request('fixly.refresh'))
}

/** The number the Fixly board shows (`#12`, `FX-12`); the id only for an older Fixly that has none. */
function cardNumber(key: string | null, cardId: number): string {
  return key ?? `ID ${cardId}`
}

function startCard(projectId: number, cardId: number, key: string | null, manual?: ManualCard): void {
  void act(`start:${projectId}:${cardId}`, () => plugin.request('fixly.start', { projectId, cardId, ...(manual ? { manual } : {}) }, { timeoutMs: 120_000 })).then(
    (ok) => {
      if (ok) {
        set(tab, 'runs')
        const bot = read(state)?.runs.find(run => run.cardId === cardId && run.projectId === projectId)?.botStatus
        set(notice, { ok: true, text: bot ? t('已派送給 Bot，等待 Fixly 確認認領。', 'Sent to the bot. Waiting for a claim in Fixly.') : t(`已為卡片 ${cardNumber(key, cardId)} 建立工作區並啟動 agent。`, `Created a workspace for card ${cardNumber(key, cardId)} and started the agent.`) })
      }
    }
  )
}

function startAll(projectId: number): void {
  void act(`all:${projectId}`, () => plugin.request('fixly.startAll', { projectId }, { timeoutMs: 120_000 }))
}

function hostMcp(host: string, setup: boolean): void {
  const origin = read(state)?.server
  if (!origin) return
  if (setup) {
    const draft = read(setupTarget)
    if (draft?.host !== host || draft.origin !== origin) return
    set(setupTarget, null)
    void act(`mcp:${host}`, () =>
      plugin.request('fixly.mcpSetup', { host, origin }, { timeoutMs: 120_000 })
    )
  } else {
    void act(`mcp:${host}`, () => plugin.request('fixly.mcpCheck', { host }, { timeoutMs: 120_000 }))
  }
}

/** Asks the worker to check hosts whose status is old. Results arrive with the next state. */
function refreshHosts(): void {
  if (read(settingsOpen)) void plugin.request('fixly.mcpRefresh').catch(() => undefined)
}

function openInFixly(url: string): void {
  const current = read(state)
  // Only ever open pages of the configured Fixly site.
  if (!url || !current?.server || !url.startsWith(`${current.server}/`)) return
  void shell.openExternal(url).catch(() => set(notice, { ok: false, text: t('無法開啟瀏覽器。', 'Could not open the browser.') }))
}

function saveServer(): void {
  const current = read(state)
  const value = read(serverDraft) ?? current?.serverInput ?? ''
  changeServer(value)
}

function changeServer(value: string): void {
  set(setupTarget, null)
  set(tokenDraft, '')
  void act('server', () => plugin.request('fixly.setServer', { url: value })).then((ok) => {
    if (ok) set(serverDraft, null)
  })
}

function saveToken(): void {
  if (read(serverDraft) !== null && read(serverDraft) !== read(state)?.serverInput) return
  const value = read(tokenDraft).trim()
  if (!value) return
  void act('token', () => plugin.request('fixly.setToken', { token: value })).then((ok) => {
    if (ok) {
      set(tokenDraft, '')
      set(notice, { ok: true, text: t('權杖已驗證並保存在這台電腦的系統金鑰庫。', 'Verified the token and stored it in the system keyring.') })
    }
  })
}

function clearCredentials(forget: boolean): void {
  set(setupTarget, null)
  const hosts = read(state)?.hosts ?? []
  void act('cleanup', async () => {
    const result = await plugin.request(forget ? 'fixly.forgetServer' : 'fixly.clearToken', undefined, { timeoutMs: 120_000 })
    if (!result.ok) return result
    set(tokenDraft, '')
    if (forget) set(serverDraft, null)
    const summary = [forget ? t('已清除外掛連線設定。', 'Cleared the plugin connection settings.') : t('已移除外掛權杖。', 'Removed the plugin token.')]
    const cleanup = result.cleanup
    if (cleanup) {
      summary.push(t(`已移除 ${cleanup.removed} 台主機的 Fixly MCP。`, `Removed Fixly MCP on ${cleanup.removed} host(s).`))
      if (cleanup.skipped) summary.push(t(`保留 ${cleanup.skipped} 台指向其他網址的設定。`, `Kept ${cleanup.skipped} entries for other URLs.`))
      if (cleanup.pending.length) {
        const names = cleanup.pending.map(id => {
          const host = hosts.find(item => item.key === id)
          return host ? hostName(host) : id
        }).join(', ')
        summary.push(t(`無法確認已清理（${names}）。請在 Fixly 撤銷舊權杖，主機連線後再按「移除 Fixly MCP」。`,
          `Cleanup unconfirmed (${names}). Revoke the old token in Fixly. Reconnect these hosts and choose Remove Fixly MCP.`))
      }
    }
    return { ...result, ok: !cleanup?.pending.length, message: summary.join(' ') }
  })
}

function changeProject(projectId: number, change: ProjectSettingsChange): void {
  void act(`project:${projectId}`, () => plugin.request('fixly.projectSettings', { projectId, change }))
}

function mapProject(projectId: number, orcaProjectKey: string): void {
  void act(`map:${projectId}`, () =>
    plugin.request('fixly.mapProject', { projectId, orcaProjectKey: orcaProjectKey === NOT_MAPPED ? null : orcaProjectKey })
  ).then(() => updateFocus(read(focusedWorkspace)))
}

/** Asks the worker which Fixly projects belong to the focused workspace's Orca project. */
function updateFocus(workspaceId: string | null): void {
  set(focusedWorkspace, workspaceId)
  void plugin
    .request('fixly.focus', { workspaceId })
    .then((next) => set(focus, next))
    .catch(() => set(focus, null))
}

/** The Fixly projects to show (null: all), and why all are shown when following the workspace finds none. */
function shownProjects(current: PanelState): { ids: Set<number> | null; note: string | null } {
  const choice = read(view)
  if (choice === VIEW_ALL) return { ids: null, note: null }
  if (choice !== VIEW_AUTO) {
    const id = Number(choice)
    return current.projects.some((project) => project.projectId === id && project.orcaProjectKey)
      ? { ids: new Set([id]), note: null }
      : { ids: null, note: null }
  }
  const focused = read(focus)
  if (focused && focused.projectIds.length > 0) return { ids: new Set(focused.projectIds), note: null }
  return {
    ids: null,
    note: focused?.label ? t(`目前工作區（${focused.label}）沒有對應的 Fixly 專案，顯示全部專案。`, `No project is mapped to the current workspace (${focused.label}). Showing all projects.`) : null
  }
}

export function setup(ctx: PanelContext): void {
  const timer = setInterval(refreshHosts, 60_000)
  ctx.subscriptions.push(
    plugin.on('fixly.state', receiveState),
    // Orca sends the current workspace first, then each change of focus.
    on('workspace.changed', ({ context }) => updateFocus(context?.workspaceId ?? null)),
    { dispose: () => clearInterval(timer) }
  )
  void requestState()
  refreshHosts()
}

function runLabels(): Record<RunState, { text: string; tone: 'neutral' | 'accent' | 'warning' | 'success' }> {
  return {
    starting: { text: t('啟動中', 'Starting'), tone: 'neutral' },
    working: { text: t('處理中', 'In progress'), tone: 'accent' },
    blocked: { text: t('需要你回應', 'Needs your input'), tone: 'warning' },
    waiting: { text: t('需要你回應', 'Needs your input'), tone: 'warning' },
    done: { text: t('已完成', 'Done'), tone: 'success' }
  }
}

function botProblem(project: QueueProject, current: PanelState): string | null {
  const bot = project.settings.bot
  if (!bot) return null
  const key = project.orcaProjectKey
  if (!key) return t('請先選擇處理卡片的 Orca 專案。', 'Choose an Orca project first.')
  if (key.startsWith('runtime:') && !current.remoteProjects)
    return t('請在「專案」開啟遠端 Orca 專案清單。', 'Enable remote Orca projects in Projects.')
  if (!key.startsWith('local|') && !key.startsWith('runtime:'))
    return t('請改選同一專案的「遠端 Orca」對應。', 'Select the paired remote Orca entry for this project.')
  if (project.orcaProjectMissing) return t('找不到對應專案，請確認主機連線並重新整理。', 'Check the host connection and refresh the project list.')
  if (!bot.lead) return t('請先在「專案」選擇 Bot。', 'Choose a bot in Projects.')
  if (bot.mode === 'team' && !bot.members.length) return t('主控 Bot 至少需要一位協作成員。', 'Add at least one collaborator to the team.')
  if (![bot.lead, ...bot.members].every(id => current.bots.some(b => b.id === id && !b.paused)))
    return t('指定的 Bot 或協作成員已暫停或不在清單中，請更新 Bot 清單。', 'A selected bot is paused or missing. Refresh the bot list.')
  return null
}

function ManualActions(current: PanelState, project: QueueProject, card: QueueCard | BoardProgress) {
  const projectId = project.projectId
  const cardId = 'id' in card ? card.id : card.cardId
  const run = current.runs.find(r => r.projectId === projectId && r.cardId === cardId)
  if (card.work && ["decision", "paused", "deletion"].includes(card.work.state)) return null
  if (card.blockedReason || ('id' in card && (card.dispatched || card.queued)) || (run && run.state !== 'done')) return null
  const mine = isMine(card.assignee, current.connection.login)
  if (!mine && ('id' in card || card.assignee || !project.settings.bot)) return null
  const manual: ManualCard = { url: card.url, owner: card.assignee ?? null, stage: 'id' in card ? 'open' : 'progress' }
  const release = 'release:' + card.url + ':' + manual.stage + ':' + manual.owner
  const disabled = Boolean(read(busy)) || current.connection.state !== 'ok'
  if (mine && read(confirmAction) === release) {
    return <Callout tone="warning" title={t('解除這張卡片的指派？', 'Release this card?')}>
      <Text size="xs">{t('將使用共用 API Key 解除你的認領。其他人可接手，卡片會移回看板的開啟列表。', 'Use the shared API key to release your claim. Others can take over. The card goes back to the to-do list on the board.')}{project.settings.autoStart
        ? t('自動開工已開啟，等候閒置時間後會重新派給 agent。', ' Automatic assignment is on, so an agent gets it again after the idle time.') : ''}</Text>
      <Row wrap gap="xs">
        <Button size="sm" variant="ghost" onPress={() => set(confirmAction, null)}>{t('取消', 'Cancel')}</Button>
        <Button size="sm" tone="danger" disabled={disabled} onPress={() => {
          set(confirmAction, null)
          void act(release, () => plugin.request('fixly.release', { projectId, cardId, manual }, { timeoutMs: 120_000 }))
        }}>{t('確認解除', 'Confirm release')}</Button>
      </Row>
    </Callout>
  }
  return <Stack gap="xs">
    {mine && project.settings.bot ? <Text muted size="xs">{t('Bot 須使用你的 Fixly 帳號認領。', 'The bot must claim with your Fixly account.')}</Text> : null}
    <Row gap="xs" wrap>
      {project.settings.bot ? <Button size="sm" icon="agent"
        disabled={disabled || Boolean(botProblem(project, current))}
        onPress={() => startCard(projectId, cardId, card.key, manual)}>
        {run?.botStatus === 'stopped' ? t('重新派送給 Bot', 'Retry bot dispatch') : mine ? t('繼續交給 Bot', 'Continue with bot') : t('交給 Bot', 'Assign to bot')}
      </Button> : null}
      {mine ? <Button size="sm" variant="ghost" disabled={disabled} onPress={() => set(confirmAction, release)}>
        {t('解除指派', 'Release claim')}
      </Button> : null}
    </Row>
  </Stack>
}

function BlockedActions(url: string) {
  return <Stack gap="xs">
    <Text size="xs" muted>{t('若仍有阻礙，請到卡片補充資訊。若原負責人自己標記且已完成，可直接送審解除標記。', 'Reply on the card if more information is needed. An assignee who set the block can clear it by submitting completed work for review.')}</Text>
    <Button size="sm" icon="open-external" onPress={() => openInFixly(url)}>{t('到 Fixly 回覆並恢復處理', 'Reply and resume in Fixly')}</Button>
  </Stack>
}

function ProgressActions(card: BoardProgress) {
  const current = read(state)
  const project = current?.projects.find(p => p.projectId === card.projectId)
  if (!current || !project) return null
  if (card.blockedReason) return BlockedActions(card.url)
  return ManualActions(current, project, card)
}

/** How many cards a stopped batch left over, why they wait, and the way on. */
function Interrupted(current: PanelState, project: QueueProject) {
  const left = project.cards.filter(card => card.interrupted)
  if (!left.length) return null
  const why = (['continues', 'stuck', 'person'] as const).filter(state => left.some(card => card.interrupted === state))
  const runs = current.runs.filter(run => run.projectId === project.projectId && left.some(card => card.id === run.cardId))
  const batches = runs.filter((run, index) => runs.findIndex(other => other.batchId === run.batchId) === index)
  return <Callout tone="warning" title={t(`主 Agent 已停下，還有 ${left.length} 張卡片沒處理`, `The batch agent stopped with ${left.length} cards left`)}>
    {why.map(state => <Text key={state} size="sm">{
      state === 'continues' ? t('停下 10 分鐘後會自動請它接續，名額滿時會等候。', 'It is asked to go on 10 minutes after it stopped, or when a slot is free.')
      : state === 'stuck' ? t('已請它接續過，但沒有進展，因此不再自動續辦。請開啟工作區查看原因。', 'It was asked to go on but made no progress, so this stops here. Open the workspace to see why.')
      : t('不會自動續辦，請確認工作區後按「續辦原批次」。', 'This does not go on by itself. Check the workspace, then resume the batch.')}</Text>)}
    {batches.map(run => <Box key={`resume-${run.batchId}`}>{BatchActions(run)}</Box>)}
  </Callout>
}

/** Says why a queued card has not started, so a planned wait does not look stuck. */
function QueueReason(project: QueueProject, card: QueueCard) {
  if (!card.queued || card.sending || card.failure || card.dispatched || card.collection?.active) return null
  const time = card.startsAt ? new Date(card.startsAt).toLocaleTimeString(panelLocale() !== 'zh-TW' ? 'en' : 'zh-TW', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : ''
  return <Text size="sm">{time && (project.settings.bot || !project.settings.batch)
    ? t(`預計 ${time} 開工，可先調整設定。要立即開工，請按上方「全部交給 ${project.settings.bot ? 'Bot' : 'agent'}」。`, `Starts at about ${time}, so you can still change the settings. To start now, use Assign all above.`)
    : time
    ? t(`預計 ${time} 整批開工，再有新卡片會延後。要立即開工，請按上方「整批交給主 Agent」。`, `Batch starts at about ${time}. New cards push it back. To start now, use Plan batch above.`)
    : t('等待空出名額或工作區，每次輪詢會再試。', 'Waiting for a free slot or workspace. Tries again on each poll.')}</Text>
}

function CardRow(current: PanelState, project: QueueProject, card: QueueCard, disabled: boolean) {
  const pending = read(busy) === `start:${project.projectId}:${card.id}`
  const uncertain = (card.failure && !project.settings.bot && !card.failure.automatic) ||
    (card.dispatched && current.runs.some(run => run.projectId === project.projectId &&
      run.cardId === card.id && run.botStatus === 'unknown'))
  return (
    <Box key={`card-${project.projectId}-${card.id}`} border radius="md" padding="sm">
      <Stack gap="xs">
        <Text weight="medium">{card.title || t('未命名卡片', 'Untitled card')}</Text>
        <Row gap="xs" wrap align="center">
          {card.blockedReason ? <Badge tone="danger">{t('無法處理', 'Blocked')}</Badge> : null}
          {card.assignee ? <Badge>{isMine(card.assignee, current.connection.login) ? t('已指派給我', 'Assigned to me') : t('已指派', 'Assigned')}</Badge> : null}
          {card.sending ? <Badge tone="accent">{t('派送中', 'Sending')}</Badge>
            : uncertain ? <Badge tone="warning">{t('派送待確認', 'Check delivery')}</Badge>
            : card.interrupted ? <Badge tone="warning">{t('已中斷', 'Interrupted')}</Badge>
            : card.dispatched ? <Badge tone="accent">{t('已派送', 'Dispatched')}</Badge>
            : card.failure ? <Badge tone="danger">{t('派送失敗', 'Dispatch failed')}</Badge>
            : card.collection?.active ? <Badge tone="accent">{t('看板收集中', 'Collecting on board')}</Badge>
            : card.startsAt ? <Badge tone="accent">{project.settings.batch && !project.settings.bot ? t('等候新卡片', 'Gathering cards') : t('等候開工', 'Starting soon')}</Badge>
            : card.queued ? <Badge tone="accent">{t('排隊中', 'Queued')}</Badge> : null}
          {card.listName ? <Badge>{card.listName}</Badge> : null}
          <Text muted size="xs">{cardNumber(card.key, card.id)}</Text>
          {card.created ? <RelativeTime at={card.created} muted /> : null}
          {card.attachments > 0 ? <Text muted size="xs">{t(`附件 ${card.attachments}`, `Attachments: ${card.attachments}`)}</Text> : null}
          {card.comments > 0 ? <Text muted size="xs">{t(`留言 ${card.comments}`, `Comments: ${card.comments}`)}</Text> : null}
        </Row>
        {WorkInfo(card.work)}
        {QueueReason(project, card)}
        {card.assignee ? <Text muted size="xs">{card.assignee}</Text> : null}
        {card.failure && !card.sending ? <Stack gap="xs">
          <Text size="sm">{diagnostic(card.failure.reason)}</Text>
          <Text muted size="xs">{card.failure.automatic
            ? t(`已試 ${card.failure.attempts} 次，下次輪詢會重試。`, `Attempts: ${card.failure.attempts}. Retrying on the next poll.`)
            : t('已暫停自動重試，請先確認原因。', 'Automatic retry paused. Check the cause first.')}</Text>
        </Stack> : null}
        {card.blockedReason ? Blocker(card.blockedReason) : null}
        {card.blockedReason ? BlockedActions(card.url) : ManualActions(current, project, card)}
        {card.dispatched ? <Button size="sm" variant="outline" onPress={() => set(tab, 'runs')}>{t('查看進度', 'View progress')}</Button> : null}
        <Row gap="xs" wrap>
          {card.queued && !card.sending ? <Button size="sm" variant="outline" disabled={Boolean(read(busy))}
            onPress={() => { void act('cancelQueue', () => plugin.request('fixly.cancelQueued', { projectId: project.projectId, cardId: card.id })) }}>
            {t('取消排隊', 'Remove from queue')}
          </Button> : null}
          {canAssign(card) && !card.sending ? <Button
            size="sm"
            icon="agent"
            disabled={disabled || !project.orcaProjectKey || project.orcaProjectMissing}
            onPress={() => startCard(project.projectId, card.id, card.key)}
          >
            {pending ? t('建立中…', 'Creating…') : project.settings.bot
              ? current.runs.some(r => r.projectId === project.projectId && r.cardId === card.id && r.botStatus === 'stopped')
                ? t('重新派送給 Bot', 'Retry bot dispatch') : t('交給 Bot', 'Assign to bot')
              : t('交給 agent', 'Assign to agent')}
          </Button> : null}
          {!card.blockedReason ? <Button size="sm" variant="ghost" icon="open-external" onPress={() => openInFixly(card.url)}>{t('在 Fixly 開啟', 'Open in Fixly')}</Button> : null}
        </Row>
      </Stack>
    </Box>
  )
}

/** With fewer than two mapped projects there is no 顯示專案 to choose from. */
function hasPicker(current: PanelState): boolean {
  return current.projects.filter((project) => project.orcaProjectKey).length > 1
}

function ProjectPicker(current: PanelState) {
  if (!hasPicker(current)) return null
  const mapped = current.projects.filter((project) => project.orcaProjectKey)
  const focused = read(focus)
  const options = [
    { value: VIEW_AUTO, label: focused?.label ? t(`跟隨目前工作區（${focused.label}）`, `Follow current workspace (${focused.label})`) : t('跟隨目前工作區', 'Follow current workspace') },
    { value: VIEW_ALL, label: t('全部專案', 'All projects') },
    ...mapped.map((project) => ({ value: String(project.projectId), label: `${project.name}（${project.cards.length}）` }))
  ]
  const choice = read(view)
  return (
    <Select
      label={t('顯示專案', 'Show projects')}
      value={options.some((option) => option.value === choice) ? choice : VIEW_ALL}
      options={options}
      onChange={(value) => { set(view, value); set(openProject, 0) }}
    />
  )
}

function QueueTab(current: PanelState) {
  const shown = shownProjects(current)
  const mapped = current.projects.filter(
    (project) => project.orcaProjectKey && (!shown.ids || shown.ids.has(project.projectId))
  )
  const unmapped = shown.ids ? 0 : current.projects.filter((project) => !project.orcaProjectKey).length
  const disabled = Boolean(read(busy)) || current.connection.state !== 'ok'
  if (current.connection.state === 'unconfigured') {
    return <EmptyState icon="settings" title={t('尚未連線到 Fixly', 'Connect to Fixly')} description={t('按右上角的「設定」輸入 Fixly 網址與 API 權杖。', 'Open Settings at the top right and enter your Fixly URL and API token.')} />
  }
  if (current.projects.length === 0) {
    return <EmptyState icon="bug" title={t('沒有可用的專案', 'No projects available')} description={t('這個權杖所屬的帳號還不是任何 Fixly 專案的成員。', 'The account for this token has not joined a Fixly project yet.')} />
  }
  return (
    <Stack gap="md">
      {mapped.some((project) => project.settings.autoStart) ? (
        <Text muted size="sm">{t(`自動開工依各專案的派工方式執行，共用 ${current.maxAgents} 個名額。其餘排隊等候。`, `Auto-start follows each project’s dispatch mode. All projects share ${current.maxAgents} slots. Extra work waits in the queue.`)}</Text>
      ) : null}
      {shown.note ? <Text muted size="sm">{shown.note}</Text> : null}
      {unmapped > 0 ? (
        <Callout tone="neutral" icon="info">
          <Text size="sm">{t(`有 ${unmapped} 個 Fixly 專案還沒指定 Orca 專案，到「專案」分頁選擇後才會列出它們的卡片。`, `${unmapped} Fixly projects need an Orca project. Map them in Projects to see their cards.`)}</Text>
        </Callout>
      ) : null}
      {mapped.map((project) => (
        <Card key={`project-${project.projectId}`} title={project.name} description={project.orcaProjectLabel ? projectLabel(project.orcaProjectLabel) : undefined}>
          {project.orcaProjectMissing ? (
            <Callout tone="warning" title={t('找不到對應的 Orca 專案', 'Orca project unavailable')}>
              <Text size="sm">{t('主機可能未連線，或專案已在 Orca 移除、隱藏。到「專案」分頁重新選擇，或連上主機後重新整理。', 'The host may be offline or the project hidden or removed. Select it again in Projects or reconnect the host and refresh.')}</Text>
            </Callout>
          ) : null}
          {!project.orcaProjectMissing && botProblem(project, current) ? <Text size="sm">{botProblem(project, current)}</Text> : null}
          {project.cards.length === 0 ? (
            <Text muted size="sm">{t('沒有開啟的卡片。', 'No open cards.')}</Text>
          ) : (
            <Stack gap="sm">
            {project.settings.bot && project.cards.some(card => card.failure) ? <Row>
              <Button size="sm" variant="outline" disabled={disabled || !project.orcaProjectKey}
                onPress={() => { void act('retryFailed', () => plugin.request('fixly.retryFailed', { projectId: project.projectId }, { timeoutMs: 120_000 })) }}>
                {t('重試全部失敗卡片', 'Retry all failed cards')}
              </Button>
            </Row> : null}
            {Interrupted(current, project)}
            {project.settings.autoStart && project.cards.some(canAssign) ? <Text muted size="sm">
              {t(`有 ${project.cards.filter(canAssign).length} 張卡片沒有排入自動開工，請按下方按鈕開工。`, `${project.cards.filter(canAssign).length} cards are not queued for auto-start. Use the button below to start them.`)}
            </Text> : null}
            {project.cards.some(canStart) ? <Row>
              <Button
                size="sm"
                variant="outline"
                icon="play"
                disabled={disabled || !project.orcaProjectKey || project.orcaProjectMissing || Boolean(botProblem(project, current))}
                onPress={() => startAll(project.projectId)}
              >
                {project.settings.batch && !project.settings.bot
                  ? t(`整批交給主 Agent（${project.cards.filter(canStart).length}）`, `Plan batch (${project.cards.filter(canStart).length})`)
                  : t(`全部交給 ${project.settings.bot ? 'Bot' : 'agent'}（${project.cards.filter(canStart).length}）`, `Assign all (${project.cards.filter(canStart).length})`)}
              </Button>
            </Row> : null}
            <Stack gap="sm">
              {project.cards.map((card) => (
                CardRow(current, project, card, disabled || Boolean(botProblem(project, current)))
              ))}
            </Stack>
            </Stack>
          )}
        </Card>
      ))}
    </Stack>
  )
}

function Blocker(reason: string) {
  return (
    <Stack gap="xs">
      <Text muted size="xs">{t('等待回應', 'Awaiting response')}</Text>
      <Text size="sm">{reason}</Text>
    </Stack>
  )
}

function workLabel(state: string, returned?: boolean): string {
  const labels: Record<string, string> = {
    missing: returned ? t('退回待修改', 'Returned for changes') : t('缺下一步', 'No plan'), recheck: t('重查阻礙', 'Recheck blocker'),
    verify: t('核對續辦狀態', 'Verify handoff'), overdue: t('回報逾時', 'Overdue'),
    stalled: t('逾 24 小時未回報', 'Stalled'), team_followup: t('待團隊續辦', 'Team follow-up'),
    decision: t('待決策', 'Decision needed'), paused: t('明確暫停', 'Paused'),
    working: t('執行中', 'Working'), due: t('續辦時間已到', 'Follow-up due'),
    sending: t('續辦派送中', 'Dispatching'), deletion: t('待同意刪除', 'Pending deletion'),
    interrupted: t('中斷待核對', 'Interrupted · verify first'), resolved: t('已結案', 'Resolved'),
    unassigned: t('尚未認領', 'Unclaimed'), review: t('待驗收', 'Awaiting review'),
    assigned: t('已指派', 'Assigned'), blocked: t('無法處理', 'Blocked')
  }
  return Object.hasOwn(labels, state) ? labels[state] : ''
}

function WorkInfo(work: BoardProgress['work']) {
  if (!work) return null
  const eta = Date.parse(work.eta)
  return <Stack gap="xs">
    <Text size="sm">{[workLabel(work.state, work.returned), work.urgency, work.expected].filter(Boolean).join(' · ')}</Text>
    {work.reason ? <Text size="sm">{t('原因 ', 'Reason ') + work.reason}</Text> : null}
    {work.step ? <Text size="sm">{t('下一步 ', 'Next ') + work.step}</Text> : null}
    {work.evidence ? <Text muted size="xs">{work.evidence}</Text> : null}
    {Number.isFinite(eta) ? <Text muted size="xs">{t('約定回報 ', 'Checkpoint ') + new Date(eta).toLocaleString()}</Text> : null}
    {work.mode === 'team_followup'
      ? <Text muted size="xs">{work.scheduled ? t('提醒待送，尚未確認喚醒', 'Reminder pending, wake-up unverified') : t('未確認有待送提醒，請核對續辦狀態', 'No verified pending reminder, check follow-up')}</Text> : null}
  </Stack>
}

function BoardInfo(card: BoardProgress) {
  return (
    <Stack gap="xs">
      <Text muted size="xs">{[card.projectName, card.listName, card.assignee].filter(Boolean).join(' · ')}</Text>
      {WorkInfo(card.work)}
      {card.blockedReason ? Blocker(card.blockedReason) : null}
    </Stack>
  )
}

function BoardRow(card: BoardProgress) {
  return (
    <Box key={`board-${card.projectId}-${card.cardId}`} border radius="md" padding="sm">
      <Stack gap="xs">
        <Text weight="medium">{[cardNumber(card.key, card.cardId), card.title].filter(Boolean).join(' · ')}</Text>
        <Row gap="xs" align="center" wrap>
          {card.blockedReason
            ? <Badge tone="danger">{t('無法處理', 'Blocked')}</Badge>
            : <Badge tone="accent">{t('處理中', 'In progress')}</Badge>}
          <Badge>Fixly</Badge>
        </Row>
        {BoardInfo(card)}
        {ProgressActions(card)}
        {!card.blockedReason ? <Button size="sm" variant="ghost" icon="open-external" onPress={() => openInFixly(card.url)}>{t('在 Fixly 開啟', 'Open in Fixly')}</Button> : null}
      </Stack>
    </Box>
  )
}

function DispatchInfo(run: RunView) {
  const time = (at: number) => new Date(at).toLocaleString(panelLocale() !== 'zh-TW' ? 'en' : 'zh-TW')
  const origin = run.merge ? 'PR' : run.botStatus ? 'Bot' : run.batchId ? t('整批規劃', 'Batch') + ' ' + run.batchId : t('單張任務', 'Single task')
  return <Stack gap="xs">
    <Row gap="xs" align="center" wrap>
      <Badge>{origin}</Badge>
      {run.returned ? <Badge tone="warning">{t('曾退回', 'Previously returned')}</Badge> : null}
    </Row>
    <Text muted size="xs">{[
      t('開始 ', 'Started ') + time(run.startedAt),
      run.submittedAt ? t('送驗 ', 'Submitted ') + time(run.submittedAt) : null,
      run.finishedAt ? t('結束 ', 'Ended ') + time(run.finishedAt) : null
    ].filter(Boolean).join(' · ')}</Text>
  </Stack>
}

function BatchActions(run: RunView, board?: BoardProgress) {
  const locked = ['paused', 'decision', 'review', 'resolved', 'blocked', 'deletion']
  if (!run.batchId || !run.workspaceId || run.botStatus || run.blocked || board?.blockedReason ||
      locked.includes(run.batchState ?? '') || locked.includes(board?.work?.state ?? '') ||
      locked.includes(board?.work?.mode ?? '')) return null
  const action = 'resume:' + run.url + ':' + run.startedAt
  if (read(confirmAction) !== action) return <Button size="sm" variant="outline" disabled={Boolean(read(busy))}
    onPress={() => set(confirmAction, action)}>{t('續辦原批次', 'Resume batch')}</Button>
  return <Callout tone="warning" title={t('原批次的作業都已停止了嗎？', 'Has all work in this batch stopped?')}>
    {run.agent === 'claude' && !run.remote && run.claimed === false && read(state)?.server === DEFAULT_SERVER ?
      <Text size="xs">{t('如果 Claude 提示尚未登入，請先到 Orca 設定 → MCP 伺服器登入 Fixly，再接續批次。', 'If Claude asks you to sign in, sign in to Fixly under Orca Settings → MCP servers before resuming.')}</Text> : null}
    <Text size="xs">{t('請先開啟工作區核對原任務與交付。確認後會重新查卡，在原工作區接續可處理的卡片，略過暫停、待決策及已送驗的卡片。', 'Open the workspace to check previous work and handoffs first. The agent will recheck cards and resume eligible work there, skipping paused cards, decisions and submissions.')}</Text>
    <Row gap="xs" wrap>
      <Button size="sm" variant="ghost" onPress={() => set(confirmAction, null)}>{t('取消', 'Cancel')}</Button>
      <Button size="sm" disabled={Boolean(read(busy))} onPress={() => {
        set(confirmAction, null)
        void act(action, () => plugin.request('fixly.resumeBatch',
          { projectId: run.projectId, cardId: run.cardId, startedAt: run.startedAt }, { timeoutMs: 120_000 }))
      }}>{t('已確認停工，接續批次', 'Confirm stopped and resume')}</Button>
    </Row>
  </Callout>
}

function mergeAction(job: { projectId: number; cardId: number }, action: 'retry' | 'dismiss') {
  void act('merge', () => plugin.request('fixly.merge', { projectId: job.projectId, cardId: job.cardId, action }, { timeoutMs: 120_000 }))
}

/** A submitted or done card still waiting for its pull request. */
function MergeRow(job: MergeView) {
  return <Box key={`merge-${job.projectId}-${job.cardId}`} border radius="md" padding="sm">
    <Stack gap="xs">
      <Text weight="medium">{[cardNumber(job.key, job.cardId), job.title].filter(Boolean).join(' · ')}</Text>
      <Row gap="xs" wrap align="center">
        {job.failed ? <Badge tone="danger">{t('PR 沒有開始', 'Pull request not started')}</Badge> : <Badge>{t('等待建立 PR', 'Waiting for pull request')}</Badge>}
      </Row>
      <Text muted size="xs">{diagnostic(job.reason)}</Text>
      <Row gap="xs" wrap>
        {job.failed ? <Button size="sm" disabled={Boolean(read(busy))} onPress={() => mergeAction(job, 'retry')}>{t('重試', 'Retry')}</Button> : null}
        <Button size="sm" variant="ghost" icon="close" disabled={Boolean(read(busy))} onPress={() => mergeAction(job, 'dismiss')}>{t('不合併這張', 'Skip this card')}</Button>
      </Row>
    </Stack>
  </Box>
}

/** An agent reviewing and merging. Whether it merged is on the card: the plugin cannot see GitHub. */
function MergeRunRow(run: RunView) {
  const ended = run.state === 'done'
  return <Box key={`merge-run-${run.projectId}-${run.cardId}`} border radius="md" padding="sm">
    <Stack gap="xs">
      <Text weight="medium">{run.release ? t('發布正式版', 'Release to production') : [cardNumber(run.key, run.cardId), run.title].filter(Boolean).join(' · ')}</Text>
      <Row gap="xs" wrap align="center">
        {ended ? <Badge tone="warning">{run.release ? t('已結束，請看發布紀錄', 'Ended · see the releases') : t('已結束，請看卡片結果', 'Ended · see the card')}</Badge>
          : run.state === 'blocked' || run.state === 'waiting' ? <Badge tone={runLabels()[run.state].tone}>{runLabels()[run.state].text}</Badge>
          : <Badge tone="accent">{run.release ? t('發布中', 'Releasing') : t('審閱與合併中', 'Reviewing and merging')}</Badge>}
        <Text muted size="xs">{run.agent + (run.choice ? ` · ${run.choice}` : '')}</Text>
      </Row>
      {run.release ? <Text muted size="xs">{t(`這一版共 ${run.merge!.length} 張卡片`, `${run.merge!.length} cards in this version`)}</Text>
        : run.merge!.length > 1 ? <Text muted size="xs">{t(`同一個 PR 共 ${run.merge!.length} 張卡片`, `${run.merge!.length} cards in one pull request`)}</Text> : null}
      {DispatchInfo(run)}
      <Row gap="xs" wrap>
        <Button size="sm" icon="folder" onPress={() => void act('open', () => plugin.request('fixly.openWorkspace', { projectId: run.projectId, cardId: run.cardId, merge: true }))}>{t('開啟工作區', 'Open workspace')}</Button>
        <Button size="sm" variant="ghost" icon="open-external" onPress={() => openInFixly(run.url)}>{t('在 Fixly 開啟', 'Open in Fixly')}</Button>
        {ended && !run.release ? <Button size="sm" variant="ghost" disabled={Boolean(read(busy))} onPress={() => mergeAction(run, 'retry')}>{t('再跑一次', 'Run again')}</Button> : null}
        {ended ? <Button size="sm" variant="ghost" icon="close" onPress={() => void act('forget', () => plugin.request('fixly.forgetRun', { projectId: run.projectId, cardId: run.cardId, merge: true }))}>{t('移除紀錄', 'Remove from history')}</Button> : null}
      </Row>
    </Stack>
  </Box>
}

function RunRow(run: RunView, board?: BoardProgress) {
  // Running but not yet claimed in Fixly: the board still shows the card where it was.
  const interrupt = 'interrupt:' + run.url + ':' + run.startedAt
  const unclaimed = !board && !run.blocked && run.claimed === false && run.state !== 'done'
  const botLabels = {
    sent: run.state === 'waiting' ? t('尚未認領，請檢查 Bot', 'Unclaimed · check bot') : t('已派送，等待認領', 'Sent · awaiting claim'), pending: t('派送中', 'Sending'),
    claimed: t('卡片已認領', 'Card claimed'), reported: t('已回報，待驗收', 'Reported · awaiting review'),
    stopped: t('處理已中止', 'Stopped'), unknown: t('派送待確認', 'Check delivery'), closed: t('已結案', 'Closed')
  }
  const batchLabel = run.batchId && run.batchState ? workLabel(run.batchState, run.returned) : ''
  const label = (board ? board.blockedReason : run.blocked)
    ? { text: t('無法處理', 'Blocked'), tone: 'danger' as const }
    : run.state === 'done' && run.delivery === 'unknown' ? { text: t('交付待核對', 'Delivery unverified'), tone: 'warning' as const }
    : run.state === 'done' && run.delivery === 'pending' && !batchLabel ? { text: t('任務已停止，尚未送驗', 'Agent stopped before review'), tone: 'warning' as const }
    : batchLabel ? { text: batchLabel, tone: run.batchState === 'resolved' ? 'success' as const : run.batchState === 'interrupted' ? 'warning' as const : 'accent' as const }
    : run.botStatus ? { text: botLabels[run.botStatus], tone: run.botStatus === 'stopped' || run.botStatus === 'unknown' ? 'warning' as const : runLabels()[run.state].tone }
    : unclaimed && run.state === 'working'
      ? { text: t('等待認領', 'Awaiting claim'), tone: 'neutral' as const }
      : runLabels()[run.state]
  return (
    <Box key={`run-${run.projectId}-${run.cardId}`} border radius="md" padding="sm">
      <Stack gap="xs">
        <Text weight="medium">{run.title || t(`卡片 ${cardNumber(run.key, run.cardId)}`, `Card ${cardNumber(run.key, run.cardId)}`)}</Text>
        <Row gap="xs" wrap align="center">
          <Badge tone={label.tone}>{label.text}</Badge>
          {board && !board.blockedReason && run.state === 'done' && !batchLabel ? <Badge tone="accent">{t('看板處理中', 'In progress on Fixly')}</Badge> : null}
          {run.remote ? <Badge>{t('遠端', 'Remote')}</Badge> : null}
          {run.isolation === 'folder' ? <Badge>{t('資料夾', 'Folder')}</Badge> : null}
          <Text muted size="xs">{`${cardNumber(run.key, run.cardId)} · ${run.agent}${run.choice ? ` · ${run.choice}` : ''}`}</Text>
        </Row>
        {DispatchInfo(run)}
        {board ? BoardInfo(board) : null}
        {board ? ProgressActions(board) : null}
        {run.hasChat ? <Button size="sm" onPress={() => void act('chat', () => plugin.request('fixly.chat', { projectId: run.projectId, cardId: run.cardId }, { timeoutMs: 50_000 }))}>
          {run.state === 'waiting' ? t('開啟 Bot 對話並回覆', 'Open bot chat to reply') : t('開啟 Bot 對話', 'Open bot chat')}
        </Button> : null}
        {run.blocked && !board ? (
          <Text muted size="xs">{t('請核對阻礙及最新證據。持續負責的原帳號可依權限恢復自己的 MCP 標記，其他標記請有權者在 Fixly 按「恢復處理」。恢復後仍需確認誰會接續。', 'Check the blocker and evidence. The original assignee may resume their own eligible MCP block. Other marks require an authorized person in Fixly. Verify who will continue.')}</Text>
        ) : null}
        {run.botStatus && unclaimed ? (
          <Text muted size="xs">{t('請查看 Bot 對話與 Fixly MCP 權限。確認 Bot 已停止後，才可標記中斷並重新派送。', 'Check the bot chat and Fixly MCP access. Confirm the bot stopped before marking it interrupted and retrying.')}</Text>
        ) : null}
        {!run.botStatus && !run.batchId && unclaimed && run.state !== 'starting' ? (
          <Text muted size="xs">{t('agent 還沒在 Fixly 認領這張卡片，看板上的卡片也還沒移到「處理中」。一直沒有變化時，請開啟工作區查看：agent 可能在等你允許使用 Fixly 的工具，或還沒設定 Fixly 的 MCP。', 'The agent has not claimed the card or moved it to In progress yet. Open the workspace to check whether it needs tool approval or Fixly MCP setup.')}</Text>
        ) : null}
        <Row gap="xs" wrap>
          <Button
            size="sm"
            icon="folder"
            onPress={() => void act('open', () => plugin.request('fixly.openWorkspace', { projectId: run.projectId, cardId: run.cardId }))}
          >{t('開啟工作區', 'Open workspace')}</Button>
          {!board?.blockedReason ? <Button size="sm" variant="ghost" icon="open-external" onPress={() => openInFixly(run.url)}>{t('在 Fixly 開啟', 'Open in Fixly')}</Button> : null}
          {run.botStatus && run.state !== 'done' ? run.botStatus !== 'pending' ? (
            <Button size="sm" variant="ghost" onPress={() => set(confirmAction, interrupt)}>{t('標記已中斷', 'Mark interrupted')}</Button>
          ) : null : run.batchId && run.batchState !== 'resolved' ? null : <Button
            size="sm"
            variant="ghost"
            icon="close"
            onPress={() => void act('forget', () => plugin.request('fixly.forgetRun', { projectId: run.projectId, cardId: run.cardId }))}
          >{t('移除紀錄', 'Remove from history')}</Button>}
        </Row>
        {BatchActions(run, board)}
        {read(confirmAction) === interrupt && run.state !== 'done' ? <Callout tone="warning" title={t('Bot 已經停止了嗎？', 'Has the bot stopped?')}>
          <Text size="xs">{t('這只會結束外掛追蹤，不會停止 Bot。請先確認原對話已停止，避免重複處理。', 'This ends tracking only. Check the original bot chat has stopped to prevent duplicate work.')}</Text>
          <Row gap="xs" wrap>
            <Button size="sm" variant="ghost" onPress={() => set(confirmAction, null)}>{t('取消', 'Cancel')}</Button>
            <Button size="sm" tone="danger" onPress={() => {
              set(confirmAction, null)
              void act(interrupt, () => plugin.request('fixly.interrupt', { projectId: run.projectId, cardId: run.cardId, startedAt: run.startedAt }))
            }}>{t('已確認停止', 'Confirm stopped')}</Button>
          </Row>
        </Callout> : null}
      </Stack>
    </Box>
  )
}

/** A Fixly card can have a local workspace as well. Show its actions and board status together. */
function shownWork(current: PanelState, ids: Set<number> | null) {
  const key = (item: BoardProgress | RunView) => `${item.projectId}:${item.cardId}`
  const runs = new Map(current.runs.filter(run => !run.merge && (!ids || ids.has(run.projectId))).map(run => [key(run), run]))
  const board = (current.progress ?? []).filter(card => !ids || ids.has(card.projectId)).map(card => {
    const run = runs.get(key(card))
    runs.delete(key(card))
    return { card, run }
  })
  const review = (current.review ?? []).filter(card => !ids || ids.has(card.projectId)).map(card => {
    const run = runs.get(key(card))
    runs.delete(key(card))
    return { card, run }
  })
  // Local dispatches do not move a card. Keep their workspace actions outside the board count.
  const merging = current.runs.filter(run => run.merge && (!ids || ids.has(run.projectId)))
  const merges = (current.merges ?? []).filter(job => !ids || ids.has(job.projectId))
  return { board, review, merging, merges, history: [...runs.values()] }
}

function ReviewTab(cards: ReturnType<typeof shownWork>['review']) {
  if (!cards.length) return <EmptyState icon="agent" title={t('目前沒有等待驗收的卡片', 'No cards awaiting acceptance')} />
  return <Stack gap="sm">
    {cards.map(({ card, run }) => <Box key={`review-${card.projectId}-${card.cardId}`} border radius="md" padding="sm">
      <Stack gap="xs">
        <Text weight="medium">{[cardNumber(card.key, card.cardId), card.title].filter(Boolean).join(' · ')}</Text>
        <Text muted size="xs">{card.projectName}</Text>
        {run ? DispatchInfo(run) : null}
        <Text size="sm">{t('開卡人', 'Card creator')} · {card.reviewer}</Text>
        <Button size="sm" variant="ghost" icon="open-external" onPress={() => openInFixly(card.url)}>{t('在 Fixly 查看驗收留言', 'View submission in Fixly')}</Button>
      </Stack>
    </Box>)}
  </Stack>
}

function RunsTab(work: ReturnType<typeof shownWork>) {
  if (!work.board.length && !work.history.length && !work.merging.length && !work.merges.length) {
    return <EmptyState icon="agent" title={t('目前沒有處理中的卡片', 'No cards in progress')} description={t('卡片移到看板的處理中列表後會顯示在這裡。', 'Cards appear here when they move to an in-progress list.')} />
  }
  const active = work.board.filter(({ card }) => !card.blockedReason)
  const blocked = work.board.filter(({ card }) => card.blockedReason)
  return (
    <Stack gap="sm">
      {active.map(({ card, run }) => run ? RunRow(run, card) : BoardRow(card))}
      {blocked.length ? <Heading level={3}>{t('受阻待確認', 'Blocked for review')} · {blocked.length}</Heading> : null}
      {blocked.length ? <Text size="xs" muted>{t('若修正完成、只剩人工驗證，請原負責人附上步驟送待驗收。已實測失敗的部分仍須修正。', 'If only human testing remains, ask the assignee to submit with test steps. Failed checks still need fixes.')}</Text> : null}
      {blocked.map(({ card, run }) => run ? RunRow(run, card) : BoardRow(card))}
      {work.merging.length || work.merges.length ? <Heading level={3}>{t('PR 審閱、合併與發布', 'Pull request review, merge and release')}</Heading> : null}
      {work.merges.map(MergeRow)}
      {work.merging.map(MergeRunRow)}
      {work.history.length ? <Heading level={3}>{t('其他派送紀錄', 'Other dispatches')}</Heading> : null}
      {work.history.map(run => RunRow(run))}
    </Stack>
  )
}

function hostStatus(): Record<HostView['status'], { text: string; tone: 'neutral' | 'success' | 'warning' | 'danger' }> {
  return {
    unknown: { text: t('未檢查', 'Not checked'), tone: 'neutral' },
    checking: { text: t('處理中…', 'Working…'), tone: 'neutral' },
    ok: { text: t('已連線', 'Connected'), tone: 'success' },
    failed: { text: t('連不上 Fixly', 'Cannot reach Fixly'), tone: 'danger' },
    missing: { text: t('未設定', 'Not configured'), tone: 'warning' },
    other: { text: t('指向其他網址', 'Different URL'), tone: 'warning' },
    error: { text: t('無法處理', 'Blocked'), tone: 'danger' }
  }
}

function hostName(host: HostView): string {
  return host.key === 'local' ? t('本機', 'Local') : host.label.replace(/^遠端 Orca/, t('遠端 Orca', 'Remote Orca'))
}

function HostRow(host: HostView, working: boolean, hasToken: boolean) {
  const status = hostStatus()[host.status]
  const disabled = working || !hasToken
  const key = `remove:${host.key}`
  const origin = read(state)?.server
  const draft = read(setupTarget)
  const label = hostName(host)
  return (
    <Box key={`host-${host.key}`} border radius="md" padding="sm">
      <Stack gap="xs">
        <Row justify="between" align="center" wrap>
          <Text weight="medium">{label}</Text>
          <Badge tone={status.tone}>{status.text}</Badge>
        </Row>
        {host.detail ? <Text muted size="xs">{diagnostic(host.detail)}</Text> : null}
        {host.checkedAt ? <Row gap="xs"><Text muted size="xs">{t('上次檢查', 'Last checked')}</Text><RelativeTime at={host.checkedAt} muted /></Row> : null}
        <Row gap="xs" wrap>
          <Button size="sm" variant="ghost" disabled={disabled || host.status === 'checking'} onPress={() => hostMcp(host.key, false)}>{t('檢查', 'Check')}</Button>
          <Button size="sm" disabled={disabled || host.status === 'checking'} onPress={() => { if (origin) set(setupTarget, { host: host.key, origin }) }}>{t('設定 Fixly MCP', 'Set up Fixly MCP')}</Button>
          <Button size="sm" variant="ghost" tone="danger" disabled={working || host.status === 'checking'} onPress={() => set(confirmAction, key)}>{t('移除 Fixly MCP', 'Remove Fixly MCP')}</Button>
        </Row>
        {draft?.host === host.key && draft.origin === origin && hasToken ? (
          <Stack gap="xs">
            <Text size="sm">{t(`將外掛的 API Key 寫入「${label}」上 Claude Code、Codex、Pi 與 Antigravity 的使用者設定（有安裝的才寫入），讓代理依你的專案權限操作卡片。`, `Save the plugin API key in the user settings of Claude Code, Codex, Pi and Antigravity on ${label}, whichever are installed, so agents can work on cards with your project permissions.`)}</Text>
            <Row gap="xs">
              <Button size="sm" variant="ghost" onPress={() => set(setupTarget, null)}>{t('取消', 'Cancel')}</Button>
              <Button size="sm" disabled={disabled} onPress={() => hostMcp(host.key, true)}>{t('驗證並設定', 'Verify and configure')}</Button>
            </Row>
          </Stack>
        ) : null}
        {read(confirmAction) === key ? (
          <Callout tone="warning" title={t(`從「${label}」移除 Fixly MCP？`, `Remove Fixly MCP from ${label}?`)}>
            <Text size="sm">{t('移除這台主機的使用者層級 fixly 設定與金鑰副本。若已忘記站台，會移除該名稱的設定。外掛連線與專案設定不受影響。', 'Remove the user-scope fixly entry and its key copy. If the server was forgotten, this applies to any user entry named fixly. Project settings and the plugin connection stay intact.')}</Text>
            <Row gap="xs" wrap>
              <Button size="sm" variant="ghost" onPress={() => set(confirmAction, null)}>{t('取消', 'Cancel')}</Button>
              <Button size="sm" tone="danger" disabled={working || host.status === 'checking'} onPress={() => {
                set(confirmAction, null)
                void act(key, () => plugin.request('fixly.mcpRemove', { host: host.key }, { timeoutMs: 120_000 }))
              }}>{t('確認移除', 'Confirm removal')}</Button>
            </Row>
          </Callout>
        ) : null}
      </Stack>
    </Box>
  )
}

// Orca's Select needs non-empty values.
const AGENT_DEFAULT = '__default'
const OTHER_MODEL = '__other'

/** Claude Code takes these aliases for the newest model of each family. */
const CLAUDE_MODELS: ModelOption[] = [
  { value: 'fable', label: 'Fable（fable）' },
  { value: 'opus', label: 'Opus（opus）' },
  { value: 'sonnet', label: 'Sonnet（sonnet）' },
  { value: 'haiku', label: 'Haiku（haiku）' }
]

function effortLabels(): Record<string, string> {
  return {
    low: t('低（low）', 'Low'),
    medium: t('中（medium）', 'Medium'),
    high: t('高（high）', 'High'),
    xhigh: t('很高（xhigh）', 'Extra high'),
    max: t('最高（max）', 'Maximum')
  }
}

function saveModel(projectId: number, agent: AgentName, value: string) {
  const model = value.trim()
  if (model && !validModel(model)) {
    set(notice, { ok: false, text: t('模型名稱只能使用英文字母、數字與 . _ : / - [ ]，最多 100 個字元。', 'Use up to 100 letters, digits or . _ : / - [ ] for the model name.') })
    return
  }
  const draftKey = `${projectId}:${agent}`
  set(notice, null)
  set(modelDraft, { ...read(modelDraft), [draftKey]: model })
  set(customModel, { ...read(customModel), [draftKey]: false })
  changeProject(projectId, { choice: { agent, model } })
}

/** The model and reasoning effort a project's agent starts with. */
function ModelSettings(current: PanelState, project: QueueProject, disabled: boolean) {
  const agent: AgentName = project.settings.agent === 'codex' ? 'codex' : 'claude'
  const draftKey = `${project.projectId}:${agent}`
  const name = agent === 'codex' ? 'Codex' : 'Claude Code'
  const choice = project.settings.choices[agent]
  const presets = agent === 'codex' ? current.codexModels : CLAUDE_MODELS
  const known = presets.some((option) => option.value === choice.model)
  const other = Boolean(read(customModel)[draftKey]) || (choice.model !== '' && !known)
  const draft = read(modelDraft)[draftKey] ?? (known ? '' : choice.model)
  const flags = agent === 'codex' ? t('-m 與 -c model_reasoning_effort', '-m and -c model_reasoning_effort') : t('--model 與 --effort', '--model and --effort')
  return (
    <Stack gap="xs">
      <Select
        label={t(`${name} 的模型`, `${name} model`)}
        value={other ? OTHER_MODEL : choice.model || AGENT_DEFAULT}
        options={[
          { value: AGENT_DEFAULT, label: t(`${name} 預設`, `${name} default`) },
          ...presets,
          { value: OTHER_MODEL, label: t('其他模型…', 'Other model…') }
        ]}
        disabled={disabled}
        onChange={(value) => {
          if (value === OTHER_MODEL) {
            set(customModel, { ...read(customModel), [draftKey]: true })
            return
          }
          saveModel(project.projectId, agent, value === AGENT_DEFAULT ? '' : value)
        }}
      />
      {other ? (
        <Row gap="xs">
          <Input
            label={t('模型名稱', 'Model name')}
            value={draft}
            placeholder={agent === 'codex' ? 'gpt-…' : 'claude-opus-5-5'}
            maxLength={100}
            disabled={disabled}
            onChange={(value) => set(modelDraft, { ...read(modelDraft), [draftKey]: value })}
            onSubmit={() => saveModel(project.projectId, agent, read(modelDraft)[draftKey] ?? draft)}
          />
          <Button disabled={disabled} onPress={() => saveModel(project.projectId, agent, read(modelDraft)[draftKey] ?? draft)}>{t('儲存', 'Save')}</Button>
        </Row>
      ) : null}
      <Select
        label={t(`${name} 的思考能力`, `${name} reasoning effort`)}
        value={choice.effort || AGENT_DEFAULT}
        options={[
          { value: AGENT_DEFAULT, label: t(`${name} 預設`, `${name} default`) },
          ...EFFORTS.map((effort) => ({ value: effort, label: effortLabels()[effort] ?? effort }))
        ]}
        disabled={disabled}
        onChange={(value) => changeProject(project.projectId, { choice: { agent, effort: value === AGENT_DEFAULT ? '' : value } })}
      />
      <Text muted size="sm">{t(`為卡片啟動 ${name} 時以 ${flags} 指定，本機與 SSH 主機都適用；選「預設」時沿用 agent 自己的設定。思考能力越高越仔細，但較慢、用量也較多。`, `Fixly starts ${name} with ${flags} on local and SSH hosts. Default uses the agent’s own settings. Higher effort can take longer and cost more.`)}</Text>
    </Stack>
  )
}

/** Orca projects to pick for a Fixly project, keeping a saved one Orca no longer lists. */
function orcaProjectOptions(current: PanelState, project: QueueProject) {
  const options = [
    { value: NOT_MAPPED, label: t('不處理', 'Skip this project') },
    ...current.orcaProjects.map((item) => ({ value: item.key, label: projectLabel(item.label) }))
  ]
  if (project.orcaProjectMissing && project.orcaProjectKey && !options.some((option) => option.value === project.orcaProjectKey)) {
    options.push({ value: project.orcaProjectKey, label: t(`${project.orcaProjectLabel ?? project.orcaProjectKey}（找不到）`, `${project.orcaProjectLabel ?? project.orcaProjectKey} (not found)`) })
  }
  return options
}

/** One line under a project's name: its role, waiting cards and where they are worked on. */
function projectSummary(project: QueueProject, current: PanelState): string {
  const agent = project.settings.agent === 'codex' ? 'Codex' : 'Claude Code'
  const parts = [
    project.role ? diagnostic(project.role) : null,
    project.orcaProjectKey ? t(`開啟 ${project.cards.length} 張`, `${project.cards.length} open`) : t('不處理', 'Skip this project'),
    project.orcaProjectKey ? projectLabel(project.orcaProjectLabel ?? project.orcaProjectKey) : null,
    project.settings.bot ? (current.bots.find(b => b.id === project.settings.bot?.lead)?.name ?? 'Bot') : project.orcaProjectKey ? agent : null,
    project.orcaProjectKey && project.settings.batch && !project.settings.bot ? t('整批規劃', 'Batch planning') : null,
    project.orcaProjectKey && project.settings.autoStart ? t('自動開工', 'Auto-start') : null
  ]
  return parts.filter((part): part is string => Boolean(part)).join(' · ')
}

function BotSettings(current: PanelState, project: QueueProject, working: boolean) {
  const route = project.settings.bot
  if (!route) return null
  const problem = botProblem(project, current)
  const team = route.mode === 'team'
  const save = (lead: string, members: string[]) => changeProject(project.projectId, { bot: { ...route, lead, members } })
  const options = current.bots.slice(0, 495).map(b => ({
    value: b.id, label: b.name + ' · ' + b.id.slice(0, 8) + (b.paused ? t('（暫停）', ' (paused)') : ''), disabled: b.paused
  }))
  const label = (id: string) => options.find(item => item.value === id)?.label ?? id.slice(0, 8) + t('（找不到）', ' (missing)')
  const remaining = options.filter(item => !route.members.includes(item.value) && item.value !== route.lead)
  return (
    <Stack gap="sm">
      <Row justify="between" align="center" wrap>
        <Text weight="medium">{t('本機 Bot', 'Local bots')}</Text>
        <Button size="sm" icon="refresh" disabled={working} onPress={() => void act('bots', () => plugin.request('fixly.bots'))}>
          {t('更新清單', 'Refresh bots')}
        </Button>
      </Row>
      <Select label={team ? t('主控 Bot', 'Lead bot') : t('指定 Bot', 'Assigned bot')}
        value={route.lead || NOT_MAPPED} disabled={working}
        options={[{ value: NOT_MAPPED, label: t('選擇 Bot', 'Choose a bot') },
          ...(route.lead && !options.some(o => o.value === route.lead) ? [{ value: route.lead, label: label(route.lead), disabled: true }] : []),
          ...options.filter(item => !route.members.includes(item.value))]}
        onChange={id => save(id === NOT_MAPPED ? '' : id, route.members)} />
      {team ? (
        <Stack gap="xs">
          <Text size="sm">{t('主控 Bot 負責認領、修正及回報，成員協助分析與驗證。', 'The lead claims, fixes and reports. Members analyze and verify.')}</Text>
          {route.members.map(id => (
            <Row key={id} justify="between" align="center" wrap>
              <Text size="sm">{label(id)}</Text>
              <IconButton label={t('移除 ', 'Remove ') + label(id)} icon="close" disabled={working}
                onPress={() => save(route.lead, route.members.filter(member => member !== id))} />
            </Row>
          ))}
          <Select label={t('加入協作成員', 'Add collaborator')} value={NOT_MAPPED}
            disabled={working || !route.lead || route.members.length >= 8}
            options={[{ value: NOT_MAPPED, label: t('選擇成員（1 至 8 位）', 'Choose a member (1–8)') }, ...remaining]}
            onChange={id => { if (id !== NOT_MAPPED) save(route.lead, [...route.members, id]) }} />
        </Stack>
      ) : (
        <Text size="sm">{t('指定的 Bot 會依角色和任務決定是否找其他 Bot 協作，並統一回報。', 'The assigned bot decides when to involve other bots based on its role and the task, then reports the result.')}</Text>
      )}
      {problem ? (
        <Callout tone="warning" title={t('尚未開放派送', 'Dispatch unavailable')}>
          <Text size="sm">{problem}</Text>
        </Callout>
      ) : project.orcaProjectKey?.startsWith('runtime:') ? (
        <Text size="sm">{t('本機 Bot 會在所選遠端 Orca 專案處理卡片。派送前會核對主機、專案與工作區。', 'The local bot works in the selected remote Orca project. Fixly verifies the host, project and workspace before dispatch.')}</Text>
      ) : null}
      <Text size="sm" muted>{t('每張卡片會開啟新的 Bot 對話。Git 專案每張卡片有獨立工作區，可同時派送。共用資料夾一次處理一張。', 'Each card opens a new bot chat. Git cards can run in parallel in separate worktrees. Shared folders handle one card at a time.')}</Text>
      <Text size="sm" muted>{t('沿用各 Bot 在 Orca 的模型與權限。請先為負責認領的 Bot 設定此站的 Fixly MCP。', 'Each bot uses its own Orca model and permissions. Set up this site’s Fixly MCP on the bot that claims cards.')}</Text>
    </Stack>
  )
}

function BatchSettings(current: PanelState, project: QueueProject, working: boolean) {
  const { projectId, settings } = project
  const draft = read(collectDraft)
  const stored = settings.collectSeconds ?? DEFAULT_COLLECT_SECONDS
  const input = draft?.projectId === projectId && draft.origin === current.server ? draft.seconds : String(stored)
  const label = t('閒置時間（秒）', 'Idle interval (seconds)')
  const maximum = settings.maxWaitMinutes ?? 60
  const draftMax = read(waitDraft)
  const waitText = draftMax?.projectId === projectId && draftMax.origin === current.server ? draftMax.minutes : String(maximum)
  const wait = Number(waitText)
  const invalid = !/^\d+$/.test(waitText.trim()) || wait < 1 || wait > 1440 || wait * 60 < stored
  const waitLabel = t('最長等待（分鐘）', 'Maximum wait (minutes)')
  const saveWait = () => {
    if (invalid || wait === maximum) return
    void act(`project:${projectId}`, () => plugin.request('fixly.projectSettings', { projectId, change: { maxWaitMinutes: wait } }))
      .then(ok => { if (ok) set(waitDraft, null) })
  }
  const parse = (value: string) => /^\d+$/.test(value.trim()) && validCollectSeconds(Number(value)) ? Number(value) : null
  const seconds = parse(input)
  const save = (value: string) => {
    const collectSeconds = parse(value)
    if (collectSeconds === null || collectSeconds === stored) return
    void act(`project:${projectId}`, () => plugin.request('fixly.projectSettings', { projectId, change: { collectSeconds } }))
      .then(ok => { if (ok) set(collectDraft, null) })
  }
  return <Stack gap="sm">
    <Text size="sm" muted>{t('同一專案的新卡先交由一位主 Agent 檢視，再依相依關係與剩餘名額分工。手動整批交辦會略過等待，也可單獨交辦一張卡。', 'One lead agent reviews new cards in this project and plans work around dependencies and available slots. Assign a batch to skip the wait, or start a single card separately.')}</Text>
    <Field label={label} error={seconds === null ? t('請輸入 1 至 600 的整數。', 'Enter a whole number from 1 to 600.') : undefined}>
      <Row gap="xs">
        <Input label={label} labelHidden value={input} invalid={seconds === null} disabled={working}
          onChange={value => set(collectDraft, { projectId, origin: current.server, seconds: value })} onSubmit={save} />
        <Button disabled={working || seconds === null || seconds === stored}
          onPress={() => save(input)}>{t('套用秒數', 'Apply window')}</Button>
      </Row>
    </Field>
    <Field label={waitLabel} error={invalid ? t('請輸入 1 至 1440 的整數，且不得短於閒置時間。', 'Enter 1–1440 whole minutes covering the idle interval.') : undefined}>
      <Row gap="xs">
        <Input label={waitLabel} labelHidden value={waitText} invalid={invalid} disabled={working}
          onChange={minutes => set(waitDraft, { projectId, origin: current.server, minutes })} onSubmit={saveWait} />
        <Button disabled={working || invalid || wait === maximum} onPress={saveWait}>{t('套用分鐘', 'Apply minutes')}</Button>
      </Row>
    </Field>
    <Text size="sm" muted>{t('每收到一張新卡會重新計時，最長等待從首張算起。緊急卡優先。看板手動收集期間，須等結束收集才交付。', 'New arrivals reset the idle interval. Maximum wait starts with the first card. Urgent cards go first. Manual collections wait for release.')}</Text>
    <Switch label={t('新卡優先通知同專案的原主 Agent', 'Prefer the active lead for new cards in this project')}
      checked={settings.reuseBatch !== false} disabled={working}
      onChange={reuseBatch => changeProject(projectId, { reuseBatch })} />
  </Stack>
}

function ProjectSettingsView(current: PanelState, project: QueueProject, working: boolean) {
  const settings = project.settings
  return (
    <Stack gap="sm">
      <Select
        label={t('處理它的 Orca 專案', 'Orca project')}
        value={project.orcaProjectKey ?? NOT_MAPPED}
        options={orcaProjectOptions(current, project)}
        disabled={working}
        onChange={(value) => mapProject(project.projectId, value)}
      />
      {project.orcaProjectMissing ? (
        <Callout tone="warning" title={t('找不到對應的 Orca 專案', 'Orca project unavailable')}>
          <Text size="sm">{t('主機可能未連線，或專案已在 Orca 移除、隱藏。重新選擇，或連上主機後重新整理。', 'The host may be offline or the project hidden or removed. Select it again or reconnect the host and refresh.')}</Text>
        </Callout>
      ) : null}
      <Select
        label={t('派工方式', 'Dispatch mode')}
        value={settings.bot?.mode ?? (settings.batch ? 'batch' : 'individual')}
        options={[
          { value: 'batch', label: t('由主 Agent 整批規劃', 'Plan batches with a lead agent') },
          { value: 'individual', label: t('逐張建立獨立任務', 'Start one task per card') },
          { value: 'single', label: t('指定 Bot', 'Assigned bot') },
          { value: 'team', label: t('主控 Bot 群組協作', 'Bot team with a lead') }
        ]}
        disabled={working}
        onChange={(value) => {
          set(collectDraft, null)
          set(waitDraft, null)
          if (value === 'team' || value === 'single') {
            changeProject(project.projectId, { bot: { mode: value, lead: settings.bot?.lead ?? '', members: [] }, autoStart: false })
          } else changeProject(project.projectId, { bot: null, batch: value === 'batch' })
        }}
      />
      {!settings.bot && settings.batch ? BatchSettings(current, project, working) : null}
      {!settings.bot ? <Select
        label={t('處理卡片的 agent', 'Agent for these cards')}
        value={settings.agent}
        options={[{ value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }]}
        disabled={working}
        onChange={value => changeProject(project.projectId, { agent: value === 'codex' ? 'codex' : 'claude' })}
      /> : null}
      {settings.bot ? BotSettings(current, project, working) : ModelSettings(current, project, working)}
      <Select
        label={t('agent 完成後', 'When the agent finishes')}
        value={settings.finish}
        options={[
          { value: 'comment', label: t('留言摘要，等開卡人驗收', 'Post a summary for the card creator to review') },
          { value: 'resolve', label: t('直接結案（resolve_card）', 'Close the card (resolve_card)') }
        ]}
        disabled={working}
        onChange={(value) => changeProject(project.projectId, { finish: value === 'resolve' ? 'resolve' : 'comment' })}
      />
      {!settings.bot ? <Select
        label={t('agent 的權限', 'Agent permissions')}
        value={settings.permissions}
        options={[
          { value: 'auto', label: t('自動（auto mode：自動執行，擋下高風險與提示注入，建議）', 'Auto · Block risky actions and prompt injection (recommended)') },
          { value: 'manual', label: t('每個動作都確認', 'Confirm each action') },
          { value: 'inherit', label: t('沿用 Orca 的 agent 參數', 'Inherit Orca agent arguments') }
        ]}
        disabled={working}
        onChange={(value) =>
          changeProject(project.projectId, { permissions: value === 'inherit' ? 'inherit' : value === 'manual' ? 'manual' : 'auto' })
        }
      /> : null}
      {!settings.bot && settings.permissions === 'inherit' ? (
        <Callout tone="warning" title={t('agent 可能不經確認就執行指令', 'The agent may run commands without approval')}>
          <Text size="sm">{t('如果 Orca 的 agent 參數含有略過權限的選項，卡片裡回報者寫的內容可能讓 agent 在你的電腦上直接執行指令。', 'If Orca allows permission bypass, instructions in a card could make the agent run commands on your computer.')}</Text>
        </Callout>
      ) : null}
      {!settings.bot ? <Switch
        label={t('自動開 PR，由另一個 AI 審閱並合併', 'Open a pull request, have another AI review it and merge it')}
        checked={settings.merge === true}
        disabled={working}
        onChange={(checked) => changeProject(project.projectId, { merge: checked })}
      /> : null}
      {settings.merge ? <Text muted size="xs">{t('Fixly 的專案設定填了「合併目標分支」時，卡片送驗收後就合併到那個分支；沒填時，卡片完成後才合併到主要分支。處理卡片的 agent 會推送自己的工作分支。審閱沒通過或檢查失敗時不會合併，原因寫在卡片上。設定了測試站時，合併後會更新測試站。在 Fixly 按「發布正式版」後，也由這裡的 agent 執行。執行 agent 的主機要先登入 GitHub CLI（gh），部署方式寫在專案 AI 提示詞。', 'With a merge branch in the Fixly project settings, cards merge into it once submitted for review. Without one, they merge into the default branch once done. Card agents push their own work branch. Nothing merges if the review or a check fails, and the card says why. With a test site, merging also updates it. An agent here also carries out “Release to production” from Fixly. Sign in to the GitHub CLI (gh) on the agent host first, and write how to deploy in the project AI instructions.')}</Text> : null}
      {settings.bot ? <Switch
        label={t('每日請負責 Bot 唯讀巡檢待追蹤卡片', 'Daily read-only exception review by the lead bot')}
        checked={settings.dailyReview === true}
        disabled={working || (!settings.dailyReview && Boolean(botProblem(project, current)))}
        onChange={(checked) => changeProject(project.projectId, { dailyReview: checked })}
      /> : null}
      {settings.bot ? <Switch
        label={t('允許原 Bot 定時續辦已排程的卡片', 'Allow scheduled follow-ups in the original bot chat')}
        checked={settings.supervise === true}
        disabled={working || (!settings.supervise && Boolean(botProblem(project, current)))}
        onChange={(checked) => changeProject(project.projectId, { supervise: checked })}
      /> : null}
      <Switch
        label={settings.bot ? t('新卡片自動交給 Bot', 'Automatically assign new cards to bots') : t('新卡片自動交給 agent', 'Auto-start agents on new cards')}
        checked={settings.autoStart}
        disabled={working || (!settings.autoStart && Boolean(botProblem(project, current)))}
        onChange={(checked) => changeProject(project.projectId, { autoStart: checked })}
      />
      <Text muted size="sm">{t('連結 Orca 專案或開啟這個開關時，已開啟且無人認領的卡片也會一併排入。', 'Linking an Orca project or turning this on also queues the open cards nobody has claimed.')}</Text>
    </Stack>
  )
}

/** The Fixly projects 顯示專案 shows, each with its own settings, and the settings every project shares. */
function ProjectsTab(current: PanelState) {
  const working = Boolean(read(busy))
  // Without the picker nothing could bring the other projects back, so list them all.
  const { ids } = hasPicker(current) ? shownProjects(current) : { ids: null }
  const projects = current.projects.filter((project) => !ids || ids.has(project.projectId))
  const chosen = read(openProject)
  const opened = chosen === null || projects.some((project) => project.projectId === chosen) ? chosen : (projects[0]?.projectId ?? null)
  return (
    <Stack gap="md">
      <Heading level={3}>{t('共用設定', 'Shared settings')}</Heading>
      <Switch
        label={t('列出遠端 Orca（SSH 主機）上的專案', 'List remote Orca projects (SSH)')}
        checked={current.remoteProjects}
        disabled={working}
        onChange={(checked) => void settings.set('remoteProjects', checked)}
      />
      <Text muted size="sm">{t('在 Orca 加入到 SSH 主機的專案存在該主機的遠端 Orca，外掛透過 Orca CLI 列出，標示為「遠端 Orca」。', 'Projects on SSH hosts belong to the remote Orca installation. The plugin lists them via the Orca CLI and labels them Remote Orca.')}</Text>
      <Select
        label={t('並行上限（Bot 與 Agent）', 'Concurrent slots (bots and agents)')}
        value={String(current.maxAgents)}
        options={[1, 2, 3, 4, 5, 6, 7, 8].map((count) => ({ value: String(count), label: String(count) }))}
        disabled={working}
        onChange={(value) => void settings.set('maxAgents', Number(value))}
      />
      <Text muted size="sm">{t('所有專案共用名額。整批規劃時，主 Agent 會把自己算入可用人數。每組 Bot 協作占一個名額，共用資料夾一次限一人寫入。', 'All projects share the limit. The batch lead counts toward the available slots. A bot team uses one slot. Only one writer may use a shared folder at a time.')}</Text>

      <Heading level={3}>{t('Fixly 專案', 'Fixly projects')}</Heading>
      {current.projects.length === 0 ? (
        <Text muted size="sm">
          {current.connection.state === 'ok'
            ? t('這個權杖所屬的帳號還不是任何 Fixly 專案的成員。', 'The account for this token has not joined a Fixly project yet.')
            : t('連線成功後會列出這個權杖能存取的 Fixly 專案。按右上角的「設定」輸入網址與權杖。', 'Open Settings at the top right and enter your URL and token. Accessible projects will appear here once connected.')}
        </Text>
      ) : (
        <Stack gap="sm">
          <Text muted size="sm">{t('為每個專案選擇要在哪個 Orca 專案處理（選「不處理」就不會列出它的卡片），以及處理它的 agent。Git 專案會為每張卡片開新的分支與工作區；資料夾專案會直接在資料夾內處理，一次只處理一張。', 'Choose an Orca project and agent per Fixly project. Skip hides its cards. Git projects get a branch and workspace per card. Folder projects run in place, one card at a time.')}</Text>
          {ids ? <Text muted size="sm">{t('只列出上方「顯示專案」選擇的專案。要設定其他專案，請選「全部專案」。', 'Only the projects chosen in Show projects above. Choose All projects to set up the others.')}</Text> : null}
          {projects.map((project) => (
            <Collapsible
              key={`project-settings-${project.projectId}`}
              title={project.name}
              description={projectSummary(project, current)}
              open={opened === project.projectId}
              onChange={(open) => set(openProject, open ? project.projectId : null)}
            >
              {ProjectSettingsView(current, project, working)}
            </Collapsible>
          ))}
        </Stack>
      )}

      <Callout tone="neutral" icon="info" title={t('安全說明', 'Safety')}>
        <Stack gap="xs">
          <Text size="sm">{t('開啟「新卡片自動交給 agent」的專案，連結時已開啟的卡片與新卡片都不需要人確認就會開工；其他專案只發出通知，按下「交給 agent」才會開工作區。', 'When auto-start is on, work starts without confirmation. Otherwise you get a notification and can choose Assign to agent.')}</Text>
          <Text size="sm">{t('卡片的標題與內容不會放進 agent 的指令，agent 會自行讀取並把它當成資料。', 'The launch command excludes card titles and content. Agents read them as data.')}</Text>
          <Text size="sm">{t('為卡片啟動的 agent 預設保留權限確認：Orca 若設定略過權限（例如 --dangerously-skip-permissions），外掛會移除這個參數；遠端 Orca 的專案則由外掛自己組啟動指令。', 'By default, the plugin strips permission bypass flags such as --dangerously-skip-permissions. It builds its own launch commands for remote Orca projects.')}</Text>
          <Text size="sm">{t('請在「設定」使用外掛的 API Key 設定 Fixly MCP。', 'Use the plugin API key to configure Fixly MCP under Settings.')}</Text>
        </Stack>
      </Callout>
    </Stack>
  )
}

/** The connection to Fixly and the agent hosts' Fixly MCP: what the gear button opens. */
function SettingsView(current: PanelState) {
  const working = Boolean(read(busy))
  const pending = read(confirmAction)
  const interval = read(pollDraft) ?? String(current.pollMinutes)
  const minutes = parseMinutes(interval)
  const intervalLabel = t('檢查間隔（分鐘）', 'Interval (minutes)')
  const serverValue = read(serverDraft) ?? current.serverInput
  const canEnterToken = !working && current.server && serverValue === current.serverInput
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>{t('設定', 'Settings')}</Heading>
        <IconButton icon="close" label={t('關閉設定', 'Close settings')} onPress={() => { set(confirmAction, null); set(setupTarget, null); set(pollDraft, null); set(settingsOpen, false) }} />
      </Row>
      <Field
        label={t('Fixly 網址', 'Fixly URL')}
        description={t('只接受 https（本機開發可用 http://localhost）。更換網址後需要重新輸入權杖。', 'Use HTTPS or http://localhost for local development. Enter your token again after changing URLs.')}
        error={current.serverProblem ?? undefined}
      >
        <Row gap="xs">
          <Input
            label={t('Fixly 網址', 'Fixly URL')}
            labelHidden
            value={serverValue}
            placeholder={DEFAULT_SERVER}
            maxLength={200}
            disabled={working}
            onChange={(value) => { set(setupTarget, null); set(serverDraft, value) }}
            onSubmit={saveServer}
          />
          <Button disabled={working} onPress={saveServer}>{t('儲存', 'Save')}</Button>
        </Row>
        {current.server !== DEFAULT_SERVER ? (
          <Button size="sm" variant="ghost" disabled={working} onPress={() => changeServer(DEFAULT_SERVER)}>
            {t('切換至 fixly.ing', 'Switch to fixly.ing')}
          </Button>
        ) : null}
      </Field>

      <Stack gap="xs">
        <Text size="sm" weight="medium">{t('卡片事件輪詢', 'Card event polling')}</Text>
        <Field label={intervalLabel}
          description={t(`目前每 ${current.pollMinutes} 分鐘檢查一次，AI 處理卡片時每分鐘檢查。`, `Currently checking every ${current.pollMinutes === 1 ? 'minute' : current.pollMinutes + ' minutes'}, and every minute while an agent works on a card.`)}
          error={minutes === null ? t('請輸入 1 到 1440 的整數。', 'Enter a whole number from 1 to 1440.') : undefined}>
          <Row gap="xs">
            <Input label={intervalLabel} labelHidden value={interval} invalid={minutes === null}
              disabled={working} onChange={value => set(pollDraft, value)} onSubmit={saveInterval} />
            <Button disabled={working || minutes === null || minutes === current.pollMinutes}
              onPress={() => saveInterval(interval)}>{t('套用間隔', 'Apply interval')}</Button>
          </Row>
        </Field>
        <Text size="sm">{current.server ? current.server + '/mcp' : '—'}</Text>
        <Row gap="xs" wrap>
          <Badge tone={current.connection.state === 'ok' && current.lastPollAt ? 'success' : 'warning'}>
            {current.connection.state === 'ok' && current.lastPollAt ? t('輪詢中', 'Polling') : t('尚未連線', 'Not connected')}
          </Badge>
          {current.lastPollAt ? <Text size="xs">{t('上次成功', 'Last success')}</Text> : null}
          {current.lastPollAt ? <RelativeTime at={current.lastPollAt} muted /> : null}
        </Row>
      </Stack>
      <Field label={t('外掛連線 API Key', 'Plugin API key')} description={t('請在 Fixly 的「我的 API Key」自行建立。用於讀取專案、卡片及輪詢事件，儲存在這台電腦的系統金鑰庫。', 'Create this under My API keys in Fixly. The plugin stores it in the system keyring to read projects and cards and poll for events.')}>
        {current.hasToken ? (
          <Row gap="xs" align="center">
            <Badge tone="success">{t('已設定', 'Configured')}</Badge>
            <Button variant="ghost" tone="danger" disabled={working} onPress={() => set(confirmAction, 'token')}>{t('移除權杖', 'Remove token')}</Button>
          </Row>
        ) : (
          <Row gap="xs">
            <Input
              label={t('外掛連線 API Key', 'Plugin API key')}
              labelHidden
              type="password"
              value={read(tokenDraft)}
              placeholder="fixly_…"
              maxLength={80}
              disabled={!canEnterToken}
              onChange={(value) => set(tokenDraft, value)}
              onSubmit={saveToken}
            />
            <Button disabled={!canEnterToken} onPress={saveToken}>{t('驗證並儲存', 'Verify and save')}</Button>
          </Row>
        )}
      </Field>
      {!current.secretsAvailable ? (
        <Callout tone="warning" title={t('無法保存權杖', 'Cannot save token')}>
          <Text size="sm">{t('這台電腦沒有可用的系統金鑰庫，外掛不會用明文保存權杖。', 'The system keyring is unavailable. Fixly will not save tokens in plain text.')}</Text>
        </Callout>
      ) : null}
      {current.connection.state === 'ok' && current.connection.login ? (
        <Text muted size="sm">{t(`已連線，Fixly 身分：${current.connection.login}`, `Connected as ${current.connection.login}`)}</Text>
      ) : null}
      {current.server ? (
        <Row>
          <Button variant="ghost" tone="danger" icon="delete" disabled={working} onPress={() => set(confirmAction, 'server')}>{t('清除這個網址的連線設定', 'Forget this server')}</Button>
        </Row>
      ) : null}

      {pending === 'token' || pending === 'server' ? (
        <Callout tone="warning" title={pending === 'token' ? t('移除外掛權杖？', 'Remove the plugin token?') : t('清除網址、權杖、專案對應與紀錄？', 'Clear the URL, token, mappings and history?')}>
          <Text size="sm">{t('會自動移除下列主機上指向目前網址的使用者層級 Fixly MCP 和權杖副本，包含手動加入的同網址設定。請另到 Fixly 撤銷舊權杖。', 'This also removes user-scope Fixly MCP entries and token copies for this URL on the hosts below, including manually configured matches. Revoke the old token in Fixly separately.')}</Text>
          <Row gap="xs" wrap>
            <Button variant="ghost" onPress={() => set(confirmAction, null)}>{t('取消', 'Cancel')}</Button>
            <Button disabled={working} tone="danger" onPress={() => {
              set(confirmAction, null)
              clearCredentials(pending === 'server')
            }}>{t('確認並自動清理', 'Confirm and clean up')}</Button>
          </Row>
        </Callout>
      ) : null}
      {read(busy) === 'cleanup' ? <Spinner label={t('正在清理 Fixly MCP…', 'Cleaning up Fixly MCP…')} /> : null}
      <Heading level={3}>{t('agent 主機的 Fixly MCP', 'Fixly MCP on agent hosts')}</Heading>
      {current.server === 'https://fixly.ing' ? (
        <Callout title={t('用登入連接，不需金鑰', 'Connect by signing in, no key needed')}>
          <Text size="sm">{t('外掛已把 fixly 加入這台 Orca 的 MCP servers。到 Orca 的 Settings → MCP servers 登入一次，Orca 裡的代理開新對話後就能使用。已經登入的代理不必再做下面的設定。', 'The plugin added fixly to this Orca’s MCP servers. Sign in once under Settings → MCP servers in Orca; agents in Orca can use it from their next chat. Agents connected this way do not need the setup below.')}</Text>
          <Text size="sm">{t('Fixly 0.70 起，新登入會跟隨帳號現在及未來的專案權限。舊連線可在「我的 API Key」切換。新增專案不會自動派工。', 'From Fixly 0.70, new sign-ins follow current and future project access. Upgrade an older connection under My API keys. New projects do not enable automatic dispatch.')}</Text>
          <Button size="sm" icon="open-external" onPress={() => openInFixly(`${current.server}/account/keys`)}>{t('管理 MCP 連線', 'Manage MCP connections')}</Button>
        </Callout>
      ) : null}
      <Text muted size="sm">{t('開著這個畫面時會自動檢查：本機約每 5 分鐘，遠端主機約每 15 分鐘。', 'Checked automatically while this view is open: this computer about every 5 minutes, remote hosts about every 15.')}</Text>
      <Text muted size="sm">{t('使用同一把 API Key。若原本只有唯讀權限，請先到 Fixly「我的 API Key」啟用 MCP 共用。只在信任的主機上設定。', 'Use the same API key. For read-only keys, first enable MCP sharing under My API keys in Fixly. Only configure trusted hosts.')}</Text>
      {current.hosts.map((host) => HostRow(host, working || serverValue !== current.serverInput, current.hasToken))}
      {current.server ? (
        <Row gap="xs" align="center" wrap>
          <Button size="sm" variant="outline" onPress={() => openInFixly(`${current.server}/guide/mcp`)}>{t('查看設定教學', 'Setup guide')}</Button>
          <Text muted size="sm">{t('在 Fixly 網站查看各代理的其他連接方式。', 'See other ways to connect each agent on the Fixly site.')}</Text>
        </Row>
      ) : null}
      <Text muted size="sm">{t('各 Fixly 專案的 Orca 專案、agent、模型與權限在「專案」分頁設定。', 'Choose the Orca project, agent, model and permissions for each Fixly project in Projects.')}</Text>
    </Stack>
  )
}

export default function Panel() {
  const current = read(state)
  const message = read(notice)
  if (read(workerUnavailable)) return <Stack gap="sm">
    <Callout tone="warning" title={t('無法連上 Fixly 背景程式', 'Cannot reach the Fixly worker')}>
      <Text size="sm">{t('請到 Orca 設定 → 外掛，確認 Fixly 已核准並啟用，再重新連線。', 'Check that Fixly is approved and enabled in Orca Settings → Plugins, then reconnect.')}</Text>
    </Callout>
    <Button onPress={() => void requestState()}>{t('重新連線', 'Reconnect')}</Button>
  </Stack>
  if (!current || (current.syncing && current.connection.checkedAt === null)) return <Stack gap="sm">
    <Spinner label={t('正在同步 Fixly…', 'Syncing Fixly…')} />
    <Button size="sm" onPress={() => void requestState()}>{t('重新讀取狀態', 'Check status')}</Button>
  </Stack>
  const connection = current.connection
  const { ids } = shownProjects(current)
  const work = shownWork(current, ids)
  const openCount = current.projects.reduce(
    (sum, project) => sum + (project.orcaProjectKey && (!ids || ids.has(project.projectId)) ? project.cards.length : 0),
    0
  )
  const opened = read(settingsOpen)
  const shownTab = TABS.has(read(tab)) ? read(tab) : 'queue'
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>Fixly</Heading>
        <Row gap="xs" align="center">
          <Button size="sm" variant="ghost" onPress={() => {
            set(language, panelLocale() !== 'zh-TW' ? 'zh-TW' : 'en')
            set(notice, null)
          }}>{panelLocale() !== 'zh-TW' ? '繁中' : 'English'}</Button>
          <IconButton icon="refresh" label={t('重新整理', 'Refresh')} disabled={Boolean(read(busy))} onPress={refresh} />
          <IconButton
            icon="settings"
            label={t('設定', 'Settings')}
            tooltip={opened ? t('關閉設定', 'Close settings') : t('設定：Fixly 網址、權杖與 MCP', 'Settings · Fixly URL, token and MCP')}
            variant={opened ? 'solid' : 'ghost'}
            onPress={() => { set(confirmAction, null); set(setupTarget, null); set(pollDraft, null); set(settingsOpen, !opened); refreshHosts() }}
          />
        </Row>
      </Row>
      {current.syncing ? <Text size="xs" muted>{t('正在背景同步，完成後自動更新。', 'Syncing in the background. This panel updates automatically.')}</Text> : null}
      {connection.state === 'error' ? (
        <Callout tone="danger" title={t('無法連線到 Fixly', 'Cannot connect to Fixly')}>
          <Text size="sm">{connection.message ? diagnostic(connection.message) : t('請檢查網址與權杖。', 'Check your URL and token.')}</Text>
        </Callout>
      ) : null}
      {current.staleChats ? (
        <Callout tone="warning" title={t('這些 AI 對話需要重新開啟', 'Reopen these AI chats')}>
          <Text size="sm">{t('外掛停用後再啟用，Orca 會換掉 Fixly 連線。下列對話在那之前就開著，可能無法再讀取卡片或送驗：', 'Orca replaced the Fixly connection because the plugin was turned off and on. These chats were already open and may no longer read cards or submit work:')}</Text>
          {current.staleChats.titles.map((title, index) => <Text key={`stale-${index}`} size="sm" weight="medium">{title}</Text>)}
          <Text size="sm">{t('請先到 Orca 的 Settings → MCP servers 登入 Fixly，再關閉原對話，在同一個工作區開新的對話。Claude Code 可在新對話輸入 /resume 接回原本的內容。', 'First sign in to Fixly under Orca Settings → MCP servers. Then close the chat and open a new one in the same workspace. In Claude Code, enter /resume in the new chat to continue the earlier conversation.')}</Text>
          <Row><Button size="sm" variant="ghost" disabled={Boolean(read(busy))} onPress={() => void act('stale', () => plugin.request('fixly.dismissStaleChats'))}>{t('知道了', 'Got it')}</Button></Row>
        </Callout>
      ) : null}
      {message ? (
        <Callout tone={message.ok ? 'success' : 'danger'}>
          <Text size="sm">{diagnostic(message.text)}</Text>
        </Callout>
      ) : null}
      {opened ? SettingsView(current) : null}
      {opened ? null : ProjectPicker(current)}
      {opened ? null : (
      <Tabs label="Fixly" value={shownTab} onChange={(value) => set(tab, value)}>
        <Tab value="queue" label={t(`開啟（${openCount}）`, `Open (${openCount})`)}>
          {QueueTab(current)}
        </Tab>
        <Tab value="runs" label={t(`處理中（${work.board.length}）`, `In progress (${work.board.length})`)}>
          {RunsTab(work)}
        </Tab>
        <Tab value="review" label={t(`待驗收（${work.review.length}）`, `Review (${work.review.length})`)}>
          {ReviewTab(work.review)}
        </Tab>
        <Tab value="projects" label={t('專案', 'Projects')}>
          {ProjectsTab(current)}
        </Tab>
      </Tabs>
      )}
    </Stack>
  )
}
