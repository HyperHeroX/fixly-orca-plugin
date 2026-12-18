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
import type {
  AgentName,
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
/** The tab shown: `queue`, `runs` or `projects`. Before 0.7.0 `settings` was a tab too; it now falls back to `queue`. */
const tab = atom('tab', 'queue', { persist: 'plugin' })
const TABS = new Set(['queue', 'runs', 'projects'])
/** The connection and MCP settings are open in place of the tabs (the gear button); remembered like the tab. */
const settingsOpen = atom('settingsOpen', false, { persist: 'plugin' })
/** The Fixly project open in the 專案 tab: 0 opens the first one, null none. */
const openProject = atom<number | null>('openProject', 0, { persist: 'plugin' })
const notice = atom<{ ok: boolean; text: string } | null>(null)
/** The action in progress, so a second press waits for the first. */
const busy = atom<string | null>(null)
const serverDraft = atom<string | null>(null)
/** A model name being typed, per project and agent, and whether "其他模型" is open while nothing is saved yet. */
const modelDraft = atom<Record<string, string>>({})
const customModel = atom<Record<string, boolean>>({})
/** The project mapping choice for "don't list this project"; Orca's Select needs a non-empty value. */
const NOT_MAPPED = '__none__'
/** Never persisted: the token goes straight to the worker and Orca's encrypted secrets. */
const tokenDraft = atom('')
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
    set(state, outcome.state)
    if (outcome.message) set(notice, { ok: outcome.ok, text: outcome.message })
    return outcome.ok
  } catch {
    set(notice, { ok: false, text: '外掛沒有回應，請稍後再試。' })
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

function startCard(projectId: number, cardId: number, key: string | null): void {
  void act(`start:${projectId}:${cardId}`, () => plugin.request('fixly.start', { projectId, cardId }, { timeoutMs: 120_000 })).then(
    (ok) => {
      if (ok) {
        set(tab, 'runs')
        set(notice, { ok: true, text: `已為卡片 ${cardNumber(key, cardId)} 建立工作區並啟動 agent。` })
      }
    }
  )
}

function startAll(projectId: number): void {
  void act(`all:${projectId}`, () => plugin.request('fixly.startAll', { projectId }, { timeoutMs: 120_000 }))
}

function hostMcp(host: string, setup: boolean): void {
  void act(`mcp:${host}`, () =>
    plugin.request(setup ? 'fixly.mcpSetup' : 'fixly.mcpCheck', { host }, { timeoutMs: 120_000 })
  )
}

function openInFixly(url: string): void {
  const current = read(state)
  // Only ever open pages of the configured Fixly site.
  if (!url || !current?.server || !url.startsWith(`${current.server}/`)) return
  void shell.openExternal(url).catch(() => set(notice, { ok: false, text: '無法開啟瀏覽器。' }))
}

function saveServer(): void {
  const current = read(state)
  const value = read(serverDraft) ?? current?.serverInput ?? ''
  void act('server', () => plugin.request('fixly.setServer', { url: value })).then((ok) => {
    if (ok) set(serverDraft, null)
  })
}

function saveToken(): void {
  const value = read(tokenDraft).trim()
  if (!value) return
  void act('token', () => plugin.request('fixly.setToken', { token: value })).then((ok) => {
    if (ok) {
      set(tokenDraft, '')
      set(notice, { ok: true, text: '權杖已驗證並保存在這台電腦的系統金鑰庫。' })
    }
  })
}

function clearToken(): void {
  void act('token', () => plugin.request('fixly.clearToken')).then((ok) => {
    if (ok) set(notice, { ok: true, text: '已移除這個網址的權杖。' })
  })
}

function forgetServer(): void {
  void act('server', () => plugin.request('fixly.forgetServer')).then((ok) => {
    if (ok) {
      set(serverDraft, null)
      set(notice, { ok: true, text: '已清除 Fixly 連線設定：網址、權杖、專案對應與紀錄。' })
    }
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
    note: focused?.label ? `目前工作區（${focused.label}）沒有對應的 Fixly 專案，顯示全部專案。` : null
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('fixly.state', (next) => set(state, next)),
    // Orca sends the current workspace first, then each change of focus.
    on('workspace.changed', ({ context }) => updateFocus(context?.workspaceId ?? null))
  )
  void plugin
    .request('fixly.state')
    .then((next) => set(state, next))
    .catch(() => set(notice, { ok: false, text: '外掛的背景程式沒有回應。' }))
}

const RUN_LABELS: Record<RunState, { text: string; tone: 'neutral' | 'accent' | 'warning' | 'success' }> = {
  starting: { text: '啟動中', tone: 'neutral' },
  working: { text: '處理中', tone: 'accent' },
  blocked: { text: '需要你回應', tone: 'warning' },
  waiting: { text: '需要你回應', tone: 'warning' },
  done: { text: '已完成', tone: 'success' }
}

function CardRow(project: QueueProject, card: QueueCard, disabled: boolean) {
  const pending = read(busy) === `start:${project.projectId}:${card.id}`
  return (
    <Box key={`card-${project.projectId}-${card.id}`} border radius="md" padding="sm">
      <Stack gap="xs">
        <Text weight="medium">{card.title || '未命名卡片'}</Text>
        <Row gap="xs" wrap align="center">
          {card.queued ? <Badge tone="accent">排隊中</Badge> : null}
          {card.listName ? <Badge>{card.listName}</Badge> : null}
          <Text muted size="xs">{cardNumber(card.key, card.id)}</Text>
          {card.created ? <RelativeTime at={card.created} muted /> : null}
          {card.attachments > 0 ? <Text muted size="xs">{`附件 ${card.attachments}`}</Text> : null}
          {card.comments > 0 ? <Text muted size="xs">{`留言 ${card.comments}`}</Text> : null}
        </Row>
        <Row gap="xs" wrap>
          <Button
            size="sm"
            icon="agent"
            disabled={disabled || !project.orcaProjectKey || project.orcaProjectMissing}
            onPress={() => startCard(project.projectId, card.id, card.key)}
          >
            {pending ? '建立中…' : '交給 agent'}
          </Button>
          <Button size="sm" variant="ghost" icon="open-external" onPress={() => openInFixly(card.url)}>
            在 Fixly 開啟
          </Button>
        </Row>
      </Stack>
    </Box>
  )
}

function ProjectPicker(current: PanelState) {
  const mapped = current.projects.filter((project) => project.orcaProjectKey)
  if (mapped.length < 2) return null
  const focused = read(focus)
  const options = [
    { value: VIEW_AUTO, label: focused?.label ? `跟隨目前工作區（${focused.label}）` : '跟隨目前工作區' },
    { value: VIEW_ALL, label: '全部專案' },
    ...mapped.map((project) => ({ value: String(project.projectId), label: `${project.name}（${project.cards.length}）` }))
  ]
  const choice = read(view)
  return (
    <Select
      label="顯示專案"
      value={options.some((option) => option.value === choice) ? choice : VIEW_ALL}
      options={options}
      onChange={(value) => set(view, value)}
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
    return <EmptyState icon="settings" title="尚未連線到 Fixly" description="按右上角的「設定」輸入 Fixly 網址與 API 權杖。" />
  }
  if (current.projects.length === 0) {
    return <EmptyState icon="bug" title="沒有可用的專案" description="這個權杖所屬的帳號還不是任何 Fixly 專案的成員。" />
  }
  return (
    <Stack gap="md">
      {mapped.some((project) => project.settings.autoStart) ? (
        <Text muted size="sm">{`開啟自動交給 agent 的專案，新卡片會自動開始，最多同時 ${current.maxAgents} 個；其餘排隊等候。`}</Text>
      ) : null}
      {shown.note ? <Text muted size="sm">{shown.note}</Text> : null}
      {unmapped > 0 ? (
        <Callout tone="neutral" icon="info">
          <Text size="sm">{`有 ${unmapped} 個 Fixly 專案還沒指定 Orca 專案，到「專案」分頁選擇後才會列出它們的卡片。`}</Text>
        </Callout>
      ) : null}
      {mapped.map((project) => (
        <Card key={`project-${project.projectId}`} title={project.name} description={project.orcaProjectLabel ?? undefined}>
          {project.orcaProjectMissing ? (
            <Callout tone="warning" title="找不到對應的 Orca 專案">
              <Text size="sm">主機可能未連線，或專案已在 Orca 移除、隱藏。到「專案」分頁重新選擇，或連上主機後重新整理。</Text>
            </Callout>
          ) : null}
          {project.cards.length === 0 ? (
            <Text muted size="sm">沒有等待處理的卡片。</Text>
          ) : (
            <Stack gap="sm">
            <Row>
              <Button
                size="sm"
                variant="outline"
                icon="play"
                disabled={disabled || !project.orcaProjectKey || project.orcaProjectMissing}
                onPress={() => startAll(project.projectId)}
              >
                {`全部交給 agent（${project.cards.filter((card) => !card.queued).length}）`}
              </Button>
            </Row>
            <Stack gap="sm">
              {project.cards.map((card) => (
                CardRow(project, card, disabled)
              ))}
            </Stack>
            </Stack>
          )}
        </Card>
      ))}
    </Stack>
  )
}

function RunRow(run: RunView) {
  // Running but not yet claimed in Fixly: the board still shows the card where it was.
  const unclaimed = !run.blocked && run.claimed === false && run.state !== 'done'
  const label = run.blocked
    ? { text: '無法處理', tone: 'warning' as const }
    : unclaimed && run.state === 'working'
      ? { text: '等待認領', tone: 'neutral' as const }
      : RUN_LABELS[run.state]
  return (
    <Box key={`run-${run.projectId}-${run.cardId}`} border radius="md" padding="sm">
      <Stack gap="xs">
        <Text weight="medium">{run.title || `卡片 ${cardNumber(run.key, run.cardId)}`}</Text>
        <Row gap="xs" wrap align="center">
          <Badge tone={label.tone}>{label.text}</Badge>
          {run.remote ? <Badge>遠端</Badge> : null}
          {run.isolation === 'folder' ? <Badge>資料夾</Badge> : null}
          <Text muted size="xs">{`${cardNumber(run.key, run.cardId)} · ${run.agent}${run.choice ? ` · ${run.choice}` : ''}`}</Text>
          <RelativeTime at={run.startedAt} muted />
        </Row>
        {run.blocked ? (
          <Text muted size="xs">
            agent 已在卡片說明原因並標記「無法處理」。發布者或管理員補充資訊或做出決定後，在 Fixly 按「恢復處理」，再開啟工作區請 agent 繼續。
          </Text>
        ) : null}
        {unclaimed && run.state !== 'starting' ? (
          <Text muted size="xs">
            agent 還沒在 Fixly 認領這張卡片，看板上的卡片也還沒移到「處理中」。一直沒有變化時，請開啟工作區查看：agent 可能在等你允許使用 Fixly 的工具，或還沒設定 Fixly 的 MCP。
          </Text>
        ) : null}
        <Row gap="xs" wrap>
          <Button
            size="sm"
            icon="folder"
            onPress={() => void act('open', () => plugin.request('fixly.openWorkspace', { projectId: run.projectId, cardId: run.cardId }))}
          >
            開啟工作區
          </Button>
          <Button size="sm" variant="ghost" icon="open-external" onPress={() => openInFixly(run.url)}>
            在 Fixly 開啟
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon="close"
            onPress={() => void act('forget', () => plugin.request('fixly.forgetRun', { projectId: run.projectId, cardId: run.cardId }))}
          >
            移除紀錄
          </Button>
        </Row>
      </Stack>
    </Box>
  )
}

function shownRuns(current: PanelState): RunView[] {
  const { ids } = shownProjects(current)
  return ids ? current.runs.filter((run) => ids.has(run.projectId)) : current.runs
}

function RunsTab(current: PanelState) {
  const runs = shownRuns(current)
  if (runs.length === 0) {
    return <EmptyState icon="agent" title="還沒有交給 agent 的卡片" description="在「待處理」按「交給 agent」後，會在這裡看到進度。" />
  }
  return (
    <Stack gap="sm">
      {runs.map((run) => (
        RunRow(run)
      ))}
    </Stack>
  )
}

const HOST_STATUS: Record<HostView['status'], { text: string; tone: 'neutral' | 'success' | 'warning' | 'danger' }> = {
  unknown: { text: '未檢查', tone: 'neutral' },
  checking: { text: '處理中…', tone: 'neutral' },
  ok: { text: '已連線', tone: 'success' },
  failed: { text: '連不上 Fixly', tone: 'danger' },
  missing: { text: '未設定', tone: 'warning' },
  other: { text: '指向其他網址', tone: 'warning' },
  error: { text: '無法處理', tone: 'danger' }
}

function HostRow(host: HostView, disabled: boolean) {
  const status = HOST_STATUS[host.status]
  return (
    <Box key={`host-${host.key}`} border radius="md" padding="sm">
      <Stack gap="xs">
        <Row justify="between" align="center" wrap>
          <Text weight="medium">{host.label}</Text>
          <Badge tone={status.tone}>{status.text}</Badge>
        </Row>
        {host.detail ? <Text muted size="xs">{host.detail}</Text> : null}
        <Row gap="xs">
          <Button size="sm" variant="ghost" disabled={disabled || host.status === 'checking'} onPress={() => hostMcp(host.key, false)}>
            檢查
          </Button>
          <Button size="sm" disabled={disabled || host.status === 'checking'} onPress={() => hostMcp(host.key, true)}>
            設定 Fixly MCP
          </Button>
        </Row>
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

const EFFORT_LABELS: Record<string, string> = {
  low: '低（low）',
  medium: '中（medium）',
  high: '高（high）',
  xhigh: '很高（xhigh）',
  max: '最高（max）'
}

function saveModel(projectId: number, agent: AgentName, value: string) {
  const model = value.trim()
  if (model && !validModel(model)) {
    set(notice, { ok: false, text: '模型名稱只能使用英文字母、數字與 . _ : / - [ ]，最多 100 個字元。' })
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
  const flags = agent === 'codex' ? '-m 與 -c model_reasoning_effort' : '--model 與 --effort'
  return (
    <Stack gap="xs">
      <Select
        label={`${name} 的模型`}
        value={other ? OTHER_MODEL : choice.model || AGENT_DEFAULT}
        options={[
          { value: AGENT_DEFAULT, label: `${name} 預設` },
          ...presets,
          { value: OTHER_MODEL, label: '其他模型…' }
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
            label="模型名稱"
            value={draft}
            placeholder={agent === 'codex' ? 'gpt-…' : 'claude-opus-5-5'}
            maxLength={100}
            disabled={disabled}
            onChange={(value) => set(modelDraft, { ...read(modelDraft), [draftKey]: value })}
            onSubmit={() => saveModel(project.projectId, agent, read(modelDraft)[draftKey] ?? draft)}
          />
          <Button disabled={disabled} onPress={() => saveModel(project.projectId, agent, read(modelDraft)[draftKey] ?? draft)}>
            儲存
          </Button>
        </Row>
      ) : null}
      <Select
        label={`${name} 的思考能力`}
        value={choice.effort || AGENT_DEFAULT}
        options={[
          { value: AGENT_DEFAULT, label: `${name} 預設` },
          ...EFFORTS.map((effort) => ({ value: effort, label: EFFORT_LABELS[effort] ?? effort }))
        ]}
        disabled={disabled}
        onChange={(value) => changeProject(project.projectId, { choice: { agent, effort: value === AGENT_DEFAULT ? '' : value } })}
      />
      <Text muted size="sm">{`為卡片啟動 ${name} 時以 ${flags} 指定，本機與 SSH 主機都適用；選「預設」時沿用 agent 自己的設定。思考能力越高越仔細，但較慢、用量也較多。`}</Text>
    </Stack>
  )
}

/** Orca projects to pick for a Fixly project, keeping a saved one Orca no longer lists. */
function orcaProjectOptions(current: PanelState, project: QueueProject) {
  const options = [
    { value: NOT_MAPPED, label: '不處理' },
    ...current.orcaProjects.map((item) => ({ value: item.key, label: item.label }))
  ]
  if (project.orcaProjectMissing && project.orcaProjectKey && !options.some((option) => option.value === project.orcaProjectKey)) {
    options.push({ value: project.orcaProjectKey, label: `${project.orcaProjectLabel ?? project.orcaProjectKey}（找不到）` })
  }
  return options
}

/** One line under a project's name: its role, waiting cards and where they are worked on. */
function projectSummary(project: QueueProject): string {
  const agent = project.settings.agent === 'codex' ? 'Codex' : 'Claude Code'
  const parts = [
    project.role,
    project.orcaProjectKey ? `${project.cards.length} 張待處理` : '不處理',
    project.orcaProjectKey ? (project.orcaProjectLabel ?? project.orcaProjectKey) : null,
    project.orcaProjectKey ? agent : null,
    project.orcaProjectKey && project.settings.autoStart ? '自動開工' : null
  ]
  return parts.filter((part): part is string => Boolean(part)).join(' · ')
}

function ProjectSettingsView(current: PanelState, project: QueueProject, working: boolean) {
  const settings = project.settings
  return (
    <Stack gap="sm">
      <Select
        label="處理它的 Orca 專案"
        value={project.orcaProjectKey ?? NOT_MAPPED}
        options={orcaProjectOptions(current, project)}
        disabled={working}
        onChange={(value) => mapProject(project.projectId, value)}
      />
      {project.orcaProjectMissing ? (
        <Callout tone="warning" title="找不到對應的 Orca 專案">
          <Text size="sm">主機可能未連線，或專案已在 Orca 移除、隱藏。重新選擇，或連上主機後重新整理。</Text>
        </Callout>
      ) : null}
      <Select
        label="處理卡片的 agent"
        value={settings.agent}
        options={[
          { value: 'claude', label: 'Claude Code' },
          { value: 'codex', label: 'Codex' }
        ]}
        disabled={working}
        onChange={(value) => changeProject(project.projectId, { agent: value === 'codex' ? 'codex' : 'claude' })}
      />
      {ModelSettings(current, project, working)}
      <Select
        label="agent 完成後"
        value={settings.finish}
        options={[
          { value: 'comment', label: '留言摘要，等人員結案' },
          { value: 'resolve', label: '直接結案（resolve_card）' }
        ]}
        disabled={working}
        onChange={(value) => changeProject(project.projectId, { finish: value === 'resolve' ? 'resolve' : 'comment' })}
      />
      <Select
        label="agent 的權限"
        value={settings.permissions}
        options={[
          { value: 'auto', label: '自動（auto mode：自動執行，擋下高風險與提示注入，建議）' },
          { value: 'manual', label: '每個動作都確認' },
          { value: 'inherit', label: '沿用 Orca 的 agent 參數' }
        ]}
        disabled={working}
        onChange={(value) =>
          changeProject(project.projectId, { permissions: value === 'inherit' ? 'inherit' : value === 'manual' ? 'manual' : 'auto' })
        }
      />
      {settings.permissions === 'inherit' ? (
        <Callout tone="warning" title="agent 可能不經確認就執行指令">
          <Text size="sm">如果 Orca 的 agent 參數含有略過權限的選項，卡片裡回報者寫的內容可能讓 agent 在你的電腦上直接執行指令。</Text>
        </Callout>
      ) : null}
      <Switch
        label="新卡片自動交給 agent"
        checked={settings.autoStart}
        disabled={working}
        onChange={(checked) => changeProject(project.projectId, { autoStart: checked })}
      />
    </Stack>
  )
}

/** Each Fixly project this account belongs to, with its own settings, and the settings every project shares. */
function ProjectsTab(current: PanelState) {
  const working = Boolean(read(busy))
  const chosen = read(openProject)
  const opened = chosen === 0 ? (current.projects[0]?.projectId ?? null) : chosen
  return (
    <Stack gap="md">
      <Heading level={3}>共用設定</Heading>
      <Switch
        label="列出遠端 Orca（SSH 主機）上的專案"
        checked={current.remoteProjects}
        disabled={working}
        onChange={(checked) => void settings.set('remoteProjects', checked)}
      />
      <Text muted size="sm">在 Orca 加入到 SSH 主機的專案存在該主機的遠端 Orca，外掛透過 Orca CLI 列出，標示為「遠端 Orca」。</Text>
      <Select
        label="最多同時處理的 agent 數"
        value={String(current.maxAgents)}
        options={[1, 2, 3, 4, 5, 6, 7, 8].map((count) => ({ value: String(count), label: String(count) }))}
        disabled={working}
        onChange={(value) => void settings.set('maxAgents', Number(value))}
      />
      <Text muted size="sm">所有專案合計的上限，超過的卡片排隊，前面的 agent 完成後自動接著開始。</Text>

      <Heading level={3}>Fixly 專案</Heading>
      {current.projects.length === 0 ? (
        <Text muted size="sm">
          {current.connection.state === 'ok'
            ? '這個權杖所屬的帳號還不是任何 Fixly 專案的成員。'
            : '連線成功後會列出這個權杖能存取的 Fixly 專案。按右上角的「設定」輸入網址與權杖。'}
        </Text>
      ) : (
        <Stack gap="sm">
          <Text muted size="sm">為每個專案選擇要在哪個 Orca 專案處理（選「不處理」就不會列出它的卡片），以及處理它的 agent。Git 專案會為每張卡片開新的分支與工作區；資料夾專案會直接在資料夾內處理，一次只處理一張。</Text>
          {current.projects.map((project) => (
            <Collapsible
              key={`project-settings-${project.projectId}`}
              title={project.name}
              description={projectSummary(project)}
              open={opened === project.projectId}
              onChange={(open) => set(openProject, open ? project.projectId : null)}
            >
              {ProjectSettingsView(current, project, working)}
            </Collapsible>
          ))}
        </Stack>
      )}

      <Callout tone="neutral" icon="info" title="安全說明">
        <Stack gap="xs">
          <Text size="sm">開啟「新卡片自動交給 agent」的專案，新卡片不需要人確認就會開工；其他專案只發出通知，按下「交給 agent」才會開工作區。</Text>
          <Text size="sm">卡片的標題與內容不會放進 agent 的指令，agent 會自行讀取並把它當成資料。</Text>
          <Text size="sm">為卡片啟動的 agent 預設保留權限確認：Orca 若設定略過權限（例如 --dangerously-skip-permissions），外掛會移除這個參數；遠端 Orca 的專案則由外掛自己組啟動指令。</Text>
          <Text size="sm">agent 需要在自己的 MCP 設定加入 Fixly，建議為 agent 另建一個權杖。</Text>
        </Stack>
      </Callout>
    </Stack>
  )
}

/** The connection to Fixly and the agent hosts' Fixly MCP: what the gear button opens. */
function SettingsView(current: PanelState) {
  const working = Boolean(read(busy))
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>設定</Heading>
        <IconButton icon="close" label="關閉設定" onPress={() => set(settingsOpen, false)} />
      </Row>
      <Field
        label="Fixly 網址"
        description="只接受 https（本機開發可用 http://localhost）。更換網址後需要重新輸入權杖。"
        error={current.serverProblem ?? undefined}
      >
        <Row gap="xs">
          <Input
            label="Fixly 網址"
            labelHidden
            value={read(serverDraft) ?? current.serverInput}
            placeholder="https://bug.example.com"
            maxLength={200}
            disabled={working}
            onChange={(value) => set(serverDraft, value)}
            onSubmit={saveServer}
          />
          <Button disabled={working} onPress={saveServer}>
            儲存
          </Button>
        </Row>
      </Field>

      <Field label="API 權杖" description="在 Fixly 管理頁建立。只保存在這台電腦的系統金鑰庫，也只會送往上面的網址。">
        {current.hasToken ? (
          <Row gap="xs" align="center">
            <Badge tone="success">已設定</Badge>
            <Button variant="ghost" tone="danger" disabled={working} onPress={clearToken}>
              移除權杖
            </Button>
          </Row>
        ) : (
          <Row gap="xs">
            <Input
              label="API 權杖"
              labelHidden
              type="password"
              value={read(tokenDraft)}
              placeholder="fixly_…"
              maxLength={80}
              disabled={working || !current.server}
              onChange={(value) => set(tokenDraft, value)}
              onSubmit={saveToken}
            />
            <Button disabled={working || !current.server} onPress={saveToken}>
              驗證並儲存
            </Button>
          </Row>
        )}
      </Field>
      {!current.secretsAvailable ? (
        <Callout tone="warning" title="無法保存權杖">
          <Text size="sm">這台電腦沒有可用的系統金鑰庫，外掛不會用明文保存權杖。</Text>
        </Callout>
      ) : null}
      {current.connection.state === 'ok' && current.connection.login ? (
        <Text muted size="sm">{`已連線，Fixly 身分：${current.connection.login}`}</Text>
      ) : null}
      {current.server ? (
        <Row>
          <Button variant="ghost" tone="danger" icon="delete" disabled={working} onPress={forgetServer}>
            清除這個網址的連線設定
          </Button>
        </Row>
      ) : null}

      <Heading level={3}>agent 主機的 Fixly MCP</Heading>
      <Text muted size="sm">agent 要用 Fixly 的 MCP 工具才能認領與回報卡片。按「設定」會用這個外掛的權杖，為該主機的 Claude Code 加入 Fixly MCP（存在該主機的 ~/.claude.json）；權杖不會出現在畫面或指令紀錄中。</Text>
      {current.hosts.map((host) => HostRow(host, working || !current.hasToken))}
      <Text muted size="sm">各 Fixly 專案的 Orca 專案、agent、模型與權限在「專案」分頁設定。</Text>
    </Stack>
  )
}

export default function Panel() {
  const current = read(state)
  const message = read(notice)
  if (!current) return <Spinner label="載入 Fixly 中" />
  const connection = current.connection
  const { ids } = shownProjects(current)
  const waiting = current.projects.reduce(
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
          <IconButton icon="refresh" label="重新整理" disabled={Boolean(read(busy))} onPress={refresh} />
          <IconButton
            icon="settings"
            label="設定"
            tooltip={opened ? '關閉設定' : '設定：Fixly 網址、權杖與 MCP'}
            variant={opened ? 'solid' : 'ghost'}
            onPress={() => set(settingsOpen, !opened)}
          />
        </Row>
      </Row>
      {connection.state === 'error' ? (
        <Callout tone="danger" title="無法連線到 Fixly">
          <Text size="sm">{connection.message ?? '請檢查網址與權杖。'}</Text>
        </Callout>
      ) : null}
      {message ? (
        <Callout tone={message.ok ? 'success' : 'danger'}>
          <Text size="sm">{message.text}</Text>
        </Callout>
      ) : null}
      {opened ? SettingsView(current) : null}
      {opened ? null : ProjectPicker(current)}
      {opened ? null : (
      <Tabs label="Fixly" value={shownTab} onChange={(value) => set(tab, value)}>
        <Tab value="queue" label={`待處理（${waiting}）`}>
          {QueueTab(current)}
        </Tab>
        <Tab value="runs" label={`處理中（${shownRuns(current).filter((run) => run.state !== 'done' || run.blocked).length}）`}>
          {RunsTab(current)}
        </Tab>
        <Tab value="projects" label="專案">
          {ProjectsTab(current)}
        </Tab>
      </Tabs>
      )}
    </Stack>
  )
}
