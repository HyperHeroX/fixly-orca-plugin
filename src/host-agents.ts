// Every agent whose Fixly MCP server the plugin can set up on a remote host.
import { type AgentMcp, END, remoteCodex, say } from './codex-mcp.ts'
import { ANTIGRAVITY, jsonPresent, PI, remoteJson } from './json-mcp.ts'
import { checkFixlyMcp, type CliRun, removeFixlyMcp, runHostScript, setupFixlyMcp } from './remote.ts'

export const PRESENT = [
  '( if command -v claude >/dev/null 2>&1 || grep -qs \'"fixly"\' "${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json"; then ' + say('Claude') + '; fi',
  'if command -v codex >/dev/null 2>&1 || grep -Eqs "mcp_servers\\.[\\"\']?fixly" "${CODEX_HOME:-$HOME/.codex}/config.toml"; then ' + say('Codex') + '; fi',
  jsonPresent(PI),
  jsonPresent(ANTIGRAVITY),
  END + ' )'
].join('; ')

/** Asks the host once which agents it has. */
export async function remoteAgents(run: CliRun, environmentId: string, workspaceId: string): Promise<AgentMcp[]> {
  const found = await runHostScript(run, environmentId, workspaceId, PRESENT)
  const present = (name: string) => async () => found.includes(name)
  return [
    {
      name: 'Claude Code',
      present: present('Claude'),
      check: (url) => checkFixlyMcp(run, environmentId, workspaceId, url),
      setup: (url, token) => setupFixlyMcp(run, environmentId, workspaceId, url, token),
      remove: (url) => removeFixlyMcp(run, environmentId, workspaceId, url)
    },
    { name: 'Codex', present: present('Codex'), ...remoteCodex(run, environmentId, workspaceId) },
    ...[PI, ANTIGRAVITY].map((agent) => ({ name: agent.name, present: present(agent.name), ...remoteJson(agent, run, environmentId, workspaceId) }))
  ]
}
