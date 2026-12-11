/* ============================================================================
 * Media Sniffer Lite — background service worker (MV3)
 *
 * 职责：
 *   1. 用 webRequest 的只读观测（onResponseStarted + responseHeaders）嗅探媒体请求
 *   2. 按 tab 维护资源列表（内存 Map 为主，storage.session 兜底，扛 SW 回收）
 *   3. 用 declarativeNetRequest 会话规则动态补 Referer / Origin / User-Agent
 *      —— MV3 已无 blocking webRequest，这是唯一正路
 * ==========================================================================*/

const MAX_ITEMS_PER_TAB = 300;
const RULE_TTL_MS = 5 * 60 * 1000;   // 动态规则最长存活时间，防止残留

const MEDIA_EXT_RE = /\.(mp4|m4v|webm|mkv|mov|flv|ts|m4s|mp3|m4a|aac|ogg|oga|opus|wav|flac|m3u8|mpd|f4m)$/i;
const MEDIA_MIME_RE = /^(video\/|audio\/|application\/(?:vnd\.apple\.)?(?:mpegurl|x-mpegurl)|application\/dash\+xml)/i;

/* ---------------------------------------------------------------- 状态 --- */

const tabMaps = new Map();        // tabId -> Map<url, item>
const persistTimers = new Map();  // tabId -> timeout id
const activeRules = new Map();    // ruleId -> createdAt(ms)

let ruleSeq = 900000;

/* ------------------------------------------------------------ 工具函数 --- */

function getMap(tabId) {
  let m = tabMaps.get(tabId);
  if (!m) {
    m = new Map();
    tabMaps.set(tabId, m);
  }
  return m;
}

function detectKind(url, mime) {
  const u = url.toLowerCase();
  const m = (mime || '').toLowerCase();
  if (u.includes('.m3u8') || m.includes('mpegurl')) return 'HLS';
  if (u.includes('.mpd') || m.includes('dash+xml')) return 'DASH';
  if (m.startsWith('audio/') || /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)$/.test(u.split('?')[0])) return 'AUDIO';
  return 'VIDEO';
}

function isCandidate(url, mime) {
  if (!/^https?:/i.test(url)) return false;
  const path = url.split('#')[0].split('?')[0];
  if (MEDIA_EXT_RE.test(path)) return true;
  if (MEDIA_MIME_RE.test(mime || '')) return true;
  return false;
}

function schedulePersist(tabId) {
  if (persistTimers.has(tabId)) return;
  const t = setTimeout(async () => {
    persistTimers.delete(tabId);
    const arr = [...(tabMaps.get(tabId) || new Map()).values()];
    try {
      await chrome.storage.session.set({ ['tab_' + tabId]: arr });
    } catch (e) {
      /* session 写失败不影响主流程 */
    }
  }, 700);
  persistTimers.set(tabId, t);
}

/* -------------------------------------------------------------- 嗅探层 --- */

chrome.webRequest.onResponseStarted.addListener(
  (d) => {
    try {
      if (d.tabId < 0) return;

      const hdrs = d.responseHeaders || [];
      const pick = (n) => {
        const h = hdrs.find((x) => x.name.toLowerCase() === n);
        return h ? h.value || '' : '';
      };

      const mime = pick('content-type');
      if (!isCandidate(d.url, mime)) return;

      const size = parseInt(pick('content-length') || '0', 10) || 0;
      const map = getMap(d.tabId);
      const prev = map.get(d.url);

      map.set(d.url, {
        url: d.url,
        kind: detectKind(d.url, mime),
        mime: (mime || '').split(';')[0].trim(),
        size: Math.max(size, prev ? prev.size : 0),
        ts: prev ? prev.ts : Date.now(),
      });

      // 上限保护，FIFO 淘汰
      while (map.size > MAX_ITEMS_PER_TAB) {
        map.delete(map.keys().next().value);
      }

      schedulePersist(d.tabId);
    } catch (e) {
      console.warn('[sniffer] onResponseStarted', e);
    }
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

/* -------------------------------------------------------- 列表读取/清理 --- */

async function getTabItems(tabId) {
  let map = tabMaps.get(tabId);
  if (!map || map.size === 0) {
    const key = 'tab_' + tabId;
    let arr = [];
    try {
      const got = await chrome.storage.session.get(key);
      arr = got[key] || [];
    } catch (e) {
      arr = [];
    }
    map = new Map(arr.map((x) => [x.url, x]));
    tabMaps.set(tabId, map);
  }
  return [...map.values()].sort((a, b) => b.size - a.size || b.ts - a.ts);
}

async function clearTab(tabId) {
  tabMaps.delete(tabId);
  if (persistTimers.has(tabId)) {
    clearTimeout(persistTimers.get(tabId));
    persistTimers.delete(tabId);
  }
  try {
    await chrome.storage.session.remove('tab_' + tabId);
  } catch (e) {
    /* ignore */
  }
}

// 主框架导航时清空旧列表（SPA 内切视频不会触发，属于已知取舍）
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0) return;
  if (!/^https?:/i.test(d.url || '')) return;
  clearTab(d.tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTab(tabId);
});

