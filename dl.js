/* ============================================================================
 * Media Sniffer Lite — 直链多线程（Range 分段）下载页 v1.6.3
 *
 * 跑在扩展页面（chrome-extension://），有 host_permissions，可跨域 fetch 并设 Range。
 * 策略：
 *   1. 先探测服务器是否支持 Range（HEAD + Range: bytes=0-1 双探）
 *   2. 支持 → 按并发数切段，每段独立 Range 请求，乱序下载、按序合并
 *   3. 不支持 → 退回单流 fetch，边读边算进度
 *   4. 体积过大或服务器限速时，可直接把 URL 投给 Neat Download Manager
 *   5. 运行中可暂停 / 继续：暂停只停发新连接，已下分段保留
 * ==========================================================================*/

const Q = new URLSearchParams(location.search);
const SRC = Q.get('url') || '';
const REFERER = Q.get('ref') || '';
const HINT_NAME = Q.get('name') || 'video';
const TITLE = Q.get('t') || '';   // 原页面标题，用于生成可读文件名

let EXT_FIX = '';                 // 按真实字节探测到的扩展名
const HINT_MIME = Q.get('mime') || '';
const HINT_SIZE = parseInt(Q.get('size') || '0', 10) || 0;

const MAX_CONCURRENCY = 32;        // 同时跑几条连接（线程）上限
const MAX_SEGMENTS = 64;           // 分段总数上限：段可以多于并发，多出的排队
const MIN_CHUNK = 512 * 1024;      // 自动模式的段大小下限，再小反而更慢
const MIN_CHUNK_MANUAL = 128 * 1024; // 手动选段数时的段大小下限
/* 内存告警阈值：按设备内存自动放宽。navigator.deviceMemory 最高只报 8（GB），
   所以取 deviceMemory × 0.5，下限 2GB、上限 8GB。64GB 机器会按 8GB 算，即 4GB 才提示。 */
const DEV_MEM_GB = (typeof navigator !== 'undefined' && navigator.deviceMemory) ? navigator.deviceMemory : 8;
const MEM_WARN_BYTES = Math.min(Math.max(Math.round(DEV_MEM_GB * 0.5), 2), 8) * 1024 * 1024 * 1024;

/* 容错参数：单段就地重试；失败段不拖垮整批，首轮后再对失败段补跑 */
const SEG_ATTEMPTS = 3;      // 单段最多尝试次数（含首次）
const RETRY_ROUNDS = 2;      // 首轮结束后对失败段补跑的轮数
const RETRY_BASE_MS = 500;   // 重试退避基数（线性增长）

let CONCURRENCY = 8;
let SEGMENTS = 0;    // 0 = 自动（段数 = 并发数）；>0 = 用户自选段数
let RUNNING = false;

/* ---------------------------------------------------------- 暂停状态 --- */
/* 暂停语义：只停发新连接，不打断已在传输的段（打断会拿到残缺段、又要重下）。
   分段模式下已完成的段留在 parts 里，继续时只跑剩余段。 */
let PAUSED = false;
let PAUSE_WAITERS = [];

const ruleIds = [];

const $ = (id) => document.getElementById(id);

function waitIfPaused() {
  if (!PAUSED) return Promise.resolve();
  return new Promise((resolve) => { PAUSE_WAITERS.push(resolve); });
}

function wakePaused() {
  const ws = PAUSE_WAITERS;
  PAUSE_WAITERS = [];
  for (const r of ws) r();
}

function setPauseState(s) {
  const b = $('pause');
  if (!b) return;
  b.textContent = s === 'paused' ? '继续' : '暂停';
  b.disabled = (s === 'off');
  b.dataset.phase = s;
}

function setPaused(v) {
  PAUSED = !!v;
  if (!PAUSED) wakePaused();
  setPauseState(PAUSED ? 'paused' : (RUNNING ? 'run' : 'off'));
}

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

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return v.toFixed(1) + ' ' + u[i];
}

