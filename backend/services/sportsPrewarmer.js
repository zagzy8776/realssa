'use strict';

/**
 * Sports Pre-Warmer + Dead-Source Memory — Phase 3 of the "many styles" plan.
 * =====================================================================
 * WHY THIS EXISTS
 *   Phase 2 gave us a resolver LADDER (StreamFree → Rocky → VidSrc.me → …).
 *   But a ladder only helps if the first rung is warm. When a user clicks a
 *   live match, the resolver still has to FETCH + UNPACK on the spot — and if
 *   the primary provider is mid-hiccup, that first click is slow. The big
 *   aggregators pre-resolve tomorrow's fixtures the night before so the first
 *   click is instant. This service does the same for sports.
 *
 *   It also generalises the dead-source memory. sportsStreamService has
 *   `markChannelDead` for IPTV channels, but the RESOLVER ladder (Phase 2) had
 *   no memory — a provider that 404s keeps being tried first on every click.
 *   This service keeps a shared dead-provider memory so the ladder SKIPS a
 *   provider that just failed, and the health monitor pings every provider.
 *
 * THREE JOBS
 *   1. preWarmUpcomingFixtures(pool) — resolve sources for the next ~20 live +
 *      upcoming matches so the first click hits a warm cache. Mirrors
 *      cinemaCronPrewarmer, but for sports.
 *   2. markProviderDead / isProviderDead — shared dead-provider memory for the
 *      resolver ladder (same pattern as markChannelDead, 10-min TTL).
 *   3. runProviderHealthCheck — ping every known sports provider + embed and
 *      flag the dead ones in Redis, so the ladder + frontend skip them.
 *
 * STYLE NOTE
 *   Redundancy across providers + pre-warming + dead-source memory. The
 *   "underground" completeness layer: never let a cold cache or a dead
 *   provider cost the user a blank screen.
 */

const axios = require('axios');
const redisService = require('./redisService');

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/json,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

const PREWARM_CACHE_KEY = 'sports:prewarm:last_run';
const PROVIDER_HEALTH_KEY = 'sports:provider:health';
const DEAD_PROVIDER_TTL_MS = 10 * 60 * 1000; // 10 min — same as markChannelDead

// ── Shared dead-provider memory (the resolver ladder's blind spot) ─────────
const _deadProviders = new Map(); // provider → expiry ts

function markProviderDead(provider) {
  if (!provider) return;
  _deadProviders.set(String(provider), Date.now() + DEAD_PROVIDER_TTL_MS);
  if (_deadProviders.size > 200) {
    const now = Date.now();
    for (const [p, exp] of _deadProviders) if (exp < now) _deadProviders.delete(p);
  }
}
// ── Known sports providers + embeds to health-check ────────────────────────
// Each has a probe URL. A provider is healthy when its probe answers < 400.
const SPORTS_PROVIDERS = [
  { id: 'streamfree', name: 'StreamFree',   url: 'https://strmfree.pk/api/v1/streams' },
  { id: 'rockyvideo', name: 'RockyVideo',   url: 'https://rockyvideo.st/api/events.php?limit=5' },
  { id: 'streamed',   name: 'Streamed.st',  url: 'https://streamed.st/api/matches?live=true' },
  { id: 'vidsrc_me',  name: 'VidSrc.me',    url: 'https://vidsrc.me/embed/tv/1396/1/1' },
  { id: 'autoembed',  name: 'AutoEmbed',    url: 'https://autoembed.co/tv/tmdb/1396-1-1' },
  { id: 'vidsrc_su',  name: 'VidSrc.su',    url: 'https://vidsrc.su/embed/tv/1396/1/1' },
  { id: 'vidsrc_pm',  name: 'VidSrc.pm',    url: 'https://vidsrc.pm/embed/tv/1396/1/1' },
  { id: 'multiembed', name: 'MultiEmbed',   url: 'https://multiembed.mov/?video_id=1396&tmdb=1&s=1&e=1' },
];

async function pingProvider(prov) {
  const t = Date.now();
  try {
    const res = await axios.get(prov.url, {
      headers: BROWSER_HEADERS, timeout: 8000, responseType: 'text',
      transformResponse: [d => d], maxContentLength: 2 * 1024 * 1024, maxRedirects: 5,
      validateStatus: s => s < 500,
    });
    const ms = Date.now() - t;
    const healthy = res.status >= 200 && res.status < 400;
    return { id: prov.id, name: prov.name, healthy, status: res.status, latency_ms: ms, checked_at: new Date().toISOString() };
  } catch (e) {
    return { id: prov.id, name: prov.name, healthy: false, status: e.response?.status || 0, latency_ms: Date.now() - t, error: e.message, checked_at: new Date().toISOString() };
  }
}

