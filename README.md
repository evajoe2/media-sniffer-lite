# Media Sniffer Lite

**繁體中文 × English 對照版 / Bilingual (Chinese – English)**

> **中文**：輕量級 Manifest V3 媒體嗅探與下載擴展。在網頁中抓出 HLS / MP4 / MP3 資源，支援分片並發與斷點式續跑、AES-128 解密、同域防盜鏈補頭，並可一鍵投遞給本機 Neat Download Manager。
>
> **English**: A lightweight Manifest V3 extension that sniffs media streams (HLS / MP4 / MP3) in the browser, downloads them with multi-threaded segment fetching and ordered merging, and can hand direct links to a local Neat Download Manager over WebSocket.

![Manifest](https://img.shields.io/badge/Manifest-V3-blue)
![Version](https://img.shields.io/badge/version-1.6.4-informational)
![License](https://img.shields.io/badge/license-MIT-green)
![Platform](https://img.shields.io/badge/platform-Edge%20%7C%20Chrome-lightgrey)

**仅用于下载你有权获取的内容，请遵守目标站点条款与当地法律。**
**For content you are authorized to access only. Respect site terms and local law.**

---

## 目录 / Table of Contents

| 中文 | English |
|---|---|
| [特性](#特性--features) | [Features](#特性--features) |
| [安裝](#安裝--installation) | [Installation](#安裝--installation) |
| [使用](#使用--usage) | [Usage](#使用--usage) |
| [實現要點](#實現要點--implementation-notes) | [Implementation notes](#實現要點--implementation-notes) |
| [設置項](#設置項--settings) | [Settings](#設置項--settings) |
| [與 NDM 的分工](#與-neat-download-manager-的分工--role-split-with-ndm) | [Role split with NDM](#與-neat-download-manager-的分工--role-split-with-ndm) |
| [文件結構](#文件結構--project-layout) | [Project layout](#文件結構--project-layout) |
| [已知限制](#已知限制--known-limitations) | [Known limitations](#已知限制--known-limitations) |
| [版本歷史](#版本歷史--changelog) | [Changelog](#版本歷史--changelog) |
| [許可](#許可--license) | [License](#許可--license) |

---

## 特性 / Features

| 功能 / Feature | 中文 | English |
|---|---|---|
| 資源嗅探 / Sniffing | 只讀監聽 `webRequest.onResponseStarted`，識別 `m3u8` / `mpd` / `mp4` / `m4s` / `webm` / `mp3` / `m4a` / `aac` / `ogg` / `flac`；按標籤頁分組，上限 300 條，主框架跳轉自動清空 | Read-only `webRequest.onResponseStarted` listener; groups findings per tab, caps at 300 entries, clears on top-level navigation |
| 防盜鏈 / Header patching | 用 `declarativeNetRequest` 會話規則動態補 `Referer` / `Origin` / `User-Agent`；規則 5 分鐘 TTL，每 2 分鐘 GC | Session-scoped DNR rules inject `Referer` / `Origin` / `User-Agent`, with a 5-minute TTL and 2-minute GC |
| HLS 下載 / HLS download | master playlist 自動選最高帶寬子流；支援 `#EXT-X-MAP` 初始化分片、`#EXT-X-KEY` AES-128-CBC 解密（含 `#EXT-X-MEDIA-SEQUENCE` 派生 IV）；輸出 TS 或 fMP4 | Picks the highest-bandwidth variant, supports `#EXT-X-MAP` and AES-128-CBC keys (including IVs derived from `#EXT-X-MEDIA-SEQUENCE`), outputs TS or fMP4 |
| 直鏈多線程 / Direct multi-thread | `HEAD` 加 `Range: bytes=0-1` 雙重探測，確認 `206` 才切段並發；分段 2–64、並發 1–32 各自可調 | Double-probes with `HEAD` then `Range: bytes=0-1`; only segments when `206` is returned; 2–64 segments and 1–32 connections, tuned independently |
| 失敗容錯 / Fault tolerance | 每片就地重試 3 次（指數退避）；首輪後對失敗片補跑 2 輪；HLS 壞片跳過並在狀態欄標黃，直鏈缺段改單線程整體重下，絕不用空塊硬湊 | 3 in-place retries per segment with backoff, then 2 extra rounds over failed segments only; HLS skips dead segments and flags them, direct links fall back to a single-stream re-download — never pads with empty blocks |
| 暫停 / 開始 / Pause-resume | HLS 與直鏈下載頁均為同一個按鈕：停止發放新任務，在跑的任務跑完即停，已下數據留在內存，繼續時從剩餘部分接著走，不重下 | One single toggle button on both download pages: stops issuing new tasks, lets in-flight ones finish, keeps downloaded data in memory, resumes from the remainder without re-downloading |
| 實時監控 / Live monitor | 並發上限、實時佔用 / 峰值、實時速度、分片狀態網格（橙=下載中，綠=完成，紅=失敗，灰=待下載） | Concurrency cap, live / peak slot usage, live throughput, and a per-segment grid (amber = in flight, green = done, red = failed, grey = pending) |
| NDM 橋接 / NDM bridge | 直連 NDM 本地 WebSocket（子協議 `neatextension.v1`），投遞偽 HTTP 首部幀，URL / Referer / UA / Cookie 一併轉交 | Talks to the local NDM WebSocket directly (`neatextension.v1`), pushing a pseudo-HTTP-header frame carrying URL, Referer, UA and Cookie |
| 文件名推斷 / Naming | 按字節頭探測真實容器（`ftyp` / `0x47`+188 / `#EXTM3U` / `fLaC` / `ID3` / `RIFF` / `1A45DFA3`），避免 TS 內容被存成 `.mp4`；文件名取「頁面標題 + 時間戳」 | Detects the real container from magic bytes to stop TS payloads being saved as `.mp4`; names files as `page title + timestamp` |
| 版本可見 / Visible version | 面板、HLS 頁、直鏈頁、設置頁四處標題均讀 `chrome.runtime.getManifest().version` | All four surfaces read `chrome.runtime.getManifest().version`, so one bump is enough |

## 安裝 / Installation

1. 下載或克隆本倉庫到固定目錄，例如 `D:\tools\media-sniffer-lite`（Clone the repo to a permanent folder）
2. Edge 打開 `edge://extensions`，Chrome 為 `chrome://extensions`（Open the extensions page）
3. 打開「開發人員模式 / Developer mode」
4. 點「加載解壓縮的擴展 / Load unpacked」，選擇**倉庫根目錄本身**（Pick the repository root itself）
   - 勿進入下一層，否則報 `Manifest file is missing or unreadable`
5. 快捷鍵 `Alt+Shift+S` 打開嗅探面板（Press `Alt+Shift+S` to open the panel）

> 更新代碼後請在擴展頁點一次「重新加載 / Reload」，後台腳本改動尤其需要。
> After pulling new code, click **Reload** on the extensions page — background script changes require it.

## 使用 / Usage

1. 在含視頻 / 音頻的頁面按 `Alt+Shift+S`，面板按標籤頁列出已捕獲資源
   *Open the panel on any media page; resources are listed per tab.*
2. 每項右側三個操作（Three actions per row）：
   - **下載 / Download**：HLS 走分片下載頁，直鏈走 Range 分段頁
   - **NDM**：把直鏈投遞給本機 Neat Download Manager
   - **複製 / Copy**：複製資源鏈接
3. 進入下載頁後先確認參數（並發通道、分段方式、輸出名），再按「開始下載」
   *Review the parameters, then hit Start — nothing downloads automatically.*
4. 運行中可隨時按同一個按鈕暫停 / 開始；HLS 暫停期間還能調整並發通道，按「開始」後按新通道數補位
   *Pause and resume with the same button; on HLS the channel count can be changed while paused and takes effect on resume.*

**並發怎麼調 / Tuning concurrency**

| 場景 / Scenario | 建議 / Recommendation |
|---|---|
| 網速充裕、源站不限流 / Fast link, lenient origin | 16–24 |
| 大量 403 / 超時 / Plenty of 403s or timeouts | 降到 4–6。多數 CDN 對單 IP 並發有閾值，調高反而更慢 |
| 大文件、需要續傳或限速 / Large files, resume or throttling | 交給 NDM / Hand off to NDM |

## 實現要點 / Implementation notes

| 主題 / Topic | 做法 / Approach |
|---|---|
| 嗅探 / Sniffing | `webRequest` 只讀監聽，不阻斷、不改請求（read-only, never blocks or rewrites） |
| 補請求頭 / Header patching | `Referer` / `Origin` / `User-Agent` 屬 forbidden header，`fetch` 設不進去，統一交給 `declarativeNetRequest.updateSessionRules` |
| 合併 / Merging | MV3 Service Worker 無 `URL.createObjectURL`，分片與 Blob 合併全部放在擴展頁面完成 |
| HLS 解析 / Playlist parsing | 遞歸最多向上兩層取 master playlist，按 `BANDWIDTH` 選最高子流；`#EXTINF` 累加時長；支援 `#EXT-X-MAP`、`#EXT-X-KEY`、`#EXT-X-MEDIA-SEQUENCE` |
| 直鏈探測 / Direct probing | `HEAD` 取 `Content-Length` / `Accept-Ranges`；不可靠時用 `Range: bytes=0-1` 復探；伺服器若回 `200`（忽略 Range）立刻退回單線程，避免流量翻倍 |
| 分段策略 / Chunking | 自動模式下段長不低於 512KB，手動模式 128KB；段數可多於並發，多出的排隊 |
| 調度 / Scheduling | 並發通道是活值：上調立即補位，下調跑完手上不再加；暫停時停止發放，恢復後從剩餘任務繼續 |
| 版本管理 / Versioning | 語義化版本只記在 `manifest.json` 一處，四個界面動態讀取 |

## 設置項 / Settings

| 字段 / Key | 默認 / Default | 說明 / Description |
|---|---|---|
| `patchReferer` | `true` | 自動補 Referer / Origin — auto-inject Referer / Origin |
| `hlsConcurrency` | `8` | HLS 分片並發 1–32；設置頁與 HLS 下載頁「並發通道」共用 |
| `directConcurrency` | `8` | 直鏈分段並發 1–32；設置頁與直鏈下載頁共用 |
| `directSegments` | `0` | 直鏈分段總數，`0` = 自動（等於並發數），2–64 手動，僅下載頁可選 |
| `ndmWsUrl` | `ws://127.0.0.1:10007/download` | NDM 接口地址，設置頁可測試連接 |
| `minSizeKB` | `0` | 最小體積過濾，濾掉統計腳本與小圖標 |
| `blockedHosts` | 空 / empty | 屏蔽域名，每行一個，包含匹配 |

## 與 Neat Download Manager 的分工 / Role split with NDM

| 場景 / Scenario | 建議 / Recommendation |
|---|---|
| 小文件（幾十 MB 以內） | 擴展內多線程，一步到位 / In-extension, done in one step |
| HLS，尤其需要 AES-128 解密 | 擴展內下載 / In-extension |
| 大文件，需要斷點續傳 / 限速 / 磁盤緩衝 | 交給 NDM / NDM |
| 站點對單 IP 並發敏感 | 交給 NDM（由其控制連接復用） |

**為什麼 NDM 下不到 m3u8**：NDM 是直鏈下載器，不認識 HLS 協議。給它 `.m3u8` 地址，它只會把播放清單當普通文件 GET——好一點得到一個打不開的幾十 KB 文本，常見情況直接 `Error on Socket`。它不會解析分片列表、不會並發拉 `.ts`、不會按序合併、也不會解密，所以 HLS 只能由本擴展完成。

**Why NDM cannot fetch m3u8**: NDM is a direct-link downloader and knows nothing about HLS. Handed a `.m3u8`, it simply GETs the playlist as a plain file — at best you get a few-KB text file that will not play; more often it fails with `Error on Socket`. It does not parse the segment list, fetch `.ts` chunks in parallel, merge them in order, or decrypt anything, so HLS must be handled in-extension.

**橋接實現 / Bridge implementation**：NDM 官方擴展不提供 `externally_connectable`，第三方擴展無法借用其消息通道，因此本項目直接連 NDM 的本地 WebSocket 服務（子協議 `neatextension.v1`），投遞「偽 HTTP 首部」純文本幀。該格式由逆向官方擴展得到並實測可用，**非官方文檔接口，NDM 升級可能改變行為**。使用前提：NDM 已安裝且正在運行（托盤有圖標），本機端口 `10007` 未被佔用。

*NDM's official extension exposes no `externally_connectable` channel, so this project connects straight to NDM's local WebSocket service (`neatextension.v1`) and writes a pseudo-HTTP-header text frame. The format was reverse-engineered from the official extension and verified in practice: it is undocumented and may change with NDM releases. NDM must be installed and running, with port `10007` free.*

## 文件結構 / Project layout

```
media-sniffer-lite/
├── manifest.json      MV3 清單 / MV3 manifest
├── background.js      嗅探、補頭規則、NDM WebSocket 橋接、消息總線
│                      sniffing, header rules, NDM bridge, message bus
├── nameutil.js        文件名與擴展名推斷（字節頭嗅探）/ naming helpers
├── popup.html/css/js  嗅探面板 / sniffing panel
├── hlsdl.html/js      HLS 分片下載頁 / HLS segment downloader
├── dl.html/js         直鏈 Range 分段下載頁 / direct Range downloader
├── options.html/js    設置頁 / options page
├── README.md          中英對照說明 / bilingual docs
├── LICENSE
└── .gitignore
```

## 已知限制 / Known limitations

- **全內存合併 / In-memory merging**：分片與分段先攢在內存，最後拼 Blob。告警閾值按設備內存自適應（直鏈 `deviceMemory × 0.5`，2–8GB；HLS `deviceMemory × 0.35`，1–6GB），超大文件仍建議走 NDM，或後續接入 File System Access API 流式落盤
- **DASH / MPD**：僅嗅探，不自動合併 / sniffed only, not merged
- **DRM 流 / DRM streams**：SAMPLE-AES、Widevine、FairPlay 均不支援
- **NDM 未運行 / NDM not running**：投遞報「連不上」，擴展內下載不受影響
- **NDM 保存文件名**：`4:` 字段僅為提示，NDM 實際以其解析到的 URL 名 / `Content-Disposition` 為準，可能與列表顯示不同
- **擴展更新後**：改了後台代碼需在擴展頁點一次「重新加載」

## 版本歷史 / Changelog

| 版本 | 中文 | English |
|---|---|---|
| 1.1.0 | 引入兩條提速路徑：擴展內多線程（HLS 分片並發 / 直鏈 Range 分段）與 NDM 投遞 | Two acceleration paths: in-extension multi-threading and NDM handoff |
| 1.2.0 | 實時線程監控：並發上限、實時佔用 / 峰值、實時速度、分片狀態網格 | Live thread monitor with concurrency cap, slot usage, throughput and a segment grid |
| 1.3.0 | 版本號四處統一顯示，全部讀 `manifest.json`，此後只改一處 | Version shown in four places, all reading from `manifest.json` |
| 1.4.0 | 修文件名：改為「頁面標題 + 時間戳」，擴展名按字節探測真實容器，保存改由 `<a download>` 觸發 | Fixed naming: title + timestamp, container sniffed from bytes, saving via `<a download>` |
| 1.5.0 | 下載容錯：單片就地重試 3 次、失敗片補跑 2 輪、HLS 壞片跳過標黃、直鏈缺段轉單線程整體重下 | Fault tolerance: 3 retries per segment, 2 extra rounds, dead HLS segments skipped, direct links re-downloaded single-threaded |
| 1.6.0 | 直鏈分段數與並發數分離，兩者上限均放寬到 32，段數可多於並發排隊下載 | Segment count and concurrency decoupled, both raised to 32, extra segments queued |
| 1.6.1 | 打開下載頁不再自動開始；新增「開始下載」主按鈕與並發數輸入框，改參數不觸發下載 | No more auto-start; explicit Start button and concurrency input,parameter changes never trigger downloads |
| 1.6.2 | 直鏈頁新增「暫停 / 繼續」：只停發放不停在跑，已下分段保留，繼續從剩餘分段接著下 | Pause / resume on the direct page: stop issuing, keep finished segments, resume from the remainder |
| 1.6.3 | 內存告警閾值按設備內存自適應並放寬，提示只打一次，附閾值數值 | Memory warning thresholds scale with device memory, logged once with the actual value |
| 1.6.4 | HLS 頁暫停與開始合為同一按鈕；「並發通道」下拉可選 1–32，暫停中調整也生效，恢復後按新通道數補位 | HLS page merges pause and resume into one button; a 1–32 channel dropdown, adjustable while paused, applied on resume |

## 許可 / License

[MIT](LICENSE)
