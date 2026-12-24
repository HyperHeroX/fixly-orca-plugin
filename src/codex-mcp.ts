// The Fixly MCP server of Codex, on this computer and on remote hosts, and
// setting it up together with Claude Code's. Codex has no command that takes a
// bearer token (`codex mcp add` only names an environment variable, which every
// way of starting Codex would have to carry), so the entry is appended to its
// config.toml and then read back through Codex. The key is never printed:
// `codex mcp get` masks header values in its text output.
import { execFile } from 'node:child_process'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import type { LocalMcp } from './local-mcp.ts'
import { shellQuote } from './launch.ts'
import { type CliRun, type McpCheck, RemoteError, runHostScript } from './remote.ts'

/** An agent whose MCP settings the plugin can write on one host. */
export interface AgentMcp extends LocalMcp {
  name: string
  /** Whether the agent, or a Fixly entry it left behind, is on the host. */
  present(): Promise<boolean>
}

const FAILED = '無法設定 Codex，已還原原本的設定檔。'
const UNREAD = '無法讀取 Codex 的使用者層級 Fixly 設定。'
export const UNVERIFIED = '無法確認這台主機的 Fixly MCP 已清除。'
const NONE = '這台主機找不到 Claude Code、Codex、Pi 或 Antigravity。'

/** What `codex mcp get fixly` says: the URL, '' for an entry without one, or null when there is none. */
export function readCodexEntry(output: string): string | null | undefined {
  const lines = output.split(/\r?\n/).map((line) => line.trim())
  if (lines.some((line) => /No MCP server named 'fixly' found/.test(line))) return null
  if (!lines.includes('fixly')) return undefined
  return lines.find((line) => line.startsWith('url: '))?.slice(5).trim() ?? ''
}

/** Both end up inside quotes, in the settings files and in the remote scripts. */
export function checkEntry(url: string, token: string): void {
  if (!/^[\w.-]+$/.test(token) || !/^https?:\/\/[\w.:[\]-]+\/mcp$/.test(url)) throw new RemoteError('設定格式不正確。')
}

function entry(url: string, token: string): string {
  checkEntry(url, token)
  return `\n[mcp_servers.fixly]\nurl = "${url}"\nhttp_headers = { Authorization = "Bearer ${token}" }\n`
}

// ---- This computer ----

const configFile = () => path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'config.toml')

async function configText(): Promise<string | null> {
  try {
    return await readFile(configFile(), 'utf8')
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null
    throw new RemoteError(UNREAD)
  }
}

/** Exit code and output together: `get` fails both for "none" and for a broken file. */
function codex(args: string[]): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    // npm installs Codex as codex.cmd, which only a shell runs; every argument is a constant.
    const child = execFile('codex', args, {
      cwd: homedir(), windowsHide: true, timeout: 12_000, maxBuffer: 256 * 1024, encoding: 'utf8', shell: process.platform === 'win32'
    }, (error, stdout, stderr) => resolve({ ok: !error, output: `${stdout}\n${stderr}` }))
    child.stdin?.on('error', () => {}).end()
  })
}

async function current(): Promise<string | null> {
  const found = readCodexEntry((await codex(['mcp', 'get', 'fixly'])).output)
  if (found === undefined) throw new RemoteError(UNREAD)
  return found
}

export async function reachable(url: string): Promise<McpCheck> {
  try {
    // Any answer will do, even a refusal: no key is sent.
    await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000) })
    return { status: 'ok', detail: null }
  } catch {
    return { status: 'failed', detail: null }
  }
}

