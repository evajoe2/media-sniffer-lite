/* ============================================================================
 * Media Sniffer Lite — HLS 下载页 v1.6.4
 *
 * 跑在扩展页面（chrome-extension://），有 host_permissions，可跨域 fetch。
 * Referer / Origin 会被浏览器判定为 forbidden header，fetch 设不进去，
 * 所以统一交给 background 的 declarativeNetRequest 会话规则来补。
 * ==========================================================================*/

const Q = new URLSearchParams(location.search);
const SRC = Q.get('url') || '';
const REFERER = Q.get('ref') || '';
const BASE_NAME = Q.get('name') || 'video';
const TITLE = Q.get('t') || '';   // 原页面标题，用于生成可读文件名

let OUT_EXT = '';                 // 实际输出扩展名（合并后按字节探测修正）

let CONCURRENCY = 8;   // 运行时会从设置里覆盖（1–32）
const MAX_CONCURRENCY = 32;
/* 内存告警阈值：按设备内存自动放宽（deviceMemory 最高报 8GB），×0.35，下限 1GB、上限 6GB */
const DEV_MEM_GB = (typeof navigator !== 'undefined' && navigator.deviceMemory) ? navigator.deviceMemory : 8;
const MEM_WARN_BYTES = Math.min(Math.max(Math.round(DEV_MEM_GB * 0.35), 1), 6) * 1024 * 1024 * 1024;

/* 容错参数：单个分片先就地重试，失败不中断其它分片，首轮结束后再对失败分片整体补跑 */
const SEG_ATTEMPTS = 3;      // 单个分片最多尝试次数（含首次）
const RETRY_ROUNDS = 2;      // 首轮结束后对失败分片补跑的轮数
const RETRY_BASE_MS = 400;   // 重试退避基数（线性增长）

const ruleIds = [];
const keyCache = new Map();

/* --------------------------------------------------- 暂停 / 开始状态 --- */
/* 同一个按钮切换：暂停后不再发放新分片，正在跑的分片跑完即停；再按一次继续。
   暂停期间可改并发通道数（1–32），点「开始」后按新通道数补位。 */
let PAUSED = false;
let PAUSE_WAITERS = [];
let PUMP = null;          // 当前批次的补位钩子，并发上调时用它立即加通道

function waitIfPaused() {
  if (!PAUSED) return Promise.resolve();
  return new Promise((res) => PAUSE_WAITERS.push(res));
}

function wakePaused() {
  const ws = PAUSE_WAITERS;
  PAUSE_WAITERS = [];
  for (const w of ws) w();
}

function setPauseUi(paused) {
  const btn = $('pause');
  if (!btn) return;
  btn.dataset.phase = paused ? 'on' : 'off';
  btn.textContent = paused ? '开始' : '暂停';
}

function setPaused(p) {
  PAUSED = !!p;
  setPauseUi(PAUSED);
  if (PAUSED) {
    setStatus('已暂停：不再发放新分片，正在跑的分片跑完就停；点「开始」继续', 'warn');
  } else {
    wakePaused();
    if (typeof PUMP === 'function') PUMP();
    setStatus('继续下载…');
  }
}

const $ = (id) => document.getElementById(id);

function log(msg) {
  const el = $('log');
  el.textContent += msg + '\n';
  el.scrollTop = el.scrollHeight;
}

function setStatus(msg, cls) {
  const el = $('status');
  el.textContent = msg;
  el.className = cls || '';
}

function setProgress(p) {
  $('fill').style.width = Math.max(0, Math.min(100, p * 100)).toFixed(1) + '%';
}

/* ------------------------------------------------------------ 工具函数 --- */

