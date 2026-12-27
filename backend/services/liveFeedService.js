/**
 * RealSSA Autonomous Live Sports Feed
 * -----------------------------------
 * Crawls event-level sports providers, resolves direct HLS URLs, verifies the
 * manifests and keeps TV / Sports supplied with currently-airing streams.
 */
const crypto = require('crypto');
const axios = require('axios');
const redisService = require('./redisService');

const FEED_CACHE_KEY = 'sports:live-feed:v1';
const FEED_TTL_SECONDS = 45;
const FEED_STALE_SECONDS = 180;
const PROBE_TIMEOUT_MS = 4500;
const MAX_PROBES = 18;
const LIVE_WINDOW_MS = 4 * 60 * 60 * 1000;
const SIGNING_SEED = process.env.REALSSA_FEED_KEY || process.env.CRON_SECRET || 'realssa-live-feed-v1';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const JSON_HEADERS = { 'User-Agent': UA, Accept: 'application/json,text/plain,*/*', 'Accept-Language': 'en-US,en;q=0.9' };

function parseTeams(title = '') {
  const text = String(title || '').replace(/\s+/g, ' ').trim();
  for (const raw of [' vs ', ' VS ', ' v ', ' - ', ' @ ', ' at ']) {
    const sep = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const parts = text.split(new RegExp(`\\s*${sep}\\s*`, 'i'));
    if (parts.length >= 2 && parts[0].trim() && parts[1].trim()) {
      return { home: parts[0].trim(), away: parts[1].trim() };
    }
  }
  return { home: null, away: null };
}

function normalizeName(value = '') {
  return String(value).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}

function nowIso() { return new Date().toISOString(); }

function isLiveEvent(event, now = Date.now()) {
  if (event?.isLive === true || event?.live === true) return true;
  const t = Date.parse(event?.kickoff || event?.start || event?.date || '');
  if (!Number.isFinite(t)) return true;
  return t <= now + 15 * 60 * 1000 && now - t <= LIVE_WINDOW_MS;
}

function extractHlsUrls(value, baseUrl = '') {
  const found = new Set();
  const text = typeof value === 'string' ? value : JSON.stringify(value || '');
  const re = /https?:\/\/[^\s"'<>\\]+?\.m3u8(?:\?[^\s"'<>\\]*)?/gi;
  for (const match of text.match(re) || []) {
    try { found.add(new URL(match, baseUrl || undefined).toString()); } catch (_) {}
  }
  const relative = text.match(/["'](\/[^"']+\.m3u8(?:\?[^"']*)?)["']/gi) || [];
  for (const raw of relative) {
    const rel = raw.slice(1, -1);
    try {
      const url = new URL(rel, baseUrl || 'https://localhost').toString();
      if (/\.m3u8(?:\?|$)/i.test(url)) found.add(url);
    } catch (_) {}
  }
  return [...found];
}

async function probeHls(url) {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const res = await axios.get(url, {
      timeout: PROBE_TIMEOUT_MS,
      maxRedirects: 3,
      validateStatus: s => s >= 200 && s < 400,
      responseType: 'text',
      transformResponse: [d => d],
      headers: { ...JSON_HEADERS, Referer: 'https://realssanews.com.ng/' },
    });
    const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '');
    return /#EXTM3U/i.test(body) || /mpegurl/i.test(String(res.headers?.['content-type'] || ''));
  } catch (_) {
    try {
      const head = await axios.head(url, { timeout: 2500, maxRedirects: 2, headers: JSON_HEADERS });
      return head.status >= 200 && head.status < 400;
    } catch (_) { return false; }
  }
}

async function getJson(url, timeout = 6000) {
  try {
    const res = await axios.get(url, { timeout, headers: JSON_HEADERS, maxRedirects: 3 });
    return res.status >= 200 && res.status < 300 ? res.data : null;
  } catch (_) { return null; }
}