/* ------------------------------------------------------ 请求头动态修补 --- */

async function addHeaderRule({ urlFilter, referer, origin, userAgent }) {
  const requestHeaders = [];
  if (referer) requestHeaders.push({ header: 'referer', operation: 'set', value: referer });
  if (origin) requestHeaders.push({ header: 'origin', operation: 'set', value: origin });
  if (userAgent) requestHeaders.push({ header: 'user-agent', operation: 'set', value: userAgent });
  if (!requestHeaders.length || !urlFilter) return null;

  const id = ruleSeq++;
  if (ruleSeq > 2000000) ruleSeq = 900000;

  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: [
      {
        id,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders },
        condition: {
          urlFilter,
          resourceTypes: ['xmlhttprequest', 'media', 'object', 'other', 'sub_frame', 'main_frame', 'ping'],
        },
      },
    ],
  });

  activeRules.set(id, Date.now());
  return id;
}

async function removeRules(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).filter((x) => Number.isInteger(x));
  if (!list.length) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: list });
  } catch (e) {
    console.warn('[sniffer] removeRules', e);
  }
  list.forEach((id) => activeRules.delete(id));
}

// 兜底回收：SW 被杀重启后 activeRules 会丢，这里的定时器只清本生命周期内加的规则
chrome.alarms.create('gc-rules', { periodInMinutes: 2 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'gc-rules') return;
  const now = Date.now();
  const stale = [...activeRules.entries()]
    .filter(([, t]) => now - t > RULE_TTL_MS)
    .map(([id]) => id);
  if (stale.length) removeRules(stale);
});

/* -------------------------------------------- Neat Download Manager 桥接 ---
 *
 * NDM 1.4 在本机开一个 WebSocket 服务：ws://127.0.0.1:10007/download
 * 子协议 neatextension.v1，投递体是「伪 HTTP 首部」纯文本帧，每行 key:value\r\n，
 * 以空行收尾。字段含义（对照官方扩展 pbghcbaeehloijjcebiflemhcebmlnke 的 bg.js）：
 *   1:  请求方法        2:  下载 URL        4:  保存名
 *   5:  来源页面 URL    6:  类别           7:  文件体积
 *   8:  MIME            Referer:/Origin:/Cookie:/User-Agent:/x-* 原样作为请求头
 * 单帧上限 118,784 字符。连上后 NDM 会先回 WinVersion / ShowPanelEdge 等控制帧。
 * -------------------------------------------------------------------------*/

const NDM_DEFAULT_WS = 'ws://127.0.0.1:10007/download';
const NDM_PROTO = 'neatextension.v1';
const NDM_MAX_FRAME = 118000;

function buildNdmPayload({ url, referer, userAgent, filename, pageUrl, mime, size, method, extraHeaders }) {
  const lines = [];
  lines.push('1:' + (method || 'GET'));
  lines.push('2:' + url);
  if (filename) lines.push('4:' + filename);
  if (pageUrl || referer) lines.push('5:' + (pageUrl || referer));
  lines.push('6:normal');
  if (size > 0) lines.push('7:' + size);
  if (mime) lines.push('8:' + mime);
  if (referer) lines.push('Referer:' + referer);
  if (userAgent) lines.push('User-Agent:' + userAgent);

  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (!k || v == null) continue;
      if (/^\d+$/.test(k)) continue; // 数字键是保留字段，别被覆盖
      lines.push(k + ':' + String(v).replace(/[\r\n]+/g, ' '));
    }
  }

  return lines.join('\r\n') + '\r\n\r\n';
}