function parseAttrs(s) {
  const out = {};
  const re = /([A-Za-z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) {
    let v = m[2];
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    out[m[1].toUpperCase()] = v;
  }
  return out;
}

function hexToBytes(hex) {
  let h = String(hex).trim().replace(/^0x/i, '');
  if (h.length % 2) h = '0' + h;
  if (h.length < 32) h = h.padStart(32, '0');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
}

function seqToIv(seq) {
  const iv = new Uint8Array(16);
  new DataView(iv.buffer).setUint32(12, seq >>> 0, false);
  return iv;
}

function fmtDur(sec) {
  if (!sec || !isFinite(sec)) return '未知';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.round(sec % 60);
  return (h ? h + 'h ' : '') + m + 'm ' + s + 's';
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return v.toFixed(1) + ' ' + u[i];
}

/* -------------------------------------------------------- 动态补请求头 --- */

async function addHostRule(host) {
  if (!REFERER || !host) return;
  try {
    const res = await chrome.runtime.sendMessage({
      cmd: 'ADD_HEADER_RULE',
      urlFilter: '||' + host + '^',
      referer: REFERER,
      origin: new URL(REFERER).origin,
      userAgent: navigator.userAgent,
    });
    if (res && res.ok && res.ruleId) ruleIds.push(res.ruleId);
  } catch (e) {
    log('补头规则添加失败：' + host);
  }
}

async function cleanupRules() {
  if (!ruleIds.length) return;
  try {
    await chrome.runtime.sendMessage({ cmd: 'REMOVE_HEADER_RULE', ruleIds: ruleIds.slice() });
  } catch (e) {
    /* ignore */
  }
  ruleIds.length = 0;
}

/* ---------------------------------------------------------- 播放列表 --- */

async function fetchText(url) {
  const r = await fetch(url, { credentials: 'include', cache: 'no-store' });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' — ' + url);
  return await r.text();
}

function pickBestVariant(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

    const attrs = parseAttrs(line.slice('#EXT-X-STREAM-INF:'.length));
    let uri = '';
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j].trim();
      if (!l || l.startsWith('#')) continue;
      uri = l;
      break;
    }
    if (!uri) continue;

    const bw = parseInt(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0;
    if (!best || bw > best.bandwidth) {
      best = { url: new URL(uri, baseUrl).href, bandwidth: bw };
    }
  }
  return best;
}

function parseMedia(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const segs = [];
  let key = null;
  let mediaSeq = 0;
  let mapInfo = null;
  let duration = 0;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSeq = parseInt(line.split(':')[1], 10) || 0;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(line.slice('#EXT-X-KEY:'.length));
      const method = (a.METHOD || 'NONE').toUpperCase();
      if (method === 'NONE') {
        key = null;
      } else if (method === 'AES-128') {
        key = { url: new URL(a.URI, baseUrl).href, iv: a.IV || null };
      } else {
        throw new Error('不支持的加密方式：' + method + '（SAMPLE-AES / DRM 需另行处理）');
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(line.slice('#EXT-X-MAP:'.length));
      mapInfo = { url: new URL(a.URI, baseUrl).href, key, seq: -1 };
    } else if (line.startsWith('#EXTINF:')) {
      duration += parseFloat(line.slice('#EXTINF:'.length)) || 0;
    } else if (!line.startsWith('#')) {
      segs.push({ url: new URL(line, baseUrl).href, key, seq: mediaSeq + segs.length });
    }
  }

  return { segs, mapInfo, duration };
}

/* -------------------------------------------------------- 分片下载/解密 --- */

async function getKey(url) {
  if (!keyCache.has(url)) {
    keyCache.set(
      url,
      (async () => {
        const r = await fetch(url, { credentials: 'include' });
        if (!r.ok) throw new Error('密钥下载失败 HTTP ' + r.status);
        let buf = await r.arrayBuffer();
        if (buf.byteLength !== 16) {
          const txt = new TextDecoder().decode(buf).trim();
          if (/^[0-9a-f]{32}$/i.test(txt)) buf = hexToBytes(txt);
        }
        if (buf.byteLength !== 16) throw new Error('密钥长度异常：' + buf.byteLength);
        return buf;
      })()
    );
  }
  return keyCache.get(url);
}

async function decryptSegment(buf, keyBuf, ivBuf) {
  const key = await crypto.subtle.importKey('raw', keyBuf, { name: 'AES-CBC' }, false, ['decrypt']);
  return await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBuf }, key, buf);
}

async function fetchSeg(seg, attempt) {
  // 重试时用 reload 绕过可能已缓存住的坏响应（坏节点/坏缓存最常见的表现）
  const r = await fetch(seg.url, {
    credentials: 'include',
    cache: attempt > 0 ? 'reload' : 'no-store',
  });
  if (!r.ok) throw new Error('分片下载失败 HTTP ' + r.status + ' — ' + seg.url.slice(-60));

  let buf = await r.arrayBuffer();
  if (!buf || !buf.byteLength) throw new Error('分片内容为空 — ' + seg.url.slice(-60));

  if (seg.key) {
    try {
      const kb = await getKey(seg.key.url);
      const iv = seg.key.iv ? hexToBytes(seg.key.iv) : seqToIv(Math.max(seg.seq, 0));
      buf = await decryptSegment(buf, kb, iv);
    } catch (e) {
      log('警告：解密失败，保留原始数据（' + seg.url.slice(-40) + '）');
    }
  }
  return buf;
}

