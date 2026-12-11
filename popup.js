/* ============================================================================
 * Media Sniffer Lite — popup
 * ==========================================================================*/

const $ = (id) => document.getElementById(id);

let tabId = null;
let pageUrl = '';
let pageTitle = '';   // 原页面标题，用于生成可读文件名
let items = [];
let settings = { patchReferer: true, minSizeKB: 0, blockedHosts: [] };

/* ------------------------------------------------------------ 初始化 --- */

async function init() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab ? tab.id : null;
    pageUrl = (tab && tab.url) || '';
  } catch (e) {
    tabId = null;
  }

  const st = await chrome.storage.sync.get({
    patchReferer: true,
    minSizeKB: 0,
    blockedHosts: '',
  });
  settings = {
    patchReferer: st.patchReferer !== false,
    minSizeKB: Number(st.minSizeKB) || 0,
    blockedHosts: String(st.blockedHosts || '')
      .split('\n')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  };
  $('patchReferer').checked = settings.patchReferer;

  await refresh();
}

async function refresh() {
  if (tabId == null) return;
  const res = await chrome.runtime.sendMessage({ cmd: 'GET_MEDIA', tabId });
  items = (res && res.items) || [];
  render();
}

/* ------------------------------------------------------------ 渲染 --- */

function fmtSize(n) {
  if (!n || n <= 0) return '体积未知';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return v.toFixed(v < 10 && i > 0 ? 1 : 0) + ' ' + u[i];
}

function hostOf(u) {
  try {
    return new URL(u).host;
  } catch (e) {
    return '';
  }
}

function fileNameOf(u) {
  try {
    const p = new URL(u).pathname.split('/').filter(Boolean).pop() || '';
    return decodeURIComponent(p) || hostOf(u);
  } catch (e) {
    return u.slice(-40);
  }
}

function visibleItems() {
  return items.filter((it) => {
    const h = hostOf(it.url).toLowerCase();
    if (settings.blockedHosts.some((b) => h.includes(b))) return false;
    // m3u8/mpd 清单本身很小，不受最小体积限制
    if (it.kind === 'HLS' || it.kind === 'DASH') return true;
    if (settings.minSizeKB > 0 && it.size > 0 && it.size < settings.minSizeKB * 1024) return false;
    return true;
  });
}

function render() {
  const list = $('list');
  const rows = visibleItems();

  $('count').textContent = String(rows.length);

  if (!rows.length) {
    list.innerHTML = '';
    list.classList.add('hidden');
    $('empty').classList.remove('hidden');
    return;
  }

  list.classList.remove('hidden');
  $('empty').classList.add('hidden');

  list.innerHTML = rows
    .map((it, i) => {
      const dim = it.kind === 'DASH' ? ' disabled' : '';
      const label = it.kind === 'DASH' ? '暂不支持' : '下载';
      return `
      <div class="item" data-i="${i}">
        <div class="row1">
          <span class="kind kind-${it.kind}">${it.kind}</span>
          <span class="name" title="${escapeAttr(it.url)}">${escapeHtml(fileNameOf(it.url))}</span>
        </div>
        <div class="row2">
          <span>${fmtSize(it.size)}</span>
          <span>${escapeHtml(hostOf(it.url))}</span>
        </div>
        <div class="btns">
          <button class="primary" data-act="dl" data-i="${i}"${dim}>${label}</button>
          <button data-act="ndm" data-i="${i}">NDM</button>
          <button data-act="copy" data-i="${i}">复制</button>
        </div>
      </div>`;
    })
    .join('');

  list._rows = rows;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) {
  return escapeHtml(s);
}

/* ------------------------------------------------------- 文件名 / 下载 --- */

function guessExt(kind) {
  if (kind === 'AUDIO') return '.mp3';
  if (kind === 'HLS') return '.ts';
  return '.mp4';
}

/* 文件名：页面标题 → URL 路径段 → host，附时间戳防重名；扩展名按类型推定 */
function safeName(url, kind) {
  return MSN.buildName({ title: pageTitle, url: url, ext: guessExt(kind) });
}

async function patchHeaders(targetUrl) {
  if (!$('patchReferer').checked || !pageUrl) return null;
  try {
    const r = await chrome.runtime.sendMessage({
      cmd: 'ADD_HEADER_RULE',
      urlFilter: '||' + new URL(targetUrl).host + '^',
      referer: pageUrl,
      origin: new URL(pageUrl).origin,
      userAgent: navigator.userAgent,
    });
    return r && r.ruleId ? r.ruleId : null;
  } catch (e) {
    return null;
  }
}

