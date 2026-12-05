# LVIS Leviathan Trading System

> **Live Demo:** https://awesomerex09.github.io/leviathan-trading/

全自動量化交易平台，結合 Python 策略引擎（LVIS V2）、Shioaji API 下單、Firebase 即時資料同步與 React 前端。

---

## 系統架構

```
本機 Windows 機器
├── server/（機密，不上傳 git）
│   ├── run_simulation.py      每日自動排程主程式
│   ├── lvis_strategy.py       LVIS V2 策略邏輯（商業機密）
│   ├── firebase_client.py     Firestore 讀寫封裝
│   ├── .env                   API 金鑰（機密）
│   └── Sinopac.pfx            永豐金 CA 憑證（真實下單用）
├── Windows Task Scheduler
│   ├── LVIS_TW_DailyStockScan  週一～五 13:25（台股收盤前）
│   └── LVIS_US_DailyStockScan  週一～五 05:15（美股收盤後，涵蓋冬/夏令）
└── 寫入 Firestore（Firebase）
    ├── signals/           策略訊號（依觸發日期 bar_date 去重）
    ├── sim_orders/        Shioaji 委託記錄（模擬/真實，僅台股）
    ├── price_data/        真實 OHLC 日線（yfinance 同步）
    ├── failed_orders/     失敗委託（補單追蹤，前端不可見）
    └── watchlist/config   49 個監控標的

GitHub Pages（公開前端）
└── React SPA（Vite build）
    ├── 管理後台 / Admin Dashboard
    │   ├── 訂閱管理：用戶 isPaid / isActive 開關
    │   └── 最近 sim_orders 委託記錄
    └── 客戶端 / Client Dashboard
        ├── K 線圖（真實 OHLC + 訊號 Marker，49 個標的）
        ├── 投資組合（持倉 / 損益 / 資產總覽）
        └── 委託記錄（模擬單狀態、補單追蹤說明）
```

---

## 策略邏輯說明（V2）

| 參數 | 預設值 | 說明 |
|------|--------|------|
| 最小單筆下單額 | 3,500 | 本金 < 875,000 時固定 |
| 加碼比例 | 1 : 1.5 : 1.5 : 1 | 分批 3500 / 5250 / 5250 / 3500 |
| 總本金目標 | 17,500 × 50 = 875,000 | 超過後按比例擴大 |
| 最大監控數 | 49 | 訊號分配可用資金到各市場 |
| 倍倉條件 | 超倍倉（符合條件） | 資金不足時跳過（不報錯） |

> 出場條件、濾波條件、動態槓桿等細節，請見 `v6.txt` Pine Script 邏輯完全對應。

---

## 每日自動排程與高可靠機制

系統使用 **Windows 工作排程器（Task Scheduler）** 自動執行，具備離線與鎖屏補跑的高可靠機制：

| 任務名稱 | 執行時間（台北） | 特性設定 | 說明 |
|----------|-----------------|---------|------|
| `LVIS_TW_DailyStockScan` | 每日 **13:25** | `StartWhenAvailable=true`, `WakeToRun=true` | 台股收盤前 5 分鐘啟動，合約下載（~60s）後約 13:27 下單，在 13:30 收盤前完成 |
| `LVIS_US_DailyStockScan` | 每日 **05:15** | `StartWhenAvailable=true`, `WakeToRun=true` | 美股收盤掃描（兼顧冬令 05:00 / 夏令 04:00 收盤），僅更新策略訊號與 OHLC（Shioaji 不支援美股下單） |

> ⚠️ **排程時間說明（2026-12-02 更新）**：
> - **台股 13:25**：避免合約下載耗時後超過 13:30 收盤被拒單。
> - **美股 05:15**：美國冬令標準時間（EST）收盤為台北時間 **05:00**，原 04:10 執行時美股尚未收盤導致最後一根日 K 為未完成資料，現改為 **05:15** 以涵蓋全年冬夏令收盤後數據；且 `--market US` 已跳過 Shioaji 合約下載，執行更快速純淨。

