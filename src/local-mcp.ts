// Local Claude Code works without an Orca worktree or an interactive shell.
// Only the endpoint is needed for cleanup. "mcp get" also makes a network
// health check, which can hang precisely when the user wants to disconnect.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { everyAgent, localCodex, type AgentMcp } from './codex-mcp.ts'
import { ANTIGRAVITY, localJson, PI } from './json-mcp.ts'
import { readMcpLines, RemoteError, type McpCheck } from './remote.ts'

export interface LocalMcp {
  check(url: string): Promise<McpCheck>
  setup(url: string, token: string): Promise<McpCheck>
  remove(url: string | null): Promise<'removed' | 'absent' | 'other'>
}

const unverified = '無法確認這台主機的 Fixly MCP 已清除。'
async function endpoint(): Promise<string | null> {
  try {
    const file = path.join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json')
    const config = JSON.parse(await readFile(file, 'utf8'))
    const entry = config.mcpServers?.fixly
    if (entry === undefined) return null
    if (typeof entry?.url === 'string' && entry.url) return entry.url
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null
  }
  throw new RemoteError('無法讀取 Claude Code 的使用者層級 Fixly 設定。')
}

function claude(args: string[], input?: string, whole = ['mcp', ...args]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.platform === 'win32' ? 'claude.exe' : 'claude', whole, {
      cwd: homedir(), windowsHide: true, timeout: 12_000, maxBuffer: 256 * 1024, encoding: 'utf8'
    }, (error, stdout) => {
      // Neither raw output (which includes headers) nor exceptions leave this function.
      if (error) return reject(new RemoteError(error.killed ? '設定逾時。' : '無法執行 Claude Code，請確認已安裝並可執行 claude。'))
      resolve(stdout.split(/\r?\n/).map(line => line.trim()).filter(line => /^(Status|URL):/.test(line)))
    })
    child.stdin?.on('error', () => {}).end(input)
  })
}

const localClaude: AgentMcp = {
  name: 'Claude Code',
  async present() {
    // An unreadable file is no proof of absence: let the action report it.
    if (await endpoint().catch(() => '') !== null) return true
    return claude([], undefined, ['--version']).then(() => true, () => false)
  },
  async check(url) {
    const current = await endpoint()
    if (!current) return { status: 'missing', detail: null }
    if (current !== url) return { status: 'other', detail: null }
    return readMcpLines(await claude(['get', 'fixly']), url)
  },
  async remove(url) {
    const current = await endpoint()
    if (!current) return 'absent'
    if (url && current !== url) return 'other'
    await claude(['remove', '--scope', 'user', 'fixly'])
    if (await endpoint() !== null) throw new RemoteError(unverified)
    return 'removed'
  },
  async setup(url, token) {
    if (await this.remove(url) === 'other') return { status: 'other', detail: null }
    await claude(['add-json', '--scope', 'user', 'fixly', '-'], JSON.stringify({
      type: 'http', url, headers: { Authorization: 'Bearer ' + token }
    }))
    return this.check(url)
  }
}

/** The agents on this computer, whichever are installed. */
export const localMcp = everyAgent([localClaude, localCodex, localJson(PI), localJson(ANTIGRAVITY)])