/* 单个分片带退避的就地重试；全部尝试失败才向上抛，交由外层标记失败并继续其它分片 */
async function fetchSegWithRetry(seg, idx) {
  let lastErr = null;
  for (let attempt = 0; attempt < SEG_ATTEMPTS; attempt++) {
    try {
      const buf = await fetchSeg(seg, attempt);
      if (attempt > 0) log('重试成功：#' + (idx + 1) + '（第 ' + (attempt + 1) + ' 次尝试）');
      return buf;
    } catch (e) {
      lastErr = e;
      const wait = RETRY_BASE_MS * (attempt + 1);
      log('分片 #' + (idx + 1) + ' 第 ' + (attempt + 1) + '/' + SEG_ATTEMPTS + ' 次失败：' + ((e && e.message) || e));
      if (attempt < SEG_ATTEMPTS - 1) await new Promise((res) => setTimeout(res, wait));
    }
  }
  throw lastErr;
}

/* ---------------- 实时线程监控 ---------------- */
let GRID = null;
let SPEED_T = Date.now();
let SPEED_B = 0;
let PEAK = 0;

function buildGrid(total) {
  const g = $('grid');
  if (!g) return;
  g.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (let i = 0; i < total; i++) frag.appendChild(document.createElement('i'));
  g.appendChild(frag);
  GRID = g.children;
  SPEED_T = Date.now();
  SPEED_B = 0;
  PEAK = 0;
}

function markCell(i, cls) {
  if (!GRID || i < 0 || i >= GRID.length) return;
  GRID[i].className = cls;
}

function onSlot(i, state, active, peak, n, round, retryCount) {
  if (state === 'init') {
    PEAK = 0;
    const el = $('kActive');
    if (el) el.textContent = '0 / ' + n + ' 条';
    return;
  }
  if (state === 'retry') {
    setStatus('补下载第 ' + round + ' 轮：' + retryCount + ' 个失败分片重试中…', 'warn');
    return;
  }
  if (state === 'active') markCell(i, 'active');
  else if (state === 'done') markCell(i, 'done');
  else if (state === 'fail') markCell(i, 'fail');
  if (peak > PEAK) PEAK = peak;
  const el = $('kActive');
  if (el) {
    el.textContent = active + ' / ' + n + ' 条' + (PEAK > active ? '（峰值 ' + PEAK + '）' : '');
  }
}

function updateSpeed(bytes) {
  const now = Date.now();
  const dt = (now - SPEED_T) / 1000;
  if (dt < 0.5) return;
  const bps = Math.max(0, (bytes - SPEED_B) / dt);
  SPEED_T = now;
  SPEED_B = bytes;
  const el = $('kSpeed');
  if (el) el.textContent = fmtBytes(bps) + '/s';
}

