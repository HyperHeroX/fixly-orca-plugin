// `orca plugin check` renders the panel once per scenario, each with the worker
// on a fresh host. No scenario reaches a network: without a stored token the
// worker never calls Fixly, and the others stub the panel's requests.
import { defineCheck } from 'orca/testing'
import { sampleSettings, sampleState } from './fixtures.ts'

const connected = sampleState()

/** Two Fixly projects with different agents: one on this computer, one on an SSH host. */
const twoProjects = sampleState({
  projects: [
    connected.projects[0],
    {
      projectId: 3,
      name: 'ShopWeb',
      role: 'PM',
      settings: sampleSettings({
        agent: 'codex',
        choices: { claude: { model: '', effort: '' }, codex: { model: 'gpt-6-luna', effort: 'high' } },
        permissions: 'inherit',
        autoStart: false
      }),
      orcaProjectKey: 'ssh:dev|repo-9',
      orcaProjectLabel: 'ShopWeb（SSH · /srv/repos/ShopWeb）',
      orcaProjectMissing: false,
      cards: []
    }
  ]
})

export default defineCheck({
  unconfigured: {},
  merging: {
    requests: { 'fixly.state': () => sampleState({
      projects: [{ ...connected.projects[0], cards: [], settings: sampleSettings({ merge: true }) }],
      merges: [
        { projectId: 1, cardId: 7, key: '#6', title: '匯出報表時日期錯一天', reason: '等同一批的 #7 完成。', failed: false },
        { projectId: 1, cardId: 9, key: '#8', title: '登入頁的說明連結失效', reason: '卡片沒有回報已推送的 GitHub 分支，無法建立 PR。', failed: true }
      ],
      runs: [{ merge: [4, 6], projectId: 1, cardId: 4, key: '#3', claimed: true, blocked: false, title: '手機版按鈕太小', workspaceId: 'ws-2', agent: 'claude',
        choice: null, state: 'working', isolation: 'worktree', remote: false, startedAt: 1_765_000_000_000, delivery: 'resolved', url: 'https://fixly.test/projects/1/bugs/4' }]
    }) }
  },
  linkedProject: {
    requests: { 'fixly.state': () => sampleState({
      projects: [
        { ...connected.projects[0], settings: sampleSettings({ batch: true }), cards: [4, 5].map(id => (
          { ...connected.projects[0].cards[0], id, key: `FX-${id}`, queued: true, startsAt: new Date(2027, 0, 1, 10, 30).getTime() })) },
        { ...connected.projects[0], projectId: 3, name: 'ShopWeb', settings: sampleSettings({ batch: true }) }
      ]
    }) }
  },
  releasedCards: {
    requests: { 'fixly.state': () => sampleState({
      projects: [{ ...connected.projects[0], settings: sampleSettings({ batch: true }), cards: [
        { ...connected.projects[0].cards[0], listName: '處理中', queued: true, startsAt: new Date(2027, 0, 1, 10, 30).getTime() },
        { ...connected.projects[0].cards[0], id: 5, key: '#4', title: '登入後沒有回到原頁', listName: '處理中' }
      ] }]
    }) }
  },
  interruptedBatch: {
    requests: { 'fixly.state': () => sampleState({
      projects: [{ ...connected.projects[0], settings: sampleSettings({ batch: true }), cards: [8, 9, 10].map(id => (
        { ...connected.projects[0].cards[0], id, key: `#${id}`, dispatched: true, interrupted: 'continues' as const })) }],
      runs: [8, 9, 10].map(cardId => ({ projectId: 1, cardId, key: `#${cardId}`, claimed: false, blocked: false, title: '手機版按鈕太小', workspaceId: 'ws-2', agent: 'codex',
        choice: null, state: 'done' as const, isolation: 'worktree' as const, remote: false, startedAt: 1_765_000_000_000, delivery: 'pending' as const, batchState: 'interrupted',
        batchId: 'a98285a7-8e64-4393-8a19-44dc94132d2d', url: `https://fixly.test/projects/1/bugs/${cardId}` }))
    }) }
  },
  retryQueue: {
    requests: { 'fixly.state': () => sampleState({
      projects: [{ ...connected.projects[0],
        settings: sampleSettings({ bot: { mode: 'single', lead: 'lead', members: [] } }),
        cards: [
          { ...connected.projects[0].cards[0], queued: true, failure: { attempts: 1, automatic: true, reason: '無法取得本機 Bot 清單，請檢查 Orca CLI。' } },
          { ...connected.projects[0].cards[0], id: 5, queued: true, sending: true },
          { ...connected.projects[0].cards[0], id: 6, queued: true, failure: { attempts: 1, automatic: false, reason: '已有這張卡片的工作區，請確認原工作是否結束。' } }
        ]
      }]
    }) }
  },
  team: {
    requests: { 'fixly.state': () => sampleState({
      bots: [{ id: 'lead', name: 'Lead', paused: false }, { id: 'peer', name: 'Reviewer', paused: false }],
      projects: [{ ...connected.projects[0], settings: sampleSettings({ bot: { mode: 'team', lead: 'lead', members: ['peer'] } }) }]
    }) },
    persisted: { plugin: { tab: 'projects' } }
  },
  connected: {
    requests: { 'fixly.state': () => connected }
  },
  running: {
    requests: {
      'fixly.state': () =>
        sampleState({
          runs: [
            {
              projectId: 1,
              cardId: 7,
              key: '#6',
              claimed: true,
              blocked: false,
              title: '登入頁 CSRF 錯誤',
              workspaceId: 'ws-1',
              agent: 'claude',
              choice: 'opus · high',
              state: 'blocked',
              isolation: 'worktree',
              remote: false,
              startedAt: 1_765_000_000_000,
              url: 'https://fixly.test/projects/1/bugs/7'
            }
          ]
        })
    },
    persisted: { plugin: { tab: 'runs' } }
  },
  unclaimed: {
    requests: {
      'fixly.state': () =>
        sampleState({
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
              choice: 'opus · high',
              state: 'working',
              isolation: 'worktree',
              remote: false,
              startedAt: 1_765_000_000_000,
              url: 'https://fixly.test/projects/1/bugs/4'
            }
          ]
        })
    },
    persisted: { plugin: { tab: 'runs' } }
  },
  blocked: {
    requests: {
      'fixly.state': () =>
        sampleState({
          runs: [
            {
              projectId: 1,
              cardId: 4,
              key: '#3',
              claimed: true,
              blocked: true,
              title: '手機版按鈕太小',
              workspaceId: 'ws-1',
              agent: 'claude',
              choice: 'opus · high',
              state: 'done',
              isolation: 'folder',
              remote: true,
              startedAt: 1_765_000_000_000,
              url: 'https://fixly.test/projects/1/bugs/4'
            }
          ]
        })
    },
    persisted: { plugin: { tab: 'runs' } }
  },
  projects: {
    requests: {
      'fixly.state': () => twoProjects,
      'fixly.focus': () => ({ projectIds: [3], label: 'ShopWeb（SSH · /srv/repos/ShopWeb）' })
    },
    events: [
      { event: 'workspace.changed', payload: { context: { workspaceId: 'ws-3', branch: 'main', displayName: 'main', terminals: [] } } }
    ]
  },
  /** The 專案 tab: shared settings, then each Fixly project with its own; the first is open. */
  projectTab: {
    requests: { 'fixly.state': () => twoProjects },
    persisted: { plugin: { tab: 'projects' } }
  },
  /** The second project open: Codex with a model, and the warning for Orca's own arguments. */
  projectTabSecond: {
    requests: { 'fixly.state': () => twoProjects },
    persisted: { plugin: { tab: 'projects', openProject: 3 } }
  },
  /** 顯示專案 set to one project: the 專案 tab lists only that one. */
  projectTabChosen: {
    requests: { 'fixly.state': () => twoProjects },
    persisted: { plugin: { tab: 'projects', view: '3' } }
  },
  /** The gear button's view: only the address, the token and the hosts' Fixly MCP. */
  settings: {
    requests: { 'fixly.state': () => connected },
    persisted: { plugin: { settingsOpen: true } }
  },
  /** Orca replaced the plugin's MCP server while two chats were open. */
  staleChats: {
    requests: { 'fixly.state': () => sampleState({ staleChats: { at: 1_765_000_000_000, titles: ['Fixly project 5 batch cards 201 and 202', 'Fixly batch review for cards 216 and 217'] } }) }
  },
  /** A tab saved by 0.6 as 'settings' shows 待處理. */
  oldSettingsTab: {
    requests: { 'fixly.state': () => connected },
    persisted: { plugin: { tab: 'settings' } }
  },
  failed: {
    requests: {
      'fixly.state': () =>
        sampleState({ connection: { state: 'error', message: 'Fixly 拒絕了這個 API 權杖（無效或已撤銷），請重新輸入。', login: null, checkedAt: 1 } })
    }
  }
})