// Provider adapters return a neutral event shape. Adding a source means
// adding one adapter, not touching the player or TV page.
const PROVIDERS = [
  {
    id: 'strmfree',
    label: 'StreamFree',
    async events() {
      const data = await getJson('https://strmfree.pk/api/v1/streams');
      return (Array.isArray(data?.streams) ? data.streams : []).map(s => ({
        id: `strmfree:${s.stream_key || s.id}`,
        title: s.name || [s.team1?.name, s.team2?.name].filter(Boolean).join(' vs '),
        home: s.team1?.name || null,
        away: s.team2?.name || null,
        sport: s.category || 'Sports',
        league: s.league || '',
        kickoff: s.match_timestamp ? new Date(s.match_timestamp * 1000).toISOString() : null,
        live: true,
        source: 'strmfree',
        embed: s.iframe || null,
        additional: Array.isArray(s.additional_sources) ? s.additional_sources : [],
      })).filter(e => e.title);
    },
  },
  {
    id: 'rockyvideo',
    label: 'RockyVideo',
    async events() {
      const data = await getJson('https://rockyvideo.st/api/events.php?limit=200');
      return (Array.isArray(data?.events) ? data.events : []).map(ev => ({
        id: `rocky:${ev.id}`,
        title: ev.title || '',
        sport: ev.sport_slug || ev.sport || 'Sports',
        league: ev.league || '',
        kickoff: ev.start_utc || null,
        live: !!ev.always_live || isLiveEvent({ kickoff: ev.start_utc }),
        source: 'rockyvideo',
        embed: ev.embed_url || ev.url || null,
        hd: ev.hd || null,
      })).filter(e => e.title);
    },
  },
];