function fmtSpeed(bytes, ms) {
  if (!ms || !bytes) return '';
  const bps = bytes / (ms / 1000);
  return fmtBytes(bps) + '/s';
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

/* -------------------------------------------------------------- 探测 --- */

async function probe(url) {
  const info = { size: HINT_SIZE, acceptRanges: false, mime: HINT_MIME };

  // ① HEAD
  try {
    const r = await fetch(url, { method: 'HEAD', credentials: 'include', cache: 'no-store' });
    if (r.ok) {
      const len = parseInt(r.headers.get('content-length') || '0', 10) || 0;
      const ar = (r.headers.get('accept-ranges') || '').toLowerCase();
      const ct = r.headers.get('content-type');
      if (len) info.size = len;
      if (ar.includes('bytes')) info.acceptRanges = true;
      if (ct) info.mime = ct.split(';')[0].trim();
    }
  } catch (e) {
    log('HEAD 探测失败，改用 Range 探测');
  }

  // ② Range 探测：206 才算支持，200 说明服务器忽略了 Range
  if (!info.acceptRanges) {
    try {
      const r = await fetch(url, {
        headers: { Range: 'bytes=0-1' },
        credentials: 'include',
        cache: 'no-store',
      });
      if (r.status === 206) {
        info.acceptRanges = true;
        const cr = r.headers.get('content-range') || '';
        const m = /\/(\d+)\s*$/.exec(cr);
        if (m) info.size = parseInt(m[1], 10) || info.size;
      }
      const ct = r.headers.get('content-type');
      if (ct && !info.mime) info.mime = ct.split(';')[0].trim();
      try {
        if (r.body) await r.body.cancel();
      } catch (e) {
        /* ignore */
      }
    } catch (e) {
      log('Range 探测失败：' + ((e && e.message) || e));
    }
  }

  return info;
}

/* ---------------------------------------------------------- 分段下载 --- */

async function fetchRange(url, start, end, attempt) {
  const r = await fetch(url, {
    headers: { Range: 'bytes=' + start + '-' + end },
    credentials: 'include',
    // 重试时绕过可能已缓存住的坏响应
    cache: attempt > 0 ? 'reload' : 'no-store',
  });

  if (r.status === 206) {
    const buf = await r.arrayBuffer();
    const want = end - start + 1;
    if (!buf || !buf.byteLength) throw new Error('分段内容为空（bytes=' + start + '-' + end + '）');
    if (buf.byteLength < want) {
      throw new Error('分段不完整（收到 ' + buf.byteLength + ' / ' + want + ' 字节）');
    }
    return buf;
  }

  // 200 = 服务器忽略 Range 直接回整文件，这会把多线程变成多倍流量，必须中止
  if (r.status === 200) {
    try {
      if (r.body) await r.body.cancel();
    } catch (e) {
      /* ignore */
    }
    const err = new Error('服务器忽略了 Range（返回 200）');
    err.code = 'RANGE_IGNORED';
    throw err;
  }

  throw new Error('HTTP ' + r.status);
}

/* 单段带退避的就地重试；全部尝试失败才向上抛，交由外层标记失败并继续其它段 */
async function fetchRangeWithRetry(url, rg, idx) {
  let lastErr = null;
  for (let attempt = 0; attempt < SEG_ATTEMPTS; attempt++) {
    try {
      const buf = await fetchRange(url, rg.start, rg.end, attempt);
      if (attempt > 0) log('重试成功：第 ' + (idx + 1) + ' 段（第 ' + (attempt + 1) + ' 次尝试）');
      return buf;
    } catch (e) {
      if (e && e.code === 'RANGE_IGNORED') throw e;   // 致命，交由上层退单线程
      lastErr = e;
      const wait = RETRY_BASE_MS * (attempt + 1);
      log('第 ' + (idx + 1) + ' 段第 ' + (attempt + 1) + '/' + SEG_ATTEMPTS + ' 次失败：' + ((e && e.message) || e));
      if (attempt < SEG_ATTEMPTS - 1) {
        await new Promise((res) => setTimeout(res, wait));
        // 暂停期间不要继续发起重试连接
        if (PAUSED) await waitIfPaused();
      }
    }
  }
  throw lastErr;
}

/* ---------------- 实时线程监控 ---------------- */
let DL_SPEED_T = Date.now();
let DL_SPEED_B = 0;

function showActive(active, peak, slots, received) {
  const el = $('kActive');
  if (el) el.textContent = active + ' / ' + slots + ' 条' + (peak > active ? '（峰值 ' + peak + '）' : '');
  if (typeof received === 'number') {
    const now = Date.now();
    const dt = (now - DL_SPEED_T) / 1000;
    if (dt >= 0.5) {
      const bps = Math.max(0, (received - DL_SPEED_B) / dt);
      DL_SPEED_T = now;
      DL_SPEED_B = received;
      const se = $('kSpeed');
      if (se) se.textContent = fmtBytes(bps) + '/s';
    }
  }
}

async function rangeDownload(url, size, onProgress) {
  // 手动选段数 → 段数就是用户要的值（受 MAX_SEGMENTS 与最小段限制）；
  // 自动 → 段数 = 并发数（旧行为）
  const manual = SEGMENTS > 0;
  const want = manual ? SEGMENTS : CONCURRENCY;
  const minChunk = manual ? MIN_CHUNK_MANUAL : MIN_CHUNK;
  const nWanted = Math.max(1, Math.min(want, MAX_SEGMENTS, Math.ceil(size / minChunk)));
  const chunk = Math.ceil(size / nWanted);

  const ranges = [];
  for (let i = 0; i < nWanted; i++) {
    const start = i * chunk;
    const end = Math.min(size - 1, start + chunk - 1);
    if (start > end) break;
    ranges.push({ start, end });
  }

  const parts = new Array(ranges.length);
  let finished = 0;
  let received = 0;
  let active = 0;
  let peak = 0;
  let failed = [];      // [{ i, err }]
  let fatal = null;     // RANGE_IGNORED 之类的致命错误
  DL_SPEED_T = Date.now();
  DL_SPEED_B = 0;
  const t0 = Date.now();

  const slots = Math.min(CONCURRENCY, ranges.length);
  log('切分为 ' + ranges.length + ' 段，每段约 ' + fmtBytes(chunk) + '，并发 ' + slots +
    (manual && ranges.length < want ? '（选 ' + want + ' 段，受体积/最小段 ' + fmtBytes(MIN_CHUNK_MANUAL) + ' 限制压为 ' + ranges.length + ' 段）' : ''));
  const segNow = $('kSegNow');
  if (segNow) segNow.textContent = ranges.length + ' 段（' + (manual ? '手动' : '自动') + '）';
  showActive(0, 0, slots);

  const report = () => {
    onProgress(received / size, received, size, t0, finished, ranges.length);
  };

  /* 跑一批分段：单段失败只登记，不中断其它段 */
  async function runQueue(indexes, roundNo) {
    const use = Math.min(slots, indexes.length);
    if (!use) return;
    let cursor = 0;

    const worker = async () => {
      while (!fatal && cursor < indexes.length) {
        // 暂停中不发放新分段；恢复后回到循环顶部重新判断 fatal 与剩余队列
        if (PAUSED) {
          await waitIfPaused();
          continue;
        }
        const idx = indexes[cursor++];
        const rg = ranges[idx];
        active++;
        if (active > peak) peak = active;
        showActive(active, peak, slots);

        let buf = null;
        try {
          buf = await fetchRangeWithRetry(url, rg, idx);
        } catch (e) {
          active--;
          showActive(active, peak, slots);
          if (e && e.code === 'RANGE_IGNORED') {
            fatal = e;
            throw e;
          }
          failed.push({ i: idx, err: e });
          continue;   // 关键：坏段先放过，继续把其它段下完
        }

        parts[idx] = buf;
        finished++;
        received += buf.byteLength;
        active--;
        showActive(active, peak, slots, received);
        report();
      }
    };

    await Promise.all(Array.from({ length: use }, worker));
  }

  // 首轮：全部分段
  await runQueue(ranges.map((_, i) => i), 0);

  // 补跑轮：只针对仍失败的分段
  let roundNo = 1;
  while (!fatal && failed.length && roundNo <= RETRY_ROUNDS) {
    const pending = failed.map((f) => f.i);
    failed = [];
    log('第 ' + roundNo + ' 轮补下载：' + pending.length + ' 个失败段（' +
      pending.slice(0, 10).map((i) => '第' + (i + 1) + '段').join(' ') + (pending.length > 10 ? ' …' : '') + '）');
    await runQueue(pending, roundNo);
    roundNo++;
  }

  return { parts, failed, total: ranges.length };
}

async function streamDownload(url, size, onProgress) {
  const r = await fetch(url, { credentials: 'include', cache: 'no-store' });
  if (!r.ok) throw new Error('HTTP ' + r.status);

  const total = size || parseInt(r.headers.get('content-length') || '0', 10) || 0;
  const t0 = Date.now();

  if (!r.body) {
    const buf = await r.arrayBuffer();
    onProgress(1, buf.byteLength, total, t0, 1, 1);
    return [buf];
  }

  const reader = r.body.getReader();
  const chunks = [];
  let received = 0;
  let warnedMem = false;

  for (;;) {
    // 暂停：不再读新块（不 cancel 流，单流没有断点续，取消等于整段重下）
    if (PAUSED) await waitIfPaused();
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    onProgress(total > 0 ? received / total : 0, received, total, t0, 0, 0);
    if (!warnedMem && received > MEM_WARN_BYTES) {
      warnedMem = true;
      log('提示：已累积 ' + fmtBytes(received) + '，全部在内存中（阈值 ' + fmtBytes(MEM_WARN_BYTES) + '），过大可能失败');
    }
  }
  return chunks;
}

/* 单线程流式下载同样不能一次断流就整体失败：整段重试，最多 SEG_ATTEMPTS 次 */
async function streamDownloadWithRetry(url, size, onProgress) {
  let lastErr = null;
  for (let attempt = 0; attempt < SEG_ATTEMPTS; attempt++) {
    try {
      return await streamDownload(url, size, onProgress);
    } catch (e) {
      lastErr = e;
      const wait = RETRY_BASE_MS * (attempt + 1);
      log('单线程下载第 ' + (attempt + 1) + '/' + SEG_ATTEMPTS + ' 次失败：' + ((e && e.message) || e));
      if (attempt < SEG_ATTEMPTS - 1) {
        await new Promise((res) => setTimeout(res, wait));
        if (PAUSED) {
          log('已暂停，继续后再重试单线程下载');
          await waitIfPaused();
        }
      }
    }
  }
  throw lastErr;
}

/* ------------------------------------------------------------ 保存 --- */

/* 文件名主干：页面标题 → URL 路径段 → popup 传入的 name → host，附时间戳防重名 */
function baseFileName() {
  return MSN.buildBase({ title: TITLE, url: SRC, fallback: HINT_NAME });
}

/* 完整名：扩展名优先用字节探测结果，其次 MIME，最后回退 .mp4 */
function safeFileName() {
  const ext = EXT_FIX || MSN.extFromMime(HINT_MIME) || '.mp4';
  return baseFileName() + ext;
}

async function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);

  const link = $('saveLink');
  link.href = url;
  link.download = filename;
  link.style.display = 'inline';

  // 主路径：直接触发 <a download>。download 属性浏览器必定遵守；
  // 而 chrome.downloads 对 blob: URL 会丢掉 filename、改用内部 UUID 命名。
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

