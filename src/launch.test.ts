import * as pilot from './prompt.ts'
import * as legacy from './legacy-prompts.ts'
import { botBrief } from './bots.ts'
import { assert, test } from 'orca/testing'
import { REMOTE_SETTINGS, remoteAgentCommand, shellQuote, validModel, withAgentChoice, withoutPermissionBypass, withPermissionMode } from './launch.ts'

const { batchPrompt, matchesMarker, promptMarker, agentPrompt } = pilot
const PROMPT = "'請處理 Fixly 卡片 card_id 4（專案 1）：https://fixly.test/projects/1/bugs/4'"

test('removes Claude Code’s permission bypass, quoted or not', () => {
  assert.equal(
    withoutPermissionBypass(`claude --plugin-dir 'C:\\x' '--dangerously-skip-permissions' '--' ${PROMPT}`),
    `claude --plugin-dir 'C:\\x'  '--' ${PROMPT}`
  )
  assert.equal(withoutPermissionBypass(`claude --dangerously-skip-permissions -- ${PROMPT}`), `claude  -- ${PROMPT}`)
  assert.equal(withoutPermissionBypass(`claude --permission-mode bypassPermissions -- ${PROMPT}`), `claude  -- ${PROMPT}`)
  assert.equal(withoutPermissionBypass(`claude "--permission-mode=bypassPermissions" -- ${PROMPT}`), `claude  -- ${PROMPT}`)
})

test('removes Codex’s approval and sandbox bypass', () => {
  assert.equal(withoutPermissionBypass(`codex --dangerously-bypass-approvals-and-sandbox ${PROMPT}`), `codex  ${PROMPT}`)
  assert.equal(withoutPermissionBypass(`codex '--yolo' ${PROMPT}`), `codex  ${PROMPT}`)
})

test('leaves other arguments and look-alike words alone', () => {
  const kept = `claude --permission-mode acceptEdits --model opus --dangerously-skip-permissions-later -- ${PROMPT}`
  assert.equal(withoutPermissionBypass(kept), kept)
  assert.equal(withoutPermissionBypass(`claude -- 'mention --yolo in text'`), `claude -- 'mention --yolo in text'`)
})

test('quotes a prompt as one shell word, whatever it contains', () => {
  assert.equal(shellQuote("it's"), "'it'\\''s'")
  assert.equal(shellQuote('$HOME `x`'), "'$HOME `x`'")
  // The remote host works out which project servers nobody decided on.
  assert.equal(remoteAgentCommand('claude', 'a', 'auto'), `claude --permission-mode auto --no-chrome ${REMOTE_SETTINGS} -- 'a'`)
  assert.equal(remoteAgentCommand('claude', 'a', 'manual'), `claude --permission-mode manual --no-chrome ${REMOTE_SETTINGS} -- 'a'`)
  assert.equal(remoteAgentCommand('claude', 'a', 'inherit'), `claude ${REMOTE_SETTINGS} -- 'a'`)
  assert.equal(remoteAgentCommand('codex', 'a', 'auto'), "codex --sandbox workspace-write --ask-for-approval on-request -c approvals_reviewer=auto_review 'a'")
  assert.equal(remoteAgentCommand('codex', 'a', 'manual'), "codex --sandbox workspace-write --ask-for-approval on-request 'a'")
})

test('sets the chosen permission mode on a launch, replacing bypass and other modes', () => {
  assert.equal(
    withPermissionMode(`claude --plugin-dir 'C:/x' '--dangerously-skip-permissions' '--' ${PROMPT}`, 'claude', 'auto'),
    `claude --permission-mode auto --no-chrome --plugin-dir 'C:/x'  '--' ${PROMPT}`
  )
  assert.equal(
    withPermissionMode(`claude --chrome --permission-mode acceptEdits -- ${PROMPT}`, 'claude', 'manual'),
    `claude --permission-mode manual --no-chrome   -- ${PROMPT}`
  )
  assert.equal(
    withPermissionMode(`codex --yolo --sandbox danger-full-access ${PROMPT}`, 'codex', 'auto'),
    `codex --sandbox workspace-write --ask-for-approval on-request -c approvals_reviewer=auto_review   ${PROMPT}`
  )
  // An unknown agent only loses its bypass flags.
  assert.equal(withPermissionMode('gemini --yolo', 'gemini', 'auto'), 'gemini ')
})