**排程保護策略：**
1. **防錯過補發（StartWhenAvailable）與喚醒執行（WakeToRun）**：電腦睡眠時可自動喚醒，關機/重開登入後未執行的排程會自動補跑。
2. **新訊號才下單 + 同日防重複（2026-12-02 強化）**：`LVISStrategy` 為每筆訊號記錄真實 `bar_date`，僅當「最新 K 棒剛觸發新訊號」且 Firestore 尚無同日同標的委託時才送單，徹底杜絕歷史舊訊號每日重複下單。
3. **下單前狀態同步與時間防呆**：STEP 5 下單前確認目前時間 ≤ 13:33；STEP 7 呼叫 `api.update_status()` 回寫真實券商狀態（`Submitted` / `Failed`）至 `sim_orders`，避免前端停在過時的 `PendingSubmit`。
4. **週末休市防呆**：週六與週日自動過濾向券商送出重複委託，僅同步日線快取與計算訊號；支援 `--force` 與 `--dry-run` 參數。
5. **電池、電源與日誌輪替**：移除筆電電池限制（`StopIfGoingOnBatteries=false`），且 `.bat` 在日誌超過 5 MB 時自動備份輪替（`.log.bak`）。

**執行流程：**
1. 13:25 啟動 `run_simulation.py --market TW`
2. Shioaji API 登入（模擬或真實模式）（~5s）
3. **STEP 2** Shioaji 合約下載（`fetch_contracts`，約需 60s）
4. 🔄 **STEP 4.5** 補單檢查：讀取上次失敗的委託，若訊號仍有效自動重試（最多 3 次）
5. **STEP 5**（約 13:27）標的掃描：yfinance 真實日線 → LVIS V2 策略運算 → 有訊號且仍在 13:33 前 → 送 Shioaji 委託
6. **STEP 6.5** 更新真實日線至 Firestore `price_data/`（供前端 K 線圖展示）
7. **STEP 8** 策略訊號寫入 `signals/`，委託狀態寫入 `sim_orders/`

**日誌路徑：**
- `logs/lvis_tw.log`（台股排程）
- `logs/lvis_us.log`（美股排程）

---

## 策略訊號 vs 委託執行架構

系統區分兩層資料來源，避免前端對帳混淆：

1. **策略訊號層（Signals）**：
   - 記錄於 Firestore `signals/`
   - 由 LVIS V2 演算法根據技術指標（結構進場、趨勢進場、動態加碼、停損/停利出場）運算出的進出場建議。
   - 前端 K 線圖上的箭頭標記（紅買/藍賣）忠實呈現策略演算法的判斷。
2. **券商委託層（Sim Orders）**：
   - 記錄於 Firestore `sim_orders/`
   - 實際送往永豐金 Shioaji API 撮合主機之委託，包含專屬單號（Order ID）與即時狀態（`PendingSubmit`、`Failed` 等）。
   - **持倉對帳防呆升級**：前端「投資組合對帳」已全面排除 `Failed` 與 `Blocked_Risk` 委託，僅將券商受理之有效委託與「現有銜接持股」納入持倉與損益試算；若存在早期無上限模擬單導致投入金額超出目前本金上限，會自動以**峰值實際投入本金（`peakCapitalBase`）**為分母校正總報酬率（並於頁面提示一鍵清除重置），避免報酬率失真放大。
   - **單位與零股換算標準**：支援台股整張（`Common` = 1,000 股）與盤中零股（`IntradayOdd` = 1~999 股），模擬與實盤投資組合上限皆可直接於「帳號設定」自訂（更新前端部署後若未見新版設定，請按 `Ctrl+Shift+R` 強制清除瀏覽器快取）。

---

## 資金上限（防違約交割）與現有持股銜接（2026-12-03 新增）

為解決實盤 T+2 違約交割風險與既存股票如何接手自動化，系統於本機 `server/risk_guard.py` 與前端「帳號設定」加入雙向風控模組：

### 1. 資金水位與防違約交割保護
可在客戶端「帳號設定」自訂並同步至後端 `run_simulation.py`：
- **交割戶可用總資金上限（`total_capital`）**：預設 1,000 萬，可一鍵切換 50 萬 / 100 萬 / 200 萬 / 300 萬 / 500 萬或自行輸入，應低於交割銀行實際現金。
- **安全保留緩衝比例（`safety_reserve_pct`）**：預設保留 10% 現金緩衝，防止手續費或成交滑價導致 T+2 交割款不足；當日未確認成交的賣單亦**不預先**計入可用買進額度。
- **單筆買進上限 / 單日買進上限 / 單檔持倉上限**：連續掃描多檔時即時扣減可用額度，杜絕多檔高價股同時觸發訊號造成單日交割爆衝。
- **盤中零股自動縮減（`allow_odd_lot`）**：
  - 開啟時：若 1 張（如台積電 1 張需 230 萬）超過單筆上限或剩餘額度，自動縮減改買 **盤中零股（`IntradayOdd`, 1~999 股）**，依比例參與高價股而不違約。
  - 關閉或連 1 股都超限時：**嚴格擋單（`OrderStatus.Blocked_Risk`）**，紀錄於「委託紀錄」與管理端，絕不超買。
