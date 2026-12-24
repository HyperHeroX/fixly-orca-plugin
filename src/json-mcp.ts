// The Fixly MCP server of the agents that keep their servers in a JSON file
// under "mcpServers": Pi (0.99 and later) and Antigravity. On this computer the
// file is edited directly. On a remote host, which may have no JSON parser, the
// agent's own command adds the entry with a placeholder, and Bash then puts the
// key in its place: the key is never an argument, which other users could read.
import { execFile } from 'node:child_process'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { type AgentMcp, checkEntry, END, reach, reachable, remoteClient, say, UNVERIFIED } from './codex-mcp.ts'
import type { LocalMcp } from './local-mcp.ts'
import { shellQuote } from './launch.ts'
import { type CliRun, RemoteError, runHostScript } from './remote.ts'

const KEY = 'FIXLY_KEY_HERE'

export interface JsonAgent {
  name: 'Pi' | 'Antigravity'
  command: string
  /** The settings file on this computer, and the same path as Bash writes it. */
  file: () => string
  remoteFile: string
  urlKey: 'url' | 'serverUrl'
  /** Adds the entry with the placeholder. */
  add: (url: string) => string
}

export const PI: JsonAgent = {
  name: 'Pi',
  command: 'pi',
  file: () => path.join(process.env.PI_CODING_AGENT_DIR || path.join(homedir(), '.pi', 'agent'), 'mcp.json'),
  remoteFile: '${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/mcp.json',
  urlKey: 'url',
  add: (url) => `pi mcp add fixly --url ${shellQuote(url)} --header "Authorization=Bearer ${KEY}"`
}

export const ANTIGRAVITY: JsonAgent = {
  name: 'Antigravity',
  command: 'agy',
  file: () => path.join(homedir(), '.gemini', 'config', 'mcp_config.json'),
  remoteFile: '$HOME/.gemini/config/mcp_config.json',
  urlKey: 'serverUrl',
  add: (url) => `agy mcp add --header "Authorization: Bearer ${KEY}" fixly ${shellQuote(url)}`
}

const unread = (agent: JsonAgent) => `無法讀取 ${agent.name} 的使用者層級 Fixly 設定。`
const failed = (agent: JsonAgent) => `無法設定 ${agent.name}，已還原原本的設定檔。`

// ---- This computer ----

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The whole file and its servers. A missing or empty file has none; anything unexpected is an error, never "none". */
export function readServers(text: string | null): { config: Json; servers: Json } | null {
  if (!text?.trim()) return { config: {}, servers: {} }
  try {
    const config: unknown = JSON.parse(text.replace(/^\uFEFF/, ''))
    if (!isObject(config)) return null
    const servers = config.mcpServers ?? {}
    return isObject(servers) ? { config, servers } : null
  } catch {
    return null
  }
}

/** The URL of the Fixly entry, '' for an entry without one, or null when there is none. */
function endpoint(servers: Json): string | null {
  if (!Object.prototype.hasOwnProperty.call(servers, 'fixly')) return null
  const entry = servers.fixly
  const url = isObject(entry) ? entry.serverUrl ?? entry.url : ''
  return typeof url === 'string' ? url : ''
}

/** Older versions take "mcp" for a prompt, so only the help text is asked for. */
function managesMcp(agent: JsonAgent): Promise<boolean> {
  return new Promise((resolve) => {
    // npm installs Pi as pi.cmd, which only a shell runs; every argument is a constant.
    const child = execFile(agent.command, ['mcp', '--help'], {
      cwd: homedir(), windowsHide: true, timeout: 12_000, maxBuffer: 256 * 1024, encoding: 'utf8', shell: process.platform === 'win32'
    }, (_error, stdout, stderr) => resolve(HELP.test(`${stdout}\n${stderr}`)))
    child.stdin?.on('error', () => {}).end()
  })
}
const HELP = /pi mcp add|Add or update an MCP server/