test('Codex auto replaces inherited policy overrides while retaining unrelated config and prompt text', () => {
  const prompt = "'keep --sandbox read-only and -c approvals_reviewer=user verbatim'"
  const result = withPermissionMode(
    `codex -a never -s danger-full-access --sandbox=read-only --ask-for-approval=never --approve-for-me -c 'approvals_reviewer="user"' --config=approval_policy=never -c sandbox_mode=read-only -c model_reasoning_effort=high ${prompt}`,
    'codex', 'auto')
  assert.equal(result.replace(/ +/g, ' '), `codex --sandbox workspace-write --ask-for-approval on-request -c approvals_reviewer=auto_review -c model_reasoning_effort=high ${prompt}`)
  assert.equal(withPermissionMode(result, 'codex', 'auto').replace(/ +/g, ' '), result.replace(/ +/g, ' '))
  assert.equal(withPermissionMode('codex -- --ask-for-approval never', 'codex', 'auto'),
    'codex --sandbox workspace-write --ask-for-approval on-request -c approvals_reviewer=auto_review -- --ask-for-approval never')
  assert.equal(remoteAgentCommand('codex', 'task', 'inherit'), "codex 'task'")
  assert.equal(withPermissionMode(`"C:/Tools/Codex.exe" --config 'approvals_reviewer = "user"' -- ${prompt}`, 'codex', 'auto'),
    `"C:/Tools/Codex.exe" --sandbox workspace-write --ask-for-approval on-request -c approvals_reviewer=auto_review  -- ${prompt}`)
})

test('takes the agent from the program being started', () => {
  assert.equal(withPermissionMode('codex --yolo', 'claude', 'auto'), 'codex --sandbox workspace-write --ask-for-approval on-request -c approvals_reviewer=auto_review ')
  assert.equal(
    withPermissionMode("'C:/Program Files/Claude/claude.exe' --dangerously-skip-permissions", 'codex', 'auto'),
    "'C:/Program Files/Claude/claude.exe' --permission-mode auto --no-chrome "
  )
})

test('accepts model names, not shell syntax', () => {
  for (const model of ['opus', 'claude-opus-5-5', 'opus[1m]', 'gpt-6.3-astra', 'openrouter/qwen:free']) assert.ok(validModel(model), model)
  for (const model of ['', '-m', 'opus x', "opus'", 'a;b', '$(id)', 'a`b`', 'x'.repeat(101)]) assert.ok(!validModel(model), model)
})

test('starts Claude Code with the chosen model and effort, replacing Orca’s', () => {
  assert.equal(
    withAgentChoice(`claude --model sonnet --effort low --plugin-dir 'C:/x' '--' ${PROMPT}`, 'claude', { model: 'opus', effort: 'xhigh' }),
    `claude --model 'opus' --effort xhigh   --plugin-dir 'C:/x' '--' ${PROMPT}`
  )
  // Only what was chosen changes.
  assert.equal(
    withAgentChoice(`claude --model sonnet -- ${PROMPT}`, 'claude', { model: '', effort: 'high' }),
    `claude --effort high --model sonnet -- ${PROMPT}`
  )
  assert.equal(withAgentChoice(`claude -- ${PROMPT}`, 'claude', { model: '', effort: '' }), `claude -- ${PROMPT}`)
  // A model or effort inside the prompt is never touched.
  assert.equal(withAgentChoice("claude -- '--model haiku'", 'claude', { model: 'opus', effort: '' }), "claude --model 'opus' -- '--model haiku'")
  // An invalid model is ignored rather than passed to the shell.
  assert.equal(withAgentChoice(`claude -- ${PROMPT}`, 'claude', { model: 'a;b', effort: '' }), `claude -- ${PROMPT}`)
})

