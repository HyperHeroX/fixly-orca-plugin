// Only translate plugin diagnostics. Leave project names, card text and upstream details intact.
const messages: Record<string, string> = {
  '已有這張卡片的 Bot 對話，請確認原工作是否結束。': 'A bot chat for this card exists. Check whether the earlier work has ended.',
  '已有這張卡片的工作區，請確認原工作是否結束。': 'A workspace for this card exists. Check whether the earlier work has ended.',
  '無法確認 Bot 對話或工作區，尚未派送。': 'Could not verify bot chats or workspaces. Nothing was sent.',
  '無法建立本機派工終端機，尚未派送。': 'Could not create a local sender terminal. Nothing was sent.',
  '卡片狀態已變更，請重新整理。': 'The card changed. Refresh before trying again.',
  '請先選擇 Bot。': 'Select a bot first.',
  '已解除指派，請重新整理看板。': 'Claim released. Refresh the board.',
  '已解除指派，等候閒置時間後會自動重新派給 agent。到「開啟」分頁可立即開工。': 'Claim released. It is assigned to an agent again after the idle time. To start now, use the Open tab.',
  '已解除指派。到「開啟」分頁可重新派工。': 'Claim released. Assign it again from the Open tab.',
  '無法確認解除指派，請重新整理並檢查認領權限。': 'Could not confirm release. Refresh and check your claim permission.',
  '找不到唯一對應的 Bot 對話，請到 Orca 的 Bot 分頁查看。': 'Could not identify a unique bot chat. Check the Bots tab in Orca.',
  '已標記中斷，可回到卡片重新派送。': 'Marked interrupted. You can retry from the card.',
  '請先確認 Bot 已停止並標記中斷。': 'Check the bot stopped and mark the run interrupted first.',
  '請檢查主控 Bot 與協作成員，成員不得重複。': 'Select a lead and distinct team members.',
  '無法取得本機 Bot 清單，請檢查 Orca CLI。': 'Could not load local bots. Check the Orca CLI.',
  '選定的 Bot 已暫停或不存在，請重新選擇。': 'A selected bot is paused or missing. Choose another bot.',
  '無法核對目標專案與工作區，未派送給 Bot。': 'Could not verify the target project and workspace. No bot was contacted.',
  '請選擇本機或已配對的遠端 Orca 專案。': 'Choose a local or paired remote Orca project.',
  '請先開啟「列出遠端 Orca 主機上的專案」。': 'Enable remote Orca projects first.',
  '請先在本機 Orca 開啟一個工作區，供 Bot 傳送派工訊息。': 'Open a local Orca workspace for sending bot assignments.',
  '請先選擇 Bot，群組至少需要一位協作成員。': 'Choose a bot. Teams require at least one collaborator.',
  '已達同時處理上限，請稍後再試。': 'All processing slots are busy. Try again later.',
  '資料夾正在處理其他卡片。': 'Another card is being handled in this folder.',
  '無法確認 Bot 派送結果。請檢查 Bot 對話與工作區，確認已停止後再標記中斷並重試。': 'Delivery unconfirmed. Check the bot chat and workspace before marking it interrupted and retrying.',
  '無法確認這台主機的 Fixly MCP 已清除。': 'Could not verify Fixly MCP cleanup on this host.',
  '正在清理 Fixly MCP。': 'Fixly MCP cleanup is in progress.',
  '請在 Fixly「我的 API Key」確認金鑰有效並啟用 MCP 共用。': 'Check that your key is active and enable MCP sharing under My API keys in Fixly.',
  'Fixly MCP 指向其他站台，已保留原設定。': 'Fixly MCP points to a different server. The existing configuration was preserved.',
  '這台主機沒有使用者層級的 Fixly MCP，無須移除。': 'No user-scope Fixly MCP entry remains on this host.',
  '無法讀取 Claude Code 的使用者層級 Fixly 設定。': 'Could not read the user-scope Claude Code configuration for Fixly.',
  '無法執行 Claude Code，請確認已安裝並可執行 claude。': 'Claude Code failed. Check that the claude command is installed and available.',
  '請輸入 1 到 1440 的整數。': 'Enter a whole number from 1 to 1440.',
  '開發者': 'Developer',
  '客戶': 'Customer',
  '租戶管理者': 'Tenant administrator',
  '管理員': 'Administrator',
  '請先設定 Fixly 網址。': 'Set your Fixly URL first.',
  '請輸入 Fixly 的 API 權杖。': 'Enter your Fixly API token.',
  '和 Fixly 連線時發生未預期的錯誤。': 'Unexpected error connecting to Fixly.',
  'Fixly 權杖失效': 'Fixly token expired',
  '請在 Fixly 面板的「設定」重新輸入 API 權杖。': 'Enter your API token again in Fixly settings.',
  '網址格式不正確。': 'Invalid URL.',
  '網址已儲存。這個網址還沒有權杖，請輸入 API 權杖。': 'URL saved. Enter an API token for this URL.',
  'API 權杖格式不正確：應為 fixly_ 開頭加 64 個十六進位字元。': 'Enter a token starting with fixly_ followed by 64 hexadecimal characters.',
  '這台電腦沒有可用的系統金鑰庫，無法安全保存權杖。': 'The OS keyring is unavailable. Cannot securely store your token.',
  '無法確認這個權杖。': 'Could not verify the token.',
  '請先完成連線設定。': 'Complete connection setup first.',
  '找不到這個 Orca 專案。': 'Orca project not found.',
  '找不到這個 Fixly 專案。': 'Fixly project not found.',
  '卡片編號不正確。': 'Invalid card ID.',
  '請先完成 Fixly 連線設定。': 'Set up your Fixly connection first.',
  '請先在「專案」分頁為這個 Fixly 專案選擇 Orca 專案。': 'Choose an Orca project under Projects first.',
  '這張卡片已經交給 agent 了。': 'This card is already assigned to an agent.',
  '這張卡片已被認領、已結案或不存在。': 'This card is already claimed, closed or no longer exists.',
  '外掛尚未取得建立工作區或啟動 agent 的權限。': 'Allow this plugin to create workspaces and start agents.',
  'Orca 無法建立工作區或啟動 agent。': 'Orca could not create a workspace or start an agent.',
  '找不到 Orca CLI，無法使用遠端 Orca 的專案。': 'Orca CLI is required for remote Orca projects.',
  '找不到這個資料夾專案的位置，請在「專案」分頁重新選擇 Orca 專案。': 'Folder project path not found. Select the Orca project again.',
  '找不到這個資料夾專案的工作區。': 'Folder project workspace not found.',
  '未知的錯誤': 'Unknown error',
  '找不到這個資料夾專案的工作區，請先在 Orca 開啟它。': 'Open the folder project in Orca first.',
  '沒有可排入的卡片。': 'No cards to queue.',
  '已停止等候新卡片並開始派工。': 'Stopped waiting for more cards. Work has started.',
  '尚未派送，卡片仍在排隊。請核對名額與原批次工作區。': 'Not sent yet. The cards are still queued. Check the free slots and the original batch workspace.',
  '找不到這台主機。': 'Host not found.',
  '這台主機正在處理其他要求。': 'This host is busy.',
  '找不到 Orca CLI。': 'Orca CLI not found.',
  '這台主機上沒有可以執行設定的工作區。': 'No workspace is available for setup on this host.',
  '已移除這台主機的使用者層級 Fixly MCP 與該處的權杖。': 'Removed the user-scope Fixly MCP entry and its token from this host.',
  '已設定 Fixly MCP，連線正常。': 'Fixly MCP set up and connected.',
  'Fixly MCP 連線正常。': 'Fixly MCP is connected.',
  '未知原因': 'Unknown reason',
  '這台主機還有 agent 沒有設定 Fixly MCP。': 'An agent on this host has no Fixly MCP entry.',
  '這台主機找不到 Claude Code、Codex、Pi 或 Antigravity。': 'Claude Code, Codex, Pi and Antigravity were not found on this host.',
  '無法設定 Codex，已還原原本的設定檔。': 'Could not configure Codex. Its settings file was restored.',
  '無法讀取 Codex 的使用者層級 Fixly 設定。': 'Could not read Codex’s user-scope Fixly entry.',
  '無法設定 Pi，已還原原本的設定檔。': 'Could not configure Pi. Its settings file was restored.',
  '無法讀取 Pi 的使用者層級 Fixly 設定。': 'Could not read Pi’s user-scope Fixly entry.',
  '無法設定 Antigravity，已還原原本的設定檔。': 'Could not configure Antigravity. Its settings file was restored.',
  '無法讀取 Antigravity 的使用者層級 Fixly 設定。': 'Could not read Antigravity’s user-scope Fixly entry.',
  '找不到這張卡片的工作區紀錄。': 'No workspace found for this card.',
  '找不到 Orca CLI，無法開啟遠端工作區。': 'Orca CLI is required to open remote workspaces.',
  '已請遠端 Orca 開啟這個工作區。': 'Asked remote Orca to open the workspace.',
  '無法開啟遠端工作區，它可能已被移除或主機未連線。': 'The remote workspace may have been removed or its host is offline.',
  '無法開啟工作區，它可能已被移除。': 'The workspace may have been removed.',
  '連線失敗': 'Connection failed',
  '尚未設定': 'Not configured',
  'Fixly 連線失敗': 'Fixly connection failed',
  'Fixly 未設定': 'Fixly is not configured',
  'Fixly 網址格式不正確，例如 https://bug.example.com。': 'Enter a valid URL such as https://bug.example.com.',
  'Fixly 網址不能包含帳號或密碼。': 'Remove the username and password from the Fixly URL.',
  'Fixly 網址必須是 https（本機開發可用 http://localhost）。': 'Use HTTPS or http://localhost for local development.',
  '請只輸入 Fixly 網站的位址，例如 https://bug.example.com。': 'Enter only the site origin, for example https://bug.example.com.',
  'Fixly 的回應過大。': 'Fixly response too large.',
  'Fixly 的回應不是有效的 JSON。': 'Invalid JSON from Fixly.',
  'Fixly 沒有回應這個請求。': 'Fixly did not respond.',
  '已取消。': 'Canceled.',
  '連線 Fixly 逾時。': 'Fixly connection timed out.',
  '無法連線到 Fixly，請確認網址與網路。': 'Cannot reach Fixly. Check the URL and your network.',
  'Fixly 拒絕了這個 API 權杖（無效或已撤銷），請重新輸入。': 'Invalid or revoked API token. Enter it again.',
  '無法讀取 Fixly 的回應。': 'Could not read the Fixly response.',
  'Fixly 的工具回應格式不正確。': 'Invalid Fixly tool response.',
  'Fixly 拒絕了這個操作。': 'Fixly rejected this action.',
  'Fixly 的專案清單格式不正確。': 'Invalid project list from Fixly.',
  'Fixly 的卡片清單格式不正確。': 'Invalid card list from Fixly.',
  'Fixly 的事件回應格式不正確。': 'Invalid event response from Fixly.',
  'Orca CLI 沒有回應。': 'Orca CLI did not respond.',
  'Orca CLI 的回應無法解讀。': 'Invalid response from Orca CLI.',
  'Orca CLI 執行失敗。': 'Orca CLI failed.',
  '遠端 Orca 沒有回報建立的工作區。': 'Remote Orca did not return the new workspace.',
  '遠端 Orca 沒有回報開啟的終端機。': 'Remote Orca did not return the new terminal.',
  'Fixly 設定': 'Fixly settings',
  'Orca 沒有回報開啟的終端機。': 'Orca did not return the new terminal.',
  '終端機沒有準備好接收設定，沒有送出權杖。': 'Terminal not ready. The token was not sent.',
  '設定逾時。': 'Setup timed out.',
  '設定失敗，請確認主機使用 Bash 且已安裝 Claude Code。': 'Setup failed. Check that this host uses Bash and has Claude Code installed.',
  '移除失敗。請確認已安裝 Claude Code，且使用者層級有 fixly 設定。': 'Removal failed. Check that Claude Code is installed and a user-scope fixly entry exists.',
  '設定格式不正確。': 'Invalid settings.',
  '不支援這個 agent。': 'Unsupported agent.',
  '完成方式不正確。': 'Invalid completion mode.',
  '權限設定不正確。': 'Invalid permission settings.',
  '自動開工設定不正確。': 'Invalid auto-start setting.',
  '派工方式不正確。': 'Invalid dispatch mode.',
  '收集時間須為 1 至 600 秒的整數。': 'Enter a whole number from 1 to 600 seconds.',
  '最長等待須為 1 至 1440 分鐘的整數。': 'Enter a whole number from 1 to 1440 minutes.',
  '最長等待不得短於閒置時間。': 'Maximum wait must cover the idle interval.',
  '沿用批次設定不正確。': 'Invalid batch reuse setting.',
  '請先核對原批次工作區與執行狀態。': 'Check the original batch workspace and its running tasks first.',
  '原批次目前沒有可續辦的卡片。': 'No cards in the original batch are currently eligible to resume.',
  '已送出原批次續辦指令。': 'Sent a request to resume the original batch.',
  '批次派送未確認，請先核對原工作區。': 'Batch delivery is unconfirmed. Check the original workspace first.',
  '續辦結果未確認，請先核對原工作區。': 'The resume request is unconfirmed. Check the original workspace first.',
  '模型名稱只能使用英文字母、數字與 . _ : / - [ ]，最多 100 個字元。': 'Use up to 100 letters, digits or . _ : / - [ ] for the model name.',
  '思考能力設定不正確。': 'Invalid reasoning effort.',
  '自動合併不適用於 Bot 派工。': 'Automatic merging is not available with bots.',
  '自動合併需要先對應到 Git 專案。': 'Map the project to a Git project before turning on automatic merging.',
  '請先在專案設定開啟自動合併。': 'Turn on automatic merging in the project settings first.',
  '等待交給 agent。': 'Waiting for an agent.',
  '等待可用的 agent 名額。': 'Waiting for a free agent slot.',
  '等這個專案的上一個 PR 處理完。': 'Waiting for the previous pull request in this project.',
  '卡片沒有回報已推送的 GitHub 分支，無法建立 PR。': 'The card reports no pushed GitHub branch, so no pull request can be opened.'
}

