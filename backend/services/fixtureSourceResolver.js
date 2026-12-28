/**
 * fixtureSourceResolver — the "smartness" layer for video that actually plays.
 *
 * WHY: the TV/Sports feed bakes signed strmfree URLs into the payload at BUILD
 * time. Those `_t/_ta/_e/_s/_sa` tokens expire (minutes), and the feed is cached
 * — so by the time a user clicks a match the signed `.m3u8` answers 403 and
 * nothing plays. There was also no way to re-resolve on click.
 *
 * This module resolves a fixture's playable sources FRESH, at request time:
 *   1. fresh signed strmfree manifest (re-resolved from the embed, not cached stale)
 *   2. fresh rockyvideo direct HLS (re-walked from the embed)
 *   3. the IPTV/broadcaster channel ladder from match-sources
 *   4. any cached direct `.m3u8` the caller already had
 * …deduped and ranked HLS-first, fixture-locked sources ahead of channels.
 *
 * Short cache (~30s) so repeated clicks don't hammer upstreams but a token is
 * never served past its life.
 */
const redisService = require('./redisService');

const CACHE_PREFIX = 'fixture:streams:v1:';
const CACHE_TTL_MS = 30 * 1000;

const isHls = (u) => typeof u === 'string' && /\.m3u8/i.test(u);

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const s of list) {
    const u = s?.url;
    if (!u || seen.has(u)) continue;
    seen.add(u);
    out.push(s);
  }
  return out;
}

/** Resolve strmfree + rockyvideo + IPTV for one fixture, fresh. */
async function resolveFixtureStreams({ home, away, league, sport, event, kickoff, pool, existing = [] }) {
  const key = CACHE_PREFIX + JSON.stringify([home || '', away || '', kickoff || ''])
    .replace(/[^a-zA-Z0-9:|,-]/g, '_').slice(0, 180);

  try {
    const hit = await redisService.getCached(key);
    if (hit && Array.isArray(hit.directSources)) return hit;
  } catch (_) {}

  const out = [];
  const add = (url, label, quality, sourceTier, exact) => {
    if (!url || !/^https?:\/\//i.test(url)) return;
    out.push({ url, label, quality: quality || 'Auto', sourceTier: sourceTier || 'channel', exact: !!exact });
  };

  // 1) Fresh via match-sources (IPTV ladder + event embeds, already live-probed).
  let matchSources = null;
  try {
    const sportsStreamService = require('./sportsStreamService');
    matchSources = await sportsStreamService.getMatchSources({
      home, away, league, sport, event, kickoff, pool,
    });
  } catch (_) {}

  // Fixture-locked embeds → re-resolve to fresh signed/direct HLS at request time.
  const embeds = [];
  if (matchSources?.exactEmbedUrl) embeds.push(matchSources.exactEmbedUrl);
  for (const s of Array.isArray(matchSources?.exactServers) ? matchSources.exactServers : []) {
    if (s?.url) embeds.push(s.url);
  }
  for (const e of Array.isArray(matchSources?.eventEmbeds) ? matchSources.eventEmbeds : []) {
    if (e?.url) embeds.push(e.url);
  }

  const strmfreeResolver = require('./strmfreeResolver');
  const sportsStreamService = require('./sportsStreamService');
  await Promise.all(embeds.map(async (src) => {
    try {
      if (/strmfree\./i.test(src)) {
        const hit = await strmfreeResolver.resolveStrmfreeStream(src);
        if (hit?.url) add(hit.url, 'StreamFree (fresh)', '1080p', 'event', true);
      } else if (/rockyvideo\.|luvas\.click/i.test(src)) {
        const arr = await sportsStreamService._test.resolveRockyVideoStream(src);
        for (const s of arr || []) add(s.url, s.label || 'RockyVideo (fresh)', s.quality, 'event', true);
      }
    } catch (_) {}
  }));

  // 2) The probe-verified channel/event ladder from match-sources (already
  //    synonymously ordered — alive first).
  for (const s of Array.isArray(matchSources?.directSources) ? matchSources.directSources : []) {
    add(s.url, s.label || 'Channel', s.quality, s.sourceTier || 'channel', s.exact);
  }

  // 3) Anything the caller already held (still useful if upstream is down).
  for (const s of existing) add(s?.url, s?.label || 'Cached', s?.quality, s?.sourceTier, s?.exact);

  // Rank: HLS-first, fixture-locked (event) before channel/generic.
  const rank = (s) => (s.exact ? 0 : (s.sourceTier === 'event' ? 1 : s.sourceTier === 'team' ? 2 : 3));
  const ordered = dedupe(out).sort((a, b) => {
    const ha = isHls(a.url) ? 0 : 1, hb = isHls(b.url) ? 0 : 1;
    if (ha !== hb) return ha - hb;
    return rank(a) - rank(b);
  });

  const result = {
    directSources: ordered,
    exactEmbedUrl: matchSources?.exactEmbedUrl || embeds[0] || null,
    matchLive: matchSources?.matchLive ?? null,
    matchStatus: matchSources?.matchStatus ?? null,
    updatedAt: new Date().toISOString(),
  };
  try { redisService.setCached(key, result, Math.floor(CACHE_TTL_MS / 1000)).catch(() => {}); } catch (_) {}
  return result;
}

module.exports = { resolveFixtureStreams, isHls };
