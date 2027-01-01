// Claude Code asks about every server in a project's .mcp.json that nobody has
// decided on, before it reads its task. An agent started for a card has nobody
// there to answer, so those servers are left out of its session: the choice the
// question itself has selected. Servers somebody allowed keep loading.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { readServers } from './json-mcp.ts'

const read = (file: string) => readServers(existsSync(file) ? readFileSync(file, 'utf8') : null) ?? { config: {}, servers: {} }

/** The project servers Claude Code would ask about in `folder`, on this computer. */
export function undecidedServers(folder: string, bypass: boolean): string[] {
  const user = read(path.join(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'), 'settings.json')).config
  // Claude Code does not ask once the person accepted running without permission checks.
  if (bypass && user.skipDangerousModePermissionPrompt === true) return []
  const settings = [user, ...['settings.json', 'settings.local.json'].map(name => read(path.join(folder, '.claude', name)).config)]
  if (settings.map(item => item.enableAllProjectMcpServers).filter(value => value !== undefined).pop() === true) return []
  const decided = settings.flatMap(item => [item.enabledMcpjsonServers, item.disabledMcpjsonServers]).flat()
  const names = new Set<string>()
  // Claude Code reads the .mcp.json of the parent folders, too.
  for (let dir = folder, last = ''; dir !== last; last = dir, dir = path.dirname(dir)) {
    for (const name of Object.keys(read(path.join(dir, '.mcp.json')).servers)) names.add(name)
  }
  return [...names].filter(name => !decided.includes(name))
}

/** A settings file that leaves `servers` out of one session. A file, because Windows PowerShell drops the quotes of inline JSON. */
export function leaveOutFile(servers: string[]): string {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'fixly-')), 'settings.json')
  writeFileSync(file, JSON.stringify({ disabledMcpjsonServers: servers }), 'utf8')
  return file.replace(/\\/g, '/')
}