async function downloadAll(segs, onProgress, onSlotCb) {
  const out = new Array(segs.length);
  let done = 0;
  let bytes = 0;
  let active = 0;
  let peak = 0;
  let failed = [];   // [{ i, err }]
  let warnedMem = false;

  if (onSlotCb) onSlotCb(-1, 'init', 0, 0, CONCURRENCY);

  const report = () => {
    if (typeof onProgress === 'function') onProgress(done / segs.length, done, segs.length, bytes);
  };

  /* 跑一批分片：任何一片失败都只登记，不抛错、不中断队列。
     并发通道数是活值：上调立即补位，下调就跑完手上的不再加；暂停时停止发放。 */
  async function runQueue(indexes, roundNo) {
    const total = indexes.length;
    if (!total) return;
    let cursor = 0;
    const pool = new Set();

    const spawn = () => {
      const cap = Math.max(1, Math.min(CONCURRENCY, total));
      while (!PAUSED && active < cap && cursor < total) {
        const i = indexes[cursor++];
        active++;
        if (active > peak) peak = active;
        if (onSlotCb) onSlotCb(i, 'active', active, peak, cap, roundNo);

        const p = (async () => {
          let buf = null;
          try {
            buf = await fetchSegWithRetry(segs[i], i);
          } catch (e) {
            active--;
            if (onSlotCb) onSlotCb(i, 'fail', active, peak, cap, roundNo);
            failed.push({ i, err: e });
            return;   // 关键：坏节点先放过，继续把其它分片下完
          }

          out[i] = buf;
          done++;
          bytes += buf.byteLength;
          active--;
          if (onSlotCb) onSlotCb(i, 'done', active, peak, cap, roundNo);
          report();
          if (!warnedMem && bytes > MEM_WARN_BYTES) {
            warnedMem = true;
            log('提示：已累积 ' + fmtBytes(bytes) + '，全部放在内存中（阈值 ' + fmtBytes(MEM_WARN_BYTES) + '），过大可能失败');
          }
        })();

        p.then(() => {
          pool.delete(p);
          spawn();
        }, () => {
          pool.delete(p);
          spawn();
        });
        pool.add(p);
      }
    };

    PUMP = spawn;
    spawn();

    for (;;) {
      if (!pool.size) {
        if (cursor >= total) break;
        if (PAUSED) { await waitIfPaused(); spawn(); continue; }
        spawn();
        if (!pool.size) break;   // 防御：理论上不会走到
        continue;
      }
      await Promise.race(pool);
    }

    if (PUMP === spawn) PUMP = null;
  }

  // 首轮：全部分片
  await runQueue(segs.map((_, i) => i), 0);

  // 补跑轮：只针对仍失败的分片，逐轮收窄
  let roundNo = 1;
  while (failed.length && roundNo <= RETRY_ROUNDS) {
    const pending = failed.map((f) => f.i);
    failed = [];
    log('第 ' + roundNo + ' 轮补下载：' + pending.length + ' 个失败分片（' +
      pending.slice(0, 10).map((i) => '#' + (i + 1)).join(' ') + (pending.length > 10 ? ' …' : '') + '）');
    if (onSlotCb) onSlotCb(-1, 'retry', active, peak, n, roundNo, pending.length);
    await runQueue(pending, roundNo);
    roundNo++;
  }

  return { parts: out, failed };
}

/* -------------------------------------------------------------- 主流程 --- */

/* 可读文件名主干：页面标题 → URL 路径段 → popup 传入的 name → host，附时间戳防重名 */
function safeFileName() {
  return MSN.buildBase({ title: TITLE, url: SRC, fallback: BASE_NAME });
}

async function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);

  const link = $('saveLink');
  link.href = url;
  link.download = filename;
  link.style.display = 'inline';

  // 主路径：直接触发 <a download>。download 属性浏览器必定遵守；
  // 而 chrome.downloads 对 blob: URL 会丢掉 filename、改用内部 UUID 命名，
  // 这正是此前落盘名变成 b4c0a431-63b5-4a6a-9659-ec4aa542afc1 的原因。
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    if (a.parentNode) a.parentNode.removeChild(a);
  }, 1000);

  log('已按文件名保存：' + filename + '（浏览器默认下载目录）');

  setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
}

