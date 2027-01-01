import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { mayAskAboutMcp, withSettingsFile } from './launch.ts'
import { leaveOutFile, undecidedServers } from './project-mcp.ts'

test('leaves out only the project servers nobody decided on', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fixly-test-'))
  const folder = path.join(root, 'work')
  const save = (file: string, value: unknown) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
  }
  const before = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'user')
  try {
    save('work/readme.md', '')
    assert.deepEqual(undecidedServers(folder, false), [])
    save('.mcp.json', { mcpServers: { parent: {} } })
    save('work/.mcp.json', { mcpServers: { serena: {}, other: {}, local: {}, mine: {} } })
    save('work/.claude/settings.json', { enabledMcpjsonServers: ['serena'] })
    save('work/.claude/settings.local.json', { disabledMcpjsonServers: ['local'] })
    save('user/settings.json', { enabledMcpjsonServers: ['mine'] })
    assert.deepEqual(undecidedServers(folder, false), ['other', 'parent'])
    assert.deepEqual(undecidedServers(folder, true), ['other', 'parent'])
    save('user/settings.json', { enableAllProjectMcpServers: true, skipDangerousModePermissionPrompt: true })
    assert.deepEqual(undecidedServers(folder, false), [])
    // The project's own answer counts more than the user's.
    save('work/.claude/settings.local.json', { enableAllProjectMcpServers: false })
    assert.deepEqual(undecidedServers(folder, false), ['other', 'local', 'mine', 'parent'])
    // Claude Code does not ask here, and the servers load.
    assert.deepEqual(undecidedServers(folder, true), [])
    save('work/.mcp.json', 'not json')
    assert.deepEqual(undecidedServers(folder, false), ['parent'])
    const file = leaveOutFile(['other'])
    assert.ok(!file.includes('\\'))
    assert.equal(readFileSync(file, 'utf8'), '{"disabledMcpjsonServers":["other"]}')
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = before
  }
})

test('adds the settings file only to a Claude Code launch that could ask', () => {
  assert.ok(mayAskAboutMcp("claude --mcp-config='orca.json' -- 'use --settings and --strict-mcp-config'"))
  assert.ok(!mayAskAboutMcp("claude '--strict-mcp-config' -- 'a'"))
  assert.ok(!mayAskAboutMcp("claude --settings=mine.json -- 'a'"))
  assert.ok(!mayAskAboutMcp("codex 'a'"))
  assert.equal(withSettingsFile("claude --model 'opus' -- 'a'", 'C:/T/s.json'), "claude --settings 'C:/T/s.json' --model 'opus' -- 'a'")
})
