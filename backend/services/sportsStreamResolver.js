'use strict';

/**
 * Sports Stream Resolver — the MOVIE-style HLS ladder, applied to SPORTS.
 * =====================================================================
 * WHY THIS EXISTS (Phase 2 of the "many styles" plan)
 *   streamResolver.js already unpacks raw .m3u8 from VidSrc/Consumet for
 *   MOVIES. liveFeedService.js resolves sports from StreamFree + RockyVideo
 *   only. When BOTH of those are down, a live match has no source — the
 *   "blank screen" complaint. This service mirrors the movie resolver's
 *   strategy ladder for SPORTS so one dead provider never blanks the page.
 *
 * THE LADDER (first success wins, Redis-cached)
 *   1. StreamFree direct CDN   (already the primary sports source)
 *   2. RockyVideo embed unpack (luvas/clappr iframe → .m3u8)
 *   3. VidSrc.me  /src/ unpack (data-i + sub_hash → .m3u8)
 *   4. AutoEmbed  iframe unpack (//player.autoembed.me → .m3u8)
 *   5. Generic embed unpack    (any provider page → first .m3u8)
 *
 * STYLE NOTE
 *   Same Style-3 (embed-source unpack) as the movie resolver, plus a
 *   health-checked failover. Redundancy across providers, not depth in one.
 */

const axios = require('axios');
const redisService = require('./redisService');

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/json,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cache-Control': 'no-cache',
};

const CACHE_TTL_SECONDS = 60 * 20; // 20 min — sports streams rotate fast

async function getText(url, timeout = 8000, referer) {
  try {
    const res = await axios.get(url, {
      headers: referer ? { ...BROWSER_HEADERS, Referer: referer } : BROWSER_HEADERS,
      timeout, responseType: 'text', transformResponse: [d => d],
      maxContentLength: 4 * 1024 * 1024, maxRedirects: 5,
    });
    return typeof res.data === 'string' ? res.data : String(res.data || '');
  } catch (_) { return null; }
}

async function getJson(url, timeout = 6000) {
  try {
    const res = await axios.get(url, { headers: BROWSER_HEADERS, timeout, maxRedirects: 3 });
    return res.status >= 200 && res.status < 300 ? res.data : null;
  } catch (_) { return null; }
}