async function run() {
  const started = Date.now();
  $('src').textContent = SRC;

  if (!SRC) {
    setStatus('缺少 m3u8 地址', 'err');
    return;
  }

  // 并发数从设置读，默认 8
  try {
    const st = await chrome.storage.sync.get({ hlsConcurrency: 8 });
    const n = Math.floor(Number(st.hlsConcurrency) || 8);
    CONCURRENCY = Math.max(1, Math.min(MAX_CONCURRENCY, n));
  } catch (e) {
    CONCURRENCY = 8;
  }
  const concEl = $('kConc');
  if (concEl) concEl.textContent = String(CONCURRENCY);
  const selEl = $('conc');
  if (selEl) selEl.value = String(CONCURRENCY);

  // 允许暂停 / 开始时再把按钮点亮（同一个按钮）
  const pbtn0 = $('pause');
  if (pbtn0) pbtn0.disabled = true;
  PAUSED = false;
  setPauseUi(false);

  try {
    // 1) 给播放列表所在域补头
    await addHostRule(new URL(SRC).host);

    // 2) 拉取播放列表，最多向上挑两层
    let playlistUrl = SRC;
    let text = await fetchText(playlistUrl);

    let guard = 0;
    while (text.includes('#EXT-X-STREAM-INF') && guard++ < 3) {
      const best = pickBestVariant(text, playlistUrl);
      if (!best) break;
      playlistUrl = best.url;
      log('选流：BANDWIDTH=' + best.bandwidth + ' → ' + playlistUrl.slice(-70));
      await addHostRule(new URL(playlistUrl).host);
      text = await fetchText(playlistUrl);
    }

    if (!text.includes('#EXTINF') && !text.includes('#EXT-X-MAP')) {
      throw new Error('这不像标准媒体播放列表，可能不是 m3u8');
    }

    // 3) 解析
    const parsed = parseMedia(text, playlistUrl);
    const all = [];
    if (parsed.mapInfo) all.push({ ...parsed.mapInfo, isInit: true });
    all.push(...parsed.segs);

    if (!all.length) throw new Error('播放列表里没有分片');

    const encrypted = all.some((s) => !!s.key);
    let outExt = parsed.mapInfo ? '.mp4' : '.ts';
    OUT_EXT = outExt;

    $('kType').textContent = parsed.mapInfo ? 'fMP4（DASH 风格 HLS）' : 'MPEG-TS';
    $('kSegs').textContent = String(all.length) + (parsed.mapInfo ? '（含初始化段）' : '');
    $('kDur').textContent = fmtDur(parsed.duration);
    $('kEnc').textContent = encrypted ? 'AES-128' : '无（明文）';
    $('kOut').textContent = outExt === '.mp4' ? 'MP4' : 'TS';
    setStatus('开始下载 ' + all.length + ' 个分片，并发 ' + CONCURRENCY + '…');
    log('并发数：' + CONCURRENCY);

    // 4) 给所有分片域名补头（分片常走独立 CDN）
    const hosts = new Set();
    for (const s of all) {
      try { hosts.add(new URL(s.url).host); } catch (e) { /* skip */ }
      if (s.key && s.key.url) {
        try { hosts.add(new URL(s.key.url).host); } catch (e) { /* skip */ }
      }
    }
    for (const h of hosts) await addHostRule(h);

    // 5) 下载 + 解密
    buildGrid(all.length);
    const pbtn = $('pause');
    if (pbtn) pbtn.disabled = false;
    const res = await downloadAll(all, (p, done, total, bytes) => {
      setProgress(p);
      if (!PAUSED) setStatus('下载中 ' + done + '/' + total + '　' + fmtBytes(bytes));
      updateSpeed(bytes);
    }, onSlot);
    if (pbtn) pbtn.disabled = true;

    const merged = res.parts.filter(Boolean);
    const missCount = res.failed.length;
    if (!merged.length) throw new Error('全部分片下载失败，无法合并');
    if (missCount) {
      log('仍有 ' + missCount + ' / ' + all.length + ' 个分片补下载后依旧失败，已跳过这些坏节点继续合并（对应时间点可能缺失）：');
      log('  失败分片：' + res.failed.slice(0, 20).map((f) => '#' + (f.i + 1)).join(' ') + (missCount > 20 ? ' …' : ''));
      for (const f of res.failed.slice(0, 5)) {
        log('  #' + (f.i + 1) + ' 原因：' + ((f.err && f.err.message) || f.err));
      }
    }

    // 6) 合并并保存
    // 以真实字节定扩展名：站点声明 EXT-X-MAP（fMP4）而实际分片是 TS 的情况很常见
    const sniffed = await MSN.sniffBlob(new Blob(merged, { type: 'application/octet-stream' }));
    if (sniffed && sniffed !== outExt) {
      log('按实际内容修正输出格式：' + outExt + ' → ' + sniffed);
      outExt = sniffed;
      OUT_EXT = outExt;
      $('kOut').textContent = outExt.replace('.', '').toUpperCase();
    }
    const blobType = outExt === '.ts' ? 'video/mp2t' : (outExt === '.mp4' ? 'video/mp4' : 'application/octet-stream');
    const blob = new Blob(merged, { type: blobType });
    const filename = safeFileName() + outExt;

    setProgress(1);
    setStatus('合并完成 ' + fmtBytes(blob.size) + '，正在保存…');

    await saveBlob(blob, filename);

    const cost = ((Date.now() - started) / 1000).toFixed(1);
    if (missCount) {
      setStatus('完成（有缺口）：' + filename + '（' + fmtBytes(blob.size) + '，缺失 ' + missCount + ' 个分片）', 'warn');
    } else {
      setStatus('完成：' + filename + '（' + fmtBytes(blob.size) + '，耗时 ' + cost + 's）', 'ok');
    }
    log('保存：' + filename);
    $('again').disabled = false;
  } catch (e) {
    setStatus('失败：' + ((e && e.message) || e), 'err');
    log('失败：' + ((e && e.stack) || e));
  } finally {
    const pbtnEnd = $('pause');
    if (pbtnEnd) pbtnEnd.disabled = true;
    PAUSED = false;
    PUMP = null;
    setPauseUi(false);
    await cleanupRules();
  }
}

