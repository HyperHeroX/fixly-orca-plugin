# Fixly 的 Orca 外掛

客戶不必學會使用 GitHub Issues，就能在 [Fixly](https://fixly.ing) 直接描述遇到的問題、貼上截圖，並在同一張卡片追蹤修復進度。

例如，客戶只要寫下「按下儲存後，剛填好的地址就消失了」，再附上畫面。將 Fixly 專案連到 Orca 後，可由主 Agent 檢視整批卡片再分工，也可逐張啟動 Claude Code、Codex，或指定 Bot。團隊可在側邊欄查看每張卡的進度與送驗情形。

**Fixly for Orca** lets customers report a problem in their own words and attach screenshots. A lead agent can plan work across related cards, or you can assign each report to Claude Code, Codex, a specific bot or a bot team. Each card keeps its own progress, evidence and review.

## 0.31.0 整批規劃與手動收集

在「專案」選擇派工方式。既有專案保留原派工方式，新專案預設整批規劃。開啟自動派工後，同專案每收到一張可處理的新卡就重新計時，預設閒置 600 秒才交付，從首張算起最多等 60 分鐘。閒置可設 1 到 600 秒，上限可設 1 到 1440 分鐘且不得短於閒置時間。舊版沒有上限設定時，原本的 60 秒會升級為 600 秒，其他自訂秒數保留。已存的等待期限不因重啟而延長。

緊急卡可優先送出，手動整批交辦可略過自動等待。已有可核實的同專案主 Agent 時，同一輪追加的新卡可直接合併通知並重新評估分組。實際交付仍受輪詢、連線、可用名額及工作區狀態影響。

人工輸入時間不確定時，在 Fixly 看板按「開始收集」，照常開問題卡。此期間全專案新問題卡都等到「結束收集並交付處理」才可派送，包含緊急卡。收集期間不受計時上限影響，畫面只計入你可見的卡片。結束後，外掛依原派工方式處理收到且仍可認領的卡。若要先由一位主 Agent 分組，請選「整批規劃」。關閉自動派工時仍須手動交辦。

派工前外掛會再次核對可認領的卡片。主 Agent 先讀完整批，再依相依、共通原因與寫入範圍決定分組和人數。並行上限包含主 Agent，外掛會為這批預留最多可用名額。協作依代理工具與授權執行，資料夾只允許單一寫入者。主 Agent 逐張回報及送驗。

開啟「新卡優先通知同專案的原主 Agent」後，僅在可核對原帳號、工作區與終端時追加。送達不明時先查原對話與卡片，確認沒有進行中的工作才取消保留的佇列再處理。若先前工作停止，請在外掛確認原工作區並選「續辦原批次」。續辦會排除已送審、暫停、等待決策、其他人負責及無法處理的卡。

使用 fixly.ing 的本機 Claude Code 自動批次時，先到 Orca「設定 → MCP 伺服器」登入 Fixly。請使用 Claude Code 2.1.246 以上版本。新批次與重新啟動的批次使用 `--strict-mcp-config`，只載入 Orca 以 `--mcp-config` 傳入的 MCP，略過專案與使用者設定中的其他伺服器。需要這些伺服器時可選「沿用 Orca 的 agent 參數」。若因登入失敗停工，請完成登入、確認原作業已停止並關閉原終端機，再按「續辦原批次」。外掛會在原工作區啟動新作業，連線狀態不明時不會重開。

派工主機保存每張卡最近一次的派工來源、起始時間與觀察到的送審、退回和結束狀態。不同主機的外掛不共用佇列，同專案只在一台主機啟用自動派工。

Search for Fixly in Orca or run `orca plugin install hyperherox.fixly`. Sign in to Fixly and create an account key under **My API keys** with MCP sharing enabled. Paste it once into **Settings → Plugin API key**. For each trusted agent host, choose **Set up Fixly MCP → Verify and configure**. This stores a copy in the user configuration of Claude Code and, since v0.23, Codex (`~/.codex/config.toml`), Pi 0.99+ (`~/.pi/agent/mcp.json`) and Antigravity (`~/.gemini/config/mcp_config.json`, needs the `agy` command), whichever that host has. Restart running agents afterwards. Since v0.24 the plugin also adds Fixly to Orca’s own **Settings → MCP servers** (https://fixly.ing/mcp). Sign in there once and agents in that Orca can use it without a key; remove any Fixly server you added by hand, since Orca does not merge the two. **Setup guide** in the same place opens the Fixly site’s page on every way to connect an agent, including signing in without a key where the site allows it. Existing read-only keys need an explicit upgrade in Fixly. Revoking a shared key disconnects both clients. Choose **English** at the top of the sidebar. Choose **繁中** to switch back. Orca remembers the panel language. Licensed under Apache-2.0.

**Board status (v0.17.2).** Open and In progress count cards by Fixly list stage, including cards assigned elsewhere. A blocked card stays in its list and shows the reason. Assign all counts only eligible cards. Dispatch history does not change either count.

**Continue a card (v0.19).** Choose **Continue with bot** for a card assigned to you. Configure the bot to use the same Fixly account. The card stays assigned while the bot verifies the workspace and claims it again. Bulk and automatic dispatch still skip assigned cards. **Release claim** uses the shared key's MCP permissions after confirmation. Check the original chat before marking an interrupted run and retrying. This does not cancel a running bot.

**Bot routing (v0.20).** In Projects, map a local or paired remote Orca project and choose Assigned bot or Bot team with a lead. Select the lead and 1–8 distinct collaborators for a team. Configure Fixly MCP on the responsible bot and enable automatic assignment when ready. Bots use their own permissions. The plugin lists local bots by ID, creates a temporary local terminal for sending the message and uses Orca CLI handoff to start a new chat on the selected bot. It closes only that sender. An assigned bot can coordinate authorized bots according to its role, with one writer per workspace at a time. In team mode, the lead asks only selected members for read-only analysis and verification and makes the changes itself. In both modes the responsible bot alone updates Fixly. This is coordinated through individual chats. No existing group room is required. Git cards are dispatched concurrently in separate worktrees. The plugin verifies the host, project ID and checkout, then gives the bot its exact workspace, path and branch to check before claiming. For a paired project, the local bot must use the selected remote environment and worktree for file operations, Git and testing. The bot uses its own Fixly MCP connection. Shared folders allow one writer. Choose 1–8 concurrent cards across projects (default 2). Tested with the Orca 1.4.317 CLI and simulated bot delivery.

**Event delivery.** In **Settings → Card event polling**, enter a whole number from 1 to 1440 in **Interval (minutes)** and choose **Apply interval**. The default is one minute. The interval applies to all mapped projects and survives restarts. Use **Refresh** to check immediately. Settings also shows the MCP address and last successful poll. Without an API token no polling occurs. The first poll establishes a cursor. Since 0.37.0, linking a project that has automatic assignment on, or turning it on for a linked project, also queues its open unclaimed cards after the idle time (600 seconds by default). Since 0.38.1, a project linked before that gets the same once, when the updated plugin first reads its board, with a notification. Cards handed over before stay available for manual assignment. A sent message is not proof of a claim. Check the bot chat and MCP access before retrying an unconfirmed handoff. Removing history never cancels a running bot.

**Automatic cleanup.** Before uninstalling, open **Settings**, choose **Remove token** or **Forget this server**, then **Confirm and clean up**. The plugin clears its token and checks listed local and remote hosts. It runs `claude mcp remove --scope user fixly` only for a user-scope entry matching the current Fixly MCP URL, including a manually configured match. This removes the entry and its bearer token from the active `~/.claude.json`. Other URLs and project entries are left alone. Revoke unused tokens under **My API keys** in Fixly.

**One host or offline hosts.** Use **Settings → Fixly MCP on agent hosts → Remove Fixly MCP** to remove the selected host’s user-scope entry for the current URL. After forgetting the server, explicit removal targets the user entry named fixly regardless of URL. Local cleanup checks the user configuration before and after removal without a network request, Bash, or an Orca workspace. Repeating removal is safe. Other hosts and the plugin token are unaffected. If cleanup cannot be verified, reconnect and retry on that host or run the same command there. Check previously disconnected hosts separately, especially those configured before 0.11.0.

需要 Orca 1.4.276 以上（v0.24.0 起）。Orca 的「任務供應商」頁目前不開放外掛加入（外掛規格的 `taskSources` 仍保留中，見 [stablyai/orca#26281](https://github.com/stablyai/orca/issues/26281)），所以以側邊欄面板呈現。

## 跟隨帳號的專案權限（v0.28.0）

從 Fixly 0.70.0 起，MCP 登入時只需確認讀寫等級。加入或離開專案後，重新列出專案就會反映帳號權限。租戶停用代理登入時，該租戶的專案不會透過 OAuth 開放。

在正式站使用舊版登入連線時，開啟外掛「設定 → 管理 MCP 連線」，找到原連線並選「跟隨帳號專案權限」。這只改變選取的連線，唯讀連線仍然唯讀。API Key 不必切換。按外掛的重新整理可更新專案清單，只有設定過對應與派工的專案才會啟動工作。

## 工作追蹤（v0.27.0）

搭配 Fixly 0.67.0。在 Orca 的 Fixly 側邊欄開啟「專案」，選定負責 Bot。下列兩個開關預設關閉，可個別使用，與新卡片自動派工分開。更換對應專案或重新指定 Bot 後需重設。

- **每日請負責 Bot 唯讀巡檢待追蹤卡片**。有例外時，每個專案每台電腦每 24 小時最多送一次巡檢要求，結果留在負責 Bot 的巡檢對話。建議每個專案指定一台常駐的 Orca。
- **允許原 Bot 定時續辦已排程的卡片**。啟用後的新派工會說明如何預約單次續辦。關閉會停止接收新續辦，已送出的工作須另外確認。原本尚未送出的預約在有效期內重新啟用後仍有可能送達。

[導入次序、權責、巡檢和驗收方法](../../docs/work-supervision.md)

## 同步與驗收分流（v0.26.0）

面板讀取狀態或重新整理時，若 350 毫秒內沒有完成同步，會先顯示同步進度，工作完成後自動更新。重複重新整理只會共用一次進行中的更新。面板無法連線時，到 Orca 設定的「外掛」確認 Fixly 已核准且啟用，再按「重新連線」。不必為此刪除 MCP 或重派。

「處理中」先列可繼續的卡，再集中列出「受阻待確認」。這只是顯示順序，外掛不會自行解除受阻或提交驗收。主控 Bot 核對原卡、固定提交及驗收證據，協作者缺少 MCP 時由主控 Bot 提供必要內容。換人前先確認原寫入者已停止，沿用原工作樹，保留證據。同一主機的重型工作需排隊。

逐條核對地圖建議是否適用。與本卡及必要驗收無關的檢查用 `na` 並寫明依據。沒有權限或尚未測試都不能當作不適用。修正與審查完成、只剩指定人員在實機或授權環境做驗證時，請把前提、步驟、預期結果和剩餘風險一併送審。實測失敗、缺少必要審查或驗收標準未定時不能移交為已完成。

## 待驗收與退回修改（v0.22.0）

修正完成後，若只剩實機等需要測試人員接手的驗證，請用 `add_comment` 加 `request_review: true` 送審。需要人工測試的檢查填 `manual`，註明原因及測試步驟。即使外掛設定為直接結案，這種情況也要等人工確認。已實測失敗時仍須先修正。此功能需要 Fixly 0.62.0 以上。

送審後，卡片出現在「待驗收」，不占處理名額。開卡人在 Fixly 的送審留言下方按「驗收通過」即可結案，或按「退回修改」填寫說明、貼上截圖。Fixly 0.64.0 起，測試工程師預設也可以填寫原因退回其他人開的卡片，驗收通過仍由開卡人決定。一般留言不啟動 Bot。

外掛在輪詢時會核對原負責人、送審標記、Bot、專案及工作區。原 Bot 對話仍可用且有空位時，會接續修正。找不到原對話時不會另開對話，請負責人確認。退回通知保留 24 小時，先前單次部署核准不會延用。Bot 可用 Fixly MCP 讀取回覆的附件，沒有視覺能力的模型可要求圖片說明。

**Review and returns.** Submissions wait in the Review tab without occupying a work slot. The card creator can accept the result or return it with screenshots. On a poll, only the original matching Bot chat can resume. Ordinary comments never trigger it. Returns expire after 24 hours and do not renew deployment permissions.

## 安裝與設定

1. 在 Fixly 的「我的 API Key」建立外掛連線金鑰。預設勾選「與 MCP 共用」，代理依帳號的專案權限操作卡片。舊的唯讀金鑰可按「啟用 MCP 共用」。撤銷共用金鑰會中斷外掛和 MCP 連線。建議使用只加入要處理專案的帳號。
2. 安裝外掛（`hyperherox.fixly`），任選一種：
   - **Orca 的外掛頁**：開啟 Orca 的「設定 → 外掛」，搜尋「Fixly」後安裝。這是 Orca 社群目錄的外掛（自動檢查、未經人工審查），Orca 會列出它要求的權限（見下方「權限」），你同意後才安裝。
   - **指令**：執行 `orca plugin install hyperherox.fixly`，再依 Orca 提示的指令加上 `--approve <指紋>` 核准。剛發行的版本還沒出現在社群目錄時（通常一小時內會出現），改用 `orca plugin install HyperHeroX/fixly-orca-plugin`，直接從 GitHub 安裝最新的版本標籤。
   - **安裝程式**：在 Fixly 管理頁「AI 代理」的「Orca 外掛」分頁按「下載安裝程式」，解壓縮整個 ZIP 後執行：Windows 按兩下 `install.cmd`（若出現「Windows 已保護您的電腦」，按「其他資訊」再按「仍要執行」）；macOS、Linux 執行 `bash install.sh`。它會找到 Orca（沒開會先開啟）並檢查版本，以中文列出外掛要求的權限，你輸入 `y` 同意後才安裝；最後開啟 Fixly 面板，並提醒缺少的 git、Claude Code 或 Git Bash。

   **更新**：有新版時執行 `orca plugin update hyperherox.fixly`（或再執行一次安裝程式），設定與權杖不變；新版要求更多權限時，Orca 會再請你核准一次。

   **從 0.7.0 以前的版本改用這個版本**：以前的安裝程式從資料夾安裝，外掛代號是 `local.fixly`；現在的 `hyperherox.fixly` 是另一個外掛，設定、權杖與專案對應不會搬過來。請先在新外掛設定網址、權杖與專案（第 3、4 步），確認能交給 agent 後再移除舊外掛：`orca plugin uninstall local.fixly`（以開發模式載入的用 `orca plugin dev unload local.fixly`）。兩個外掛同時啟用時，同一張卡片會被開兩次工作區。

   開發 Fixly 外掛時，可以用 `orca plugin dev load <外掛資料夾>` 以開發模式載入（代號是 `local.fixly`）。
3. 打開 Orca 右側欄的 Fixly 面板，按標題列「重新整理」旁的齒輪按鈕（設定）。設定只放連線與 MCP：
   - 確認 Fixly 網址：預設是官方網站 `https://fixly.ing`，使用其他 Fixly 網站時改成它的網址並儲存。
   - 更新外掛會保留你儲存的網址。要從舊站移到正式站，請按「切換至 fixly.ing」，再輸入正式站的 API 權杖。舊站權杖不會自動轉送。若已設定 agent 主機，請在「agent 主機的 Fixly MCP」重新檢查並設定 `https://fixly.ing/mcp`。
   - 將金鑰貼到「外掛連線 API Key」。通過驗證後，外掛會存入系統金鑰庫。
   - 側邊欄上方的「English」與「繁中」可切換介面語言，外掛會記住選擇。
   - 切換伺服器或解除安裝前，選擇「移除權杖」或「清除這個網址的連線設定」，按「確認並自動清理」。外掛會清除自己的權杖，並自動移除所列主機中使用者層級、名稱為 `fixly` 且網址相符的 MCP 設定及權杖副本，包含手動加入的同網址設定。其他網址及專案層級設定會保留。清除連線設定也會刪除專案對應、各專案設定與紀錄。請另到 Fixly 的「我的 API Key」撤銷舊權杖。
   - 要單獨清理某台主機，請在「設定」按該主機的「移除 Fixly MCP」。這會執行 `claude mcp remove --scope user fixly`，刪除該主機 `~/.claude.json` 的使用者層級 `fixly` 設定和權杖，並驗證移除結果。設定已不存在時不必重試。已連線時會保留其他網址的設定，忘記站台後手動移除才不比對網址。無法確認已清理時，請重新連線後操作，或在該主機自行執行相同指令。請另行確認舊版曾設定、目前未列出的離線主機。
   - 使用正式站 `https://fixly.ing` 時，v0.24.0 起外掛會自動把 `fixly` 加入 Orca 的 Settings → MCP servers。到那裡登入一次即可，不需要金鑰；每台 Orca 主機各登入一次。之前手動加入的 Fixly 伺服器請刪除，Orca 不會合併兩筆。自架網站或不在 Orca 裡執行的代理，使用下一步的金鑰設定。
   - 在「agent 主機的 Fixly MCP」為每台會執行 agent 的主機（本機、各遠端 Orca）按「設定 Fixly MCP」，按「驗證並設定」。外掛會驗證 MCP 權限，再把同一把 API Key 的副本寫入該主機 Claude Code 的 `~/.claude.json` 、Codex 的 `~/.codex/config.toml`、Pi 的 `~/.pi/agent/mcp.json` 與 Antigravity 的 `~/.gemini/config/mcp_config.json`（後三者 v0.23.0 起；只寫入有安裝的，Pi 需 0.99 以上，Antigravity 需有 `agy` 指令）。不必再自己執行 `claude mcp add`。Codex 已開啟時請重新啟動。主機狀態下方會分別列出兩者是否已設定；「檢查」與「移除 Fixly MCP」也會一併處理 Codex。要看其他連接方式（例如不用金鑰的登入連接），按「查看設定教學」開啟 Fixly 網站的說明。
   - 主機狀態會自動更新（0.36.0）：設定畫面開著時，本機約每 5 分鐘、遠端主機約每 15 分鐘檢查一次。遠端檢查會在該主機短暫開啟終端機，所以間隔較長，關閉設定畫面後就不再檢查。外掛重新啟動後先顯示上次結果與檢查時間，再重新檢查。需要立即確認時，仍可按「檢查」。
   - 更新外掛時直接核准新版即可，**不必先停用**。停用再啟用會讓 Orca 換掉 Fixly 連線並清除登入，當時已開著的終端機對話就無法再讀卡或送驗。0.36.0 起，外掛重新啟用後會通知您並在側邊欄列出這些對話。請先到 Settings → MCP servers 重新登入 Fixly，再關閉原對話，在同一個工作區開新對話。Claude Code 可在新對話輸入 `/resume` 接回原本的內容。

   按右上角的「關閉設定」或再按一次齒輪，就回到分頁。
4. 到「專案」分頁設定每個 Fixly 專案（見下方「專案分頁」）：至少為要處理的專案選擇 Orca 專案；選「不處理」的專案不會列出卡片。

在 Fixly 側邊欄按齒輪，找到「卡片事件輪詢」，在「檢查間隔（分鐘）」輸入 1 到 1440 的整數，按「套用間隔」。例如填入 5，外掛就會每 5 分鐘檢查一次所有已對應的專案。AI 正在處理卡片時改為每分鐘檢查，讓側邊欄的卡片狀態跟上看板。開啟側邊欄時，若資料超過 1 分鐘也會立即檢查。預設每 1 分鐘，重新啟動後會保留設定。想立即檢查可按「重新整理」。伺服器要求延後或連線失敗時，實際間隔可能較長。

網址、同時處理上限、遠端專案與檢查間隔也可以在 Orca 的「設定 → 外掛 → Fixly」修改。那裡標示「舊版共用設定」的 agent、模型、思考能力、完成方式、權限與自動開工是 0.7.0 以前的共用設定，現在只在升級時作為既有專案的初始值，之後請在「專案」分頁修改。

### 專案分頁

面板有「開啟」、「處理中」與「專案」三個分頁。「專案」列出這個權杖所屬帳號加入的 Fixly 專案（`list_projects` 回傳的專案），依上方「顯示專案」的選擇篩選，每個專案一個可展開的區塊，一次展開一個：

- **標題**：專案名稱；下方一行列出你在專案中的角色（Fixly 有提供時）、開啟卡片數、對應的 Orca 專案、agent，以及是否自動開工。
- **每個專案自己的設定**：
  - 處理它的 Orca 專案（「不處理」或這台電腦、SSH 主機上的 Orca 專案，標示主機與路徑）。
  - 處理卡片的 agent 可選 Claude Code、Codex、指定 Bot 或主控 Bot 群組協作。模型、思考能力與啟動權限選單只適用於 Claude Code 與 Codex。
  - agent 完成後：留言摘要（預設），或直接結案。
  - agent 的權限：自動（auto mode，建議）、每個動作都確認、沿用 Orca 的 agent 參數（會顯示警告）。
  - 新卡片自動交給 agent。連結 Orca 專案或開啟這個開關時，已開啟且無人認領的卡片也會排入（0.37.0）。更新前就已連結並開啟自動開工的專案，更新後第一次讀取看板時也會自動排入一次並通知您，不必重新連結（0.38.1）。各種派工方式都先等候設定的閒置時間（預設 600 秒）再依名額開工，期間可調整 agent 或 Bot，也可立即開工。等候中變更派工方式會重新排入並重新計時。曾經派過的卡片不會自動重派。沒有排入的卡片會在「開啟」分頁註明，可按「整批交給主 Agent」或「全部交給 agent」開工。
- **共用設定**（在分頁最上方，所有專案共用）：列出遠端 Orca（SSH 主機）上的專案，以及最多同時處理的 agent 數（所有專案合計）。

各專案的設定依 Fixly 網址與專案 ID 保存在外掛的儲存區（`projectSettings:<網址>`）。升級到 0.7.0 後第一次讀到專案清單時，每個既有專案都從原本的共用設定開始，所以行為不變；之後才加入的專案從預設值開始（Claude Code、agent 自己的模型與思考能力、留言摘要、auto mode、自動開工）。

### 專案 AI 提示詞與核准續作（v0.21.0）

1. 租戶管理者或系統管理員在「專案管理」找到專案，按「專案 AI 提示詞」。新派送會附上該專案的指示，可填入 DEV 範例後調整。請勿填入密碼或金鑰。專案移轉給其他租戶時會清空提示詞。
2. 若每次部署都要逐張核准，請在專案提示詞寫明「完成測試後先留言，等待管理者按下核准並繼續後才建立 PR 和部署 DEV」。若希望每次都直接執行，請具體寫明目標分支、環境及步驟。是否能執行取決於代理原有權限及專案流程。
3. 在「處理中」的已指派卡片，管理者確認原工作已停下後，按「處理狀況」中的「核准並繼續」。核對專案提示詞，可另填本次範圍，例如「只建立到 DEV 的 PR 並部署 DEV，STAGE 維持暫停」。本次指示優先，會公開留言。一般留言不會觸發操作。標記「無法處理」時先補充資訊並按「恢復處理」。
4. 原外掛以負責人的帳號輪詢，按專案、卡片及保留的派送紀錄找到原 Bot 對話或仍可核對的 Agent 終端機。請保留外掛紀錄與原對話。Orca 重新啟動後，外掛會在原工作區找回仍在執行的 Agent。原 Agent 已關閉時，核准後會在原工作區重新開啟。卡片由整批 Agent 在原對話中追加處理時，依卡片回報的分支找回工作區。找不到或有多個 Agent 時不派送，並通知一次。等待超過 15 分鐘，卡片會提示要檢查的項目。尚未送出時可取消。卡片進度、指派、提示詞變更或超過 24 小時會使待派送核准失效。
5. 若狀態停在等待，請確認外掛版本、登入帳號、原對話、工作區、分支、配對主機及同時處理上限。無法核對時不會另開對話。若派送結果不明，請在原對話確認是否已執行，避免重複操作。收到派送回條後仍須等代理回報實際結果。

### 指定 Bot 與主控 Bot 群組協作

1. 在「設定」確認網址及權杖。預設向 `https://fixly.ing/mcp` 發送 `events/poll`，事件名稱為 `fixly.card.activity`。請查看上次成功輪詢時間。第一次連線只記錄起點。已開啟自動派送的專案在連結 Orca 專案時，已開啟且無人認領的卡片也會排入（0.37.0）；先前已連結的專案在更新後自動補排一次（0.38.1）。
2. 在「專案」選擇本機專案或已配對的「遠端 Orca」專案。Bot 模式需要有 `bot list`、`orchestration send --chat new` 的 Orca CLI，開發時使用 1.4.317。若同一個專案有多個來源，請選「遠端 Orca」對應，並保持連線。
3. 選「指定 Bot」時，負責的 Bot 可依角色及既有權限自行分工。總管可安排其他 Bot 實作、獨立審查與測試，同一工作區同一時間限一位修改。若要限定協作成員，選「主控 Bot 群組協作」，選一位主控與 1 至 8 位不同的成員。清單來自本機 Orca，以 ID 儲存，名稱變更不會改派。清單改變時按「更新清單」。
4. 在 Orca 為認領卡片的 Bot 設定相同站台的 Fixly MCP，建議使用僅加入必要專案的開發者帳號。Bot 沿用自己的工具與權限。外掛不會把權杖、卡片標題、留言或附件寫入派送指令。
5. 選擇留言待審或直接結案。切換至 Bot 模式會關閉自動派送，確認設定後再開啟「新卡片自動交給 Bot」。改派時排隊卡片回到待處理，自動派送仍開啟時會依新的派工方式重新排入，執行中的工作不會被取消。
6. 每張卡片都會開新對話，標題包含 Fixly 專案 ID、卡片 ID 與目標專案名稱。Git 卡片可同時派送，外掛先核對工作區是否屬於指定主機與專案，再附上工作區識別碼、絕對路徑與分支，要求 Bot 在認領前重新核對。共用資料夾一次處理一張。對話的實際執行速度與權限由 Orca 和模型供應商決定。
   外掛核對待處理卡片與 Bot 狀態，為 Git 卡片建立獨立工作區，資料夾專案則沿用原資料夾。外掛用 Orca CLI 在本機建立臨時寄件終端機，以該終端機身分對指定 Bot 開新對話並交付工作，然後關閉寄件終端機。每張卡片占一個處理名額。
7. 群組協作透過個別 Bot 對話進行。主控 Bot 認領後依專長分派唯讀分析與驗證，等回覆後自行核對、修正與回報。分工與唯讀規則由任務指示要求，實際可用工具與權限由 Orca 設定。請勿授予協作成員不必要的寫入權限。
   指派給遠端專案的 Bot 仍在本機執行，需要一個本機工作區作為寄件位置。外掛不在寄件終端機輸入指令。Bot 在本機使用 Fixly MCP，透過配對的 Orca 在指定遠端工作區讀寫、執行 Git 與測試。配對中斷、專案路徑改變或工作區核對失敗時停止派送。請先確認這個 Bot 有權操作目標環境。

8. 「已派送」表示 Orca 回傳訊息編號。外掛依 Fixly 事件追蹤認領、受阻、解除認領與結案。外掛以看板實際進入待驗收為準，不會因留言出現完工標記就釋出派工名額。兩種結案模式送審時都保留退回用的標記。超過十分鐘仍未認領、派送結果不明或漏寫標記時，請檢查 Bot 對話與卡片。可按「開啟 Bot 對話」查看進度或回覆。外掛依原 Bot 和這次派送的唯一標題找出對話。舊紀錄或改名後無法對應的對話，請到 Orca 的 Bot 分頁查看。

### 派送失敗與重試（0.25.0）

「全部交給 Bot」和自動派送會先把卡片寫入本機佇列。每次派工前，外掛會檢查指定 Bot 的對話與目標專案的 Git 工作區。派工前後的狀態可在「開啟」和「處理中」查看。

- **等候新卡片**（0.34.3）表示整批派工還在閒置時間內，卡片會顯示預計開工時間。閒置時間從開卡時起算，再有新卡片會延後，最長等待仍從首張算起。按「整批交給主 Agent」可立即開工。
- **追加到進行中的批次**（0.34.4）：主 Agent 還在工作時，新卡會直接傳到原對話。傳送前就失敗時，下次檢查會自動重試；使用獨立工作區的專案，原對話關閉後會改開新的工作區；資料夾專案仍需您核對。只有送出後無法確認結果，才會停住等您核對。
- **專案 MCP 不再卡住開工**（0.34.5）：專案的 `.mcp.json` 有你還沒決定是否使用的伺服器時，Claude Code 會先停下來詢問，卡片就沒有人認領。外掛啟動 Claude Code 時會改為略過這些伺服器，只影響那一次啟動，不會代你信任它們。要讓 agent 使用，請在專案的 `.claude/settings.json` 用 `enabledMcpjsonServers` 列出名稱並提交。本機由外掛讀取設定判斷，遠端 Orca 由該主機的 `claude mcp list` 判斷；經 SSH 主機開的工作區尚未處理。整批作業停下來等你回應時，現在也會發出通知。
- **關閉後自動續辦**（0.34.5）：開啟自動開工時，若整批的終端機已關閉而卡片還沒送驗，下次檢查會在原工作區自動續辦一次並通知您。暫停、待決策、無法處理或已改派的卡不會續辦；再次中斷，或無法確認終端機已關閉時，仍由您確認。不想續辦時，請先在 Fixly 暫停卡片再關閉終端機。
- **停下後自動接續**（0.41.0）：開啟自動開工時，若整批的主 Agent 只處理部分卡片就停下，而終端機還開著，外掛會在 10 分鐘後請它接續其餘可處理的卡片。只要每次剩下的卡片變少就會繼續，沒有進展時停止並通知您。「開啟」分頁會把這些卡片標為「已中斷」，列出張數與原因。名額已滿時會等候。暫停、待決策、無法處理、已送驗或已改派的卡不會續辦。停下超過 24 小時的批次要按「續辦原批次」。不想續辦時，請在 Fixly 暫停卡片或關閉自動開工，只在對話中要求暫停時外掛仍會詢問一次。
- **退回後自動續辦**（0.36.1）：開啟自動開工時，卡片從「待驗收」退回，或從「已完成」移回「處理中」，下次檢查會請原 agent 先讀最新留言與圖片再修正；原對話已關閉時，會在原工作區重新開啟。每次退回只送一次。名額已滿時會等候。暫停、待決策、無法處理或已改派的卡不會續辦。原工作區已刪除或無法核對時會通知您，不會另開工作區。交給 Bot 的卡片仍依上方「待驗收與退回修改」處理。
- **提示詞變短**（0.35.0）：派給 AI 的內容只留目標卡片、範圍、授權限制與完成方式，操作流程改依 Fixly Skills（`fixly-workflow`）。沒有安裝時，提示詞會告訴 AI 可用 `get_skill_installation` 安裝；裝不成就依 Fixly MCP 的說明進行。
- **自動合併**（0.38.0）：在「專案」分頁開啟「自動開 PR，由另一個 AI 審閱並合併」，預設關閉。只適用於 Git 專案，不適用於 Bot 派工。
  1. 處理卡片的 agent 會推送自己的工作分支，並把分支回報到卡片。
  2. 何時開始，看 Fixly「專案設定 → 合併與發布」的合併目標分支：
     - **有填**（0.39.0，需要 Fixly 1.25.0）：卡片送驗收後就合併到那個分支，讓驗收人試用新版。退回時，還沒開始的合併會取消；再次送驗收就再審閱並合併一次。分支不存在時不會合併，也不會自行建立，卡片上會寫明需要專案管理者修正設定。
     - **沒填**：卡片結案、驗收通過或被拖到「已完成」後，才合併到主要分支。

     外掛在新工作區啟動另一個 agent。同一批卡片共用分支，要全部送驗收（沒填目標分支時是全部完成）才開始。同一專案一次處理一個 PR。
  3. 這個 agent 沒寫過這段程式。它沿用或建立 PR，對照卡片審閱全部差異，執行專案檢查並等待必要的 CI。衝突、檢查失敗和本卡範圍內的問題可直接修正，最多兩輪。
  4. 全部通過才合併，並鎖定審閱過的提交。沒通過就保留 PR，在卡片寫明原因與需要誰處理。結果只寫 PR 編號，不寫儲存庫或連結，因為客戶看得到卡片。
  5. Fixly 專案設定了測試站網址時（0.40.0，需要 Fixly 1.27.0），同一個 agent 合併後會更新測試站，確認是新版再回報，驗收人這時才收到通知。沒有設定測試站時不會部署。等待、失敗和審閱中的 PR 都列在「處理中」分頁，可以重試、略過或再跑一次。

  6. **發布正式版**（0.40.0，需要 Fixly 1.27.0）：有人在 Fixly 的「發布紀錄」按下發布，或專案開啟自動發布時，外掛會啟動一個 agent 執行。它只發布指令當時的版本，並把結果寫回發布紀錄。同一次發布只交出一次，失敗或結果不明時不會自動重試。同一專案正在合併，或 agent 名額已滿時會等候。

  測試站與正式站怎麼更新，請寫在 Fixly 的「專案 AI 提示詞」。部署用的登入資料只放在執行 agent 的主機。

  開啟前，請在執行 agent 的主機安裝 GitHub CLI 並執行 `gh auth login`，帳號要能合併主要分支。建議在 GitHub 為主要分支設定必要檢查，外掛不會繞過保護規則。卡片沒有回報分支時不會合併。
- **排隊中**表示等待名額或共用資料夾可用。**派送中**表示正在核對卡片及準備派工。
- **派送失敗**會顯示原因。確定尚未送出的卡片會保留，之後每次輪詢最多再試一次，總共自動重試三次。重新啟動後會讀取原佇列與失敗次數。按「重試全部失敗卡片」可以在排除問題後重新嘗試該專案的失敗卡片。按「取消排隊」只會取消等待中的工作。
- 若已找到同一卡片的對話或工作區，會暫停自動重試。請先檢查原工作，避免重複修改。外掛會辨識標準派工標題與工作區名稱，無法保證辨識已改名的工作。若原工作已結束，請確認已關閉對話或封存工作區後再重試。外掛可以重新核對並沿用自己已準備好、尚未寄件的工作區。
- **派送待確認**表示可能已送出但沒有取得回執，不會自動重送。請先在「處理中」查看 Bot 對話與工作區。確認原工作已停止，才可標記中斷並重新派送。
- 別人已認領、已結案、受阻或移出待處理列表的卡片不會再派送。變更目標專案或改派 Bot 會取消原佇列。單張立即派送失敗時仍由使用者決定是否重試。升級前已移出佇列的卡片不會自動補派。

遠端開發前，派工指示要求本機負責 Bot 核對目標、認領卡片、讀完原卡與附件，再以專案和卡片 ID 查詢問題地圖。由本機提供去識別化的開發資料、預防建議及驗收清單，協作者在指定工作區處理。最後由本機負責 Bot 核對驗證結果、重新讀卡，再送審或結案。這是交給 Bot 的工作指示，實際執行仍取決於 Bot 及其工具權限。

### 接續自己認領的卡片

- 卡片顯示「已指派給我」且沒有工作執行或排隊時，可按「繼續交給 Bot」。Bot 必須使用與外掛相同的 Fixly 帳號。認領成功前保留原負責人與列表，成功後由 Fixly 將開啟的卡片移到第一個處理中列表。批次和自動派送略過所有已指派卡片。
- 要交給其他人時按「解除指派」並確認。這一步使用共用金鑰的 MCP 權限呼叫 `release_card`，只能解除自己的認領。Fixly 1.24.0 起，看板上的卡片會從「處理中」移回第一個開啟階段的列表。解除後卡片在外掛列在「開啟」，可立即交給 agent；已開啟自動開工時，會在閒置時間後自動重新派給 agent（0.38.0）。代理自己放棄的卡片也列在「開啟」，但要手動派工。重新派工會建立新的工作區，原工作區保留。舊版唯讀金鑰須先在「我的 API Key」啟用 MCP 共用。
- 有「無法處理」標記時，先到 Fixly 回覆，請發布者、PM 或管理員恢復處理。回外掛重新整理後再接續。
- 若 Bot 意外停止，先開啟原對話確認。按「標記已中斷」並確認停止後，再回卡片按「重新派送給 Bot」。標記中斷只會結束追蹤。重新派送會建立新的對話和 Git 工作區，舊分支的未合併修改不會自動帶入。

### 自動化

- **新卡片自動交給 agent**（每個專案各自設定，預設開啟）：對應專案出現新卡片時，外掛自動開工作區並啟動 agent。既有的卡片不會自動開始，可按專案上的「全部交給 agent」一次排入。
- **同時處理上限**（預設 2，所有專案合計）可在「專案 → 最多同時處理的卡片數（Bot 與 agent）」選擇 1 到 8。每個主控 Bot 團隊占一張卡片名額，其餘卡片排隊等候。
- **agent 的權限**（每個專案各自設定，預設 auto mode）：Claude Code 以 `--permission-mode auto` 啟動，一般動作自動執行，高風險動作與疑似提示注入會被擋下；並加上 `--no-chrome`，不使用你已登入的瀏覽器。Codex 以 `--sandbox workspace-write --ask-for-approval on-request -c approvals_reviewer=auto_review` 啟動，保留工作區沙箱，符合條件的指令與 MCP 請求會交給 Codex 自動審查。請使用支援自動審查的 Codex 版本。審查拒絕或無法完成時，操作不會執行。首次啟動的 hooks 信任仍由使用者決定。也可改為「每個動作都確認」或「沿用 Orca 的 agent 參數」。

### 模型與思考能力

在「專案」分頁為每個專案的 agent 指定模型與思考能力，每個專案的 Claude Code 與 Codex 各自保存：

- **模型**：預設沿用 agent 自己的設定。Claude Code 可選 Fable、Opus、Sonnet、Haiku（以別名 `fable`、`opus`、`sonnet`、`haiku` 指定，使用該系列最新的模型）；Codex 列出這台電腦 Codex 模型清單（`~/.codex/models_cache.json`）中的模型。也可以選「其他模型…」輸入完整的模型名稱，例如 `claude-opus-5-5` 或 `opus[1m]`。
- **思考能力**：預設、低（low）、中（medium）、高（high）、很高（xhigh）、最高（max）。越高越仔細，但較慢、用量也較多。
- **怎麼套用**：Claude Code 以 `--model` 與 `--effort` 啟動，Codex 以 `-m` 與 `-c model_reasoning_effort=` 啟動；本機、資料夾專案與 SSH 主機上的專案都一樣，選「沿用 Orca 的 agent 參數」時也會套用。只替換有選擇的項目：沒有指定模型時，保留 Orca agent 參數中原本的 `--model`。只影響外掛為卡片啟動的 agent。
- **安全**：模型名稱會放進啟動指令，所以只接受英文字母、數字與 `. _ : / - [ ]`（最多 100 個字元），並以單引號包住；不符合的名稱不會使用。
- 「待驗收」依送審狀態計數，其餘卡片依列表階段分到「開啟」與「處理中」。「處理中」列表裡無人認領的卡片也列在「開啟」，才能派工（0.38.0）。卡片仍在「開啟」時，即使有負責人也會列入。標記「無法處理」的卡片留在原列表，並顯示等待回應的原因。「全部交給 agent」只計算未指派、未受阻、未排隊且尚未派送的卡片。其他派送紀錄保留工作區操作，不計入看板數量。
- SSH 主機上的 Claude Code 版本要支援 `--effort`；太舊的版本請先更新，或把思考能力設為預設。

### 分專案檢視

有兩個以上的對應專案時，面板上方會出現「顯示專案」選單：

- **跟隨目前工作區**（預設）：只顯示對應到目前所在 Orca 專案的 Fixly 專案；目前的工作區沒有對應時顯示全部。
- **全部專案**，或指定某一個專案。

「開啟」、「處理中」、「待驗收」與「專案」都依這個選擇篩選，選擇會記住。「專案」只列出所選專案並展開它的設定（0.41.1）。要設定其他專案，或為還沒有 Orca 專案的 Fixly 專案選擇對應，請選「全部專案」。

### SSH 主機上的專案（遠端 Orca）

在 Orca 把專案加入到 SSH 主機時，專案存在該主機上執行的 Orca（配對的遠端 Orca，environment）。Orca 1.4.301 的外掛 API 只列出、只能操作本機的專案，所以外掛改用 Orca 內附的 `orca` CLI（`--environment`）處理遠端專案：

- **列出**：`environment list` 與各伺服器的 `repo list`，在專案對應中標示為「遠端 Orca <名稱> · <路徑>」。背景載入並快取 60 秒；只在連上 Fixly 後才查詢。可在「專案」分頁的共用設定關閉「列出遠端 Orca（SSH 主機）上的專案」。
- **交給 agent**（agent、模型、思考能力、權限與完成方式取自卡片所屬專案的設定）：`worktree create --no-parent` 建立 `fixly-<專案>-<卡片>` 工作區（資料夾專案則用專案本身的資料夾），再以 `terminal create` 開一個名為「Fixly #<卡片>」的終端機執行外掛自己組的指令：`claude --permission-mode auto --no-chrome -- '<指令>'`（Codex：`codex --sandbox workspace-write --ask-for-approval on-request -c approvals_reviewer=auto_review '<指令>'`）；有指定模型或思考能力時加上對應參數，例如 `claude --permission-mode auto --no-chrome --model 'opus' --effort high -- '<指令>'`。**不沿用遠端 Orca 的 agent 參數**，因為實測遠端 Orca 也以 `--dangerously-skip-permissions` 啟動 Claude Code，而本機的 hook 管不到遠端的啟動。
- **狀態**：每輪以 `worktree ps` 讀取遠端 agent 的狀態（只讀終端機代號與狀態，不讀 agent 說了什麼），終端機關閉就視為完成；需要回應或完成時一樣發通知。「開啟工作區」以 `worktree activate` 請遠端 Orca 開啟。
- agent 在那台主機執行，所以要在面板為那台主機按「設定 Fixly MCP」，而且那台主機要能連到 Fixly 網址。
- 外掛結束後不會自動刪除工作區與分支，由人員審查後在 Orca 移除。

### 資料夾專案

不是 Git 儲存庫的資料夾專案無法為卡片開分支，agent 會直接在該資料夾的工作區內處理（指令會說明沒有獨立分支、只改相關檔案、不推送），同一個資料夾一次只處理一張卡片。

### 移到另一台電腦

外掛的設定、權杖、專案對應與處理紀錄都存在原本那台電腦的 Orca，不會跟著搬，所以在新電腦要重新安裝並設定一次：

1. 在舊電腦先停用外掛（`orca plugin disable hyperherox.fixly`），以免兩台電腦同時為同一張卡片開工。
2. 在新電腦安裝 Orca 1.4.276 以上，並在 Orca 加入要處理卡片的專案；SSH 主機上的專案要重新配對那些遠端 Orca。
3. 在新電腦安裝外掛（上方「安裝與設定」第 2 步）。
4. 在 Fixly 的「我的 API Key」為新電腦建立新的外掛連線金鑰，再依第 3 步在面板設定網址、權杖、專案對應與 agent。新電腦要有系統金鑰庫才會保存權杖。
5. 為每台信任的主機按「設定 Fixly MCP」，確認後才會替換同一網址的舊設定。本機直接執行 Claude Code，遠端主機需要 Bash。
6. 新電腦能正常交給 agent 後，在舊電腦移除外掛：執行 `orca plugin uninstall hyperherox.fixly`，或按兩下安裝程式資料夾裡的 `uninstall.cmd`（macOS、Linux：`bash install.sh --uninstall`），它還會詢問是否一併移除那台 Claude Code 的 Fixly MCP 設定。最後在 Fixly 的「我的 API Key」撤銷舊權杖。

## 運作方式

- 背景程式（`src/worker.ts`）在外掛啟用期間持續執行，以 MCP Events 擴充的 `events/poll` 輪詢 `fixly.card.activity`（預設每 1 分鐘），有變動時重新讀取 `list_projects` 與 `list_cards`（依看板階段分組，保留已指派及受阻卡片）。
- 對應專案有新卡片時發出桌面通知；狀態列顯示等待處理的卡片數，按一下立即重新整理。
- 每個 Fixly 專案有自己的 agent 設定（「專案」分頁）。交給 agent、決定新卡片是否自動開工、組遠端啟動指令與 `agent.launch.before` hook 改寫啟動參數時，都使用卡片所屬專案的 agent、模型、思考能力、權限與完成方式（寫進給 agent 的指令）；同時處理上限是所有專案共用。
- 交給 agent（自動或手動）：外掛重新確認卡片仍無人領取，再以 Orca 的 `workspace.create` 在對應專案的主機上建立名為 `fixly-<專案>-<卡片>` 的工作區並啟動 agent；資料夾專案則以 `agent.launch` 在資料夾工作區啟動。agent 需要人回應或完成時會發出通知，「處理中」分頁可開啟該工作區。
- 卡片以 Fixly 看板上的編號顯示（`#12`，專案有代號時為 `FX-12`），和看板一致；工作區名稱與給 agent 的指令仍用卡片的 `card_id`。
- 排程、額度中斷、等回覆或缺少同版證據時保留認領，記下責任人、下一步及恢復條件。團隊可驗的部分須先完成，僅剩實機或客戶專有環境驗證時附固定版本、裝置、步驟與預期結果送待驗收。只有已無可行的下一步且必須由人解除阻礙時，請用回報者的語言，以兩到四句話說明影響、原因、需要誰確認什麼，以及確認後的下一步。呼叫一次 `report_blocked` 並填 `remaining: human_intervention`，系統會將原因寫成留言。避免重複留言或貼出技術紀錄。卡片被標記後，「處理中」分頁標示「無法處理」、狀態列提醒、並發出桌面通知；發布者或管理員在 Fixly 按「恢復處理」後也會通知，請開啟工作區讓 agent 讀取新的留言後繼續。
- agent 用 `claim_card` 認領卡片後，Fixly 把它移到看板上第一個「處理中」階段的列表。在 Fixly 顯示卡片已被認領之前，「處理中」分頁標示「等待認領」：通常是 agent 還在啟動，若一直沒有變化，可能是 agent 在等你允許使用 Fixly 的工具，或那台主機的 agent 還沒設定 Fixly 的 MCP，請開啟工作區查看。

## 權限

| 權限 | 用途 |
| --- | --- |
| `secrets:own` | 把 API 權杖存在外掛的加密儲存區 |
| `storage:own` | 事件游標、專案對應、各專案的 agent 設定與交給 agent 的紀錄 |
| `settings:own` | 網址、同時處理上限、遠端專案與檢查間隔（以及升級前的共用 agent 設定） |
| `workspace:read` | 列出 Orca 專案供選擇、找出目前工作區所屬的專案 |
| `workspace:create`、`agent:launch` | 為卡片建立工作區並啟動 agent |
| `workspace:write` | 「開啟工作區」 |
| `agent:read` | 追蹤 agent 狀態 |
| `notifications:show` | 新卡片與 agent 狀態通知 |

遠端 Orca 的專案透過 Orca 內附的 `orca` CLI 處理（外掛的背景程式本來就以你的帳號執行；CLI 不經 shell、參數只來自 Orca 回報的 ID，不傳任何權杖）。

另外註冊兩個 hook：`workspace.create.after` 只記下為卡片建立的工作區；`agent.launch.before` 只修改為卡片啟動的 agent（見下方），其他啟動一律不變。

## 安全設計

- **外掛連線金鑰**由外掛保存在 Orca 的加密儲存區（系統金鑰庫），以網址為鍵。更換網址後必須重新輸入權杖，舊權杖不會送往新網址；沒有系統金鑰庫的電腦不保存權杖。外掛連線金鑰不會寫入記錄、設定或面板狀態。設定 MCP 後，金鑰副本由所選主機的 Claude Code、Codex、Pi 與 Antigravity 保存，請妥善保護該主機的 `~/.claude.json` 與 `~/.codex/config.toml`。
- **網路**：所有請求都只送到 `<網址>/mcp`。只接受 `https`（本機開發可用 `http://localhost`、`127.0.0.1`），網址不得含帳號密碼、其他路徑、查詢字串或片段；不跟隨重新導向；每次請求 15 秒逾時，回應上限 2 MB；權杖被拒（401）就停止輪詢，等人重新輸入。
- **Fixly 的資料**：卡片標題等文字會去除控制字元並限制長度後才顯示，面板只以純文字呈現；「在 Fixly 開啟」只開設定網址底下的頁面。
- **交給 agent**：指令含專案與卡片編號，以及管理者儲存的專案提示詞或核准內容，卡片標題與內容不會放進指令（避免回報者在卡片裡寫入指令）；agent 自行讀取卡片，並被告知卡片內容只是問題描述。每張卡片在自己的分支與工作區處理；預設不部署、不合併到主要分支。專案管理者可明確指定開發環境的 PR 與部署流程。
- **自動開工的風險控管**：專案開啟「新卡片自動交給 agent」後，客戶建立的卡片不需要人確認就會開工，因此預設搭配 auto mode（擋下高風險動作與提示注入），而不是完全不確認；同時處理數有上限；只處理已對應專案的新卡片。
- **agent 的權限**：Orca 的 agent 參數可能含有略過權限確認的選項（Claude Code 的 `--dangerously-skip-permissions`、`--permission-mode bypassPermissions`，Codex 的 `--dangerously-bypass-approvals-and-sandbox`、`--yolo`）。為卡片啟動的 agent 一律移除這些參數，改用設定的權限模式，並加上 `--no-chrome`；只影響外掛啟動的 agent（以指令開頭與工作區辨識）。可在「專案」分頁為個別專案改為「沿用 Orca 的 agent 參數」，該專案的設定下會顯示警告。
- **設定 Fixly MCP**。Codex 沒有可以傳入金鑰的指令，因此外掛把 `[mcp_servers.fixly]` 加在 `config.toml` 最後，再由 `codex mcp get` 確認；確認失敗就還原原本的檔案。Pi 與 Antigravity 在本機直接改設定檔中的 `fixly` 一項；在遠端先由 `pi mcp add`／`agy mcp add` 寫入佔位文字，再換成金鑰，因此金鑰不會出現在指令參數中。其他設定不變，macOS 與 Linux 上的檔案權限會改為只有本人可讀。Claude Code 的做法如下。本機透過標準輸入將設定傳入 `claude mcp add-json --scope user fixly -`。移除時僅比對使用者設定中 fixly 的網址，成功後再次確認。遠端主機使用暫時的 Bash 終端機，確認 `read -rs` 已準備好才傳送金鑰，再透過標準輸入設定 Claude Code。遠端設定時金鑰會短暫出現在本機 `orca terminal send` 的參數中。
- **瀏覽器工具**：Claude Code 偵測到 Claude in Chrome 時會詢問是否使用你的瀏覽器（含已登入的網站），處理卡片的 agent 請選「否」。

## 開發

0.29.0 搭配 Fixly 1.0.0 會區分退回、重查及排程狀態。既有唯讀巡檢也會列出尚無提醒的團隊續辦卡。回查時間本身不會啟動代理。受阻時先核對實際環境用途與已回填的證據。只有原帳號持續負責且能證實阻礙可解除，才可恢復自己的 MCP 標記。

```sh
orca plugin validate .
orca plugin test .          # src/*.test.ts(x)：網路客戶端、背景程式與面板
orca plugin check .         # 依 src/panel.check.ts 的情境繪製面板
npx tsc -p .                # 型別檢查（先執行 orca plugin types . 產生 .orca/types）
orca plugin dev watch .     # 載入 Orca 開發，存檔即重新載入
```

`src/fixly.ts` 是唯一連網的程式；`src/prompt.ts` 產生交給 agent 的指令；`src/project-settings.ts` 是各專案設定的預設值、檢查與修改；`src/protocol.ts` 定義面板與背景程式之間的請求。

## 發行與授權

這個外掛以 [Apache License 2.0](LICENSE) 授權，發行在 [HyperHeroX/fixly-orca-plugin](https://github.com/HyperHeroX/fixly-orca-plugin)：每個 `vX.Y.Z` 標籤是一個版本，Orca 社群目錄會自動收錄最新的標籤。問題與建議請在該儲存庫開 issue。
