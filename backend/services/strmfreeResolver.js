/**
 * strmfreeResolver — turns a strmfree.st embed page into the SIGNED live m3u8.
 *
 * How strmfree's own player does it (same steps, done server-side):
 *   1. GET https://strmfree.st/embed/<sport>/<slug>1080p          (HTML)
 *      ↳ the page embeds `const STREAM_KEY/QUALITY/SOURCE_SUFFIX`,
 *        `const IS_LIVE = true|false`, and a token map `_0x` keyed by the
 *        variant name (`<STREAM_KEY><QUALITY><SOURCE_SUFFIX>`):
 *          { "_e": <expiry epoch>, "_s": "…", "_sa": "…", "_t": "…", "_ta": "…" }
 *   2. GET https://strmfree.st/get-stream-key/<STREAM_KEY>        (JSON)
 *      ↳ { server_name: "externalcdn" | "cdn" | "origin", server_domain }
 *   3. Build the signed manifest URL:
 *        externalcdn -> /live-externalcdn/<VARIANT>/index.m3u8
 *        cdn/other   -> /live-cdn/<VARIANT>/index.m3u8
 *        origin      -> /live/<VARIANT>/index.m3u8
 *      …on https://strmfree.st + `?_t=&_ta=&_e=&_s=&_sa=`
 *
 * Without those tokens the CDN answers **403** (that is why the guessed
 * `…/<slug>1080p/index.m3u8` in the feed never played).
 */

const axios = require('axios');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const SF = 'https://strmfree.st';
const CACHE_TTL_MS = 5 * 60 * 1000;     // tokens live for hours; refresh every 5 min is plenty
const CACHE_MAX = 300;
const _cache = new Map();               // embedUrl -> { value, at }

function fromCache(key) {
  const hit = _cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) { _cache.delete(key); return null; }
  return hit.value;
}

function toCache(key, value) {
  _cache.set(key, { value, at: Date.now() });
  if (_cache.size > CACHE_MAX) {
    const first = _cache.keys().next().value;
    if (first !== undefined) _cache.delete(first);
  }
  return value;
}

function parseTokens(html, variant) {
  const safe = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`"${safe}"\\s*:\\s*(\\{[^}]+\\})`);
  const m = html.match(re);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch (_) { return null; }
}

/** Resolve a strmfree embed URL to its signed live m3u8. */
async function resolveStrmfreeStream(embedUrl) {
  if (!embedUrl || !/strmfree\./i.test(embedUrl)) return null;
  const cached = fromCache(embedUrl);
  if (cached !== null) return cached;

  try {
    const page = await axios.get(embedUrl, { timeout: 20000, headers: { 'User-Agent': UA } });
    const html = typeof page.data === 'string' ? page.data : '';

    const streamKey = (html.match(/const STREAM_KEY\s*=\s*'([^']+)'/) || [])[1];
    const quality = (html.match(/const QUALITY\s*=\s*'([^']*)'/) || [])[1] ?? '';
    const suffix = (html.match(/const SOURCE_SUFFIX\s*=\s*'([^']*)'/) || [])[1] ?? '';
    const isLive = (html.match(/const IS_LIVE\s*=\s*(\w+)/) || [])[1] !== 'false';
    if (!streamKey) { toCache(embedUrl, null); return null; }

    const variant = `${streamKey}${quality}${suffix}`;
    const tok = parseTokens(html, variant);
    if (!tok) { toCache(embedUrl, null); return null; }

    let serverName = 'origin';
    try {
      const ks = await axios.get(`${SF}/get-stream-key/${encodeURIComponent(streamKey)}`, {
        timeout: 15000,
        headers: { 'User-Agent': UA, Referer: embedUrl },
      });
      if (ks.data && typeof ks.data === 'object') {
        if (ks.data.is_external && ks.data.external_url) {
          return toCache(embedUrl, {
            url: ks.data.external_url, variant, streamKey, serverName: 'external',
            expiresAt: tok._e ? tok._e * 1000 : null, isLive,
          });
        }
        if (ks.data.server_name) serverName = ks.data.server_name;
      }
    } catch (_) { /* fall through with 'origin' */ }

    const path = serverName === 'externalcdn' ? `/live-externalcdn/${variant}/index.m3u8`
      : serverName !== 'origin' ? `/live-cdn/${variant}/index.m3u8`
      : `/live/${variant}/index.m3u8`;

    const qs = `?_t=${tok._t}&_ta=${tok._ta || ''}&_e=${tok._e}&_s=${tok._s || ''}&_sa=${tok._sa || ''}`;
    const value = {
      url: `${SF}${path}${qs}`,
      variant,
      streamKey,
      serverName,
      isLive,
      expiresAt: tok._e ? tok._e * 1000 : null,
    };
    return toCache(embedUrl, value);
  } catch (_) {
    return null;
  }
}

/**
 * Segment bodies from the strmfree↔tiktok CDN are wrapped in a tiny WebP
 * container (`RIFF….WEBPVP8L…EXIF…`) with the real MPEG-TS starting at the
 * first 0x47 sync byte. Return the TS slice, or the buffer unchanged when it
 * already starts with 0x47 (or the marker isn't found).
 */
function stripWebpWrapper(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 512) return buf;
  if (buf[0] === 0x47) return buf;                                  // already TS
  const isRiff = buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46; // RIFF
  const isWebp = buf.length > 12 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50; // WEBP
  if (!isRiff && !isWebp) return buf;
  // Search for a genuine TS sync run (0x47 every 188 bytes, 3x in a row).
  const limit = Math.min(buf.length - 376, 4096);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) {
      return buf.subarray(i);
    }
  }
  return buf;
}

module.exports = { resolveStrmfreeStream, stripWebpWrapper, _cache };