/* ------------------------------------------------- 暂停按钮 / 并发通道 --- */

/* 并发通道选择器：1–32 直接在本页选，改完写回设置，下次沿用 */
function applyConcurrency(v) {
  const raw = Math.floor(Number(v));
  const n = isFinite(raw) ? Math.max(1, Math.min(MAX_CONCURRENCY, raw)) : Math.max(1, Math.min(MAX_CONCURRENCY, CONCURRENCY));
  CONCURRENCY = n;
  const kc = $('kConc');
  if (kc) kc.textContent = String(n);
  const sel = $('conc');
  if (sel && String(sel.value) !== String(n)) sel.value = String(n);
  if (typeof PUMP === 'function') PUMP();   // 上调后立即补通道
  return n;
}

(function initConcSelect() {
  const sel = $('conc');
  if (!sel) return;
  let html = '';
  for (let i = 1; i <= MAX_CONCURRENCY; i++) html += '<option value="' + i + '">' + i + ' 条</option>';
  sel.innerHTML = html;
  sel.value = String(CONCURRENCY);
  sel.addEventListener('change', async () => {
    const n = applyConcurrency(sel.value);
    log('并发通道改为 ' + n + ' 条' + (PAUSED ? '（暂停中，点「开始」后按新通道数继续）' : ''));
    try {
      await chrome.storage.sync.set({ hlsConcurrency: n });
    } catch (e) { /* ignore */ }
  });
})();

/* 暂停 / 开始：同一个按钮，点一下切换 */
(function initPauseBtn() {
  const btn = $('pause');
  if (!btn) return;
  btn.addEventListener('click', () => {
    if (btn.disabled) return;
    setPaused(!PAUSED);
    log(PAUSED
      ? '已暂停：不再发放新分片，正在跑的分片跑完即停'
      : '已继续（通道 ' + CONCURRENCY + ' 条）');
  });
})();

$('again').addEventListener('click', () => {
  $('log').textContent = '';
  $('saveLink').style.display = 'none';
  $('again').disabled = true;

  run();
});

// 把 NDM 不解析 m3u8：HLS 请用本页内置下载，此按钮仅对实为直链的地址有效
const ndmBtn = $('ndm');
if (ndmBtn) {
  ndmBtn.addEventListener('click', async () => {
    ndmBtn.disabled = true;
    setStatus('正在投递给 Neat Download Manager…');
    try {
      const r = await chrome.runtime.sendMessage({
        cmd: 'NDM_DOWNLOAD',
        url: SRC,
        referer: REFERER,
        pageUrl: REFERER,
        userAgent: navigator.userAgent,
        filename: safeFileName() + (OUT_EXT || '.mp4'),
        method: 'GET',
      });
      if (r && r.ok) {
        setStatus('已投递给 NDM —— 但该地址是 m3u8 清单，NDM 不会拉分片', 'ok');
        log('提示：本页地址是 HLS 播放清单（.m3u8），NDM 不解析 HLS。');
        log('NDM 只会把清单当文本下载，不会下载并合并 .ts 分片，结果是打不开的小文件。');
        log('要看视频请用本页内置下载，它会按并发拉取全部分片并合并成 mp4。');
      } else {
        setStatus('投递失败：' + ((r && r.error) || '未知原因'), 'err');
      }
    } catch (e) {
      setStatus('投递失败：' + ((e && e.message) || e), 'err');
    } finally {
      ndmBtn.disabled = false;
    }
  });
}

run();

/* 版本号：统一从 manifest 读取，避免多处写死不一致 */
(function showVersion() {
  const el = document.getElementById('ver');
  if (el) el.textContent = chrome.runtime.getManifest().version;
})();
