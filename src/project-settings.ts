// Per-project agent settings: which agent works on a Fixly project's cards,
// with what model, effort and permissions, how it finishes, and whether new
// cards start by themselves. Kept in the plugin's storage per Fixly server and
// project id; anything read back is checked again before use.
import { validEffort, validModel, type AgentChoice, type PermissionMode } from './launch.ts'
import { DEFAULT_MAX_WAIT_MINUTES, validWait } from './protocol.ts'
import type { Finish } from './prompt.ts'
import { DEFAULT_COLLECT_SECONDS, validCollectSeconds, type AgentName, type BotRoute, type ProjectSettings, type ProjectSettingsChange } from './protocol.ts'

/** New projects group cards unless the owner chooses another dispatch route. */
export function defaultProjectSettings(): ProjectSettings {
  return {
    agent: 'claude',
    choices: { claude: { model: '', effort: '' }, codex: { model: '', effort: '' } },
    finish: 'comment',
    permissions: 'auto',
    batch: true,
    collectSeconds: DEFAULT_COLLECT_SECONDS,
    maxWaitMinutes: DEFAULT_MAX_WAIT_MINUTES,
    reuseBatch: true,
    autoStart: true
  }
}

export function copySettings(settings: ProjectSettings): ProjectSettings {
  return {
    ...settings,
    ...(settings.bot ? { bot: { ...settings.bot, members: [...settings.bot.members] } } : {}),
    choices: { claude: { ...settings.choices.claude }, codex: { ...settings.choices.codex } }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const BOT_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i

export function botId(value: unknown): value is string {
  return typeof value === 'string' && BOT_ID.test(value)
}

function botRoute(value: unknown): BotRoute | null {
  if (!isRecord(value) || (value.mode !== 'single' && value.mode !== 'team')) return null
  if (value.lead !== '' && !botId(value.lead)) return null
  const members = value.members
  if (!Array.isArray(members) || members.length > 8 || !members.every(botId) ||
      new Set(members).size !== members.length || members.includes(value.lead) ||
      (value.mode === 'single' && members.length)) return null
  return { mode: value.mode, lead: value.lead, members: [...members] }
}

function agentName(value: unknown): AgentName | null {
  return value === 'claude' || value === 'codex' ? value : null
}

function finishMode(value: unknown): Finish | null {
  return value === 'comment' || value === 'resolve' ? value : null
}

function permissionMode(value: unknown): PermissionMode | null {
  return value === 'auto' || value === 'manual' || value === 'inherit' ? value : null
}

function readChoice(value: unknown): AgentChoice {
  const model = isRecord(value) && typeof value.model === 'string' ? value.model.trim() : ''
  const effort = isRecord(value) ? value.effort : ''
  return { model: validModel(model) ? model : '', effort: validEffort(effort) ? effort : '' }
}

/** One stored entry, with anything unknown or unsafe replaced by the default. */
export function readSettings(value: unknown): ProjectSettings {
  const base = defaultProjectSettings()
  if (!isRecord(value)) return base
  const choices = isRecord(value.choices) ? value.choices : {}
  return {
    // A damaged route must never fall back to launching a different agent.
    ...(value.bot !== undefined ? { bot: botRoute(value.bot) ?? { mode: 'single' as const, lead: '', members: [] } } : {}),
    batch: value.batch === true,
    // Version 0.30 always wrote 60 for its default fixed interval. Upgrade
    // that default once, and keep custom intervals and new explicit choices.
    collectSeconds: validCollectSeconds(value.collectSeconds) && !(value.maxWaitMinutes === undefined && value.collectSeconds === 60)
      ? value.collectSeconds : DEFAULT_COLLECT_SECONDS,
    maxWaitMinutes: validWait(value.maxWaitMinutes) ? value.maxWaitMinutes : DEFAULT_MAX_WAIT_MINUTES,
    reuseBatch: typeof value.reuseBatch === 'boolean' ? value.reuseBatch : true,
    agent: agentName(value.agent) ?? base.agent,
    choices: { claude: readChoice(choices.claude), codex: readChoice(choices.codex) },
    finish: finishMode(value.finish) ?? base.finish,
    permissions: permissionMode(value.permissions) ?? base.permissions,
    ...(value.dailyReview === true && botRoute(value.bot)?.lead ? { dailyReview: true } : {}),
    ...(value.supervise === true && botRoute(value.bot)?.lead ? { supervise: true } : {}),
    ...(value.merge === true && value.bot === undefined ? { merge: true } : {}),
    autoStart: typeof value.autoStart === 'boolean' ? value.autoStart : base.autoStart
  }
}

/** Everything stored for one server, by Fixly project id; null when nothing was ever stored (before 0.7.0). */
export function readAllSettings(value: unknown): Record<string, ProjectSettings> | null {
  if (!isRecord(value)) return null
  const all: Record<string, ProjectSettings> = {}
  for (const [projectId, entry] of Object.entries(value)) {
    if (/^\d{1,9}$/.test(projectId)) all[projectId] = readSettings(entry)
  }
  return all
}

/** The settings after a change, or why the change is refused. */
export function applyChange(settings: ProjectSettings, change: unknown): { ok: true; settings: ProjectSettings } | { ok: false; reason: string } {
  if (!isRecord(change)) return { ok: false, reason: '設定格式不正確。' }
  const next = copySettings(settings)
  if (change.batch !== undefined) {
    if (typeof change.batch !== 'boolean') return { ok: false, reason: '派工方式不正確。' }
    next.batch = change.batch
  }
  if (change.collectSeconds !== undefined) {
    if (!validCollectSeconds(change.collectSeconds)) return { ok: false, reason: '收集時間須為 1 至 600 秒的整數。' }
    next.collectSeconds = change.collectSeconds
  }
  if (change.reuseBatch !== undefined) {
    if (typeof change.reuseBatch !== 'boolean') return { ok: false, reason: '沿用批次設定不正確。' }
    next.reuseBatch = change.reuseBatch
  }
  if (change.maxWaitMinutes !== undefined) {
    if (!validWait(change.maxWaitMinutes)) return { ok: false, reason: '最長等待須為 1 至 1440 分鐘的整數。' }
    next.maxWaitMinutes = change.maxWaitMinutes
  }
  if ((next.collectSeconds ?? DEFAULT_COLLECT_SECONDS) > (next.maxWaitMinutes ?? DEFAULT_MAX_WAIT_MINUTES) * 60)
    return { ok: false, reason: '最長等待不得短於閒置時間。' }
  if (change.bot === null) delete next.bot
  else if (change.bot !== undefined) {
    const route = botRoute(change.bot)
    if (!route) return { ok: false, reason: '請檢查主控 Bot 與協作成員，成員不得重複。' }
    next.bot = route
  }
  if (change.agent !== undefined) {
    const agent = agentName(change.agent)
    if (!agent) return { ok: false, reason: '不支援這個 agent。' }
    if (!change.bot) delete next.bot
    next.agent = agent
  }
  if (change.finish !== undefined) {
    const finish = finishMode(change.finish)
    if (!finish) return { ok: false, reason: '完成方式不正確。' }
    next.finish = finish
  }
  if (change.permissions !== undefined) {
    const permissions = permissionMode(change.permissions)
    if (!permissions) return { ok: false, reason: '權限設定不正確。' }
    next.permissions = permissions
  }
  if (!next.bot || change.bot !== undefined) {
    delete next.supervise
    delete next.dailyReview
  }
  if (change.dailyReview !== undefined) {
    if (typeof change.dailyReview !== 'boolean' || (change.dailyReview && !next.bot?.lead)) {
      return { ok: false, reason: '巡檢需要指定負責 Bot。' }
    }
    if (change.dailyReview) next.dailyReview = true
    else delete next.dailyReview
  }
  if (change.supervise !== undefined) {
    if (typeof change.supervise !== 'boolean' || (change.supervise && !next.bot?.lead)) {
      return { ok: false, reason: '定時續辦需要指定負責 Bot。' }
    }
    if (change.supervise) next.supervise = true
    else delete next.supervise
  }
  if (next.bot) delete next.merge
  if (change.merge !== undefined) {
    if (typeof change.merge !== 'boolean' || (change.merge && next.bot)) return { ok: false, reason: '自動合併不適用於 Bot 派工。' }
    if (change.merge) next.merge = true
    else delete next.merge
  }
  if (change.autoStart !== undefined) {
    if (typeof change.autoStart !== 'boolean') return { ok: false, reason: '自動開工設定不正確。' }
    next.autoStart = change.autoStart
  }
  if (change.choice !== undefined) {
    const choice = change.choice as ProjectSettingsChange['choice']
    const agent = isRecord(choice) ? agentName(choice.agent) : null
    if (!choice || !agent) return { ok: false, reason: '不支援這個 agent。' }
    if (choice.model !== undefined) {
      const model = typeof choice.model === 'string' ? choice.model.trim() : null
      if (model === null || (model !== '' && !validModel(model))) {
        return { ok: false, reason: '模型名稱只能使用英文字母、數字與 . _ : / - [ ]，最多 100 個字元。' }
      }
      next.choices[agent].model = model
    }
    if (choice.effort !== undefined) {
      if (choice.effort !== '' && !validEffort(choice.effort)) return { ok: false, reason: '思考能力設定不正確。' }
      next.choices[agent].effort = choice.effort
    }
  }
  return { ok: true, settings: next }
}

/** The model and reasoning effort the project's agent starts with. */
export function choiceOf(settings: ProjectSettings): AgentChoice {
  const choice = settings.choices[settings.agent]
  return { model: choice.model, effort: validEffort(choice.effort) ? choice.effort : '' }
}