export const localCodex: AgentMcp = {
  name: 'Codex',
  async present() {
    return (await codex(['--version'])).ok || /mcp_servers\.["']?fixly\b/.test((await configText()) ?? '')
  },
  async check(url) {
    const found = await current()
    if (found === null) return { status: 'missing', detail: null }
    return found === url ? reachable(url) : { status: 'other', detail: null }
  },
  async remove(url) {
    const found = await current()
    if (found === null) return 'absent'
    if (url && found !== url) return 'other'
    await codex(['mcp', 'remove', 'fixly'])
    if (await current() !== null) throw new RemoteError(UNVERIFIED)
    return 'removed'
  },
  async setup(url, token) {
    const added = entry(url, token)
    const before = await configText()
    if (await this.remove(url) === 'other') return { status: 'other', detail: null }
    const file = configFile()
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, ((await configText()) ?? '') + added, { encoding: 'utf8', mode: 0o600 })
    if (await current().catch(() => null) !== url) {
      await writeFile(file, before ?? '', 'utf8')
      throw new RemoteError(FAILED)
    }
    // The file may have been readable by others before it held a key.
    if (process.platform !== 'win32') await chmod(file, 0o600)
    return reachable(url)
  }
}

// ---- Remote hosts (Bash) ----

export const END = 'echo "FIXLY-MCP-""END"'
export const say = (word: string) => `echo "FIXLY-""MCP ${word}"`

// Outside the workspace, so a project's own .codex/config.toml is not read or changed.
// Neither a missing CLI nor an unrecognised answer may count as absence.
function scope(url: string | null): string {
  return [
    'cd "$HOME"; conf="${CODEX_HOME:-$HOME/.codex}/config.toml"; mode=;',
    'info=$(codex mcp get fixly 2>&1 | sed \'s/\\r$//;s/^[[:space:]]*//\');',
    'if printf "%s\\n" "$info" | grep -q "No MCP server named \'fixly\' found"; then mode=absent;',
    'elif printf "%s\\n" "$info" | grep -Fxq fixly; then',
    url ? `if printf "%s\\n" "$info" | grep -Fxq ${shellQuote('url: ' + url)}; then mode=match; else mode=other; fi;` : 'mode=match;',
    'fi;'
  ].join(' ')
}

const GONE = 'codex mcp get fixly 2>&1 | grep -q "No MCP server named \'fixly\' found"'
const isSet = (url: string) => `codex mcp get fixly 2>&1 | sed 's/\\r$//;s/^[[:space:]]*//' | grep -Fxq ${shellQuote('url: ' + url)}`
/** Without curl there is nothing to tell; Codex itself says so when it cannot connect. */
export const reach = (url: string) =>
  `if ! command -v curl >/dev/null 2>&1 || curl -s -o /dev/null -m 10 ${shellQuote(url)}; then ${say('Ok')}; else ${say('Failed')}; fi`

export function codexCheckScript(url: string): string {
  return `( ${scope(url)} case "$mode" in match) ${reach(url)};; other) ${say('Other')};; absent) ${say('Absent')};; esac; ${END} )`
}

export function codexRemoveScript(url: string | null): string {
  return `( ${scope(url)} case "$mode" in match) codex mcp remove fixly >/dev/null 2>&1; ${GONE} && ${say('Removed')};; ` +
    `other) ${say('Other')};; absent) ${say('Absent')};; esac; ${END} )`
}

/** Reads the key with `read -rs` after the ready marker, like the Claude Code setup. */
export function codexSetupScript(url: string): string {
  const [head, tail] = entry(url, 'KEY').split('KEY')
  const format = shellQuote(head.replaceAll('\n', '\\n') + '%s' + tail.replaceAll('\n', '\\n'))
  return [
    `( umask 077; ${scope(url)}`,
    `if [ "$mode" = other ]; then ${say('Other')}; elif [ -n "$mode" ]; then echo "FIXLY-MCP-""READY";`,
    'if IFS= read -rs FIXLY_MCP_TOKEN && [ -n "$FIXLY_MCP_TOKEN" ]; then',
    'mkdir -p "${conf%/*}"; old=$(mktemp); cat "$conf" > "$old" 2>/dev/null;',
    `if { [ "$mode" = absent ] || { codex mcp remove fixly >/dev/null 2>&1; ${GONE}; }; } &&`,
    `printf ${format} "$FIXLY_MCP_TOKEN" >> "$conf" && ${isSet(url)}; then chmod 600 "$conf"; ${reach(url)};`,
    `else cat "$old" > "$conf"; ${say('Restored')}; fi; rm -f "$old"; fi; fi; ${END} )`
  ].join(' ')
}

