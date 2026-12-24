# 草漯國小校內英語檢定練習系統 — 重構部署指南

## 架構說明：為何改為「獨立靜態前端 + GAS JSON API」？

原本將 `Index.html` 直接由 Google Apps Script `HtmlService` 輸出時，Google 會將頁面包在兩層跨網域 `iframe`（`script.google.com` → `*.googleusercontent.com`）內，導致：
1. **麥克風權限被沙盒攔截**：Chrome / Edge / Safari 會因跨網域 `iframe` 未委派 Permissions-Policy 而持續報錯 `not-allowed`，且 `navigator.permissions.query()` 偵測異常。
2. **iPhone Safari 語音辨識完全無法啟用**：iOS WebKit 嚴格禁止跨網域 `iframe` 呼叫 `webkitSpeechRecognition`，且若在辨識前先呼叫 `getUserMedia()` 會破壞同步手勢並造成 iOS `AVAudioSession` 衝突。
3. **跨 Google 帳號登入異常**：學生或家長在同裝置登入多個 Google 帳號時，GAS `HtmlService` 常出現權限錯誤。

改為 **獨立靜態前端（GitHub Pages / Cloudflare Pages）+ GAS `doPost` JSON API** 後：
- 前端位於頂層 HTTPS 網域，徹底擺脫 GAS `iframe`，iPhone Safari 與桌機皆可順暢收音。
- 前端以 `POST` + `Content-Type: text/plain;charset=utf-8` 呼叫 GAS，屬於 CORS simple request，完全避開 GAS 不支援 `OPTIONS` preflight 的限制。
- 學生完全不需要登入 Google 帳號，徹底解決跨帳號問題。
- 後端加上 HMAC Session Token 驗證與 `LockService` 鎖定，保障全班同時作答不掉資料，且防止未授權清除他人紀錄。

---

## 部署步驟（約 5 分鐘完成）

### 步驟一：更新並部署 Google Apps Script 後端 (`Code.gs`)

1. 開啟綁定「校內英檢資料」（Spreadsheet ID：`1f03gQn1CuHA0tREAvhSv3ivNrdUyA9QK9bud5Nt1O3o`）的 Google Apps Script 專案。
2. 將本專案中的 [`Code.gs`](./Code.gs) 完整覆蓋貼入 GAS 編輯器的 `Code.gs` 並存檔。
   - 若之後改採獨立前端，GAS 專案內已不需要維護 `Index.html`（若保留亦可正常向下相容）。
3. 點擊右上角 **「部署」→「新增部署」**（或管理部署建立新版本）：
   - 類型：**網頁應用程式**
   - 執行身分：**我**（具備試算表編輯權限之帳號）
   - 誰可以存取：**所有人**
4. 按下「部署」並完成授權後，複製產生的 **網頁應用程式網址**（格式為 `https://script.google.com/macros/s/AKfycb.../exec`）。
5. 可於瀏覽器開啟 `<您的網址>?action=ping`，若畫面出現 `"success": true` JSON，代表後端 API 已上線。

---

### 步驟二：將 GAS API 網址填入前端 (`index.html`)

1. 開啟 [`index.html`](./index.html)，搜尋 `APP_CONFIG` 區塊（約第 841 行）：
   ```js
   const APP_CONFIG = {
     GAS_API_URL: 'https://script.google.com/macros/s/貼上您的部署ID/exec',
     REQUEST_TIMEOUT_MS: 20000
   };
   ```
2. 存檔即可（免建置、免安裝 Node.js）。
   > 提示：也支援在網址列加上 `?api=https://script.google.com/macros/s/.../exec` 臨時指定測試後端。

---

### 步驟三：部署靜態前端（二選一，皆免費 HTTPS）

#### 選項 A：GitHub Pages（最推薦，與 Git 版本控制整合）
1. 在 GitHub 建立一個 Public Repository（例如 `caota-english-exam`）。
2. 上傳已填入 `GAS_API_URL` 的 `index.html`。
3. 進入 Repo 的 **Settings → Pages**：
   - Source 選擇 **Deploy from a branch**
   - Branch 選擇 `main` / `/ (root)` → 按 **Save**。
4. 約 1 分鐘後即可透過 `https://<您的帳號>.github.io/caota-english-exam/` 讓全校師生使用。

#### 選項 B：Cloudflare Pages（免 Git 也可直接拖曳上傳）
1. 登入 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages → Create → Pages → Upload assets**。
2. 將包含 `index.html` 的資料夾拖曳上傳並命名專案（例如 `caota-english`）。
3. 立即取得 `https://caota-english.pages.dev` 正式 HTTPS 網址。

---

## iPhone Safari 實測檢查清單

1. **避免內建瀏覽器**：請提醒家長與學生，若從 LINE 群組點開連結，務必點右上角選單選擇「以 Safari 開啟」（本系統也會自動偵測並顯示提醒橫幅）。
2. **確認 iOS 聽寫開關**：若 iPhone 出現權限提示，請確認 iPhone「**設定 → 一般 → 鍵盤 → 啟用聽寫**」為開啟狀態。
3. **單一字母發音**：朗讀 A–Z 單一字母時已強制轉小寫送入 TTS，不會唸出 "capital"。
4. **手動結束收音**：在較安靜或吵雜環境下，學生唸完後可再次點擊紅色錄音鈕立即結算分數，系統也有 6.5 秒自動結束保護。