async function ndmTarget() {
  try {
    const st = await chrome.storage.sync.get({ ndmWsUrl: NDM_DEFAULT_WS });
    return String(st.ndmWsUrl || '').trim() || NDM_DEFAULT_WS;
  } catch (e) {
    return NDM_DEFAULT_WS;
  }
}

async function postToNdm(payload) {
  const target = await ndmTarget();

  if (payload.length > NDM_MAX_FRAME) {
    return { ok: false, error: '投递内容过长（' + payload.length + ' 字符），NDM 单帧上限约 118K' };
  }

  return await new Promise((resolve) => {
    let settled = false;
    let ws = null;
    let timer = null;

    const done = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        if (ws) ws.close();
      } catch (e) {
        /* ignore */
      }
      resolve(r);
    };

    timer = setTimeout(() => done({ ok: true, note: '已投递（NDM 不保证回执）' }), 3500);

    try {
      ws = new WebSocket(target, NDM_PROTO);
    } catch (e) {
      return done({ ok: false, error: '无法建立连接：' + String((e && e.message) || e) });
    }

    ws.onopen = () => {
      try {
        ws.send(payload);
      } catch (e) {
        done({ ok: false, error: '发送失败：' + String((e && e.message) || e) });
      }
    };
    ws.onmessage = () => {
      /* WinVersion / ShowPanelEdge 之类，忽略 */
    };
    ws.onerror = () =>
      done({ ok: false, error: '连不上 Neat Download Manager：请确认它已启动，且端口没改过（当前 ' + target + '）' });
    ws.onclose = () => done({ ok: true });
  });
}

async function pingNdm() {
  const target = await ndmTarget();

  return await new Promise((resolve) => {
    let settled = false;
    let ws = null;
    let timer = null;

    const done = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        if (ws) ws.close();
      } catch (e) {
        /* ignore */
      }
      resolve(r);
    };

    timer = setTimeout(() => done({ ok: false, error: '连接超时（3 秒）' }), 3000);

    try {
      ws = new WebSocket(target, NDM_PROTO);
    } catch (e) {
      return done({ ok: false, error: String((e && e.message) || e) });
    }

    ws.onopen = () => done({ ok: true, url: target });
    ws.onerror = () => done({ ok: false, error: '连不上，NDM 可能未运行或地址不对：' + target });
  });
}

/* ------------------------------------------------------------ 消息总线 --- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.cmd) {
        case 'GET_MEDIA':
          sendResponse({ ok: true, items: await getTabItems(msg.tabId) });
          break;

        case 'CLEAR':
          await clearTab(msg.tabId);
          sendResponse({ ok: true });
          break;

        case 'ADD_HEADER_RULE': {
          const ruleId = await addHeaderRule(msg);
          sendResponse({ ok: true, ruleId });
          break;
        }

        case 'REMOVE_HEADER_RULE':
          await removeRules(msg.ruleIds);
          sendResponse({ ok: true });
          break;

        case 'OPEN_HLS': {
          const q = new URLSearchParams({
            url: msg.url,
            ref: msg.referer || '',
            name: msg.name || 'video',
            t: msg.title || '',
          });
          await chrome.tabs.create({
            url: chrome.runtime.getURL('hlsdl.html?' + q.toString()),
            active: true,
          });
          sendResponse({ ok: true });
          break;
        }

        case 'OPEN_DL': {
          const q = new URLSearchParams({
            url: msg.url,
            ref: msg.referer || '',
            name: msg.name || 'video',
            t: msg.title || '',
            mime: msg.mime || '',
            size: String(msg.size || 0),
          });
          await chrome.tabs.create({
            url: chrome.runtime.getURL('dl.html?' + q.toString()),
            active: true,
          });
          sendResponse({ ok: true });
          break;
        }

        case 'NDM_DOWNLOAD': {
          const payload = buildNdmPayload({
            url: msg.url,
            referer: msg.referer,
            pageUrl: msg.pageUrl,
            userAgent: msg.userAgent || '',
            filename: msg.filename,
            mime: msg.mime,
            size: msg.size,
            method: msg.method,
            extraHeaders: msg.headers,
          });
          sendResponse(await postToNdm(payload));
          break;
        }

        case 'NDM_PING':
          sendResponse(await pingNdm());
          break;

        case 'OPEN_OPTIONS':
          await chrome.runtime.openOptionsPage();
          sendResponse({ ok: true });
          break;

        default:
          sendResponse({ ok: false, error: 'unknown cmd: ' + msg.cmd });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();
  return true; // 保持消息通道，异步 sendResponse
});
