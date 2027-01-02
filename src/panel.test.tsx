// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel.tsx'
import { sampleSettings, sampleState } from './fixtures.ts'
import type { ProjectSettingsChange } from './protocol.ts'

const ORIGIN = 'https://fixly.test'

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

test('lists waiting cards and hands one to the agent on a press', async () => {
  const asked: unknown[] = []
  let current = sampleState()
  const host = mockHost({
    requests: {
      'fixly.state': () => current,
      'fixly.start': (input) => {
        asked.push(input)
        current = sampleState({
          projects: [{ ...current.projects[0], cards: [] }, current.projects[1]],
          runs: [
            {
              projectId: 1,
              cardId: 4,
              key: '#3',
              claimed: false,
              blocked: false,
              title: '手機版按鈕太小',
              workspaceId: 'ws-1',
              agent: 'claude',
              choice: null,
              state: 'working',
              isolation: 'worktree',
              remote: false,
              startedAt: 1_765_000_000_000,
              url: `${ORIGIN}/projects/1/bugs/4`
            }
          ]
        })
        return { ok: true, message: null, state: current }
      }
    }
  })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: '手機版按鈕太小' }))
  assert.ok(view.find({ text: /有 1 個 Fixly 專案還沒指定 Orca 專案/ }))

  await view.press({ role: 'button', text: '交給 agent' })
  assert.deepEqual(asked, [{ projectId: 1, cardId: 4 }])
  assert.equal(view.valueOf({ label: 'Fixly' }), 'runs')
  assert.ok(view.find({ label: '處理中（0）' }))
  assert.ok(view.find({ text: '其他派送紀錄' }))
  // Started, but Fixly does not show the card as claimed yet.
  assert.ok(view.find({ text: '等待認領' }))
  assert.ok(view.find({ text: /agent 還沒在 Fixly 認領這張卡片/ }))
  assert.ok(view.find({ text: /^#3 · claude/ }))
  assert.ok(view.find({ text: /已為卡片 #3 建立工作區/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('board lists count all six open cards and one blocked in progress, with only five assignable', async () => {
  const current = sampleState()
  const project = current.projects[0]
  const original = project.cards[0]
  project.cards = [2, 3, 5, 6, 7, 8].map(id => ({
    ...original, id, key: '#' + id, title: 'Issue ' + id, assignee: id === 2 ? 'alice' : null
  }))
  current.progress = [{ projectId: 1, cardId: 4, key: '#4', title: 'Blocked issue', projectName: project.name,
    listName: '處理中', assignee: 'alice', blockedReason: 'Need details', url: ORIGIN + '/projects/1/bugs/4' }]
  view = await mount(panel, { host: mockHost({ requests: { 'fixly.state': () => current } }) })
  assert.ok(view.find({ label: '開啟（6）' }))
  assert.ok(view.find({ label: '處理中（1）' }))
  assert.ok(view.find({ text: 'Issue 2' }))
  assert.ok(view.find({ text: '已指派' }))
  assert.ok(view.find({ text: '全部交給 agent（5）' }))
  assert.equal(view.findAll({ role: 'button', text: '交給 agent' }).length, 5)
  await view.select({ label: 'Fixly' }, 'runs')
  assert.equal(view.find({ text: 'Issue 2' }), null)
  assert.ok(view.find({ text: '#4 · Blocked issue' }))
  assert.ok(view.find({ text: '無法處理' }))
  assert.ok(view.find({ text: '等待回應' }))
  assert.deepEqual(view.errors, [])
})

test('review tab lists the creator without dispatch or release actions', async () => {
  const current = sampleState()
  current.review = [{ projectId: 1, cardId: 4, key: '#2', title: 'Monthly report', projectName: 'Test',
    reviewer: 'customer', listName: 'Doing', assignee: 'developer', blockedReason: null, url: ORIGIN + '/projects/1/bugs/4' }]
  view = await mount(panel, { host: mockHost({ requests: { 'fixly.state': () => current } }) })
  assert.ok(view.find({ label: '待驗收（1）' }))
  await view.select({ label: 'Fixly' }, 'review')
  assert.ok(view.find({ text: '#2 · Monthly report' }))
  assert.ok(view.find({ text: /開卡人.*customer/ }))
  assert.equal(view.find({ text: '解除指派' }), null)
  assert.deepEqual(view.errors, [])
})

test('board-only progress shows a waiting card with its reason and no workspace actions', async () => {
  const current = twoProjects()
  const card = { projectId: 1, cardId: 5, key: '#4', title: 'Login', projectName: 'QA', listName: 'Doing',
    assignee: 'alice', blockedReason: 'Need details', url: ORIGIN + '/projects/1/bugs/5' }
  current.progress = [card, { ...card, projectId: 3, projectName: 'Other', title: 'Unrelated' }]
  view = await mount(panel, { host: mockHost({ requests: { 'fixly.state': () => current } }) })
  await view.select({ label: '顯示專案' }, '1')
  await view.select({ label: 'Fixly' }, 'runs')
  assert.ok(view.find({ text: '#4 · Login' }))
  assert.ok(view.find({ text: 'QA · Doing · alice' }))
  assert.ok(view.find({ text: '等待回應' }))
  assert.ok(view.find({ text: 'Need details' }))
  assert.equal(view.find({ text: /Unrelated/ }), null)
  assert.equal(view.find({ text: '開啟工作區' }), null)
  assert.equal(view.find({ text: '移除紀錄' }), null)
  await view.press({ role: 'button', text: 'English' })
  assert.ok(view.find({ text: 'Awaiting response' }))
  assert.deepEqual(view.errors, [])
})

test('shows a run as 處理中 once the card is claimed in Fixly', async () => {
  const run = {
    projectId: 1,
    cardId: 4,
    key: 'FX-3',
    claimed: true,
    blocked: false,
    title: '手機版按鈕太小',
    workspaceId: 'ws-1',
    agent: 'claude',
    choice: 'opus · high',
    state: 'working' as const,
    isolation: 'worktree' as const,
    remote: false,
    startedAt: 1_765_000_000_000,
    url: `${ORIGIN}/projects/1/bugs/4`
  }
  const progress = [{ projectId: 1, cardId: 4, key: 'FX-3', title: 'Joined', projectName: 'QA', listName: 'Doing',
    assignee: 'alice', blockedReason: null, url: run.url }]
  const host = mockHost({ requests: { 'fixly.state': () => sampleState({ runs: [run], progress }) } })
  view = await mount(panel, { host })
  await view.select({ label: 'Fixly' }, 'runs')
  assert.ok(view.find({ text: '處理中' }))
  assert.ok(view.find({ text: /^FX-3 · claude · opus · high/ }))
  assert.ok(view.find({ text: 'QA · Doing · alice' }))
  assert.equal(view.find({ text: 'FX-3 · Joined' }), null)
  assert.equal(view.find({ text: '等待認領' }), null)
  assert.equal(view.find({ text: /agent 還沒在 Fixly 認領/ }), null)
  assert.deepEqual(view.errors, [])
})

test('shows a run whose card is marked 無法處理, whatever the agent is doing', async () => {
  const run = {
    projectId: 1,
    cardId: 4,
    key: '#3',
    claimed: true,
    blocked: true,
    title: '手機版按鈕太小',
    workspaceId: 'ws-1',
    agent: 'claude',
    choice: null,
    state: 'done' as const,
    isolation: 'worktree' as const,
    remote: false,
    startedAt: 1_765_000_000_000,
    url: `${ORIGIN}/projects/1/bugs/4`
  }
  const host = mockHost({ requests: { 'fixly.state': () => sampleState({ runs: [run] }) } })
  view = await mount(panel, { host })
  await view.select({ label: 'Fixly' }, 'runs')
  assert.ok(view.find({ text: '無法處理' }))
  assert.ok(view.find({ text: /在 Fixly 按「恢復處理」/ }))
  assert.ok(view.find({ text: /持續負責的原帳號.*MCP 標記/ }))
  assert.equal(view.find({ text: '已完成' }), null)
  assert.deepEqual(view.errors, [])
})

test('opens only pages of the configured Fixly site', async () => {
  const foreign = sampleState()
  foreign.projects[0].cards[0].url = 'https://evil.test/projects/1/bugs/4'
  const host = mockHost({ requests: { 'fixly.state': () => foreign } })
  view = await mount(panel, { host })
  await view.press({ role: 'button', text: '在 Fixly 開啟' })
  assert.equal(host.calls.filter((call) => call.method === 'shell.openExternal').length, 0)
  await view.unmount()

  const host2 = mockHost({ requests: { 'fixly.state': () => sampleState() } })
  view = await mount(panel, { host: host2 })
  await view.press({ role: 'button', text: '在 Fixly 開啟' })
  assert.deepEqual(
    host2.calls.filter((call) => call.method === 'shell.openExternal').map((call) => call.params),
    [{ url: `${ORIGIN}/projects/1/bugs/4` }]
  )
})

test('validates whole minutes and shows the saved polling interval in both languages', async () => {
  const requests: number[] = []
  let current = sampleState()
  view = await mount(panel, { host: mockHost({ requests: {
    'fixly.state': () => current,
    'fixly.setPollMinutes': ({ minutes }) => {
      requests.push(minutes)
      current = sampleState({ pollMinutes: minutes })
      return { ok: true, state: current, message: null }
    }
  } }) })
  await view.press({ role: 'button', label: '設定' })
  const field = { label: '檢查間隔（分鐘）', type: 'Input' }
  assert.equal(view.find(field)?.props.value, '1')
  for (const value of ['0', '1.5', '1e2', '1441']) {
    await view.type(field, value, { replace: true, submit: true })
    assert.equal(view.find(field)?.props.invalid, true)
  }
  assert.deepEqual(requests, [])
  await view.type(field, '5', { replace: true })
  await view.press({ role: 'button', text: '套用間隔' })
  assert.deepEqual(requests, [5])
  await view.press({ role: 'button', text: 'English' })
  assert.equal(view.find({ label: 'Interval (minutes)', type: 'Input' })?.props.value, '5')
  await view.type({ label: 'Interval (minutes)', type: 'Input' }, '12', { replace: true, submit: true })
  assert.deepEqual(requests, [5, 12])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('takes the token in a password field and never keeps it in the panel', async () => {
  const tokens: unknown[] = []
  let current = sampleState({ hasToken: false, connection: { state: 'unconfigured', message: '請輸入 Fixly 的 API 權杖。', login: null, checkedAt: 1 } })
  const host = mockHost({
    requests: {
      'fixly.state': () => current,
      'fixly.setToken': (input) => {
        tokens.push(input)
        current = sampleState()
        return { ok: true, message: null, state: current }
      }
    }
  })
  view = await mount(panel, { host })
  await view.press({ role: 'button', label: '設定' })
  const field = view.find({ label: '外掛連線 API Key', type: 'Input' })
  assert.equal(field?.props.type, 'password')
  const token = `fixly_${'cd'.repeat(32)}`
  await view.type({ label: '外掛連線 API Key', type: 'Input' }, token, { submit: true })
  assert.deepEqual(tokens, [{ token }])
  assert.ok(view.find({ text: '已設定' }))
  assert.ok(!JSON.stringify(view.persisted).includes(token))
  assert.deepEqual(view.errors, [])
})

function twoProjects() {
  const base = sampleState()
  return sampleState({
    projects: [
      base.projects[0],
      {
        projectId: 3,
        name: 'ShopWeb',
        role: 'PM',
        settings: sampleSettings({
          agent: 'codex',
          choices: { claude: { model: '', effort: '' }, codex: { model: 'gpt-6-luna', effort: 'high' } },
          autoStart: false
        }),
        orcaProjectKey: 'ssh:dev|repo-9',
        orcaProjectLabel: 'ShopWeb（SSH · /srv/repos/ShopWeb）',
        orcaProjectMissing: false,
        cards: [{ id: 30, key: 'IL-0', title: '匯入失敗', listName: '開啟', created: null, comments: 0, attachments: 0, url: `${ORIGIN}/projects/3/bugs/30`, queued: false }]
      }
    ]
  })
}

test('follows the focused workspace’s project, or shows all or one project', async () => {
  const asked: unknown[] = []
  const host = mockHost({
    requests: {
      'fixly.state': () => twoProjects(),
      'fixly.focus': (input) => {
        asked.push(input)
        return { projectIds: [3], label: 'ShopWeb（SSH · /srv/repos/ShopWeb）' }
      }
    }
  })
  view = await mount(panel, { host })
  await view.emit('workspace.changed', {
    context: { workspaceId: 'identity:wt2:ssh:abc', branch: 'main', displayName: 'main', terminals: [] }
  })
  assert.deepEqual(asked, [{ workspaceId: 'identity:wt2:ssh:abc' }])
  assert.equal(view.valueOf({ label: '顯示專案' }), 'auto')
  assert.ok(view.find({ text: '匯入失敗' }))
  assert.equal(view.find({ text: '手機版按鈕太小' }), null)

  await view.select({ label: '顯示專案' }, 'all')
  assert.ok(view.find({ text: '匯入失敗' }))
  assert.ok(view.find({ text: '手機版按鈕太小' }))

  await view.select({ label: '顯示專案' }, '1')
  assert.equal(view.find({ text: '匯入失敗' }), null)
  assert.ok(view.find({ text: '手機版按鈕太小' }))
  assert.equal(view.persisted.plugin.view, '1')
  assert.deepEqual(view.errors, [])
})

test('shows every project when the focused workspace has none mapped', async () => {
  const host = mockHost({
    requests: {
      'fixly.state': () => twoProjects(),
      'fixly.focus': () => ({ projectIds: [], label: 'CoWork' })
    }
  })
  view = await mount(panel, { host })
  await view.emit('workspace.changed', { context: { workspaceId: 'ws-cowork', branch: 'main', displayName: 'main', terminals: [] } })
  assert.ok(view.find({ text: /目前工作區（CoWork）沒有對應的 Fixly 專案/ }))
  assert.ok(view.find({ text: '匯入失敗' }))
  assert.ok(view.find({ text: '手機版按鈕太小' }))
})

test('offers projects on SSH hosts in the mapping and keeps a missing one visible', async () => {
  const state = sampleState()
  state.projects[0] = { ...state.projects[0], orcaProjectKey: 'ssh:gone|repo-7', orcaProjectLabel: 'old（SSH · /srv/old）', orcaProjectMissing: true }
  const mapped: unknown[] = []
  const host = mockHost({
    requests: {
      'fixly.state': () => state,
      'fixly.mapProject': (input) => {
        mapped.push(input)
        return { ok: true, message: null, state }
      },
      'fixly.focus': () => ({ projectIds: [], label: null })
    }
  })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: /主機可能未連線/ }))
  assert.ok(view.summary().includes('Callout warning "找不到對應的 Orca 專案"'))
  assert.equal(view.find({ role: 'button', text: '交給 agent' })?.props.disabled, true)
  await view.select({ label: 'Fixly' }, 'projects')
  assert.equal(view.valueOf({ label: '處理它的 Orca 專案' }), 'ssh:gone|repo-7')
  await view.select({ label: '處理它的 Orca 專案' }, 'ssh:dev|repo-9')
  assert.deepEqual(mapped, [{ projectId: 1, orcaProjectKey: 'ssh:dev|repo-9' }])
  assert.deepEqual(view.errors, [])
})

/** A host whose worker applies each project settings change to the state, as the real worker does. */
function settingsHost(start = sampleState()) {
  let current = start
  const changes: { projectId: number; change: ProjectSettingsChange }[] = []
  const host = mockHost({
    requests: {
      'fixly.state': () => current,
      'fixly.projectSettings': (input) => {
        changes.push(input)
        const { projectId, change } = input
        current = {
          ...current,
          projects: current.projects.map((project) => {
            if (project.projectId !== projectId) return project
            const settings = { ...project.settings, choices: { ...project.settings.choices } }
            if (change.bot) settings.bot = change.bot
            if (change.bot === null) delete settings.bot
            if (change.batch !== undefined) settings.batch = change.batch
            if (change.collectSeconds !== undefined) settings.collectSeconds = change.collectSeconds
            if (change.maxWaitMinutes !== undefined) settings.maxWaitMinutes = change.maxWaitMinutes
            if (change.reuseBatch !== undefined) settings.reuseBatch = change.reuseBatch
            if (change.agent) {
              settings.agent = change.agent
              delete settings.bot
            }
            if (change.finish) settings.finish = change.finish
            if (change.permissions) settings.permissions = change.permissions
            if (change.autoStart !== undefined) settings.autoStart = change.autoStart
            if (change.choice) {
              const before = settings.choices[change.choice.agent]
              settings.choices[change.choice.agent] = {
                model: change.choice.model ?? before.model,
                effort: change.choice.effort ?? before.effort
              }
            }
            return { ...project, settings }
          })
        }
        return { ok: true, message: null, state: current }
      }
    }
  })
  return { host, changes }
}

test('picks the model and reasoning effort of each project’s agent', async () => {
  const { host, changes } = settingsHost()
  view = await mount(panel, { host })
  await view.select({ label: 'Fixly' }, 'projects')
  assert.equal(view.valueOf({ label: 'Claude Code 的模型' }), '__default')
  assert.equal(view.valueOf({ label: 'Claude Code 的思考能力' }), '__default')
  await view.select({ label: 'Claude Code 的模型' }, 'opus')
  await view.select({ label: 'Claude Code 的思考能力' }, 'xhigh')
  await view.select({ label: 'Claude Code 的思考能力' }, '__default')
  assert.deepEqual(changes, [
    { projectId: 1, change: { choice: { agent: 'claude', model: 'opus' } } },
    { projectId: 1, change: { choice: { agent: 'claude', effort: 'xhigh' } } },
    { projectId: 1, change: { choice: { agent: 'claude', effort: '' } } }
  ])
  assert.equal(view.valueOf({ label: 'Claude Code 的模型' }), 'opus')

  // Another model by name; a name a shell could misread is refused before it reaches the worker.
  await view.select({ label: 'Claude Code 的模型' }, '__other')
  await view.type({ label: '模型名稱' }, 'opus; rm -rf ~', { submit: true })
  assert.ok(view.find({ text: /模型名稱只能使用英文字母/ }))
  assert.equal(changes.length, 3)
  await view.type({ label: '模型名稱' }, 'claude-opus-5-5[1m]', { replace: true, submit: true })
  assert.deepEqual(changes[3], { projectId: 1, change: { choice: { agent: 'claude', model: 'claude-opus-5-5[1m]' } } })

  // Codex lists the models from its own cache.
  await view.select({ label: '處理卡片的 agent' }, 'codex')
  assert.deepEqual(changes[4], { projectId: 1, change: { agent: 'codex' } })
  assert.equal(view.valueOf({ label: 'Codex 的模型' }), '__default')
  assert.equal(view.find({ label: 'Claude Code 的模型' }), null)
  await view.select({ label: 'Codex 的模型' }, 'gpt-6-luna')
  assert.deepEqual(changes[5], { projectId: 1, change: { choice: { agent: 'codex', model: 'gpt-6-luna' } } })
  assert.deepEqual(view.errors, [])
})

test('switches a saved custom address to the official site only on request', async () => {
  const changes: unknown[] = []
  const host = mockHost({ requests: {
    'fixly.state': () => sampleState(),
    'fixly.setServer': input => {
      changes.push(input)
      return { ok: true, message: null, state: sampleState({
        server: 'https://fixly.ing', serverInput: 'https://fixly.ing', hasToken: false
      }) }
    }
  } })
  view = await mount(panel, { host })
  await view.press({ role: 'button', label: '設定' })
  assert.deepEqual(changes, [])
  await view.press({ role: 'button', text: '切換至 fixly.ing' })
  assert.deepEqual(changes, [{ url: 'https://fixly.ing' }])
  assert.equal(view.find({ text: '切換至 fixly.ing' }), null)
  assert.deepEqual(view.errors, [])
})

test('the gear button opens the connection settings in place of the tabs, and closes them', async () => {
  view = await mount(panel, { host: mockHost({ requests: { 'fixly.state': () => sampleState() } }) })
  assert.ok(view.find({ label: 'Fixly', type: 'Tabs' }))
  assert.equal(view.find({ label: 'Fixly 網址', type: 'Input' }), null)

  await view.press({ role: 'button', label: '設定' })
  assert.equal(view.find({ label: 'Fixly', type: 'Tabs' }), null)
  assert.ok(view.find({ label: 'Fixly 網址', type: 'Input' }))
  assert.ok(view.find({ text: '已設定' }))
  assert.ok(view.find({ text: '已連線，Fixly 身分：agent@example.com' }))
  assert.ok(view.find({ text: '清除這個網址的連線設定' }))
  assert.ok(view.find({ text: 'agent 主機的 Fixly MCP' }))
  assert.ok(view.find({ text: '遠端 Orca build-box' }))
  // Only the connection and MCP: project and agent settings live in the 專案 tab.
  assert.equal(view.find({ label: '處理卡片的 agent' }), null)
  assert.equal(view.find({ label: '處理它的 Orca 專案' }), null)
  assert.equal(view.find({ label: '並行上限（Bot 與 Agent）' }), null)

  await view.press({ role: 'button', label: '關閉設定' })
  assert.ok(view.find({ label: 'Fixly', type: 'Tabs' }))
  assert.equal(view.valueOf({ label: 'Fixly' }), 'queue')

  // Pressing the gear again closes it too.
  await view.press({ role: 'button', label: '設定' })
  assert.equal(view.persisted.plugin.settingsOpen, true)
  await view.press({ role: 'button', label: '設定' })
  assert.ok(view.find({ label: 'Fixly', type: 'Tabs' }))
  assert.equal(view.persisted.plugin.settingsOpen, false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('only the official site says the plugin added it to the MCP servers of Orca', async () => {
  const text = '外掛已把 fixly 加入這台 Orca 的 MCP servers。到 Orca 的 Settings → MCP servers 登入一次，Orca 裡的代理開新對話後就能使用。已經登入的代理不必再做下面的設定。'
  for (const server of ['https://fixly.ing', 'https://fixly.test']) {
    const connectionHost = mockHost({ requests: { 'fixly.state': () => sampleState({ server, serverInput: server }) } })
    view = await mount(panel, { host: connectionHost })
    await view.press({ role: 'button', label: '設定' })
    assert.equal(Boolean(view.find({ text })), server === 'https://fixly.ing')
    const manage = { role: 'button', text: '管理 MCP 連線' } as const
    assert.equal(Boolean(view.find(manage)), server === 'https://fixly.ing')
    if (server === 'https://fixly.ing') {
      await view.press(manage)
      assert.deepEqual(connectionHost.calls.filter(call => call.method === 'shell.openExternal').map(call => call.params),
        [{ url: 'https://fixly.ing/account/keys' }])
    }
    assert.equal(Boolean(view.find({ text: 'Fixly 0.70 起，新登入會跟隨帳號現在及未來的專案權限。舊連線可在「我的 API Key」切換。新增專案不會自動派工。' })), server === 'https://fixly.ing')
  }
})

test('MCP setup confirms the host and site without requesting a second credential', async () => {
  const requests: unknown[] = []
  const origin = 'https://fixly.test'
  const current = sampleState({ hasToken: true, server: origin, serverInput: origin, hosts: [
    { key: 'local', label: '本機', status: 'unknown', detail: null, checkedAt: null }
  ] })
  const guideHost = mockHost({ requests: {
    'fixly.state': () => current,
    'fixly.mcpSetup': input => {
      requests.push(input)
      return { ok: true, state: current, message: null }
    }
  } })
  view = await mount(panel, { host: guideHost })
  await view.press({ role: 'button', label: '設定' })
  await view.press({ role: 'button', text: '查看設定教學' })
  assert.deepEqual(guideHost.calls.filter(call => call.method === 'shell.openExternal').map(call => call.params), [{ url: `${origin}/guide/mcp` }])
  await view.press({ role: 'button', text: '設定 Fixly MCP' })
  assert.ok(!view.find({ label: 'AI 代理權杖', type: 'Input' }))
  assert.deepEqual(requests, [])
  await view.press({ role: 'button', text: '驗證並設定' })
  assert.deepEqual(requests, [{ host: 'local', origin }])
  assert.deepEqual(view.errors, [])
})

test('English sidebar confirms cleanup for the selected remote host, including after forgetting credentials', async () => {
  const requests: unknown[] = []
  const current = sampleState({ hasToken: false, server: null, hosts: [
    { key: 'runtime:env-1', label: '遠端 Orca build-box', status: 'unknown', detail: null, checkedAt: null }
  ] })
  view = await mount(panel, { host: mockHost({ requests: {
    'fixly.state': () => current,
    'fixly.mcpRemove': input => {
      requests.push(input)
      return { ok: true, state: current, message: '已移除這台主機的使用者層級 Fixly MCP 與該處的權杖。' }
    }
  } }) })
  await view.press({ role: 'button', text: 'English' })
  await view.press({ role: 'button', label: 'Settings' })
  assert.ok(view.find({ text: 'Remote Orca build-box' }))
  await view.press({ role: 'button', text: 'Remove Fixly MCP' })
  await view.press({ role: 'button', text: 'Cancel' })
  assert.deepEqual(requests, [])
  await view.press({ role: 'button', text: 'Remove Fixly MCP' })
  await view.press({ role: 'button', text: 'Confirm removal' })
  assert.deepEqual(requests, [{ host: 'runtime:env-1' }])
  assert.ok(view.find({ text: 'Removed the user-scope Fixly MCP entry and its token from this host.' }))
  await view.press({ role: 'button', text: '繁中' })
  assert.ok(view.find({ text: '移除 Fixly MCP' }))
  assert.deepEqual(view.errors, [])
})

test('credential cleanup requires confirmation for both actions and reports unverified hosts', async () => {
  const current = sampleState()
  const cleared: string[] = []
  view = await mount(panel, { host: mockHost({ requests: {
    'fixly.state': () => current,
    'fixly.clearToken': () => {
      cleared.push('token')
      return { ok: true, state: current, message: null, cleanup: { removed: 1, skipped: 0, pending: ['runtime:env-1'] } }
    },
    'fixly.forgetServer': () => { cleared.push('server'); return { ok: true, state: current, message: null } }
  } }) })
  await view.press({ role: 'button', label: '設定' })
  await view.press({ role: 'button', text: '移除權杖' })
  await view.press({ role: 'button', text: '取消' })
  await view.press({ role: 'button', text: '清除這個網址的連線設定' })
  assert.deepEqual(cleared, [])
  await view.press({ role: 'button', text: '確認並自動清理' })
  assert.deepEqual(cleared, ['server'])
  await view.press({ role: 'button', text: 'English' })
  await view.press({ role: 'button', text: 'Remove token' })
  await view.press({ role: 'button', text: 'Confirm and clean up' })
  assert.deepEqual(cleared, ['server', 'token'])
  assert.ok(view.find({ text: /Cleanup unconfirmed \(Remote Orca build-box\)/ }))
  assert.deepEqual(view.errors, [])
})

test('a tab saved as 設定 by an older version shows 待處理', async () => {
  view = await mount(panel, {
    host: mockHost({ requests: { 'fixly.state': () => sampleState() } }),
    persisted: { plugin: { tab: 'settings' } }
  })
  assert.equal(view.valueOf({ label: 'Fixly' }), 'queue')
  assert.ok(view.find({ text: '手機版按鈕太小' }))
  await view.select({ label: 'Fixly' }, 'projects')
  assert.equal(view.persisted.plugin.tab, 'projects')
  assert.deepEqual(view.errors, [])
})

test('lists each Fixly project with its role, cards and own settings in the 專案 tab', async () => {
  const { host, changes } = settingsHost(twoProjects())
  view = await mount(panel, { host })
  await view.select({ label: 'Fixly' }, 'projects')
  // Shared settings at the top.
  assert.equal(view.valueOf({ label: '列出遠端 Orca（SSH 主機）上的專案' }), true)
  assert.equal(view.valueOf({ label: '並行上限（Bot 與 Agent）' }), '2')
  // One collapsible per project; the first is open.
  const first = view.find({ type: 'Collapsible', label: 'Fixly Web' }) ?? view.findAll({ type: 'Collapsible' })[0]
  assert.equal(first?.props.title, 'Fixly Web')
  assert.equal(first?.props.description, '開發者 · 開啟 1 張 · fixly-web · Claude Code · 自動開工')
  const second = view.findAll({ type: 'Collapsible' })[1]
  assert.equal(second?.props.title, 'ShopWeb')
  assert.equal(second?.props.description, 'PM · 開啟 1 張 · ShopWeb（SSH · /srv/repos/ShopWeb） · Codex')
  assert.equal(view.valueOf({ label: '處理卡片的 agent' }), 'claude')
  assert.equal(view.valueOf({ label: '新卡片自動交給 agent' }), true)

  // Opening the second shows its own settings, and closes the first.
  await view.toggle(second!)
  assert.equal(view.persisted.plugin.openProject, 3)
  assert.equal(view.valueOf({ label: '處理卡片的 agent' }), 'codex')
  assert.equal(view.valueOf({ label: 'Codex 的模型' }), 'gpt-6-luna')
  assert.equal(view.valueOf({ label: 'Codex 的思考能力' }), 'high')
  assert.equal(view.valueOf({ label: '新卡片自動交給 agent' }), false)
  await view.select({ label: 'agent 的權限' }, 'inherit')
  assert.ok(view.summary().includes('Callout warning "agent 可能不經確認就執行指令"'))
  await view.toggle({ label: '新卡片自動交給 agent' })
  await view.select({ label: 'agent 完成後' }, 'resolve')
  assert.deepEqual(changes, [
    { projectId: 3, change: { permissions: 'inherit' } },
    { projectId: 3, change: { autoStart: true } },
    { projectId: 3, change: { finish: 'resolve' } }
  ])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('the 專案 tab lists only the project chosen in 顯示專案, opened', async () => {
  const titles = () => view!.findAll({ type: 'Collapsible' }).map((item) => item.props.title)
  const state = twoProjects()
  const other = { ...state.projects[0]!, projectId: 2, name: '其他專案', orcaProjectKey: null, orcaProjectLabel: null, cards: [] }
  const { host, changes } = settingsHost({ ...state, projects: [...state.projects, other] })
  view = await mount(panel, { host, persisted: { plugin: { tab: 'projects', view: 'all', openProject: null } } })
  assert.deepEqual(titles(), ['Fixly Web', 'ShopWeb', '其他專案'])

  await view.select({ label: '顯示專案' }, '3')
  assert.deepEqual(titles(), ['ShopWeb'])
  assert.equal(view.valueOf({ label: '處理卡片的 agent' }), 'codex')
  await view.toggle({ label: '新卡片自動交給 agent' })
  assert.deepEqual(changes, [{ projectId: 3, change: { autoStart: true } }])

  await view.select({ label: '顯示專案' }, '1')
  assert.deepEqual(titles(), ['Fixly Web'])
  assert.equal(view.valueOf({ label: '處理卡片的 agent' }), 'claude')

  // Projects without an Orca project are linked from here.
  await view.select({ label: '顯示專案' }, 'all')
  assert.deepEqual(titles(), ['Fixly Web', 'ShopWeb', '其他專案'])
  assert.deepEqual(view.errors, [])
})

test('the 專案 tab lists every project while 顯示專案 is hidden, whatever was chosen before', async () => {
  const { host } = settingsHost(sampleState())
  view = await mount(panel, { host, persisted: { plugin: { tab: 'projects', view: '1' } } })
  assert.equal(view.find({ label: '顯示專案' }), null)
  assert.deepEqual(view.findAll({ type: 'Collapsible' }).map((item) => item.props.title), ['Fixly Web', '其他專案'])
})

test('chooses a lead and distinct teammates, exposes bot permissions and returns to agent settings', async () => {
  const { host, changes } = settingsHost(sampleState({ bots: [
    { id: 'lead', name: 'Lead', paused: false }, { id: 'peer', name: 'Reviewer', paused: false }
  ] }))
  view = await mount(panel, { host })
  await view.select({ label: 'Fixly' }, 'projects')
  await view.select({ label: '派工方式' }, 'team')
  assert.equal(view.find({ label: 'agent 的權限' }), null)
  assert.ok(view.find({ text: /沿用各 Bot/ }))
  await view.select({ label: '主控 Bot' }, 'lead')
  await view.select({ label: '加入協作成員' }, 'peer')
  assert.deepEqual(changes[2].change.bot, { mode: 'team', lead: 'lead', members: ['peer'] })
  assert.equal(changes[0].change.autoStart, false)
  await view.press({ role: 'button', label: '移除 Reviewer · peer' })
  assert.deepEqual(changes[3].change.bot?.members, [])
  await view.select({ label: '派工方式' }, 'single')
  assert.ok(view.find({ label: '指定 Bot', type: 'Select' }))
  assert.ok(view.find({ text: /依角色和任務決定/ }))
  await view.select({ label: '派工方式' }, 'individual')
  await view.select({ label: '處理卡片的 agent' }, 'codex')
  assert.ok(view.find({ label: 'agent 的權限' }))
  assert.deepEqual(view.errors, [])
})

test('batch mode validates whole seconds, remembers reuse and switches back to per-card dispatch', async () => {
  const { host, changes } = settingsHost()
  view = await mount(panel, { host })
  await view.select({ label: 'Fixly' }, 'projects')
  const mode = { label: '派工方式' }
  const field = { label: '閒置時間（秒）', type: 'Input' }
  const cap = { label: '最長等待（分鐘）', type: 'Input' }
  const reuse = { label: '新卡優先通知同專案的原主 Agent' }
  assert.equal(view.valueOf(mode), 'individual')
  await view.select(mode, 'batch')
  assert.equal(view.find(field)?.props.value, '600')
  assert.equal(view.find(cap)?.props.value, '60')
  await view.type(cap, '9', { replace: true, submit: true })
  assert.equal(view.find(cap)?.props.invalid, true)
  await view.type(cap, '40', { replace: true })
  await view.press({ text: '套用分鐘' })
  assert.equal(view.valueOf(reuse), true)
  for (const invalid of ['0','2.5','1e2','601']) {
    await view.type(field, invalid, { replace: true, submit: true })
    assert.equal(view.find(field)?.props.invalid, true)
  }
  await view.type(field, '30', { replace: true })
  await view.press({ text: '套用秒數' })
  await view.toggle(reuse)
  assert.deepEqual(changes.map(row => row.change), [
    { bot: null, batch: true }, { maxWaitMinutes: 40 }, { collectSeconds: 30 }, { reuseBatch: false }
  ])
  assert.equal(view.valueOf(reuse), false)
  await view.select({ label: 'Fixly' }, 'queue')
  assert.ok(view.find({ text: '整批交給主 Agent（1）' }))
  await view.select({ label: 'Fixly' }, 'projects')
  await view.select(mode, 'individual')
  assert.equal(view.find(field), null)
  await view.select(mode, 'batch')
  assert.equal(view.find(field)?.props.value, '30')
  assert.equal(view.valueOf(reuse), false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('resuming a batch requires confirmation and excludes holds, submissions and resolved cards', async () => {
  const current = sampleState({ server: 'https://fixly.ing' })
  const states = ['interrupted', 'paused', 'decision', 'review', 'resolved']
  current.runs = states.map((batchState, i) => ({
    projectId: 1, cardId: i + 1, key: '#' + i, title: batchState, agent: 'claude', choice: null,
    batchState, batchId: 'B-7', state: 'done', workspaceId: 'ws-1', isolation: 'worktree',
    startedAt: 125, ...(batchState === 'review' ? { submittedAt: 180 } : {}), returned: i === 0,
    claimed: false, blocked: false, remote: false, url: ORIGIN + '/projects/1/bugs/' + (i + 1)
  }))
  current.review = [{ projectId: 1, cardId: 4, key: '#3', title: 'Review', projectName: 'Fixly Web',
    reviewer: 'customer', listName: 'Doing', assignee: 'developer', blockedReason: null, url: ORIGIN + '/projects/1/bugs/4' }]
  const calls: unknown[] = []
  view = await mount(panel, { host: mockHost({ requests: {
    'fixly.state': () => current,
    'fixly.resumeBatch': input => { calls.push(input); return { ok: true, message: null, state: current } }
  } }) })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.select({ label: 'Fixly' }, 'runs')
  assert.ok(view.find({ text: '中斷待核對' }))
  assert.ok(view.find({ text: '曾退回' }))
  assert.equal(view.findAll({ text: '續辦原批次' }).length, 1)
  await view.press({ text: '續辦原批次' })
  assert.ok(view.find({ text: /MCP 伺服器登入 Fixly/ }))
  await view.press({ text: '取消' })
  await view.press({ text: '續辦原批次' })
  assert.deepEqual(calls, [])
  await view.press({ text: '已確認停工，接續批次' })
  assert.deepEqual(calls, [{ projectId: 1, cardId: 1, startedAt: 125 }])
  await view.select({ label: 'Fixly' }, 'review')
  assert.ok(view.find({ text: '整批規劃 B-7' }))
  assert.ok(view.find({ text: /開始 .*送驗 / }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('queue failure stays visible when bots are unavailable and can be retried or cancelled', async () => {
  const state = sampleState({ bots: [] })
  const project = state.projects[0]
  project.settings.bot = { mode: 'single', lead: 'lead', members: [] }
  project.cards[0].queued = true
  project.cards[0].failure = { attempts: 1, automatic: true, reason: '無法取得本機 Bot 清單，請檢查 Orca CLI。' }
  const actions: unknown[] = []
  view = await mount(panel, { host: mockHost({ requests: {
    'fixly.state': () => state,
    'fixly.retryFailed': input => { actions.push(input); return { ok: true, state, message: null } },
    'fixly.cancelQueued': input => { actions.push(input); return { ok: true, state, message: null } }
  } }) })
  assert.ok(view.find({ text: '派送失敗' }))
  assert.ok(view.find({ text: /無法取得本機 Bot 清單/ }))
  assert.ok(view.find({ text: /下次輪詢會重試/ }))
  assert.equal(Boolean(view.find({ role: 'button', text: '交給 Bot' })), false)
  await view.press({ role: 'button', text: '重試全部失敗卡片' })
  await view.press({ role: 'button', text: '取消排隊' })
  assert.deepEqual(actions, [{ projectId: 1 }, { projectId: 1, cardId: 4 }])
  assert.deepEqual(view.errors, [])
})

test('a queued card says what it waits for and a gathering batch can start now', async () => {
  const current = sampleState()
  const project = current.projects[0]
  project.settings.batch = true
  const card = project.cards[0]
  card.queued = true
  card.startsAt = new Date(2027, 0, 1, 0, 35, 15).getTime()
  const calls: unknown[] = []
  view = await mount(panel, { host: mockHost({ requests: {
    'fixly.state': () => current,
    'fixly.startAll': input => {
      calls.push(input)
      delete card.startsAt
      return { ok: true, state: current, message: null }
    }
  } }) })
  assert.ok(view.find({ text: '等候新卡片' }))
  assert.ok(view.find({ text: /預計 00:35 整批開工/ }))
  await view.press({ text: '整批交給主 Agent（1）' })
  assert.deepEqual(calls, [{ projectId: project.projectId }])
  assert.ok(view.find({ text: '排隊中' }))
  assert.ok(view.find({ text: /等待空出名額/ }))
  assert.equal(view.find({ text: /整批交給主 Agent/ }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('auto-start says which open cards it left out and when per-card work starts', async () => {
  const current = sampleState()
  const project = current.projects[0]
  project.settings.batch = false
  project.settings.autoStart = true
  const show = async () => {
    await view?.unmount()
    view = await mount(panel, { host: mockHost({ requests: { 'fixly.state': () => current } }) })
    return view
  }
  assert.ok((await show()).find({ text: /有 1 張卡片沒有排入自動開工/ }))
  project.cards[0].queued = true
  project.cards[0].startsAt = new Date(2027, 0, 1, 0, 35, 15).getTime()
  const waiting = await show()
  assert.equal(waiting.find({ text: /沒有排入自動開工/ }), null)
  assert.ok(waiting.find({ text: /預計 00:35 開工，可先調整設定/ }))
  assert.ok(waiting.find({ text: '全部交給 agent（1）' }))
  assert.deepEqual(waiting.errors, [])
})

test('uncertain batch delivery can be cancelled but never silently retried from the queue', async () => {
  const current = sampleState()
  const project = current.projects[0]
  project.settings.batch = true
  const card = project.cards[0]
  card.queued = true
  card.failure = { reason: '批次派送未確認，請先核對原工作區。', attempts: 1, automatic: false }
  const calls: unknown[] = []
  view = await mount(panel, { host: mockHost({ requests: {
    'fixly.state': () => current,
    'fixly.cancelQueued': input => { calls.push(input); return { ok: true, state: current, message: null } }
  } }) })
  assert.ok(view.find({ text: '派送待確認' }))
  assert.equal(view.find({ text: '重試全部失敗卡片' }), null)
  assert.equal(view.find({ text: '交給 agent' }), null)
  assert.equal(view.find({ text: /整批交給主 Agent/ }), null)
  await view.press({ text: '取消排隊' })
  assert.deepEqual(calls, [{ projectId: project.projectId, cardId: card.id }])
  assert.deepEqual(view.errors, [])
})

test('a local bot mapped to a paired remote project enables manual, bulk and automatic dispatch', async () => {
  const state = sampleState({ bots: [{ id: 'lead', name: 'Lead', paused: false }] })
  const project = state.projects[0]
  project.orcaProjectKey = 'runtime:server|repo'
  project.orcaProjectLabel = 'Shop (remote)'
  project.settings.bot = { mode: 'single', lead: 'lead', members: [] }
  project.settings.autoStart = false
  const sent: unknown[] = []
  view = await mount(panel, { host: mockHost({ requests: {
    'fixly.state': () => state,
    'fixly.start': input => { sent.push(input); return { ok: true, state, message: null } }
  } }) })
  const bulk = view.find({ role: 'button', text: '全部交給 Bot（1）' })
  assert.ok(bulk && !bulk.props.disabled)
  await view.select({ label: 'Fixly' }, 'projects')
  assert.ok(view.find({ text: /本機 Bot 會在所選遠端/ }))
  const auto = view.find({ label: '新卡片自動交給 Bot' })
  assert.ok(auto && !auto.props.disabled)
  await view.select({ label: 'Fixly' }, 'queue')
  await view.press({ role: 'button', text: '交給 Bot' })
  assert.deepEqual(sent, [{ projectId: 1, cardId: 4 }])
  assert.deepEqual(view.errors, [])
})

test('my assigned card supports explicit continue and confirmed release without inflating bulk actions', async () => {
  const state = sampleState({ bots: [{ id: 'lead', name: 'Lead', paused: false }] })
  const project = state.projects[0]
  project.settings.bot = { mode: 'single', lead: 'lead', members: [] }
  const first = project.cards[0]
  first.assignee = state.connection.login
  project.cards.push({ ...first, id: 5, assignee: 'another' }, { ...first, id: 6, assignee: null })
  const started: unknown[] = []
  const released: unknown[] = []
  const result = { ok: true, message: null, state }
  view = await mount(panel, { host: mockHost({ requests: {
    'fixly.state': () => state,
    'fixly.start': input => { started.push(input); return result },
    'fixly.release': input => { released.push(input); return result }
  } }) })
  assert.ok(view.find({ text: '全部交給 Bot（1）' }))
  assert.equal(view.findAll({ text: '繼續交給 Bot' }).length, 1)
  assert.equal(view.findAll({ text: '解除指派' }).length, 1)
  await view.press({ text: '解除指派' })
  await view.press({ text: '取消' })
  assert.equal(released.length, 0)
  await view.press({ text: '解除指派' })
  await view.press({ text: '確認解除' })
  assert.equal(released.length, 1)
  await view.press({ text: 'English' })
  await view.press({ text: 'Continue with bot' })
  assert.deepEqual(started, [{ projectId: 1, cardId: 4, manual: { owner: state.connection.login, stage: 'open', url: first.url } }])
  assert.deepEqual(released, started)
  assert.deepEqual(view.errors, [])
})

test('active bot keeps the original chat and requires confirmation of interruption', async () => {
  const state = sampleState()
  const issue = state.projects[0].cards[0]
  issue.assignee = state.connection.login
  issue.dispatched = true
  state.runs = [{ projectId: 1, cardId: issue.id, key: issue.key, state: 'waiting', workspaceId: 'ws',
    startedAt: 123, agent: 'Bot', choice: null, hasChat: true, botStatus: 'sent', remote: false, claimed: false,
    title: issue.title, isolation: 'worktree', blocked: false, url: issue.url }]
  const calls: string[] = []
  const result = { ok: true, message: null, state }
  view = await mount(panel, { host: mockHost({ requests: {
    'fixly.state': () => state,
    'fixly.chat': () => { calls.push('chat'); return result },
    'fixly.interrupt': input => { calls.push(String(input.startedAt)); return result }
  } }) })
  assert.equal(view.find({ text: '解除指派' }), null)
  await view.press({ text: '查看進度' })
  await view.press({ text: '開啟 Bot 對話並回覆' })
  assert.equal(view.find({ text: '移除紀錄' }), null)
  await view.press({ text: '標記已中斷' })
  assert.deepEqual(calls, ['chat'])
  await view.press({ text: '已確認停止' })
  assert.deepEqual(calls, ['chat', '123'])
  assert.deepEqual(view.errors, [])
})

test('cards a stopped batch left over say so, with their number, the reason and one way to resume', async () => {
  const state = sampleState()
  const project = state.projects[0]
  const first = project.cards[0]
  first.dispatched = true
  project.cards.push({ ...first, id: 5, interrupted: 'stuck' }, { ...first, id: 6 })
  first.interrupted = 'stuck'
  state.runs = [first.id, 5, 6].map(cardId => ({ projectId: 1, cardId, key: null, state: 'done' as const, workspaceId: 'ws', startedAt: 123,
    agent: 'codex', choice: null, remote: false, claimed: false, title: '', isolation: 'worktree' as const, blocked: false, url: first.url,
    batchId: 'a98285a7-8e64-4393-8a19-44dc94132d2d', batchState: 'interrupted', delivery: 'pending' as const }))
  const resumed: unknown[] = []
  view = await mount(panel, { host: mockHost({ requests: {
    'fixly.state': () => state,
    'fixly.resumeBatch': input => { resumed.push(input); return { ok: true, message: null, state } }
  } }) })
  assert.ok(view.summary().includes('Callout warning "主 Agent 已停下，還有 2 張卡片沒處理"'))
  assert.ok(view.find({ text: /沒有進展/ }))
  assert.equal(view.findAll({ text: '已中斷' }).length, 2)
  assert.equal(view.findAll({ text: '已派送' }).length, 1)
  assert.equal(view.findAll({ text: '續辦原批次' }).length, 1)
  await view.press({ text: '續辦原批次' })
  await view.press({ text: '已確認停工，接續批次' })
  assert.deepEqual(resumed, [{ projectId: 1, cardId: first.id, startedAt: 123 }])
  assert.deepEqual(view.errors, [])
})

test('an unavailable worker offers retry and a later push clears the warning', async () => {
  let requests = 0
  view = await mount(panel, { host: mockHost({ requests: {
    'fixly.state': () => { requests++; throw new Error('unavailable') }
  } }) })
  assert.ok(view.find({ text: /確認 Fixly 已核准/ }))
  await view.press({ role: 'button', text: '重新連線' })
  assert.equal(requests, 2)
  await view.post('fixly.state', sampleState())
  assert.equal(view.find({ text: /確認 Fixly 已核准/ }), null)
  assert.ok(view.find({ text: '手機版按鈕太小' }))
})

test('a startup snapshot does not ask for a new token during slow loading', async () => {
  const first = sampleState({ syncing: true, hasToken: false })
  first.connection.checkedAt = null
  view = await mount(panel, { host: mockHost({ requests: {
    'fixly.state': () => first
  } }) })
  assert.ok(view.find({ text: '重新讀取狀態' }))
  await view.post('fixly.state', sampleState())
  assert.ok(view.find({ text: '手機版按鈕太小' }))
})

test('pilot-only panels default to English, mixed projects keep the prior language', async () => {
  const current = sampleState()
  const pilot = {...current,projects: current.projects.map(p => ({...p, globalPilot:true}))}
  view = await mount(panel, { host: mockHost({requests:{'fixly.state': () => pilot}}) })
  assert.ok(view.find({role:'button',text:'繁中'}))
  await view.post('fixly.state', current)
  assert.ok(view.find({role:'button',text:'English'}))
})

test('shows what each pull request waits for, retries a failed one and opens its own workspace', async () => {
  const asked: unknown[] = []
  const run = { projectId: 1, cardId: 4, key: '#3', claimed: true, blocked: false, title: '手機版按鈕太小', workspaceId: 'ws-1', agent: 'claude',
    choice: null, state: 'done' as const, isolation: 'worktree' as const, remote: false, startedAt: 1_765_000_000_000, delivery: 'resolved' as const, url: `${ORIGIN}/projects/1/bugs/4` }
  const current = sampleState({
    runs: [run, { ...run, merge: [4, 6], workspaceId: 'ws-2', state: 'working' }],
    merges: [
      { projectId: 1, cardId: 7, key: '#6', title: '等待中', reason: '等同一批的 #7 完成。', failed: false },
      { projectId: 1, cardId: 9, key: '#8', title: '失敗', reason: '卡片沒有回報已推送的 GitHub 分支，無法建立 PR。', failed: true }
    ]
  })
  const answer = (input: unknown) => { asked.push(input); return { ok: true, message: null, state: current } }
  view = await mount(panel, { host: mockHost({ requests: { 'fixly.state': () => current, 'fixly.merge': answer, 'fixly.openWorkspace': answer } }) })
  await view.select({ label: 'Fixly' }, 'runs')
  for (const text of ['審閱與合併中', '同一個 PR 共 2 張卡片', '等同一批的 #7 完成。', 'PR 沒有開始', '其他派送紀錄']) assert.ok(view.find({ text }), text)
  await view.press({ role: 'button', text: '重試' })
  assert.deepEqual(asked, [{ projectId: 1, cardId: 9, action: 'retry' }])
  assert.equal(view.findAll({ role: 'button', text: '開啟工作區' }).length, 2)
  await view.press({ role: 'button', text: 'English' })
  assert.ok(view.find({ text: 'Waiting for #7 in the same batch.' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('host status is refreshed while Settings is open, never while it is closed', async () => {
  const originalSet = globalThis.setInterval
  const originalClear = globalThis.clearInterval
  let tick = () => {}
  let cleared = 0
  globalThis.setInterval = ((run: () => void) => { tick = run; return 77 }) as unknown as typeof setInterval
  globalThis.clearInterval = (id => { if (Number(id) === 77) cleared++ }) as typeof clearInterval
  try {
    const host = mockHost({ requests: { 'fixly.state': () => sampleState(), 'fixly.mcpRefresh': () => null } })
    const asked = () => host.calls.filter(call => JSON.stringify(call).includes('fixly.mcpRefresh')).length
    view = await mount(panel, { host })
    tick()
    assert.equal(asked(), 0)
    await view.press({ role: 'button', label: '設定' })
    assert.equal(asked(), 1)
    assert.ok(view.find({ text: '上次檢查' }))
    tick()
    assert.equal(asked(), 2)
    await view.press({ role: 'button', label: '關閉設定' })
    tick()
    assert.equal(asked(), 2)
    await view.unmount()
    view = undefined
    assert.equal(cleared, 1)
  } finally {
    globalThis.setInterval = originalSet
    globalThis.clearInterval = originalClear
  }
})

test('chats that lost Fixly are named with what to do, until dismissed', async () => {
  let current = sampleState({ staleChats: { at: 1, titles: ['FX-78 batch', 'FX-88 batch'] } })
  const host = mockHost({ requests: {
    'fixly.state': () => current,
    'fixly.dismissStaleChats': () => { current = sampleState(); return { ok: true, message: null, state: current } }
  } })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: 'FX-78 batch' }))
  assert.ok(view.find({ text: 'FX-88 batch' }))
  assert.ok(view.find({ text: /在同一個工作區開新的對話/ }))
  await view.press({ role: 'button', text: 'English' })
  assert.ok(view.find({ text: /open a new one in the same workspace/ }))
  await view.press({ role: 'button', text: 'Got it' })
  assert.equal(view.find({ text: 'FX-78 batch' }), null)
  assert.deepEqual(view.errors, [])
})