/* ------------------------------------------------------------ 主流程 --- */

async function run() {
  const started = Date.now();
  let failed = false;
  $('src').textContent = SRC;

  if (!SRC) {
    setStatus('缺少下载地址', 'err');
    setStartState('fail');
    return;
  }

  if (RUNNING) {
    log('已有下载在进行，忽略重复启动');
    return;
  }
  RUNNING = true;
  setStartState('busy');
  PAUSED = false;
  PAUSE_WAITERS = [];
  setPauseState('run');

  // 并发数 / 分段数已在 initPage 及控件 change 时与 storage 对齐并写入内存，
  // 这里不再重读 storage，避免覆盖用户本次刚选的值
  fillSegSelect();
  const ci2 = $('kConcInput');
  if (ci2) ci2.value = String(CONCURRENCY);
  const kc2 = $('kConc');
  if (kc2) kc2.textContent = String(CONCURRENCY);

  try {
    await addHostRule(new URL(SRC).host);

    const info = await probe(SRC);
    $('kSize').textContent = info.size > 0 ? fmtBytes(info.size) : '未知';
    $('kRange').textContent = info.acceptRanges ? '支持（多线程）' : '不支持（单线程）';
    $('kConc').textContent = info.acceptRanges ? String(CONCURRENCY) : '1';
    const segNow0 = $('kSegNow');
    if (segNow0) {
      segNow0.textContent = info.acceptRanges
        ? (SEGMENTS > 0 ? '计划 ' + SEGMENTS + ' 段（手动）' : '计划 ' + CONCURRENCY + ' 段（自动）')
        : '—（单线程）';
    }
    $('kOut').textContent = safeFileName();

    if (info.size > MEM_WARN_BYTES) {
      log('体积 ' + fmtBytes(info.size) + '，超过内存告警阈值 ' + fmtBytes(MEM_WARN_BYTES) + '，合并有风险；必要时改用 Neat Download Manager');
    }

    const onProgress = (p, got, total, t0, fin, all) => {
      setProgress(p);
      const extra = all ? '（' + fin + '/' + all + ' 段）' : '';
      if (PAUSED) {
        // 暂停期间也可能有段刚跑完并回写进度，状态栏必须以「已暂停」为准
        setStatus('已暂停 ' + fmtBytes(got) + (total ? ' / ' + fmtBytes(total) : '') + extra + ' — 按「继续」接着下', 'warn');
        return;
      }
      setStatus('下载中 ' + fmtBytes(got) + (total ? ' / ' + fmtBytes(total) : '') + extra + '  ' + fmtSpeed(got, Date.now() - t0));
    };

    let parts;
    let missSegs = 0;

    if (info.acceptRanges && info.size > 0) {
      setStatus('多线程下载中…');
      try {
        const res = await rangeDownload(SRC, info.size, onProgress);
        parts = res.parts;
        missSegs = res.failed.length;
        if (missSegs) {
          log('仍有 ' + missSegs + ' / ' + res.total + ' 个分段补下载后失败：' +
            res.failed.slice(0, 10).map((f) => '第' + (f.i + 1) + '段').join(' ') + (missSegs > 10 ? ' …' : ''));
          for (const f of res.failed.slice(0, 5)) {
            log('  第' + (f.i + 1) + '段 原因：' + ((f.err && f.err.message) || f.err));
          }
          // MP4 缺段会直接损坏，宁可整体重下一次
          setStatus('部分分段仍失败，改用单线程整体重下以保证完整…', 'warn');
          log('改用单线程整体重下…');
          parts = await streamDownloadWithRetry(SRC, info.size, onProgress);
          missSegs = 0;
        }
      } catch (e) {
        if (e && e.code === 'RANGE_IGNORED') {
          log('服务器实际忽略 Range，改回单线程');
          $('kRange').textContent = '不支持（单线程）';
          parts = await streamDownloadWithRetry(SRC, info.size, onProgress);
          missSegs = 0;
        } else {
          throw e;
        }
      }
    } else {
      log('该地址不支持分段，改用单线程流式下载');
      parts = await streamDownloadWithRetry(SRC, info.size, onProgress);
    }

    parts = parts.filter(Boolean);
    if (!parts.length) throw new Error('所有分段下载失败，无法合并');

    const mime = info.mime || HINT_MIME || 'video/mp4';
    const blob = new Blob(parts, { type: mime });

    // 以真实字节定扩展名：链接无后缀 / MIME 写错时，旧逻辑会把 TS 内容硬存成 .mp4
    const sniffed = await MSN.sniffBlob(blob);
    const guessExt = MSN.extFromMime(mime) || '.mp4';
    if (sniffed) {
      EXT_FIX = sniffed;
      if (sniffed !== guessExt) log('按实际内容修正输出格式：' + guessExt + ' → ' + sniffed);
    } else {
      EXT_FIX = guessExt;
    }
    const filename = safeFileName();
    $('kOut').textContent = filename;

    setProgress(1);
    setStatus('合并完成 ' + fmtBytes(blob.size) + '，正在保存…');

    await saveBlob(blob, filename);

    const cost = ((Date.now() - started) / 1000).toFixed(1);
    setStatus('完成：' + filename + '（' + fmtBytes(blob.size) + '，耗时 ' + cost + 's）', 'ok');
    log('保存：' + filename);
  } catch (e) {
    failed = true;
    setStatus('失败：' + ((e && e.message) || e), 'err');
    log('失败：' + ((e && e.stack) || e));
    $('ndm').disabled = false;
  } finally {
    await cleanupRules();
    RUNNING = false;
    PAUSED = false;
    wakePaused();
    setPauseState('off');
    setStartState(failed ? 'fail' : 'done');
  }
}