- **實盤雙重保護**：`SIMULATION_MODE=false` 時，同時向永豐金查詢 `api.account_balance()`，取「設定上限」與「實際交割餘額」兩者較小值作為安全上限。

### 2. 現有持股銜接（已有庫存怎麼開始自動化？）
在客戶端「帳號設定 → 現有持股銜接」提供兩種明確模式：
- **接管既有持股賣出訊號（`managed_with_exclusions`，預設推薦）**：
  - 可登記既有庫存（或於實盤由 `api.list_positions()` 自動同步），並將持倉與損益納入投資組合。
  - 當模型未來觸發 `EXIT`（策略出場）時，自動協助賣出既有庫存（支援整張＋零股自動拆單全清）；若帳戶內無庫存則跳過賣出，避免放空或退單。
  - **長線保護排除清單（`excluded_symbols`）**：若有些股票是長期存股、不希望模型自動賣出或加碼，填入代碼（如 `2330, 0050`）即可完全隔離保護。
- **僅管理自動化後系統新單（`system_only`）**：
  - 只追蹤並賣出自動化啟動後本系統建立的倉位，既有手動持股完全不介入。

---

## 委託失敗補單機制

下單失敗的情況（Shioaji `OrderStatus.Failed`）通常發生在：
- 非交易時間下單（盤後、假日）
- 排程啟動後因 Shioaji 合約下載（`fetch_contracts`）耗時，抵達下單步驟時已超過 13:30 收盤
- 委託價格超出漲跌停限制
- 網路短暫中斷

**下單前時間防呆（2026-11-21 新增）**：
- STEP 5 台股下單前，系統會再次確認當前時間是否仍在 09:00–13:30 交易時間內
- 若已超時（即使排程在 13:35 才觸發，合約下載後可能已過收盤），自動跳過 Shioaji 委託
- 超時的訊號會立即寫入 `failed_orders` 補單佇列，下個交易日排程執行時自動重試

**補單流程：**
1. 下單失敗 / 超時 → 寫入 Firestore `failed_orders/{symbol}_TW`
2. 下次排程執行時，優先讀取待補單記錄
3. 用當日最新收盤價重新下單（先試 `.TW` TWSE，若無資料改試 `.TWO` TPEX）
4. 補單成功 → 刪除 `failed_orders` 記錄
5. 超過 3 次失敗 → 停止補單（需人工確認）

## 台股標的 Ticker 格式支援

系統自動支援上市（TWSE）與上櫃（TPEX）標的，**無需手動區分**：

| 市場 | yfinance Ticker 格式 | 範例 |
|------|---------------------|------|
| 台灣證券交易所（上市） | `{代碼}.TW` | `2330.TW`（台積電）|
| 台灣證券櫃檯中心（上櫃） | `{代碼}.TWO` | `3491.TWO`（昇達科）|

後端 `run_simulation.py` 在下列步驟均自動嘗試 `.TW` → `.TWO`：
- STEP 5：台股 K 線下載（策略運算）
- STEP 6.5：OHLC 寫入 Firestore（前端 K 線圖）
- STEP 4.5：補單時重新取收盤價

---

## 管理員操作流程

1. 登入 https://awesomerex09.github.io/leviathan-trading/（管理員帳號）
2. 進入「Users」頁面
3. 找到用戶，將 **isPaid** / **isActive** 設為 `true`
4. 客戶端立即獲得完整功能（無需重新登入）

> 管理員 UID：`Za2Y2KDjDDVLI7qkHCyhqdfnrMu1`（Firebase project: `autolvis`）

---

## 客戶端功能說明

