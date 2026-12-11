/* Media Sniffer Lite — options */

const $ = (id) => document.getElementById(id);

const NDM_DEFAULT_WS = 'ws://127.0.0.1:10007/download';

const DEFAULTS = {
  patchReferer: true,
  minSizeKB: 0,
  blockedHosts: '',
  hlsConcurrency: 8,
  directConcurrency: 8,
  ndmWsUrl: NDM_DEFAULT_WS,
};

function clampInt(v, lo, hi, fallback) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

async function load() {
  const st = await chrome.storage.sync.get(DEFAULTS);
  $('patchReferer').checked = st.patchReferer !== false;
  $('minSizeKB').value = Number(st.minSizeKB) || 0;
  $('blockedHosts').value = st.blockedHosts || '';
  $('hlsConcurrency').value = clampInt(st.hlsConcurrency, 1, 32, 8);
  $('directConcurrency').value = clampInt(st.directConcurrency, 1, 32, 8);
  $('ndmWsUrl').value = st.ndmWsUrl || NDM_DEFAULT_WS;
}

$('save').addEventListener('click', async () => {
  const ndm = String($('ndmWsUrl').value || '').trim() || NDM_DEFAULT_WS;

  await chrome.storage.sync.set({
    patchReferer: $('patchReferer').checked,
    minSizeKB: Math.max(0, Number($('minSizeKB').value) || 0),
    blockedHosts: $('blockedHosts').value,
    hlsConcurrency: clampInt($('hlsConcurrency').value, 1, 32, 8),
    directConcurrency: clampInt($('directConcurrency').value, 1, 32, 8),
    ndmWsUrl: ndm,
  });

  $('saved').textContent = '已保存';
  setTimeout(() => ($('saved').textContent = ''), 1600);
});

$('testNdm').addEventListener('click', async () => {
  const el = $('ndmTest');
  el.textContent = '正在连接…';
  try {
    const r = await chrome.runtime.sendMessage({ cmd: 'NDM_PING' });
    if (r && r.ok) {
      el.textContent = '连接成功：' + (r.url || '');
      el.style.color = '#16a34a';
    } else {
      el.textContent = '连接失败：' + ((r && r.error) || 'NDM 未运行');
      el.style.color = '#dc2626';
    }
  } catch (e) {
    el.textContent = '连接失败：' + ((e && e.message) || e);
    el.style.color = '#dc2626';
  }
});

load();

/* 版本号：统一从 manifest 读取 */
(function showVersion() {
  const el = document.getElementById('ver');
  if (el) el.textContent = chrome.runtime.getManifest().version;
})();