/* ------------------------------------------------ 分段数选择控件 --- */

const SEG_PRESETS = [0, 4, 8, 16, 24, 32, 48, 64];

function clampSegments(v) {
  const n = Math.floor(Number(v) || 0);
  if (!n) return 0;                                  // 0 / 空 / 非法 = 自动
  return Math.max(2, Math.min(MAX_SEGMENTS, n));    // 手动下限 2 段
}

/* 预估分段数：与 rangeDownload 内的算法保持一致，用于开始前显示 */
function estimateSegments(size) {
  if (!(size > 0)) return 0;
  const manual = SEGMENTS > 0;
  const want = manual ? SEGMENTS : CONCURRENCY;
  const minChunk = manual ? MIN_CHUNK_MANUAL : MIN_CHUNK;
  return Math.max(1, Math.min(want, MAX_SEGMENTS, Math.ceil(size / minChunk)));
}

/* 开始前 / 改设置后刷新「本次分段」提示（运行中由下载逻辑自己写） */
function refreshPlan() {
  if (RUNNING) return;
  const el = $('kSegNow');
  if (!el) return;
  const n = estimateSegments(HINT_SIZE);
  if (!(HINT_SIZE > 0)) {
    el.textContent = '点开始后探测';
    return;
  }
  el.textContent = '预计 ' + n + ' 段（' + (SEGMENTS > 0 ? '手动' : '自动') + '）';
}

