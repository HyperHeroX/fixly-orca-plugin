// Agents started for a Fixly card read text written by whoever reported the
// problem. They must keep their permission checks, so arguments that switch
// those checks off are removed from the command Orca is about to run. Only
// whole shell words before the end-of-options marker (`--`) are removed,
// quoted or not; the prompt after it is left as is.

const BYPASS: RegExp[] = [
  // Claude Code
  /(^|\s)(['"]?)--dangerously-skip-permissions\2(?=\s|$)/g,
  /(^|\s)(['"]?)--permission-mode\2\s+(['"]?)bypassPermissions\3(?=\s|$)/g,
  /(^|\s)(['"]?)--permission-mode=bypassPermissions\2(?=\s|$)/g,
  // Codex
  /(^|\s)(['"]?)--dangerously-bypass-approvals-and-sandbox\2(?=\s|$)/g,
  /(^|\s)(['"]?)--yolo\2(?=\s|$)/g
]

const END_OF_OPTIONS = /(^|\s)(['"]?)--\2(?=\s|$)/

export function withoutPermissionBypass(command: string): string {
  const end = END_OF_OPTIONS.exec(command)
  const cut = end ? end.index : command.length
  let head = command.slice(0, cut)
  for (const pattern of BYPASS) head = head.replace(pattern, '$1')
  return head + command.slice(cut)
}

/** Quotes one word for a POSIX shell: the remote hosts run Linux shells. */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`
}

/** How agents started for cards handle permission checks. */
export type PermissionMode = 'auto' | 'manual' | 'inherit'

// Permission flags a launch may already carry; ours replace them.
const MODE_FLAGS: RegExp[] = [
  /(^|\s)(['"]?)--permission-mode\2\s+(['"]?)[A-Za-z]+\3(?=\s|$)/g,
  /(^|\s)(['"]?)--permission-mode=[A-Za-z]+\2(?=\s|$)/g,
  /(^|\s)(['"]?)--full-auto\2(?=\s|$)/g,
  /(^|\s)(['"]?)--(no-)?chrome\2(?=\s|$)/g,
  /(^|\s)(['"]?)(--ask-for-approval|--sandbox)\2\s+(['"]?)[a-z-]+\4(?=\s|$)/g
]

/**
 * `auto`: Claude Code's auto mode runs safe actions without asking and blocks
 * risky ones and prompt injection. Codex keeps the workspace sandbox and
 * routes eligible requests to auto-review. "never" would deny MCP requests.
 */
function permissionFlags(agent: string, mode: 'auto' | 'manual'): string | null {
  // --no-chrome: an agent working on a reporter's card never drives the person's signed-in browser.
  if (agent === 'claude') return `--permission-mode ${mode} --no-chrome`
  if (agent === 'codex') {
    const workspace = '--sandbox workspace-write --ask-for-approval on-request'
    return mode === 'auto' ? workspace + ' -c approvals_reviewer=auto_review' : workspace
  }
  return null
}

// Orca can supply its own flags, including quoted -c overrides. Match whole
// arguments so a prompt mentioning a policy is never treated as that policy.
function codexAutoArgs(args: string): string {
  const word = /(?:'[^']*'|"[^"]*"|[^\s'"]+)+/g
  const tokens = [...args.matchAll(word)]
  let output = '', cursor = 0
  const value = (i: number) => tokens[i]?.[0].replace(/['"]/g, '') ?? ''
  const policy = /^(?:approval_policy|approvals_reviewer|sandbox_mode)\s*=/
  const switches = ['--approve-for-me', '--full-auto', '--yolo', '--dangerously-bypass-approvals-and-sandbox']
  for (let i = 0; i < tokens.length; i++) {
    const flag = value(i)
    if (flag === '--') break
    const start = tokens[i].index!
    const inlineConfig = /^(?:--config=|-c=?)(.+)$/.exec(flag)
    if (/^(?:-a|-s|--ask-for-approval|--sandbox)$/.test(flag) && /^[a-z][a-z-]*$/.test(value(i + 1))) i++
    else if ((flag === '-c' || flag === '--config') && policy.test(value(i + 1))) i++
    else if (!switches.includes(flag) && !/^(?:--ask-for-approval=|--sandbox=|-[as]=?)[a-z-]+$/.test(flag)
      && !(inlineConfig && policy.test(inlineConfig[1]))) continue
    output += args.slice(cursor, start)
    cursor = tokens[i].index! + tokens[i][0].length
  }
  return output + args.slice(cursor)
}

/** A launch Orca is about to run, with bypass flags removed and the chosen mode set. */
export function withPermissionMode(command: string, agent: string, mode: 'auto' | 'manual', orcaMcpOnly = false): string {
  const program = programOf(command)
  // The program being started decides the flags; Orca's agent name is the fallback.
  const name = program?.name === 'claude' || program?.name === 'codex' ? program.name : agent
  const flags = permissionFlags(name, mode)
  if (mode === 'auto' && name === 'codex' && program)
    return program.word + ' ' + flags + codexAutoArgs(command.slice(program.word.length))
  const end = END_OF_OPTIONS.exec(command)
  const cut = end ? end.index : command.length
  let head = command.slice(0, cut)
  for (const pattern of [...BYPASS, ...MODE_FLAGS]) head = head.replace(pattern, '$1')
  if (!flags || !program) return head + command.slice(cut)
  // Orca supplies its authorized servers via --mcp-config. Never auto-trust repository servers.
  const strict = orcaMcpOnly && name === 'claude' && mode === 'auto' && !head.includes('--strict-mcp-config')
  return `${program.word} ${flags}${strict ? ' --strict-mcp-config' : ''}${head.slice(program.word.length)}${command.slice(cut)}`
}

// ---- Model and reasoning effort ---------------------------------------------

/** Reasoning effort levels both Claude Code (`--effort`) and Codex (`model_reasoning_effort`) accept. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type Effort = (typeof EFFORTS)[number]

/** The model and reasoning effort an agent starts with; empty keeps the agent's own setting. */
export interface AgentChoice {
  model: string
  effort: Effort | ''
}

export const DEFAULT_CHOICE: AgentChoice = { model: '', effort: '' }

/**
 * Model names are passed to a shell, so only the characters model names use
 * are allowed: an alias (`opus`), a full name (`claude-opus-5-5`,
 * `gpt-6.3-astra`), a provider path or a context suffix (`opus[1m]`).
 */
export function validModel(model: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/.test(model)
}

export function validEffort(effort: unknown): effort is Effort {
  return typeof effort === 'string' && (EFFORTS as readonly string[]).includes(effort)
}

// Model and effort flags a launch may already carry; ours replace them.
const MODEL_FLAGS: Record<string, RegExp[]> = {
  claude: [
    /(^|\s)(['"]?)--model\2\s+(['"]?)[^\s'"]+\3(?=\s|$)/g,
    /(^|\s)(['"]?)--model=[^\s'"]+\2(?=\s|$)/g
  ],
  codex: [
    /(^|\s)(['"]?)(-m|--model)\2\s+(['"]?)[^\s'"]+\4(?=\s|$)/g,
    /(^|\s)(['"]?)--model=[^\s'"]+\2(?=\s|$)/g
  ]
}
const EFFORT_FLAGS: Record<string, RegExp[]> = {
  claude: [
    /(^|\s)(['"]?)--effort\2\s+(['"]?)[A-Za-z]+\3(?=\s|$)/g,
    /(^|\s)(['"]?)--effort=[A-Za-z]+\2(?=\s|$)/g
  ],
  codex: [/(^|\s)(['"]?)(-c|--config)\2\s+(['"]?)model_reasoning_effort=[^\s'"]*\4(?=\s|$)/g]
}

/** Claude Code: `--model`, `--effort`. Codex: `-m`, `-c model_reasoning_effort=`. */
function choiceFlags(agent: string, choice: AgentChoice): string | null {
  if (agent !== 'claude' && agent !== 'codex') return null
  const parts: string[] = []
  if (choice.model && validModel(choice.model)) {
    parts.push(`${agent === 'codex' ? '-m' : '--model'} ${shellQuote(choice.model)}`)
  }
  if (validEffort(choice.effort)) {
    parts.push(agent === 'codex' ? `-c model_reasoning_effort=${choice.effort}` : `--effort ${choice.effort}`)
  }
  return parts.length > 0 ? parts.join(' ') : null
}

/** Whether this launch could stop at Claude Code's question about a project's MCP servers. */
export function mayAskAboutMcp(command: string): boolean {
  const head = command.slice(0, END_OF_OPTIONS.exec(command)?.index)
  return programOf(head)?.name === 'claude' && !/(^|\s)['"]?--(strict-mcp-config|settings)(?=['"=\s]|$)/.test(head)
}

/** A Claude Code launch with one more settings file. */
export function withSettingsFile(command: string, file: string): string {
  const { word } = programOf(command)!
  return `${word} --settings ${shellQuote(file)}${command.slice(word.length)}`
}

/** The program a command starts (`claude`, `codex`, …), from its first word. */
function programOf(head: string): { word: string; name: string } | null {
  const program = /^\s*(?:'[^']*'|"[^"]*"|[^\s'"]+)/.exec(head)
  if (!program) return null
  const name = (program[0].trim().replace(/^['"]|['"]$/g, '').split(/[/\\]/).pop() ?? '').replace(/\.(exe|cmd)$/i, '').toLowerCase()
  return { word: program[0], name }
}

/**
 * A launch with the chosen model and reasoning effort. Only what was chosen
 * is replaced; a launch keeps Orca's own `--model` when no model was chosen.
 */
export function withAgentChoice(command: string, agent: string, choice: AgentChoice): string {
  const end = END_OF_OPTIONS.exec(command)
  const cut = end ? end.index : command.length
  let head = command.slice(0, cut)
  const program = programOf(head)
  if (!program) return command
  const name = program.name === 'claude' || program.name === 'codex' ? program.name : agent
  const flags = choiceFlags(name, choice)
  if (!flags) return command
  const remove = [
    ...(choice.model && validModel(choice.model) ? MODEL_FLAGS[name] ?? [] : []),
    ...(validEffort(choice.effort) ? EFFORT_FLAGS[name] ?? [] : [])
  ]
  for (const pattern of remove) head = head.replace(pattern, '$1')
  return `${head.slice(0, program.word.length)} ${flags}${head.slice(program.word.length)}${command.slice(cut)}`
}

// src/project-mcp.ts for a remote host, whose files this computer cannot read:
// Claude Code there names the project servers it would ask about. Nothing is
// left out when it cannot tell, for example in a version that words it differently.
export const REMOTE_SETTINGS = '--settings "{\\"disabledMcpjsonServers\\":[$([ -f .mcp.json ] && MCP_TIMEOUT=3000 timeout 30 claude mcp list 2>/dev/null' +
  ` | sed -n 's/^\\([A-Za-z0-9_-]*\\): .*Pending approval.*/"\\1"/p' | paste -sd, -)]}"`

/**
 * The command that starts an agent on a remote Orca. The remote Orca's own
 * agent arguments are not used: they may switch permission checks off.
 */
export function remoteAgentCommand(agent: string, prompt: string, mode: PermissionMode, choice: AgentChoice = DEFAULT_CHOICE): string {
  const quoted = shellQuote(prompt)
  const program = agent === 'codex' ? 'codex' : 'claude'
  const flags = mode === 'inherit' ? null : permissionFlags(program, mode)
  const claude = program === 'claude'
  const parts = [program, flags, choiceFlags(program, choice), claude ? REMOTE_SETTINGS : null, claude ? '--' : null, quoted]
  return parts.filter((part): part is string => Boolean(part)).join(' ')
}