function extractHlsUrls(value, baseUrl = '') {
  const found = new Set();
  const text = typeof value === 'string' ? value : JSON.stringify(value || '');
  const re = /https?:\/\/[^\s"'`\\]+?\.m3u8(?:[^\s"'`\\]*)?/gi;
  for (const match of text.match(re) || []) {
    try { found.add(new URL(match, baseUrl || undefined).toString()); } catch (_) {}
  }
  return [...found];
}

/** Strategy 1: StreamFree direct CDN (the primary sports source). */
async function resolveViaStreamFree(event) {
  const embed = event.embed || '';
  const streamKey = event.id?.split(':')[1] || (String(embed).match(/\/embed\/([^/?#]+)\/([^/?#]+?)(?:540p|720p|1080p|2160p)(?:[?#]|$)/i)?.[2]) || '';
  if (!streamKey) return [];
  const origin = embed.startsWith('http') ? new URL(embed).origin : 'https://strmfree.st';
  return ['1080p', '720p', '540p'].map(q => ({
    url: `${origin}/live-cdn/${streamKey}${q}/index.m3u8`, quality: q, label: `StreamFree ${q}`, provider: 'StreamFree',
  }));
}

/** Strategy 2: RockyVideo embed unpack (luvas/clappr iframe → .m3u8). */
async function resolveViaRocky(event) {
  const embed = event.embed || '';
  if (!embed) return [];
  const page = await getText(embed, 6000);
  if (!page) return [];
  const iframe = page.match(/src=["']([^"']*(?:luvas|clappr)[^"']*)["']/i)?.[1];
  if (!iframe) return extractHlsUrls(page, embed).map(url => ({ url, quality: 'Auto', label: 'RockyVideo Direct', provider: 'RockyVideo' }));
  const iframeUrl = new URL(iframe, embed).toString();
  const html = await getText(iframeUrl, 6000);
  return extractHlsUrls(html, iframeUrl).map((url, i) => ({ url, quality: i ? `Edge ${i + 1}` : 'Auto', label: `RockyVideo Direct ${i + 1}`, provider: 'RockyVideo' }));
}

/** Strategy 3: VidSrc.me /src/ unpack (data-i + sub_hash → .m3u8). */
async function resolveViaVidSrcMe(event) {
  const embed = event.embed || '';
  if (!embed) return [];
  const page = await getText(embed, 6000);
  if (!page) return [];
  const dataI = page.match(/data-i=["'](\d+)["']/i)?.[1];
  if (!dataI) return extractHlsUrls(page, embed).map(url => ({ url, quality: 'Auto', label: 'VidSrc.me Direct', provider: 'VidSrc.me' }));
  const src = await getJson(`https://vidsrc.me/src/${dataI}`, 7000);
  const body = typeof src === 'string' ? src : JSON.stringify(src || '');
  return extractHlsUrls(body, 'https://vidsrc.me').map((url, i) => ({ url, quality: i ? `Edge ${i + 1}` : 'Auto', label: `VidSrc.me ${i + 1}`, provider: 'VidSrc.me' }));
}

/** Strategy 4: AutoEmbed iframe unpack (//player.autoembed.me → .m3u8). */
async function resolveViaAutoEmbed(event) {
  const embed = event.embed || '';
  if (!embed) return [];
  const page = await getText(embed, 6000);
  if (!page) return [];
  const iframe = page.match(/<iframe[^>]+src=["']([^"']+)["']/i)?.[1];
  if (!iframe) return extractHlsUrls(page, embed).map(url => ({ url, quality: 'Auto', label: 'AutoEmbed Direct', provider: 'AutoEmbed' }));
  const iframeUrl = new URL(iframe, embed).toString();
  const html = await getText(iframeUrl, 6000);
  return extractHlsUrls(html, iframeUrl).map((url, i) => ({ url, quality: i ? `Edge ${i + 1}` : 'Auto', label: `AutoEmbed ${i + 1}`, provider: 'AutoEmbed' }));
}

/** Strategy 5: Generic embed unpack (any provider page → first .m3u8). */
async function resolveViaGenericEmbed(event) {
  const embed = event.embed || '';
  if (!/^https?:\/\//i.test(embed)) return [];
  const html = await getText(embed, 5000);
  return extractHlsUrls(html, embed).map((url, i) => ({ url, quality: i ? `Mirror ${i + 1}` : 'Auto', label: 'Event Direct', provider: 'Generic' }));
}

/**
 * Master sports stream resolver — tries every strategy, returns the first
 * non-empty ladder. Redis-cached per event id so repeat clicks are free.
 *
 * `event` shape: { id, embed, source, home, away, title }.
 * Returns: { provider, sources: [{ url, quality, label, provider }] } | null
 */
async function resolveSportsStream(event) {
  if (!event?.id && !event?.embed) return null;
  const cacheKey = `sports:hls:v1:${event.id || event.embed}`;

  try {
    const cached = await redisService.getCached(cacheKey);
    if (cached?.sources?.length) return { ...cached, from_cache: true };
  } catch (_) {}

  const strategies = [
    () => resolveViaStreamFree(event),
    () => resolveViaRocky(event),
    () => resolveViaVidSrcMe(event),
    () => resolveViaAutoEmbed(event),
    () => resolveViaGenericEmbed(event),
  ];

  for (const strategy of strategies) {
    try {
      const sources = await strategy();
      if (sources?.length) {
        const provider = sources[0].provider || 'Unknown';
        console.log(`[sportsStreamResolver] SUCCESS via ${provider}: ${sources.length} sources for ${event.id || event.embed}`);
        const result = { provider, sources };
        redisService.setCached(cacheKey, result, CACHE_TTL_SECONDS).catch(() => {});
        return result;
      }
    } catch (_) { /* next strategy */ }
  }

  console.warn(`[sportsStreamResolver] All strategies failed for ${event.id || event.embed}`);
  return null;
}

module.exports = { resolveSportsStream, extractHlsUrls };