// How each agent on a host is doing, as src/codex-mcp.ts words it.
const agentWords: Record<string, string> = { 已設定: 'set up', '連不上 Fixly': 'cannot reach Fixly', 未設定: 'not set up', 指向其他網址: 'different URL' }

export function englishMessage(text: string): string {
  if (Object.prototype.hasOwnProperty.call(messages, text)) return messages[text]
  if (/^(Claude Code|Codex|Pi|Antigravity)：/.test(text)) {
    return text.split('；').map((part) => {
      const [name, state] = part.split('：')
      return `${name}: ${agentWords[state] ?? messages[state] ?? state}`
    }).join('; ')
  }
  const mcp = /^無法(設定|移除|檢查) Fixly MCP：(.+)$/.exec(text)
  if (mcp) {
    const action = mcp[1] === '移除' ? 'remove' : mcp[1] === '設定' ? 'set up' : 'check'
    const detail = englishMessage(mcp[2])
    return `Could not ${action} Fixly MCP. ${detail}`
  }
  return text
    .replace(/^等同一批的 (.+) 完成。$/, 'Waiting for $1 in the same batch.')
    .replace(/^已排入 (\d+) 張卡片，最多同時 (\d+) 個 agent 處理。$/, 'Queued $1 cards. Up to $2 agents can run at once.')
    .replace(/^已排入 (\d+) 張已開啟的卡片。到「開啟」分頁可看預計時間或立即開工。$/, 'Queued $1 open cards. See when they start, or start them now, in the Open tab.')
    .replace(/^有 (\d+) 張派送失敗，已保留在佇列。$/, '$1 failed assignments remain in the queue.')
    .replace(/^Fixly MCP 已設定，但連不上 Fixly（(.*)）。請確認這台主機能連到 (.*)。$/, (_, detail: string, origin: string) =>
      `Fixly MCP is configured but cannot connect (${englishMessage(detail)}). Check access to ${origin}.`)
    .replace(/^Fixly 回應錯誤（HTTP (\d+)）。$/, 'Fixly returned HTTP $1.')
    .replace(/^Fixly 回報錯誤：/, 'Fixly error: ')
    .replace(/^遠端 Orca 無法建立工作區或啟動 agent：/, 'Remote Orca could not create a workspace or start an agent. ')
    .replace(/^已建立工作區 (.+)，但無法啟動 agent（(.+)）$/, 'Created workspace $1 but could not start the agent ($2).')
    .replace(/^這個資料夾已有 agent 在處理(.+)，完成後再交給下一張。$/, 'An agent is working on $1 in this folder. Wait for it to finish.')
    .replace(/^Orca 無法在.+主機上建立工作區或啟動 agent，請確認主機已連線。$/, 'Could not create a workspace or start an agent. Check the host connection.')
}