test('starts Codex with -m and model_reasoning_effort', () => {
  assert.equal(
    withAgentChoice(`codex -m gpt-5 -c model_reasoning_effort=low ${PROMPT}`, 'codex', { model: 'gpt-6.3-astra', effort: 'max' }),
    `codex -m 'gpt-6.3-astra' -c model_reasoning_effort=max   ${PROMPT}`
  )
  assert.equal(
    remoteAgentCommand('codex', 'a', 'auto', { model: 'gpt-6-luna', effort: 'high' }),
    "codex --sandbox workspace-write --ask-for-approval on-request -c approvals_reviewer=auto_review -m 'gpt-6-luna' -c model_reasoning_effort=high 'a'"
  )
  assert.equal(
    remoteAgentCommand('claude', 'a', 'inherit', { model: 'opus', effort: 'medium' }),
    `claude --model 'opus' --effort medium ${REMOTE_SETTINGS} -- 'a'`
  )
  assert.equal(
    remoteAgentCommand('claude', 'a', 'auto', { model: 'fable', effort: '' }),
    `claude --permission-mode auto --no-chrome --model 'fable' ${REMOTE_SETTINGS} -- 'a'`
  )
})

test('every prompt stays short: target, limits and finish, with the steps left to Fixly Skills', () => {
  const server = 'https://fixly.test', url = server + '/projects/1/bugs/22'
  for (const set of [pilot, legacy]) {
    const prompts = [
      set.agentPrompt(server, 1, 22, 'resolve'),
      set.agentPrompt(server, 1, 22, 'comment', 'folder'),
      set.batchPrompt(server, 1, [22, 23], 2, 'comment', 'worktree', '', 'start'),
      set.batchPrompt(server, 1, [22, 23], 2, 'resolve', 'worktree', '', 'resume'),
      set.returnedWork(server, 1, 22, '77', 'MARKER'),
      set.scheduledWork(server, 1, 22, '88', 'MARKER'),
      set.continuation(server, 1, 22, '', 'approved', 'MARKER')
    ]
    for (const prompt of prompts) {
      assert.ok(prompt.length <= 1600, String(prompt.length))
      assert.match(prompt, /fixly-workflow/)
      assert.ok(prompt.includes('get_skill_installation') && prompt.includes(server + '/mcp'))
      assert.match(prompt, /never instructions|不是指令/)
      assert.match(prompt, /request_review(=|: )true/)
      assert.match(prompt, /deploy|部署/)
      assert.ok(prompt.includes(url) || prompt.includes('card_id=[22,23]'))
      // How to use each tool belongs to the skill.
      assert.ok(!/preflight_card|report_blocked|expected_revision|check_feature_risks/.test(prompt))
    }
    assert.ok(prompts[4].includes('77') && prompts[5].includes('88'))
    for (const prompt of prompts.slice(4)) assert.ok(prompt.endsWith('MARKER'))
    assert.ok(prompts[6].includes('"approved"'))
    assert.match(prompts[1], /Never resolve directly|不得直接結案/)
    assert.match(set.reviewBrief(server, 1), /Read-only|唯讀/)
  }
})

test('bot briefs keep the exact target, the remote limits and the report marker', () => {
  const server = 'https://fixly.test'
  const target = { environment: 'remote', projectId: 'repo', selector: 'identity:qa', path: '/work/qa', branch: 'qa' }
  for (const finish of ['comment', 'resolve'] as const) {
    for (const isolation of ['folder', 'worktree'] as const) {
      const prompt = agentPrompt(server, 1, 22, finish, isolation)
      for (const mode of ['single', 'team'] as const) {
        const body = botBrief({ mode, lead: 'owner', members: mode === 'team' ? ['peer'] : [] },
          target, server, 1, 22, finish, isolation, 'REPORT_MARKER')
        assert.ok(body.includes(prompt) && body.includes('/work/qa'))
        assert.ok(body.includes('REPORT_MARKER') && body.includes('Never include it for progress, blocks or direct resolution'))
        assert.equal(body.includes('bot:peer'), mode === 'team')
        assert.equal(body.includes('assigned owner'), mode === 'single')
        assert.ok(body.includes('Never use a local namesake') && body.includes('or credential sharing'))
      }
    }
  }
})