/**
 * Health-check every sports provider, flag the dead ones in Redis + the
 * in-process dead-provider memory. Returns the full health map.
 */
async function runProviderHealthCheck() {
  console.log('[sportsPrewarmer] Starting provider health check...');
  const results = await Promise.all(SPORTS_PROVIDERS.map(pingProvider));
  const map = {};
  for (const r of results) {
    map[r.id] = r;
    if (!r.healthy) markProviderDead(r.id);
  }
  await redisService.setCached(PROVIDER_HEALTH_KEY, map, 60 * 20).catch(() => {});
  const healthy = results.filter(r => r.healthy).length;
  console.log(`[sportsPrewarmer] Health check done — ${healthy}/${results.length} providers healthy`);
  return map;
}

/**
 * Pre-warm the source ladder for upcoming + live fixtures so the first click
 * is instant. Mirrors cinemaCronPrewarmer: fetch the next N fixtures from
 * live_matches, resolve their sources (warming the Redis cache), and record
 * run stats. Best-effort — a failed fixture never blanks the run.
 *
 * `pool` is the primary Postgres pool. Without it the run is a no-op (the
 * fixtures come from the DB).
 */
async function preWarmUpcomingFixtures(pool, limit = 20) {
  if (!pool) { console.log('[sportsPrewarmer] No pool — pre-warm skipped'); return { prewarmed: 0 }; }
  console.log(`[sportsPrewarmer] Pre-warming sources for the next ${limit} fixtures...`);
  let prewarmed = 0;
  try {
    // Live + upcoming fixtures, soonest kickoff first.
    const res = await pool.query(
      `SELECT home_team, away_team, competition, status, kickoff_at
       FROM live_matches
       WHERE status IN ('live', 'scheduled', 'IN_PLAY', 'TIMED', '1H', '2H', 'HT')
       ORDER BY kickoff_at ASC
       LIMIT $1`,
      [limit]
    );
    const fixtures = res.rows;
    if (!fixtures.length) { console.log('[sportsPrewarmer] No upcoming fixtures to pre-warm'); return { prewarmed: 0 }; }

    // Resolve sources for each fixture (warms the getMatchSources cache).
    const { getMatchSources } = require('./sportsStreamService');
    for (const f of fixtures) {
      try {
        await getMatchSources({
          home: f.home_team, away: f.away_team,
          league: f.competition, sport: 'Football',
          event: `${f.home_team} vs ${f.away_team}`,
          kickoff: f.kickoff_at,
          pool,
        });
        prewarmed++;
      } catch (e) {
        console.warn(`[sportsPrewarmer] Fixture pre-warm skip (${f.home_team} vs ${f.away_team}): ${e.message}`);
      }
    }

    const lastRunInfo = { timestamp: new Date().toISOString(), prewarmed, status: 'success', total: fixtures.length };
    await redisService.setCached(PREWARM_CACHE_KEY, lastRunInfo, 3600 * 6).catch(() => {});
    console.log(`[sportsPrewarmer] Pre-warm complete — ${prewarmed}/${fixtures.length} fixtures warmed`);
    return lastRunInfo;
  } catch (e) {
    console.error('[sportsPrewarmer] Pre-warm failed:', e.message);
    return { prewarmed: 0, error: e.message };
  }
}

/**
 * Start the pre-warm + health scheduler. Pre-warm runs every 30 min (fixtures
 * don't change that fast); health-check runs every 15 min (matches the movie
 * streamHealthMonitor cadence).
 */
function startSportsPrewarmScheduler() {
  if (startSportsPrewarmScheduler._started) return;
  startSportsPrewarmScheduler._started = true;
  const { getPrimaryPool } = require('../config/multiDb');
  const pool = getPrimaryPool();

  // Initial runs.
  runProviderHealthCheck().catch(() => {});
  preWarmUpcomingFixtures(pool).catch(() => {});

  // Health every 15 min.
  const healthTimer = setInterval(() => runProviderHealthCheck().catch(() => {}), 15 * 60 * 1000);
  healthTimer.unref?.();

  // Pre-warm every 30 min.
  const warmTimer = setInterval(() => preWarmUpcomingFixtures(getPrimaryPool()).catch(() => {}), 30 * 60 * 1000);
  warmTimer.unref?.();

  console.log('[sportsPrewarmer] ✅ Scheduler running — health check 15min, pre-warm 30min');
}

module.exports = {
  preWarmUpcomingFixtures,
  runProviderHealthCheck,
  startSportsPrewarmScheduler,
  markProviderDead,
  isProviderDead,
  SPORTS_PROVIDERS,
};

function isProviderDead(provider) {
  const key = String(provider || '');
  const exp = _deadProviders.get(key);
  if (!exp) return false;
  if (exp < Date.now()) { _deadProviders.delete(key); return false; }
  return true;
}