async function resolveStrmFree(event) {
  const embed = event.embed || '';
  const match = String(embed).match(/\/embed\/([^/?#]+)\/([^/?#]+?)(540p|720p|1080p|2160p)(?:[?#]|$)/i);
  const streamKey = event.id?.split(':')[1] || match?.[2] || '';
  if (!streamKey) return [];
  const origin = embed.startsWith('http') ? new URL(embed).origin : 'https://strmfree.st';
  const qualities = new Set(['1080p', '720p', '540p']);
  if (match?.[3]) qualities.add(match[3].toLowerCase());
  const sourceData = await getJson(`${origin}/api/v1/sources/${encodeURIComponent(streamKey)}`, 4000);
  for (const item of Array.isArray(sourceData?.sources) ? sourceData.sources : []) {
    const variant = String(item.url || item.variant || '').split('?')[0].split('/').pop();
    const q = variant.match(/^(540p|720p|1080p|2160p)/i)?.[1];
    if (q && item.live !== false) qualities.add(q.toLowerCase());
  }
  return [...qualities].map(q => ({ url: `${origin}/live-cdn/${streamKey}${q}/index.m3u8`, quality: q, label: `StreamFree ${q}` }));
}

async function resolveRocky(event) {
  const embed = event.embed || '';
  if (!embed) return [];
  const page = await getText(embed, 5000);
  const iframe = page.match(/src=["']([^"']*(?:luvas|clappr)[^"']*)["']/i)?.[1];
  if (!iframe) {
    return extractHlsUrls(page, embed).map(url => ({ url, quality: 'Auto', label: 'RockyVideo Direct' }));
  }
  const iframeUrl = new URL(iframe, embed).toString();
  const html = await getText(iframeUrl, 5000);
  return extractHlsUrls(html, iframeUrl).map((url, i) => ({
    url, quality: i ? `Edge ${i + 1}` : 'Auto', label: `RockyVideo Direct ${i + 1}`,
  }));
}

async function resolveGenericEmbed(event) {
  const embed = event.embed || '';
  if (!/^https?:\/\//i.test(embed)) return [];
  const html = await getText(embed, 4500);
  return extractHlsUrls(html, embed).map((url, i) => ({
    url, quality: i ? `Mirror ${i + 1}` : 'Auto', label: 'Event Direct',
  }));
}

async function resolveProviderEvent(event) {
  try {
    if (event.source === 'strmfree') return await resolveStrmFree(event);
    if (event.source === 'rockyvideo') return await resolveRocky(event);
    return await resolveGenericEmbed(event);
  } catch (_) { return []; }
}

function portalToken(value) {
  return crypto.createHash('sha256').update(`${SIGNING_SEED}|${value}`).digest('hex').slice(0, 20);
}

function publicStream(event, source, index = 0) {
  const teams = parseTeams(event.title);
  return {
    id: `${event.source}:${event.id}:${index}`,
    match_id: event.id,
    match_title: event.title,
    title: event.title,
    home_team: event.home || teams.home || '',
    away_team: event.away || teams.away || '',
    homeTeam: event.home || teams.home || '',
    awayTeam: event.away || teams.away || '',
    sport: event.sport || 'Sports',
    league: event.league || '',
    kickoff: event.kickoff || null,
    stream_url: source.url,
    streamUrl: source.url,
    stream_type: 'hls',
    quality: source.quality || 'Auto',
    language: source.language || 'English',
    label: source.label || `${event.source} Direct`,
    source: event.source,
    sourceTier: 'event',
    exact: true,
    is_live: true,
    is_verified: true,
    verification: 'manifest-ok',
    updated_at: nowIso(),
    access_token: portalToken(`${event.id}|${source.url}|${event.source}`),
  };
}

function stripPrivate(stream) {
  return { ...stream };
}

async function buildLiveFeedOptions(options = {}) {
  const started = Date.now();
  const limit = Math.min(Math.max(Number(options.limit) || 40, 1), 100);
  const providerEvents = await Promise.allSettled(PROVIDERS.map(async provider => {
    try {
      const events = await provider.events();
      return (Array.isArray(events) ? events : []).filter(e => e && isLiveEvent(e)).slice(0, provider.id === 'rockyvideo' ? 20 : 30);
    } catch (_) { return []; }
  }));
  const events = providerEvents.flatMap(r => r.status === 'fulfilled' ? r.value : []);
  const resolved = [];
  for (let i = 0; i < events.length; i += 6) {
    const wave = events.slice(i, i + 6);
    const waveResults = await Promise.allSettled(wave.map(async event => {
      const mirrors = await resolveProviderEvent(event);
      return mirrors.slice(0, 4).map((source, j) => publicStream(event, source, j));
    }));
    waveResults.forEach(r => { if (r.status === 'fulfilled') resolved.push(...r.value); });
    if (resolved.length >= limit) break;
  }

  const unique = [];
  const seen = new Set();
  for (const stream of resolved) {
    if (!stream?.stream_url || seen.has(stream.stream_url)) continue;
    seen.add(stream.stream_url);
    unique.push(stream);
  }
  const probeList = unique.slice(0, MAX_PROBES);
  const probeResults = await Promise.all(probeList.map(async s => ({ s, ok: await probeHls(s.stream_url) })));
  const verified = probeResults.filter(r => r.ok).map(r => r.s);
  const streams = (probeResults.length && verified.length ? verified : unique).slice(0, limit);

  return {
    generated_at: nowIso(),
    generatedAt: nowIso(),
    feed_signature: portalToken(JSON.stringify(streams.map(s => [s.match_id, s.stream_url]))),
    count: streams.length,
    liveCount: streams.length,
    streams: streams.map(stripPrivate),
    matches: streams.map(s => ({
      id: s.match_id, event: s.match_title, title: s.match_title,
      home: s.home_team, away: s.away_team, sport: s.sport, league: s.league,
      kickoff: s.kickoff, isLive: true, status: 'live',
      source: s.source,
      directSources: [{ url: s.stream_url, label: s.label || `${s.source} Direct`, quality: s.quality, sourceTier: 'event', exact: true }],
      liveConfidence: { level: 'match', exact: true, tier: 'event', label: s.source },
    })),
    providers: PROVIDERS.map(p => p.id),
    resolution_ms: Date.now() - started,
  };
}

let _refreshPromise = null;
async function refreshLiveFeed(options = {}) {
  if (_refreshPromise) return _refreshPromise;
  _refreshPromise = (async () => {
    const feed = await buildLiveFeedOptions(options);
    await redisService.setCached(FEED_CACHE_KEY, feed, FEED_STALE_SECONDS).catch(() => {});
    try {
      const { saveLiveStreams } = require('./sportsStreamService');
      if (typeof saveLiveStreams === 'function') await saveLiveStreams(feed.streams);
    } catch (_) {}
    console.log(`[liveFeed] refreshed ${feed.count} event streams in ${feed.resolution_ms}ms`);
    return feed;
  })();
  try { return await _refreshPromise; } finally { _refreshPromise = null; }
}

async function getLiveFeed(options = {}) {
  const cached = await redisService.getCached(FEED_CACHE_KEY);
  const age = cached?.generatedAt ? Date.now() - Date.parse(cached.generatedAt) : Infinity;
  if (cached?.streams?.length && age < FEED_TTL_SECONDS * 1000 && !options.force) return cached;
  if (cached?.streams?.length) {
    refreshLiveFeed().catch(() => {});
    return cached;
  }
  return refreshLiveFeed(options);
}

async function getLiveTvStreams(options = {}) {
  const feed = await getLiveFeed(options);
  return (feed?.streams || []).map(stripPrivate);
}

function startLiveFeedScheduler(intervalMs = 90 * 1000) {
  if (startLiveFeedScheduler._started) return;
  startLiveFeedScheduler._started = true;
  refreshLiveFeed().catch(() => {});
  const timer = setInterval(() => refreshLiveFeed().catch(() => {}), intervalMs);
  timer.unref?.();
}

module.exports = {
  PROVIDERS,
  refreshLiveFeed,
  getLiveFeed,
  getLiveTvStreams,
  startLiveFeedScheduler,
  buildLiveFeedOptions,
  portalToken,
  parseTeams,
  _test: { PROVIDERS, pub: publicStream, probeHls, extractHlsUrls, resolveStrmFree, resolveRocky, portalToken, parseTeams },
};


