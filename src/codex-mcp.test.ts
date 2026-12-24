// What Codex answers, how both agents are reported together, and what the
// remote scripts contain.
import { assert, test } from 'orca/testing'
import { codexRemoveScript, codexSetupScript, everyAgent, readCodexEntry, remoteCodex, type AgentMcp } from './codex-mcp.ts'
import { englishMessage } from './english.ts'
import { remoteAgents } from './host-agents.ts'
import { ANTIGRAVITY, jsonRemoveScript, jsonSetupScript, PI, readServers, remoteJson } from './json-mcp.ts'
import { type McpCheck, RemoteError } from './remote.ts'

const URL = 'https://fixly.test/mcp'
const TOKEN = `fixly_${'ab'.repeat(32)}`

function agent(name: string, status: McpCheck['status'], present = true, removed: 'removed' | 'absent' | 'other' = 'absent'): AgentMcp {
  const answer = async () => ({ status, detail: null })
  return { name, present: async () => present, check: answer, setup: answer, remove: async () => removed }
}

test('reads whether Codex has a Fixly entry', () => {
  assert.equal(readCodexEntry("Error: No MCP server named 'fixly' found."), null)
  assert.equal(readCodexEntry(`WARNING: x\nfixly\n  enabled: true\n  url: ${URL}\r\n  http_headers: Authorization=*****`), URL)
  assert.equal(readCodexEntry('fixly\n  transport: stdio'), '')
  assert.equal(readCodexEntry('Error: failed to load bootstrap configuration'), undefined)
})

test('reports every agent on a host, the one needing attention first', async () => {
  const both = await everyAgent([agent('Claude Code', 'ok'), agent('Codex', 'missing')]).check(URL)
  assert.deepEqual(both, { status: 'missing', detail: 'Claude Code：已設定；Codex：未設定' })
  assert.equal(englishMessage(both.detail ?? ''), 'Claude Code: set up; Codex: not set up')
  assert.deepEqual(await everyAgent([agent('Claude Code', 'missing', false), agent('Codex', 'ok')]).setup(URL, TOKEN), { status: 'ok', detail: 'Codex：已設定' })
  await assert.rejects(everyAgent([agent('Codex', 'ok', false)]).check(URL), /找不到/)
  const broken = { ...agent('Codex', 'ok'), check: async () => { throw new RemoteError('設定逾時。') } }
  await assert.rejects(everyAgent([agent('Claude Code', 'ok'), broken]).check(URL), /Claude Code：已設定；Codex：設定逾時。/)
})

test('removes what is ours from each agent and hides no failure', async () => {
  assert.equal(await everyAgent([agent('Claude Code', 'ok', true, 'other'), agent('Codex', 'ok', true, 'removed')]).remove(URL), 'removed')
  assert.equal(await everyAgent([agent('Claude Code', 'ok', true, 'other'), agent('Codex', 'ok')]).remove(URL), 'other')
  assert.equal(await everyAgent([agent('Codex', 'ok', false)]).remove(URL), 'absent')
  const broken = { ...agent('Codex', 'ok'), remove: async () => { throw new RemoteError('設定逾時。') } }
  await assert.rejects(everyAgent([agent('Claude Code', 'ok', true, 'removed'), broken]).remove(URL), /Codex：設定逾時。/)
})

test('sends the key to a remote Codex only after the hidden read prompt', async () => {
  let sent = false
  const run = async (args: string[]) => {
    if (args[1] === 'create') {
      assert.ok(!args.join(' ').includes(TOKEN))
      return { terminal: { handle: 'remote' } }
    }
    if (args[1] === 'read') return { terminal: { tail: sent ? ['FIXLY-MCP Ok', 'FIXLY-MCP-END'] : ['FIXLY-MCP-READY'] } }
    if (args[1] === 'send') {
      assert.equal(args[args.indexOf('--text') + 1], TOKEN)
      sent = true
    }
    return {}
  }
  assert.deepEqual(await remoteCodex(run, 'env', 'wt').setup(URL, TOKEN), { status: 'ok', detail: null })
  await assert.rejects(remoteCodex(run, 'env', 'wt').setup(URL, 'a"b'), /格式/)
  assert.throws(() => codexSetupScript('https://x.test/"/mcp'))
  assert.ok(!codexSetupScript(URL).includes('\n') && !codexRemoveScript(null).includes('\n'))
  const found = await remoteAgents(async (args) => args[1] === 'create' ? { terminal: { handle: 'h' } } : { terminal: { tail: ['FIXLY-MCP Codex', 'FIXLY-MCP-END'] } }, 'env', 'wt')
  assert.deepEqual(await Promise.all(found.map(async (one) => [one.name, await one.present()])), [['Claude Code', false], ['Codex', true], ['Pi', false], ['Antigravity', false]])
  for (const json of [PI, ANTIGRAVITY]) {
    sent = false
    assert.deepEqual(await remoteJson(json, run, 'env', 'wt').setup(URL, TOKEN), { status: 'ok', detail: null })
    assert.throws(() => jsonSetupScript(json, 'https://x.test/"/mcp'))
    assert.ok(!jsonSetupScript(json, URL).includes('\n') && !jsonRemoveScript(json, null).includes('\n'))
  }
})

test('never takes an unexpected settings file for one without servers', () => {
  assert.deepEqual(readServers(null), { config: {}, servers: {} })
  assert.deepEqual(readServers('\n'), { config: {}, servers: {} })
  assert.deepEqual(readServers('{"a":1}'), { config: { a: 1 }, servers: {} })
  for (const text of ['{', '[]', '{"mcpServers":[]}', '// note\n{}']) assert.equal(readServers(text), null)
  assert.equal(englishMessage('Pi：已設定；Antigravity：未設定'), 'Pi: set up; Antigravity: not set up')
})
