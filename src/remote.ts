// Projects on paired remote Orca servers ("environments"), reached through the
// `orca` CLI. Orca adds a project on an SSH host to the Orca server running on
// that host, and Orca 1.4.301's plugin API lists and creates workspaces only
// on this computer, so remote projects go through the CLI's --environment.
//
// Every call runs the CLI directly, never through a shell, with arguments
// built from ids Orca itself reported. Nothing secret is passed. The agent is
// started with a command this plugin builds (src/launch.ts), not with the
// remote Orca's own agent arguments, which may switch permission checks off.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { shellQuote, validModel } from './launch.ts'
import type { ModelOption } from './protocol.ts'

/** Runs `orca <args> --json` and resolves with its `result`. */
export type CliRun = (args: string[], timeoutMs?: number) => Promise<unknown>

export class RemoteError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RemoteError'
  }
}

export interface RemoteProject {
  environmentId: string
  environmentName: string
  repoId: string
  name: string
  kind: 'git' | 'folder'
  path: string
}

export interface RemoteWorktree {
  id: string
  path: string
  branch: string
}

const ENVIRONMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** An id or path from Orca, usable as one CLI argument: no control characters, bounded. */
function safeText(value: unknown, max = 500): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : null
}

/** The CLI shipped with the Orca that runs this worker. */
export function orcaCliPath(runtime = process, exists = existsSync): string | null {
  const dir = path.dirname(runtime.execPath)
  const cli = runtime.platform === 'win32' ? 'orca.exe' : 'orca'
  // Orca 1.4.321 runs plugins from resources/runtime/bun-aot instead of
  // the desktop executable. Only ascend from that known host layout.
  const resources = path.dirname(path.dirname(dir))
  const candidates = [
    runtime.env.ORCA_CLI_COMMAND,
    dir === path.join(resources, 'runtime', 'bun-aot') ? path.join(resources, 'bin', cli) : null,
    path.join(dir, 'resources', 'bin', cli),
    path.join(dir, '..', 'Resources', 'bin', 'orca')
  ]
  return candidates.find((candidate): candidate is string => Boolean(candidate && exists(candidate))) ?? null
}

/**
 * The models Codex offers on this computer, from its own model cache, for the
 * model picker. Empty when Codex is not set up here; models hidden in Codex's
 * own picker are left out.
 */
export function codexModels(): ModelOption[] {
  const home = process.env.CODEX_HOME || (process.env.USERPROFILE || process.env.HOME ? path.join(process.env.USERPROFILE || process.env.HOME || '', '.codex') : '')
  if (!home) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path.join(home, 'models_cache.json'), 'utf8'))
  } catch {
    return []
  }
  const list = Array.isArray(parsed) ? parsed : (parsed as { models?: unknown } | null)?.models
  if (!Array.isArray(list)) return []
  const options: ModelOption[] = []
  for (const entry of list as Array<Record<string, unknown> | null>) {
    const slug = entry?.slug
    if (typeof slug !== 'string' || !validModel(slug) || entry?.visibility === 'hide') continue
    if (options.some((option) => option.value === slug)) continue
    const name = typeof entry?.display_name === 'string' ? entry.display_name.trim().slice(0, 60) : ''
    options.push({ value: slug, label: name || slug })
    if (options.length >= 30) break
  }
  return options
}