- **登入後未訂閱**：只看到訂閱說明（Locked 畫面）
- **訂閱後（isPaid = true）**：
  - 📈 K 線圖：選取 49 個標的中任一，顯示真實 OHLC 日線 + 策略進出場 Markers
  - 💼 投資組合：持倉明細、損益金額、累積報酬率（模擬環境）
  - 📋 委託紀錄：Shioaji API 真實委託記錄，含狀態說明
  - ⚙️ 帳號設定：訂閱狀態、下單環境、排程時間

**委託狀態說明：**
| 狀態 | 意義 |
|------|------|
| ✅ PendingSubmit / Submitted | 委託已成功送出，Shioaji 模擬環境受理 |
| 🛡️ 風控擋單 (Blocked_Risk) | 超出設定資金或單筆/單日上限，系統主動攔截防違約交割 |
| ❌ Failed | 委託失敗（非交易時間、漲跌停、網路問題） |

---

## 真實下單啟用（SIMULATION_MODE=false）

> ⚠️ **警告**：啟用後委託將使用真實資金，請確認策略邏輯無誤後再啟用。

**前提條件：**
1. 已在永豐金開戶並申請 API 權限
2. 已下載 CA 憑證（`Sinopac.pfx`）
3. 本金充足（建議先從小部位開始）

**啟用步驟：**
1. 在 `server/.env` 設定：
   ```env
   SIMULATION_MODE=false
   CA_PATH=Sinopac.pfx
   CA_PASSWORD=你的憑證密碼
   CA_PERSON_ID=你的身分證字號
   ```
2. 先手動執行 `python run_simulation.py` 測試 1-2 筆
3. 確認委託正確後再恢復 Task Scheduler 自動執行

**申請永豐金 API：**
- 官方文件：https://sinotrade.github.io/
- 需完成開戶 + 申請 API 權限（通常 1-3 個工作天審核）

---

## 技術棧

| 層級 | 技術 |
|------|------|
| 前端 | React 18 + Vite + lightweight-charts v5 |
| 資料庫 | Firebase Firestore（即時同步） |
| 身份驗證 | Firebase Auth |
| 策略引擎 | Python 3.10 + pandas + yfinance |
| 下單 API | Shioaji（永豐金證券）|
| CI/CD | GitHub Actions → GitHub Pages |

---

## 部署說明

### 前端（GitHub Pages）
```bash
# frontend/ 變更後自動部署（.github/workflows/deploy.yml）
git add frontend/
git commit -m "feat: ..."
git push origin main
```

### 後端（本機，不上傳 git）
```bash
cd server
pip install -r requirements.txt
python run_simulation.py   # 手動測試
```

### 工作排程器與電腦重開機維運指南

**1. 需要全程開機或開著 Agent 嗎？**
- **完全不需要開著 Antigravity Agent**：本系統由本機 Windows 工作排程器與獨立 Python 腳本自動運行，不需要開啟任何 AI Agent、VS Code 或終端機。
- **關於電腦開關機與重開機**：
  - 本機前端網頁部署於 GitHub Pages，後端沒有常駐伺服器，而是採用 **「定時排程觸發」**（週一～五 **13:25 台股**、**05:15 美股**）。
  - 目前排程使用 Windows 登入工作階段（`Interactive`），插電時系統已設為不自動睡眠且啟用 `WakeToRun=true`。
  - **若因 Windows Update 自動重開或異常斷電而停在登入畫面**：排程會在您**登入 Windows 桌面後**由 `StartWhenAvailable` 自動觸發補跑（若已超過 13:33 則僅更新 K 線與訊號、不送逾期委託，待隔日補單）。

**2. 下次重開電腦怎麼開啟系統？**
1. **只要正常登入 Windows 桌面即可**，無需手動啟動任何常駐程式（Task Scheduler 會自動接手）。
2. 若想一鍵檢查排程與最近執行結果（或手動補跑），雙擊專案根目錄的本機工具 **`run_check_system.bat`** 即可查看狀態、logs 與執行演練測試（`--dry-run`）。

```cmd
# 查詢現有任務
schtasks /query /tn "LVIS_TW_DailyStockScan" /fo LIST
schtasks /query /tn "LVIS_US_DailyStockScan" /fo LIST

# 手動測試演練（不送委託、不改 Firestore）
cd server && python run_simulation.py --market ALL --dry-run
```

---

## 換電腦 / 異機遷移部署指南（可以直接 `git pull` 嗎？）

