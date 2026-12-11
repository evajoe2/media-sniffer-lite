/* ============================================================================
 * Media Sniffer Lite — 统一命名与格式探测 (v1.4.0)
 *
 * 解决两类问题：
 *   1) 文件名不可读：旧逻辑只取 URL 末段，m3u8 常是 index / master / uuid / 纯数字，
 *      落盘后得到 index、44279922783-1-192 这类无意义名。现在优先用页面标题，
 *      剔除站点后缀与占位名，回退到上一级路径段，最后回退 host，并附加时间戳防重名。
 *   2) 扩展名与内容不符：旧逻辑按声明（是否有 EXT-X-MAP、是否有后缀）猜，
 *      实际常见「TS 字节存成 .mp4」。现在读合并结果前 4KB 做字节探测，以内容定后缀。
 * ==========================================================================*/

(function (root) {
  'use strict';

  const PLACEHOLDER = /^(index|master|playlist|manifest|media|video|out|stream|chunklist|prog_index|main|hls|dash|source|default|file|download|blob|seg|segment)([-_0-9]*)$/i;

  const pad = (n) => (n < 10 ? '0' + n : String(n));

  function stamp(d) {
    const t = d || new Date();
    return '' + t.getFullYear() + pad(t.getMonth() + 1) + pad(t.getDate()) +
      '-' + pad(t.getHours()) + pad(t.getMinutes());
  }

  function clean(s) {
    return String(s == null ? '' : s)
      .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function stripExt(s) {
    return String(s || '').replace(/\.[a-z0-9]{2,5}$/i, '');
  }

  function normExt(ext) {
    if (!ext) return '';
    const e = String(ext).trim().toLowerCase();
    return e.charAt(0) === '.' ? e : '.' + e;
  }

  /* 页面标题 → 可读名（剔除 "- 站点"、"| 站点" 之类尾巴） */
  function fromTitle(title, host) {
    let t = clean(title);
    if (!t) return '';

    if (host) {
      const esc = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      t = t.replace(new RegExp('\\s*[-|—–·・:]\\s*' + esc + '\\s*$', 'i'), '').trim();
    }
    // 通用尾巴：一个短横/竖线后接最多 40 字符
    t = t.replace(/\s+[-|—–·・]\s+[^-|—–·・]{1,40}$/, '').trim();

    if (!t || PLACEHOLDER.test(t)) return '';
    return t;
  }

  /* URL → 候选名：末段合理的路径段，跳过 index / 纯数字 / uuid */
  function fromUrl(url) {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      return { name: '', host: '' };
    }
    const host = (u.host || '').replace(/^www\./i, '');
    const segs = u.pathname.split('/').filter(Boolean).map((s) => {
      try {
        return decodeURIComponent(s);
      } catch (e) {
        return s;
      }
    });
    for (let i = segs.length - 1; i >= 0; i--) {
      const seg = clean(stripExt(segs[i]));
      if (!seg || seg.length < 4) continue;
      if (PLACEHOLDER.test(seg)) continue;
      if (/^\d+$/.test(seg)) continue;                        // 纯数字 ID
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(seg)) continue;    // uuid
      if (/^[0-9a-f]{16,}$/i.test(seg)) continue;              // 长哈希
      return { name: seg, host: host };
    }
    return { name: '', host: host };
  }

  /* 基础名（不含扩展名）：标题 → URL 段 → 备用提示 → host → video */
  function buildBase(opt) {
    const o = opt || {};
    const info = fromUrl(o.url || '');
    const host = (o.host || info.host || '').replace(/^www\./i, '');

    let base = fromTitle(o.title || '', host) || info.name || '';
    if (!base && o.fallback) base = clean(stripExt(o.fallback));
    if (!base) base = host ? host.replace(/\./g, '_') : 'video';

    base = stripExt(clean(base)).replace(/^[-_.\s]+|[-_.\s]+$/g, '').slice(0, 80).trim();
    if (!base || PLACEHOLDER.test(base)) base = host ? host.replace(/\./g, '_') : 'video';

    // 上游（popup）传来的名字已带时间戳时不再叠加
    const hasStamp = /_\d{8}-\d{4}$/.test(base);
    return (o.stamp === false || hasStamp) ? base : base + '_' + stamp(o.date);
  }

  /* 完整文件名 = 基础名 + 扩展名 */
  function buildName(opt) {
    const o = opt || {};
    return buildBase(o) + normExt(o.ext);
  }

  /* 字节探测真实容器格式，返回扩展名（探测不出返回 ''） */
  function sniffExt(bytes) {
    if (!bytes || !bytes.length) return '';
    const b = bytes;

    // fMP4 / MP4: size(4) + 'ftyp'
    if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return '.mp4';

    // MPEG-TS: 0x47 同步字节，188 字节周期
    if (b[0] === 0x47 && (b.length < 189 || b[188] === 0x47)) return '.ts';

    // M3U8 文本清单
    if (b.length >= 7) {
      const head = String.fromCharCode(b[0], b[1], b[2], b[3], b[4], b[5], b[6]);
      if (head === '#EXTM3U') return '.m3u8';
    }

    // FLAC
    if (b[0] === 0x66 && b[1] === 0x4C && b[2] === 0x61 && b[3] === 0x43) return '.flac';

    // ID3 → mp3 / ADTS → aac
    if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return '.mp3';
    if (b[0] === 0xFF && (b[1] & 0xF0) === 0xF0) return '.aac';

    // RIFF/WEBP/WAV
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b.length >= 12) {
      const form = String.fromCharCode(b[8], b[9], b[10], b[11]);
      if (form === 'WEBP') return '.webp';
      if (form === 'WAVE') return '.wav';
    }

    // Matroska / WebM
    if (b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3) return '.webm';

    return '';
  }

  /* 从 blob 头部取样探测 */
  async function sniffBlob(blob, size) {
    try {
      const head = await blob.slice(0, size || 4096).arrayBuffer();
      return sniffExt(new Uint8Array(head));
    } catch (e) {
      return '';
    }
  }

  /* MIME 兜底映射（探测失败时用） */
  function extFromMime(mime) {
    const m = String(mime || '').toLowerCase();
    if (!m) return '';
    if (m.indexOf('mp2t') >= 0 || m.indexOf('mpegts') >= 0) return '.ts';
    if (m.indexOf('mp4') >= 0) return '.mp4';
    if (m.indexOf('webm') >= 0) return '.webm';
    if (m.indexOf('mpeg') >= 0) return '.mp3';
    if (m.indexOf('aac') >= 0) return '.aac';
    if (m.indexOf('flac') >= 0) return '.flac';
    if (m.indexOf('mpegurl') >= 0) return '.m3u8';
    return '';
  }

  const API = {
    buildBase: buildBase,
    buildName: buildName,
    sniffExt: sniffExt,
    sniffBlob: sniffBlob,
    extFromMime: extFromMime,
    clean: clean,
    stamp: stamp,
  };

  root.MSN = API;
})(typeof self !== 'undefined' ? self : this);
