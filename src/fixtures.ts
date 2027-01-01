// Sample panel states shared by the panel tests and `orca plugin check` scenarios.
import type { PanelState, ProjectSettings } from './protocol.ts'

const ORIGIN = 'https://fixly.test'

/** Today's defaults, with any field changed. */
export function sampleSettings(overrides: Partial<ProjectSettings> = {}): ProjectSettings {
  return {
    agent: 'claude',
    choices: { claude: { model: '', effort: '' }, codex: { model: '', effort: '' } },
    finish: 'comment',
    permissions: 'auto',
    autoStart: true,
    ...overrides
  }
}

export function sampleState(overrides: Partial<PanelState> = {}): PanelState {
  return {
    bots: [],
    lastPollAt: null,
    pollMinutes: 1,
    serverInput: ORIGIN,
    server: ORIGIN,
    serverProblem: null,
    hasToken: true,
    secretsAvailable: true,
    connection: { state: 'ok', message: null, login: 'agent@example.com', checkedAt: 1 },
    codexModels: [
      { value: 'gpt-6.3-astra', label: 'GPT-6.3-Astra' },
      { value: 'gpt-6-luna', label: 'GPT-6-Luna' }
    ],
    maxAgents: 2,
    hosts: [
      { key: 'local', label: '本機', status: 'ok', detail: '✓ Connected', checkedAt: 1_765_000_000_000 },
      { key: 'runtime:env-1', label: '遠端 Orca build-box', status: 'missing', detail: null, checkedAt: null }
    ],
    staleChats: null,
    remoteProjects: true,
    projects: [
      {
        projectId: 1,
        name: 'Fixly Web',
        role: '開發者',
        settings: sampleSettings(),
        orcaProjectKey: 'local|repo-1',
        orcaProjectLabel: 'fixly-web',
        orcaProjectMissing: false,
        cards: [
          {
            id: 4,
            key: '#3',
            title: '手機版按鈕太小',
            listName: '開啟',
            created: 1_765_000_000_000,
            comments: 1,
            attachments: 2,
            url: `${ORIGIN}/projects/1/bugs/4`,
            queued: false
          }
        ]
      },
      { projectId: 2, name: '其他專案', role: null, settings: sampleSettings(), orcaProjectKey: null, orcaProjectLabel: null, orcaProjectMissing: false, cards: [] }
    ],
    orcaProjects: [
      { key: 'local|repo-1', label: 'fixly-web' },
      { key: 'ssh:dev|repo-9', label: 'ShopWeb（SSH · /srv/repos/ShopWeb）' }
    ],
    runs: [],
    ...overrides
  }
}