**答案：只做 `git clone` / `git pull` 無法直接運行交易後端！**
為了保護商業機密、個人身分證字號、永豐金憑證與 API 金鑰，`.gitignore` 已將核心後端與機密檔完全排除於 Git 之外，因此 `git pull` 只會同步公開的前端網頁（`frontend/`）與說明文件（`README.md`）。

**移至新電腦的標準步驟：**
1. **拉取公開程式碼與安裝依賴**：
   ```bash
   git clone https://github.com/awesomerex09/leviathan-trading.git
   cd leviathan-trading
   pip install -r server/requirements.txt   # 若 server/ 尚未複製，待步驟 2 完成後執行
   ```
2. **離線安全複製本機私密檔案（建議使用加密隨身碟／本機內網，勿透過公開雲端）**：
   將原電腦下列未追蹤的目錄與檔案原封不動複製到新電腦相同專案結構中：
   - `server/`（含 `run_simulation.py`、`lvis_strategy.py`、`risk_guard.py`、`firebase_client.py`、`.env`、`serviceAccountKey.json`、`Sinopac.pfx`）
   - 根目錄 `v6.txt`、`list.txt`、`run_tw_scan.bat`、`run_us_scan.bat`、`run_check_system.bat`
3. **更新 `.bat` 檔案中的路徑**：
   檢查 `run_tw_scan.bat`、`run_us_scan.bat`、`run_check_system.bat` 內的 Python 執行檔路徑與專案資料夾路徑是否符合新電腦的使用者名稱與磁碟位置。
4. **演練驗證**：
   ```cmd
   cd server
   python test_risk_guard.py
   python run_simulation.py --market ALL --dry-run
   ```
5. **在新電腦重新建立 Windows 工作排程器（Task Scheduler）**：
   - 建立 `LVIS_TW_DailyStockScan`（每日 **13:25** 執行 `run_tw_scan.bat`，勾選 `WakeToRun=true`、`StartWhenAvailable=true`，取消電池限制）
   - 建立 `LVIS_US_DailyStockScan`（每日 **05:15** 執行 `run_us_scan.bat`，同上設定）
6. **停用舊電腦排程（極重要！）**：
   遷移完成並確認新電腦正常運行後，務必將舊電腦上的兩個 `LVIS_*` 排程任務停用或刪除，避免兩台電腦同時重複下單。

---

## 安全機制

### Firestore Security Rules
| 集合 | 讀取權限 | 寫入權限 |
|------|----------|----------|
| `users/{uid}` | 本人 / Admin | 本人（限部分欄位） / Admin |
| `watchlist/` | 所有登入用戶 | Admin 限定 |
| `strategy/` | Admin 限定 | Admin 限定 |
| `signals/` | 所有登入用戶 | 後端 Admin SDK 限定 |
| `sim_orders/` | 所有登入用戶 | 後端 Admin SDK 限定 |
| `price_data/` | 所有登入用戶 | 後端 Admin SDK 限定 |
| `failed_orders/` | ❌ 完全禁止 | 後端 Admin SDK 限定 |

### 用戶資料保護
- 管理後台 `adminDbGetAllUsers()` 已嚴格剝除 `shioaji_api_key`、`shioaji_secret_key`、`person_id`、`ca_password` 等機密與個資欄位，管理端瀏覽器不會載入用戶憑證
- API 金鑰（Shioaji）加密存取支援由 `server/firebase_client.py` 以 AES-256-CBC 處理，`Sinopac.pfx` 憑證僅存放於本機 `server/`
- `isPaid` / `isActive` 只有 Admin 能修改，用戶無法自行升級
- `failed_orders` 前端完全不可讀取（規則層硬性拒絕）

---

## ⚠️ 注意：絕不能推送到 GitHub 的檔案

| 檔案 / 目錄 | 原因 |
|------------|------|
| `server/` | 策略邏輯 + API 金鑰 |
| `.env` | Shioaji API Key / Secret |
| `Sinopac.pfx` | 永豐金 CA 憑證 |
| `serviceAccountKey.json` | Firebase Admin SDK 金鑰 |
| `v6.txt` | Pine Script 策略原始碼 |
| `list.txt` | 自定義標的清單 |
| `*.bat` / `logs/` | 本機路徑腳本與執行日誌 |
| `firebase.json` / `.firebaserc` | Firebase 本地設定 |

已在 `.gitignore` 中排除，請勿手動 `git add` 上述檔案。

---

*Last updated: 2026-12-05*
