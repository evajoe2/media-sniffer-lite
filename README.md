# Media Sniffer Lite

> 轻量级 Manifest V3 媒体嗅探与下载扩展。在网页里抓出 HLS / MP4 / MP3 资源，支持**分片并发与断点式续跑**、**AES-128 解密**、**同名防盗链补头**，并可一键投递给本机 **Neat Download Manager**。
>
> A lightweight Manifest V3 extension that sniffs media streams (HLS / MP4 / MP3) in the browser, downloads them with multi-threaded segment fetching and ordered merging, and can hand off direct links to a local Neat Download Manager instance over WebSocket.

![Manifest](https://img.shields.io/badge/Manifest-V3-blue)
![Version](https://img.shields.io/badge/version-1.6.4-informational)
![License](https://img.shields.io/badge/license-MIT-green)
![Platform](https://img.shields.io/badge/platform-Edge%20%7C%20Chrome-lightgrey)

**仅用于下载你有权获取的内容。请遵守目标站点条款与当地法律。**
*For content you are authorized to access only. Respect site terms and local law.*

---

## 目录

- [特性](#特性)
- [安装](#安装)
- [使用](#使用)
- [实现要点](#实现要点)
- [设置项](#设置项)
- [与 Neat Download Manager 的分工](#与-neat-download-manager-的分工)
- [文件结构](#文件结构)
- [已知限制](#已知限制)
- [版本历史](#版本历史)
- [许可](#许可)

---

## 特性

| 能力 | 说明 |
|---|---|
| 资源嗅探 | 只读监听 `webRequest.onResponseStarted`，识别 `m3u8` / `mpd` / `mp4` / `m4s` / `webm` / `mp3` / `m4a` / `aac` / `ogg` / `flac`；按标签页分组，最多 300 条，主框架跳转自动清空 |
| 防盗链绕过 | 用 `declarativeNetRequest` 会话规则动态补 `Referer` / `Origin` / `User-Agent`，规则 5 分钟 TTL、每 2 分钟 GC |
| HLS 下载 | master playlist 自动选最高带宽子流；`#EXT-X-MAP` 初始化分片；`#EXT-X-KEY` AES-128-CBC 解密（含 `#EXT-X-MEDIA-SEQUENCE` 派生 IV）；输出 TS 或 fMP4 |
| 直链多线程 | `HEAD` + `Range: bytes=0-1` 双探测，确认 `206` 才切段并发；分段 2–64、并发 1–32，各自可调 |
| 失败容错 | 每片就地重试 3 次（指数退避）；首轮后对失败片补跑 2 轮；HLS 坏片跳过并在状态栏标黄，直链缺段改单线程整体重下，绝不用空块硬凑 |
| 暂停 / 开始 | HLS 与直链下载页均为同一个按钮：停止发放新任务，在跑的任务跑完即停，已下数据留在内存，继续时从剩余部分接着走，不重下 |
| 实时监控 | 并发上限、实时占用 / 峰值、实时速度、分片状态网格（橙=下载中，绿=完成，红=失败，灰=待下载） |
| NDM 桥接 | 直连 NDM 本地 WebSocket（子协议 `neatextension.v1`），投递伪 HTTP 首部帧，URL / Referer / UA / Cookie 一并转交 |
| 文件名推断 | 按字节头探测真实容器（`ftyp` / `0x47`+188 / `#EXTM3U` / `fLaC` / `ID3` / `RIFF` / `1A45DFA3`），避免 TS 内容被存成 `.mp4`；文件名取「页面标题 + 时间戳」 |
| 版本可见 | 面板、HLS 页、直链页、设置页四处标题均读 `chrome.runtime.getManifest().version`，无需改代码 |

## 安装

1. 下载或克隆本仓库到固定目录，例如 `D:\tools\media-sniffer-lite`
2. Edge 打开 `edge://extensions`（Chrome 为 `chrome://extensions`）
3. 打开「开发人员模式 / Developer mode」
4. 点「加载解压缩的扩展 / Load unpacked」，选择**仓库根目录本身**（勿进入下一层，否则报 `Manifest file is missing or unreadable`）
5. 快捷键 `Alt+Shift+S` 打开嗅探面板

> 更新代码后请在扩展页点一次「重新加载 / Reload」，后台脚本改动尤其需要。

## 使用

1. 在含视频 / 音频的页面按 `Alt+Shift+S`，面板会按标签页列出已捕获资源
2. 每项右侧三个操作：
   - **下载**：HLS 走分片下载页，直链走 Range 分段页
   - **NDM**：把直链投递给本机 Neat Download Manager
   - **复制**：复制资源链接
3. 进入下载页后先确认参数（并发通道、分段方式、输出文件名），再按「开始下载」
4. 运行中可随时按同一个按钮暂停 / 开始；HLS 暂停期间还能调整并发通道，按「开始」后按新通道数补位

**并发怎么调**

| 场景 | 建议 |
|---|---|
| 网速充裕、源站不限流 | 16–24 |
| 大量 403 / 超时 | 降到 4–6（多数 CDN 对单 IP 并发有阈值，调高反而更慢） |
| 大文件、需要续传或限速 | 交给 NDM |

## 实现要点

| 主题 | 做法 |
|---|---|
| 嗅探 | `webRequest` 只读监听，不阻断、不改请求 |
| 补请求头 | `Referer` / `Origin` / `User-Agent` 属 forbidden header，`fetch` 设不进去，统一交给 `declarativeNetRequest.updateSessionRules` |
| 合并 | MV3 Service Worker 无 `URL.createObjectURL`，分片与 Blob 合并全部放在扩展页面完成 |
| HLS 解析 | 递归最多向上两层取 master playlist，按 `BANDWIDTH` 选最高子流；`#EXTINF` 累加时长；支持 `#EXT-X-MAP`、`#EXT-X-KEY`、`#EXT-X-MEDIA-SEQUENCE` |
| 直链探测 | `HEAD` 取 `Content-Length` / `Accept-Ranges`；不可靠时用 `Range: bytes=0-1` 复探，返回 `206` 才算支持分段；服务器若回 `200`（忽略 Range）立刻退回单线程，避免流量翻倍 |
| 分段策略 | 自动模式下段长不低于 512KB，手动模式 128KB；段数可多于并发，多出的排队 |
| 调度 | 并发通道是活值：上调立即补位，下调跑完手上不再加；暂停时停止发放，恢复后从剩余任务继续 |
| 版本管理 | 语义化版本记在 `manifest.json` 一处，四个界面动态读取 |

## 设置项

| 字段 | 默认 | 说明 |
|---|---|---|
| `patchReferer` | `true` | 自动补 Referer / Origin |
| `hlsConcurrency` | `8` | HLS 分片并发（1–32），设置页与 HLS 下载页「并发通道」共用 |
| `directConcurrency` | `8` | 直链分段并发（1–32），设置页与直链下载页共用 |
| `directSegments` | `0` | 直链分段总数（`0` = 自动 = 等于并发数；2–64 手动），仅下载页「分段方式」可选 |
| `ndmWsUrl` | `ws://127.0.0.1:10007/download` | NDM 接口地址，设置页可测试连接 |
| `minSizeKB` | `0` | 最小体积过滤，过滤掉统计脚本与小图标 |
| `blockedHosts` | 空 | 屏蔽域名，每行一个，包含匹配 |

## 与 Neat Download Manager 的分工

| 场景 | 建议 |
|---|---|
| 小文件（几十 MB 以内） | 扩展内多线程，一步到位 |
| HLS，尤其需要 AES-128 解密 | 扩展内下载 |
| 大文件，需要断点续传 / 限速 / 磁盘缓冲 | 交给 NDM |
| 站点对单 IP 并发敏感 | 交给 NDM（由其控制连接复用） |

**为什么 NDM 下不到 m3u8**：NDM 是直链下载器，不认识 HLS 协议。给它 `.m3u8` 地址，它只会把播放清单当普通文件 GET——好一点得到一个打不开的几十 KB 文本，常见情况直接 `Error on Socket`。它不会解析分片列表、不会并发拉 `.ts`、不会按序合并、也不会解密，所以 HLS 只能由本扩展完成。

NDM 桥接实现说明：NDM 官方扩展不提供 `externally_connectable`，第三方扩展无法借用其消息通道，因此本项目直接连 NDM 的本地 WebSocket 服务（子协议 `neatextension.v1`），投递「伪 HTTP 首部」纯文本帧。该格式由逆向官方扩展得到并实测可用，**非官方文档接口，NDM 升级可能改变行为**。

使用前提：NDM 已安装且正在运行（托盘有图标），本机端口 `10007` 未被占用。

## 文件结构

```
media-sniffer-lite/
├── manifest.json      MV3 清单
├── background.js      嗅探、补头规则、NDM WebSocket 桥接、消息总线
├── nameutil.js        文件名与扩展名推断（字节头嗅探）
├── popup.html/css/js  嗅探面板
├── hlsdl.html/js      HLS 分片下载页
├── dl.html/js         直链 Range 分段下载页
├── options.html/js    设置页
├── LICENSE
└── README.md
```

## 已知限制

- **全内存合并**：分片与分段先攒在内存，最后拼 Blob。告警阈值按设备内存自适应（直链 `deviceMemory × 0.5`，2–8GB；HLS `deviceMemory × 0.35`，1–6GB），超大文件仍建议走 NDM 或后续接入 File System Access API 流式落盘
- **DASH / MPD**：仅嗅探，不自动合并
- **DRM 流**：SAMPLE-AES、Widevine、FairPlay 均不支持
- **NDM 未运行**：投递报「连不上」，扩展内下载不受影响
- **NDM 保存文件名**：`4:` 字段仅为提示，NDM 实际以其解析到的 URL 名 / `Content-Disposition` 为准，可能与列表显示不同
- **扩展更新后**：改了后台代码需在扩展页点一次「重新加载」

## 版本历史

| 版本 | 主要内容 |
|---|---|
| 1.1.0 | 引入两条提速路径：扩展内多线程（HLS 分片并发 / 直链 Range 分段）与 NDM 投递 |
| 1.2.0 | 实时线程监控：并发上限、实时占用 / 峰值、实时速度、分片状态网格 |
| 1.3.0 | 版本号四处统一显示，全部读 `manifest.json`，此后只改一处 |
| 1.4.0 | 修文件名：改为「页面标题 + 时间戳」，扩展名按字节探测真实容器，保存改由 `<a download>` 触发 |
| 1.5.0 | 下载容错：单片就地重试 3 次、失败片补跑 2 轮、HLS 坏片跳过标黄、直链缺段转单线程整体重下 |
| 1.6.0 | 直链分段数与并发数分离，两者上限均放宽到 32，段数可多于并发排队下载 |
| 1.6.1 | 打开下载页不再自动开始；新增「开始下载」主按钮与并发数输入框，改参数不触发下载 |
| 1.6.2 | 直链页新增「暂停 / 继续」：只停发放不停在跑，已下分段保留，继续从剩余分段接着下 |
| 1.6.3 | 内存告警阈值按设备内存自适应并放宽，提示只打一次，附阈值数值 |
| 1.6.4 | HLS 页暂停与开始合为同一按钮；「并发通道」下拉可选 1–32，暂停中调整也生效，恢复后按新通道数补位 |

## 许可

[MIT](LICENSE)