export function localJson(agent: JsonAgent): AgentMcp {
  async function read() {
    let text: string | null = null
    try {
      text = await readFile(agent.file(), 'utf8')
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw new RemoteError(unread(agent))
    }
    const found = readServers(text)
    if (!found) throw new RemoteError(unread(agent))
    return { ...found, text }
  }
  async function write(config: Json, servers: Json) {
    await writeFile(agent.file(), JSON.stringify({ ...config, mcpServers: servers }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  }
  return {
    name: agent.name,
    async present() {
      return await managesMcp(agent) || await read().then(({ servers }) => endpoint(servers) !== null, () => false)
    },
    async check(url) {
      const found = endpoint((await read()).servers)
      if (found === null) return { status: 'missing', detail: null }
      return found === url ? reachable(url) : { status: 'other', detail: null }
    },
    async remove(url) {
      const { config, servers } = await read()
      const found = endpoint(servers)
      if (found === null) return 'absent'
      if (url && found !== url) return 'other'
      const { fixly: _, ...rest } = servers
      await write(config, rest)
      if (endpoint((await read()).servers) !== null) throw new RemoteError(UNVERIFIED)
      return 'removed'
    },
    async setup(url, token) {
      checkEntry(url, token)
      const { config, servers, text } = await read()
      const found = endpoint(servers)
      if (found !== null && found !== url) return { status: 'other', detail: null }
      await mkdir(path.dirname(agent.file()), { recursive: true })
      try {
        await write(config, { ...servers, fixly: { [agent.urlKey]: url, headers: { Authorization: 'Bearer ' + token } } })
      } catch {
        if (text !== null) await writeFile(agent.file(), text, 'utf8')
        throw new RemoteError(failed(agent))
      }
      // The file may have been readable by others before it held a key.
      if (process.platform !== 'win32') await chmod(agent.file(), 0o600)
      return reachable(url)
    }
  }
}

// ---- Remote hosts (Bash) ----

// The entry with at most one level of objects inside (its headers). A file that
// names "fixly" in any other way leaves the mode empty, which is an error.
const ENTRY = `tr -d '\\r\\n' < "$conf" 2>/dev/null | grep -oE '"fixly"[[:space:]]*:[[:space:]]*\\{([^{}]|\\{[^{}]*\\})*\\}'`
const FIND = `found=$(${ENTRY} | grep -oE '"(serverUrl|url)"[[:space:]]*:[[:space:]]*"[^"]*"' | sed 's/.*"\\([^"]*\\)"$/\\1/');`

function scope(agent: JsonAgent, url: string | null): string {
  return [
    `cd "$HOME"; conf="${agent.remoteFile}"; mode=; ${FIND}`,
    'if [ -e "$conf" ] && [ ! -r "$conf" ]; then :;',
    `elif ! grep -qs '"fixly"' "$conf"; then mode=absent;`,
    `elif [ -n "$found" ]; then ${url ? `if [ "$found" = ${shellQuote(url)} ]; then mode=match; else mode=other; fi` : 'mode=match'}; fi;`
  ].join(' ')
}
const gone = (agent: JsonAgent) => `${agent.command} mcp remove fixly </dev/null >/dev/null 2>&1; ! grep -qs '"fixly"' "$conf"`

export function jsonCheckScript(agent: JsonAgent, url: string): string {
  return `( ${scope(agent, url)} case "$mode" in match) ${reach(url)};; other) ${say('Other')};; absent) ${say('Absent')};; esac; ${END} )`
}

export function jsonRemoveScript(agent: JsonAgent, url: string | null): string {
  return `( ${scope(agent, url)} case "$mode" in match) ${gone(agent)} && ${say('Removed')};; ` +
    `other) ${say('Other')};; absent) ${say('Absent')};; esac; ${END} )`
}

export function jsonSetupScript(agent: JsonAgent, url: string): string {
  checkEntry(url, KEY)
  return [
    `( umask 077; ${scope(agent, url)}`,
    `if [ "$mode" = other ]; then ${say('Other')}; elif [ -n "$mode" ]; then echo "FIXLY-MCP-""READY";`,
    'if IFS= read -rs FIXLY_MCP_TOKEN && [ -n "$FIXLY_MCP_TOKEN" ]; then',
    // Pi refuses to add to an empty file.
    'old=; if [ -e "$conf" ]; then old=$(mktemp); cat "$conf" > "$old"; [ -s "$conf" ] || rm -f "$conf"; fi;',
    `if { [ "$mode" = absent ] || { ${gone(agent)}; }; } && ${agent.add(url)} </dev/null >/dev/null 2>&1 &&`,
    `chmod 600 "$conf" && text=$(cat "$conf") && case "$text" in *${KEY}*) :;; *) false;; esac &&`,
    `printf "%s\\n" "\${text/${KEY}/$FIXLY_MCP_TOKEN}" > "$conf" && { ${FIND} [ "$found" = ${shellQuote(url)} ]; }; then ${reach(url)};`,
    `else if [ -n "$old" ]; then cat "$old" > "$conf"; else rm -f "$conf"; fi; ${say('Restored')}; fi;`,
    `[ -z "$old" ] || rm -f "$old"; fi; fi; ${END} )`
  ].join(' ')
}

/** Prints the agent's name when its command manages MCP servers, or its file has a Fixly entry. */
export function jsonPresent(agent: JsonAgent): string {
  return `if { command -v ${agent.command} >/dev/null 2>&1 && ${agent.command} mcp --help </dev/null 2>&1 | grep -Eq ${shellQuote(HELP.source)}; } ` +
    `|| grep -qs '"fixly"' "${agent.remoteFile}"; then ${say(agent.name)}; fi`
}

export function remoteJson(agent: JsonAgent, run: CliRun, environmentId: string, workspaceId: string): LocalMcp {
  return remoteClient((script, secret) => runHostScript(run, environmentId, workspaceId, script, secret), {
    check: (url) => jsonCheckScript(agent, url),
    setup: (url) => jsonSetupScript(agent, url),
    remove: (url) => jsonRemoveScript(agent, url)
  }, { unread: unread(agent), failed: failed(agent) })
}