/* 浏览器原生下载（单线程，但最稳，支持断点） */
async function browserDownload(it) {
  await patchHeaders(it.url);
  try {
    await chrome.downloads.download({
      url: it.url,
      filename: 'MediaSniffer/' + safeName(it.url, it.kind),
      saveAs: false,
    });
    $('status').textContent = '已开始下载';
  } catch (e) {
    $('status').textContent = '下载失败：' + ((e && e.message) || e);
  }
}

/* 交给扩展内多线程下载页（Range 分段并发） */
async function downloadItem(it) {
  if (it.kind === 'HLS') {
    await chrome.runtime.sendMessage({
      cmd: 'OPEN_HLS',
      url: it.url,
      referer: pageUrl,
      name: safeName(it.url, 'HLS'),
      title: pageTitle,
    });
    $('status').textContent = '已打开下载页';
    return;
  }

  if (it.kind === 'DASH') {
    $('status').textContent = 'MPD 暂未支持自动合并';
    return;
  }

  await chrome.runtime.sendMessage({
    cmd: 'OPEN_DL',
    url: it.url,
    referer: pageUrl,
    name: safeName(it.url, it.kind),
    title: pageTitle,
    mime: it.mime || '',
    size: it.size || 0,
  });
  $('status').textContent = '已打开多线程下载页';
}

/* 投递给本机 Neat Download Manager */
async function ndmItem(it) {
  const r = await chrome.runtime.sendMessage({
    cmd: 'NDM_DOWNLOAD',
    url: it.url,
    referer: pageUrl,
    pageUrl,
    userAgent: navigator.userAgent,
    filename: safeName(it.url, it.kind === 'AUDIO' ? 'AUDIO' : 'VIDEO'),
    mime: it.mime || '',
    size: it.size || 0,
  });
  if (!r || !r.ok) throw new Error((r && r.error) || 'NDM 未响应');
}

/* ------------------------------------------------------------ 事件 --- */

$('refresh').addEventListener('click', refresh);

$('clear').addEventListener('click', async () => {
  if (tabId == null) return;
  await chrome.runtime.sendMessage({ cmd: 'CLEAR', tabId });
  items = [];
  render();
  $('status').textContent = '已清空';
});

$('opts').addEventListener('click', () => chrome.runtime.openOptionsPage());

$('patchReferer').addEventListener('change', async (e) => {
  await chrome.storage.sync.set({ patchReferer: e.target.checked });
  $('status').textContent = e.target.checked ? '已开启补头' : '已关闭补头';
});

$('list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const i = Number(btn.dataset.i);
  const it = $('list')._rows && $('list')._rows[i];
  if (!it) return;

  if (btn.dataset.act === 'dl') {
    btn.disabled = true;
    try {
      await downloadItem(it);
    } finally {
      btn.disabled = false;
    }
  } else if (btn.dataset.act === 'ndm') {
    btn.disabled = true;
    $('status').textContent = '正在投递给 Neat Download Manager…';
    try {
      await ndmItem(it);
      $('status').textContent = '已交给 Neat Download Manager';
    } catch (err) {
      $('status').textContent = '投递失败：' + ((err && err.message) || err);
    } finally {
      btn.disabled = false;
    }
  } else if (btn.dataset.act === 'copy') {
    try {
      await navigator.clipboard.writeText(it.url);
      $('status').textContent = '链接已复制';
    } catch (err) {
      $('status').textContent = '复制失败';
    }
  }
});

$('dlAll').addEventListener('click', async () => {
  const rows = (visibleItems() || []).filter((it) => it.kind === 'VIDEO' || it.kind === 'AUDIO');
  if (!rows.length) {
    $('status').textContent = '没有可直链下载的资源';
    return;
  }
  $('status').textContent = '批量下载 ' + rows.length + ' 项…';
  for (const it of rows) {
    await browserDownload(it);
    await new Promise((r) => setTimeout(r, 400));
  }
  $('status').textContent = '批量下载已提交';
});

const ndmAllBtn = $('ndmAll');
if (ndmAllBtn) {
  ndmAllBtn.addEventListener('click', async () => {
    const rows = (visibleItems() || []).filter((it) => it.kind !== 'DASH');
    if (!rows.length) {
      $('status').textContent = '没有可投递的资源';
      return;
    }
    let ok = 0;
    let fail = 0;
    let lastErr = '';
    ndmAllBtn.disabled = true;
    for (const it of rows) {
      try {
        await ndmItem(it);
        ok++;
      } catch (e) {
        fail++;
        lastErr = (e && e.message) || String(e);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    ndmAllBtn.disabled = false;
    $('status').textContent = 'NDM：成功 ' + ok + ' 项' + (fail ? '，失败 ' + fail + ' 项（' + lastErr + '）' : '');
  });
}

init();

/* 版本号：统一从 manifest 读取，避免多处写死不一致 */
(function showVersion() {
  const el = document.getElementById('ver');
  if (el) el.textContent = chrome.runtime.getManifest().version;
})();