function setStartState(s) {
  const b = $('start');
  if (!b) return;
  const map = { idle: '开始下载', busy: '下载中…', done: '重新下载', fail: '重试下载' };
  b.textContent = map[s] || '开始下载';
  b.disabled = (s === 'busy');
  b.dataset.phase = s;
}

/* 页面打开：只读设置与显示信息，不自动开始下载 */
async function initPage() {
  $('src').textContent = SRC || '（缺少下载地址）';
  if (!SRC) {
    setStatus('缺少下载地址', 'err');
    setStartState('fail');
    return;
  }
  try {
    const st = await chrome.storage.sync.get({ directConcurrency: 8, directSegments: 0 });
    const n = Math.floor(Number(st.directConcurrency) || 8);
    CONCURRENCY = Math.max(1, Math.min(MAX_CONCURRENCY, n));
    SEGMENTS = clampSegments(st.directSegments);
  } catch (_) {
    CONCURRENCY = 8;
    SEGMENTS = 0;
  }
  fillSegSelect();
  const ci = $('kConcInput');
  if (ci) ci.value = String(CONCURRENCY);
  $('kOut').textContent = safeFileName();
  const kc = $('kConc');
  if (kc) kc.textContent = String(CONCURRENCY);
  refreshPlan();
  setStatus('已就绪 — 可先改「分段方式」和「并发数」，再按「开始下载」。');
  setStartState('idle');
  setPauseState('off');
}