/** The three scripts of one agent on a remote host, and what their answers mean. */
export function remoteClient(
  host: (script: string, secret?: string) => Promise<string[]>,
  scripts: { check(url: string): string; setup(url: string): string; remove(url: string | null): string },
  problems: { unread: string; failed: string }
): LocalMcp {
  const result = (lines: string[], problem: string): McpCheck => {
    if (lines.includes('Ok')) return { status: 'ok', detail: null }
    if (lines.includes('Failed')) return { status: 'failed', detail: null }
    if (lines.includes('Other')) return { status: 'other', detail: null }
    if (lines.includes('Absent')) return { status: 'missing', detail: null }
    throw new RemoteError(problem)
  }
  return {
    check: async (url) => result(await host(scripts.check(url)), problems.unread),
    async setup(url, token) {
      checkEntry(url, token)
      return result(await host(scripts.setup(url), token), problems.failed)
    },
    async remove(url) {
      const lines = await host(scripts.remove(url))
      if (lines.includes('Removed')) return 'removed'
      if (lines.includes('Absent')) return 'absent'
      if (lines.includes('Other')) return 'other'
      throw new RemoteError(UNVERIFIED)
    }
  }
}

export function remoteCodex(run: CliRun, environmentId: string, workspaceId: string): LocalMcp {
  return remoteClient((script, secret) => runHostScript(run, environmentId, workspaceId, script, secret), {
    check: codexCheckScript, setup: codexSetupScript, remove: codexRemoveScript
  }, { unread: UNREAD, failed: FAILED })
}

// ---- Every agent on a host ----

const WORDS: Record<McpCheck['status'], string> = { ok: '已設定', failed: '連不上 Fixly', missing: '未設定', other: '指向其他網址' }
// What needs attention first decides the host's status.
const ORDER: McpCheck['status'][] = ['failed', 'other', 'missing', 'ok']

/** Does the same for each agent found on the host and reports them together. */
export function everyAgent(agents: AgentMcp[]): LocalMcp {
  async function all<T>(act: (agent: AgentMcp) => Promise<T>): Promise<{ name: string; value?: T; error?: unknown }[]> {
    const present = await Promise.all(agents.map((agent) => agent.present()))
    return Promise.all(agents.filter((_, index) => present[index]).map(async (agent) => {
      try {
        return { name: agent.name, value: await act(agent) }
      } catch (error) {
        return { name: agent.name, error }
      }
    }))
  }
  const message = (error: unknown) => (error instanceof RemoteError ? error.message : '未知的錯誤')

  async function report(act: (agent: AgentMcp) => Promise<McpCheck>): Promise<McpCheck> {
    const done = await all(act)
    if (!done.length) throw new RemoteError(NONE)
    const detail = done.map((one) => `${one.name}：${one.value ? WORDS[one.value.status] : message(one.error)}`).join('；')
    if (done.some((one) => !one.value)) throw new RemoteError(detail)
    return { status: ORDER.find((status) => done.some((one) => one.value?.status === status)) ?? 'missing', detail }
  }

  return {
    check: (url) => report((agent) => agent.check(url)),
    setup: (url, token) => report((agent) => agent.setup(url, token)),
    async remove(url) {
      const done = await all((agent) => agent.remove(url))
      const failed = done.filter((one) => one.error !== undefined)
      if (failed.length) throw new RemoteError(failed.map((one) => `${one.name}：${message(one.error)}`).join('；'))
      return done.some((one) => one.value === 'removed') ? 'removed' : done.some((one) => one.value === 'other') ? 'other' : 'absent'
    }
  }
}