export function cliRunner(file: string): CliRun {
  return (args, timeoutMs = 60_000) =>
    new Promise((resolve, reject) => {
      execFile(
        file,
        [...args, '--json'],
        { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
        (error, stdout) => {
          let parsed: unknown
          try {
            parsed = JSON.parse(stdout)
          } catch {
            reject(new RemoteError(error ? 'Orca CLI 沒有回應。' : 'Orca CLI 的回應無法解讀。'))
            return
          }
          if (isRecord(parsed) && parsed.ok === true) {
            resolve(parsed.result)
            return
          }
          const message =
            isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string'
              ? parsed.error.message
              : 'Orca CLI 執行失敗。'
          reject(new RemoteError(message.slice(0, 200)))
        }
      )
    })
}

/** Every project on every paired remote Orca that answers; an unreachable one is skipped. */
export async function listRemoteProjects(run: CliRun): Promise<RemoteProject[]> {
  const listed = await run(['environment', 'list'], 20_000)
  const environments = isRecord(listed) && Array.isArray(listed.environments) ? listed.environments : []
  const projects: RemoteProject[] = []
  for (const environment of environments.slice(0, 20)) {
    if (!isRecord(environment) || typeof environment.id !== 'string' || !ENVIRONMENT_ID.test(environment.id)) continue
    const environmentName = safeText(environment.name, 80) ?? environment.id
    let repos: unknown[] = []
    try {
      const answer = await run(['repo', 'list', '--environment', environment.id], 30_000)
      repos = isRecord(answer) && Array.isArray(answer.repos) ? answer.repos : []
    } catch {
      continue
    }
    for (const repo of repos.slice(0, 200)) {
      if (!isRecord(repo)) continue
      const repoId = safeText(repo.id, 200)
      const repoPath = safeText(repo.path)
      if (!repoId || !repoPath || repo.hidden === true) continue
      projects.push({
        environmentId: environment.id,
        environmentName,
        repoId,
        name: safeText(repo.displayName, 80) ?? repoId,
        kind: repo.kind === 'git' ? 'git' : 'folder',
        path: repoPath
      })
    }
  }
  return projects
}

export async function createRemoteWorktree(run: CliRun, environmentId: string, repoId: string, name: string, setup?: 'skip'): Promise<RemoteWorktree> {
  const answer = await run(
    ['worktree', 'create', '--environment', environmentId, '--repo', `id:${repoId}`, '--name', name, '--no-parent', ...(setup ? ['--setup', setup] : [])],
    180_000
  )
  const worktree = isRecord(answer) && isRecord(answer.worktree) ? answer.worktree : null
  const id = worktree ? safeText(worktree.id) : null
  if (!worktree || !id) throw new RemoteError('遠端 Orca 沒有回報建立的工作區。')
  return { id, path: safeText(worktree.path) ?? '', branch: safeText(worktree.branch) ?? '' }
}

/** The workspace of a project's own folder (its main worktree, or the folder itself). */
export async function projectWorkspace(run: CliRun, environmentId: string, repoId: string, projectPath: string): Promise<string | null> {
  const answer = await run(['worktree', 'list', '--environment', environmentId, '--repo', `id:${repoId}`], 30_000)
  const worktrees = isRecord(answer) && Array.isArray(answer.worktrees) ? answer.worktrees : []
  const own = worktrees.find((item) => isRecord(item) && item.path === projectPath)
  return isRecord(own) ? safeText(own.id) : null
}

/** The id Orca gave the Fixly MCP server this plugin adds (`contributes.mcpServers`), or null while it has none. */
export async function pluginMcpServer(run: CliRun): Promise<string | null> {
  const answer = await run(['mcp', 'list', '--environment', 'local'], 20_000)
  const servers = isRecord(answer) && Array.isArray(answer.servers) ? answer.servers : []
  const own = servers.find((server) => isRecord(server) && server.pluginKey === 'hyperherox.fixly')
  return isRecord(own) ? safeText(own.id, 200) : null
}

/** The titles of the agent chats open in this computer's terminals. */
export async function openAgentChats(run: CliRun): Promise<string[]> {
  const answer = await run(['terminal', 'list', '--environment', 'local', '--limit', '500'], 20_000)
  if (!isRecord(answer) || !Array.isArray(answer.terminals)) throw new RemoteError('Orca CLI 的回應無法解讀。')
  return answer.terminals.flatMap((row) =>
    isRecord(row) && row.connected === true && typeof row.agentIdentity === 'string' ? [String(row.title || row.agentIdentity)] : [])
}

/** Opens a terminal in a remote workspace running `command`; resolves with its handle. */
export async function startRemoteTerminal(
  run: CliRun,
  environmentId: string,
  worktreeId: string,
  title: string,
  command: string
): Promise<string> {
  const answer = await run(
    ['terminal', 'create', '--environment', environmentId, '--worktree', `id:${worktreeId}`, '--title', title, '--command', command],
    15_000
  )
  const terminal = isRecord(answer) && isRecord(answer.terminal) ? answer.terminal : null
  const handle = safeText(terminal?.handle ?? (isRecord(answer) ? answer.handle : null), 200)
  if (!handle) throw new RemoteError('遠端 Orca 沒有回報開啟的終端機。')
  return handle
}

/** False once the terminal is closed or gone. */
export async function remoteTerminalOpen(run: CliRun, environmentId: string, handle: string): Promise<boolean> {
  try {
    const answer = await run(['terminal', 'show', '--environment', environmentId, '--terminal', handle], 20_000)
    const terminal = isRecord(answer) && isRecord(answer.terminal) ? answer.terminal : null
    return Boolean(terminal) && terminal?.connected !== false && terminal?.orphaned !== true
  } catch (error) {
    // Only a clear answer that the terminal is gone counts; an unreachable host does not.
    if (error instanceof RemoteError && /not found|unknown terminal|no such terminal|terminal_not_found/i.test(error.message)) return false
    throw error
  }
}

export async function activateRemoteWorkspace(run: CliRun, environmentId: string, worktreeId: string): Promise<void> {
  await run(['worktree', 'activate', '--environment', environmentId, '--worktree', `id:${worktreeId}`], 30_000)
}

export type RemoteAgentState = 'working' | 'blocked' | 'waiting' | 'done'
const AGENT_STATES = new Set<string>(['working', 'blocked', 'waiting', 'done'])

/**
 * The state of each open agent on a remote Orca, by its terminal handle. Only
 * the handle and state are read; what agents were asked or said is ignored.
 */
export async function remoteAgentStates(run: CliRun, environmentId: string): Promise<Map<string, RemoteAgentState>> {
  const answer = await run(['worktree', 'ps', '--environment', environmentId, '--since', '7d', '--limit', '200'], 30_000)
  const states = new Map<string, RemoteAgentState>()
  const worktrees = isRecord(answer) && Array.isArray(answer.worktrees) ? answer.worktrees : []
  for (const worktree of worktrees) {
    const agents = isRecord(worktree) && Array.isArray(worktree.agents) ? worktree.agents : []
    for (const agent of agents) {
      if (!isRecord(agent) || typeof agent.address !== 'string' || typeof agent.state !== 'string') continue
      if (AGENT_STATES.has(agent.state)) states.set(agent.address, agent.state as RemoteAgentState)
    }
  }
  return states
}

/** The CLI selector for a workspace id Orca reported. */
export function workspaceSelector(id: string): string {
  return /^(identity|folder|id):/.test(id) ? id : `id:${id}`
}

const READY = 'FIXLY-MCP-READY'
const END = 'FIXLY-MCP-END'
const LINE = 'FIXLY-MCP '

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function screenLines(run: CliRun, environment: string[], handle: string): Promise<string[]> {
  const answer = await run(['terminal', 'read', ...environment, '--terminal', handle, '--screen'], 6_000)
  const terminal = isRecord(answer) && isRecord(answer.terminal) ? answer.terminal : null
  return Array.isArray(terminal?.tail) ? terminal.tail.filter((line): line is string => typeof line === 'string') : []
}

/**
 * Runs a one-line bash script in a temporary terminal on a host (this
 * computer when `environmentId` is null) and returns the lines it printed
 * with the `FIXLY-MCP ` prefix. The script is one line because Orca types a
 * multi-line command line by line on some hosts. With `secret`, the script
 * prints the ready marker and then reads it with `read -rs`; it is typed only
 * while the shell waits there without echo, so it never reaches the screen,
 * the shell history or the command. The terminal is closed afterwards.
 */
export async function runHostScript(
  run: CliRun,
  environmentId: string | null,
  workspaceId: string,
  script: string,
  secret?: string
): Promise<string[]> {
  const environment = environmentId ? ['--environment', environmentId] : []
  const created = await run(
    ['terminal', 'create', ...environment, '--worktree', workspaceSelector(workspaceId), '--title', 'Fixly 設定', '--command', script],
    60_000
  )
  const terminal = isRecord(created) && isRecord(created.terminal) ? created.terminal : null
  const handle = safeText(terminal?.handle ?? (isRecord(created) ? created.handle : null), 200)
  if (!handle) throw new RemoteError('Orca 沒有回報開啟的終端機。')
  try {
    if (secret !== undefined) {
      // Type the secret only while the shell is blocked in `read -rs`: the ready
      // marker is the last line, with no prompt after it. Otherwise nothing is sent.
      let ready = false
      for (const deadline = Date.now() + 20_000; !ready && Date.now() < deadline;) {
        await sleep(1000)
        const shown = (await screenLines(run, environment, handle)).map((line) => line.trim()).filter(Boolean)
        if (shown.includes(END)) return shown.filter(line => line.startsWith(LINE)).map(line => line.slice(LINE.length).trim())
        ready = shown[shown.length - 1] === READY
      }
      if (!ready) throw new RemoteError('終端機沒有準備好接收設定，沒有送出權杖。')
      await run(['terminal', 'send', ...environment, '--terminal', handle, '--text', secret, '--enter'], 20_000)
    }
    for (const deadline = Date.now() + 25_000; Date.now() < deadline;) {
      await sleep(1000)
      const lines = await screenLines(run, environment, handle)
      if (lines.some((line) => line.trim() === END)) {
        return lines.filter((line) => line.startsWith(LINE)).map((line) => line.slice(LINE.length).trim())
      }
    }
    throw new RemoteError('設定逾時。')
  } finally {
    await run(['terminal', 'close', ...environment, '--terminal', handle], 5_000).catch(() => undefined)
  }
}

export type McpStatus = 'ok' | 'failed' | 'missing' | 'other'

export interface McpCheck {
  status: McpStatus
  /** What Claude Code reported, e.g. its connection error. */
  detail: string | null
}

export function readMcpLines(lines: string[], url: string): McpCheck {
  const status = lines.find((line) => line.startsWith('Status:'))?.slice(7).trim() ?? null
  const configured = lines.find((line) => line.startsWith('URL:'))?.slice(4).trim() ?? null
  if (!status && !configured) return { status: 'missing', detail: null }
  if (configured && configured !== url) return { status: 'other', detail: configured }
  return /\bconnected\b|✓/i.test(status ?? '') && !/fail|✗/i.test(status ?? '')
    ? { status: 'ok', detail: status }
    : { status: 'failed', detail: status }
}

// Each printed marker is split in the command (`"FIXLY-MCP-""END"`), so the
// echoed command line, wrapped or not, never reads as the marker itself.
const STATUS_LINES = `claude mcp get fixly 2>&1 | grep -E '^[[:space:]]*(Status|URL):' | sed 's/^[[:space:]]*/FIXLY-''MCP /'`
const ECHO_READY = 'echo "FIXLY-MCP-""READY"'
const ECHO_END = 'echo "FIXLY-MCP-""END"'

/** Whether Claude Code on the host has a `fixly` MCP server for this Fixly, and whether it connects. */
export async function checkFixlyMcp(run: CliRun, environmentId: string | null, workspaceId: string, url: string): Promise<McpCheck> {
  const lines = await runHostScript(run, environmentId, workspaceId, [STATUS_LINES, ECHO_END].join('; '))
  return readMcpLines(lines, url)
}

/**
 * Adds (or replaces) the user-scope `fixly` MCP server of Claude Code on the
 * host, with the token as its bearer header. Claude Code keeps it in the
 * host's ~/.claude.json, as `claude mcp add` always does.
 */
export async function setupFixlyMcp(
  run: CliRun,
  environmentId: string | null,
  workspaceId: string,
  url: string,
  token: string
): Promise<McpCheck> {
  const prefix = shellQuote('{"type":"http","url":' + JSON.stringify(url) + ',"headers":{"Authorization":"Bearer ')
  const script = [
    remoteScope(url),
    'if [ "$mode" = other ]; then echo "FIXLY-""MCP Other"; elif [ -n "$mode" ]; then ' + ECHO_READY +
      '; if IFS= read -rs FIXLY_MCP_TOKEN && [ -n "$FIXLY_MCP_TOKEN" ] && ' +
      '{ [ "$mode" = absent ] || claude mcp remove --scope user fixly >/dev/null 2>&1; }; then ' +
      `printf '%s%s%s' ${prefix} "$FIXLY_MCP_TOKEN" '"}}' | claude mcp add-json --scope user fixly - >/dev/null 2>&1 ` +
      '&& echo "FIXLY-""MCP Added"; fi',
    'unset FIXLY_MCP_TOKEN',
    STATUS_LINES + '; fi',
    ECHO_END
  ].join('; ')
  const lines = await runHostScript(run, environmentId, workspaceId, script, token)
  if (lines.includes('Other')) return { status: 'other', detail: null }
  if (!lines.includes('Added')) throw new RemoteError('設定失敗，請確認主機使用 Bash 且已安裝 Claude Code。')
  return readMcpLines(lines, url)
}

// A missing CLI or an unrecognised response must never count as absence.
function remoteScope(url: string | null): string {
  const same = url ? 'printf "%s\\n" "$info" | grep -Fxq ' + shellQuote('URL: ' + url) : 'true'
  return [
    'mode=;',
    'info=$(claude mcp get fixly 2>&1 | sed \'s/\\r$//;s/^[[:space:]]*//\' | grep -E \'^(Scope:|URL:|No MCP server named "fixly"\\.)\');',
    'if printf "%s\\n" "$info" | grep -q \'^No MCP server named "fixly"\\.\'; then mode=absent;',
    'elif printf "%s\\n" "$info" | grep -Eq \'^Scope: User config( |$)\' && printf "%s\\n" "$info" | grep -q "^URL: ."; then',
    'if ' + same + '; then mode=match; else mode=other; fi; fi'
  ].join(' ')
}

/** Keep the preflight, scoped deletion and postcondition on the same host.
 * Only an explicit request after forgetting the server can omit the URL. */
export async function removeFixlyMcp(
  run: CliRun,
  environmentId: string | null,
  workspaceId: string,
  url: string | null
): Promise<'removed' | 'absent' | 'other'> {
  const script = [
    '(',
    remoteScope(url) + ';',
    'if [ "$mode" = absent ]; then echo "FIXLY-""MCP Absent";',
    'elif [ "$mode" = match ]; then',
    'claude mcp remove --scope user fixly >/dev/null 2>&1 &&',
    'claude mcp get fixly 2>&1 | grep -q \'^No MCP server named "fixly"\\.\' && echo "FIXLY-""MCP Removed";',
    'elif [ "$mode" = other ]; then echo "FIXLY-""MCP Other"; fi;',
    ECHO_END,
    ')'
  ].join(' ')
  const lines = await runHostScript(run, environmentId, workspaceId, script)
  if (lines.includes('Removed')) return 'removed'
  if (lines.includes('Absent')) return 'absent'
  if (lines.includes('Other')) return 'other'
  throw new RemoteError('無法確認這台主機的 Fixly MCP 已清除。')
}