function fillSegSelect() {
  const sel = $('kSeg');
  if (!sel) return;
  const list = SEG_PRESETS.slice();
  if (SEGMENTS && list.indexOf(SEGMENTS) === -1) {
    list.push(SEGMENTS);
    list.sort((a, b) => a - b);
  }
  sel.textContent = '';
  for (const v of list) {
    const o = document.createElement('option');
    o.value = String(v);
    o.textContent = v === 0 ? '自动（= 并发数）' : v + ' 段';
    sel.appendChild(o);
  }
  sel.value = String(SEGMENTS);
}

$('kSeg').addEventListener('change', async (e) => {
  SEGMENTS = clampSegments(e.target.value);
  try {
    await chrome.storage.sync.set({ directSegments: SEGMENTS });
  } catch (_) { /* 存不进也不影响本次 */ }

  log('分段数设为：' + (SEGMENTS ? SEGMENTS + ' 段' : '自动（= 并发数 ' + CONCURRENCY + '）'));
  refreshPlan();

  if (RUNNING) {
    const segNow = $('kSegNow');
    if (segNow) segNow.textContent = SEGMENTS + ' 段（下次生效）';
    setStatus('分段数已改，正在进行的下载沿用旧设置；完成后点「重新下载」即按新分段数跑', 'warn');
    return;
  }

  setStatus('分段数已保存，点「开始下载」按此分段数下载');
});