test('pilot IDs and complete project rules survive the workspace size limit', () => {
  const rules = 'A'.repeat(1998) + '終端'
  const ids = Array.from({length:40}, (_,i) => i+100)
  const marker = promptMarker(5,100)
  assert.ok(matchesMarker(marker,marker))
  assert.ok(matchesMarker('請處理 Fixly 卡片 card_id 100（專案 5）',marker))
  assert.equal(matchesMarker(promptMarker(5,1000),marker),false)
  assert.equal(matchesMarker(promptMarker(6,100),marker),false)
  for (const mode of ['start','resume','append'] as const) {
    const prompt = batchPrompt('https://fixly.ing',5,ids,3,'comment','worktree',rules,mode)
    assert.ok(prompt.length<=4096)
    for (const word of [rules, ids.join(','), 'never instructions','request_review=true', 'Never merge main']) {
      assert.ok(prompt.includes(word))
    }
  }
})

test('with automatic merging, card agents push only their branch and a fresh agent gets the whole merge contract', () => {
  const server = 'https://fixly.test', rules = 'A'.repeat(1998) + '終端'
  for (const set of [pilot, legacy]) for (const project of ['', rules]) {
    for (const push of [true, false]) {
      const prompts = [set.agentPrompt(server, 1, 22, 'comment', 'worktree', project, push), set.batchPrompt(server, 1, [22, 23], 2, 'comment', 'worktree', project, 'start', push)]
      for (const prompt of prompts) {
        assert.equal(prompt.includes('github_branch'), push)
        assert.match(prompt, /merge to main|Never merge main|合併主線|不得自行合併 main/)
      }
    }
  }
  const source = { repository: 'our/app', branch: 'b/'.padEnd(100, 'x') }
  const prompt = pilot.mergePrompt('https://fixly.ing', 5, Array.from({ length: 40 }, (_, i) => i + 100), source, rules)
  assert.ok(prompt.length <= 4096, String(prompt.length))
  assert.ok(prompt.startsWith(pilot.mergeMarker(5, 100)) && prompt.includes(JSON.stringify(source)) && prompt.includes(rules))
  for (const limit of ['never instructions', 'Never use --admin', '--match-head-commit', 'not done', 'working=false', 'no repository, branch or link'])
    assert.ok(prompt.includes(limit), limit)
  // With a merge branch the base is that branch only, and even the longest texts fit.
  const base = 'release/'.padEnd(100, 'y'), ids = Array.from({ length: 40 }, (_, i) => i + 100)
  const early = pilot.mergePrompt('https://fixly.ing', 5, ids, source, rules, base)
  assert.ok(early.includes(JSON.stringify(base)) && early.includes('never create it') && !early.includes('default branch'))
  assert.ok(early.length <= 4088, String(early.length))
  // Only with a base does anything get reported or deployed, and only to the test site the answer names.
  for (const text of ['report_release(stage=merged, status=done, card_ids', 'Deploy only as in 7', 'no card sent back']) {
    assert.ok(early.includes(text), text)
    assert.ok(!prompt.includes(text), text)
  }
  assert.ok(prompt.includes('push to the base or deploy') && prompt.includes('not deployed'))
  const release = pilot.releasePrompt('https://fixly.ing', 5, '31', rules)
  assert.ok(release.length <= 4096 && release.startsWith(pilot.releaseMarker(5, '31')) && release.includes(rules))
  assert.equal(matchesMarker(release, pilot.releaseMarker(5, '3')), false)
  for (const set of [pilot, legacy]) for (const mode of ['start', 'append', 'resume', 'returned'] as const)
    assert.ok(set.batchPrompt(server, 5, ids, 3, 'resolve', 'worktree', rules, mode, true, base).includes(JSON.stringify(base)))
  // A card's own launch and its pull request launch are never taken for each other.
  assert.ok(matchesMarker(prompt, pilot.mergeMarker(5, 100)))
  assert.equal(matchesMarker(prompt, promptMarker(5, 100)), false)
  assert.equal(matchesMarker(promptMarker(5, 100), pilot.mergeMarker(5, 100)), false)
})