/* -------------------------------------------------- 并发数输入框 --- */

$('kConcInput').addEventListener('change', async (e) => {
  let n = Math.floor(Number(e.target.value) || 8);
  n = Math.max(1, Math.min(MAX_CONCURRENCY, n));
  e.target.value = String(n);
  CONCURRENCY = n;
  try {
    await chrome.storage.sync.set({ directConcurrency: n });
  } catch (_) { /* 忽略 */ }

  const kc = $('kConc');
  if (kc) kc.textContent = String(n);
  log('并发数设为：' + n);
  refreshPlan();

  if (RUNNING) {
    setStatus('并发数已改，正在进行的下载沿用旧设置；完成后点「重新下载」即生效', 'warn');
    return;
  }
  setStatus('并发数已保存（' + n + '），点「开始下载」开始');
});

/* -------------------------------------------------------- 交给 NDM --- */

$('ndm').addEventListener('click', async () => {
  $('ndm').disabled = true;
  setStatus('正在投递给 Neat Download Manager…');
  try {
    const r = await chrome.runtime.sendMessage({
      cmd: 'NDM_DOWNLOAD',
      url: SRC,
      referer: REFERER,
      pageUrl: REFERER,
      userAgent: navigator.userAgent,
      filename: safeFileName(),
      mime: HINT_MIME,
      size: HINT_SIZE,
    });
    if (r && r.ok) {
      setStatus('已交给 Neat Download Manager', 'ok');
      log('NDM 已接收任务');
    } else {
      setStatus('投递失败：' + ((r && r.error) || '未知原因'), 'err');
    }
  } catch (e) {
    setStatus('投递失败：' + ((e && e.message) || e), 'err');
  } finally {
    $('ndm').disabled = false;
  }
});

$('start').addEventListener('click', () => {
  if (RUNNING) return;
  $('log').textContent = '';
  $('saveLink').style.display = 'none';
  setStartState('busy');
  run();
});

/* 暂停 / 继续：只影响新连接的发放，已下载分段保留 */
$('pause').addEventListener('click', () => {
  if (!RUNNING) return;
  if (!PAUSED) {
    setPaused(true);
    log('已暂停：停止发放新连接，正在传输的段跑完即停，已下分段保留在内存');
    setStatus('已暂停 — 按「继续」从剩余分段接着下', 'warn');
  } else {
    setPaused(false);
    log('已继续');
    setStatus('继续下载中…');
  }
});

/* 页面打开只做初始化与展示，不自动下载，让用户先选分段方式 / 并发数 */
initPage();

/* 版本号：统一从 manifest 读取，避免多处写死不一致 */
(function showVersion() {
  const el = document.getElementById('ver');
  if (el) el.textContent = chrome.runtime.getManifest().version;
})();
