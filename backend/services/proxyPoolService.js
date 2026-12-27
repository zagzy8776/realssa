/**
 * Proxy Pool Service
 * ===================
 * Maintains a self-healing pool of CORS proxies for HLS streaming.
 *
 * How it works:
 *   1. Scrapes public proxy lists (free-proxy-list.net, geonode, proxy-list.download)
 *   2. Tests each proxy against real IPTV .m3u8 streams
 *   3. Ranks by speed + reliability
 *   4. Stores the healthy pool in Redis
 *   5. Frontend fetches the pool and fails over between proxies automatically
 *
 * Proxy sources (all public, free lists):
 *   • https://free-proxy-list.net/        (anonymous HTTPS proxies)
 *   • https://www.proxy-list.download/api/v1/get?type=https
 *   • https://www.geonode.com/free-proxy-list/
 *   • https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt
 *   • https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/http.txt
 *   • https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt
 *   • https://raw.githubusercontent.com/roosterkid/openproxylist/main/HTTPS_RAW.txt
 */

const axios = require('axios');
const redisService = require('./redisService');

// ── Config ────────────────────────────────────────────────────────────────────
const POOL_CACHE_KEY = 'proxy:pool:v1';
const POOL_TTL = 5 * 60;             // Refresh pool every 5 min
const PROBE_TIMEOUT_MS = 8000;       // 8s per proxy probe
const PROBE_CONCURRENCY = 10;        // Test 10 proxies at a time
const MAX_POOL_SIZE = 30;            // Keep top 30 fastest proxies
const MIN_POOL_SIZE = 5;             // Warn if pool drops below this
const PROXY_TEST_URL = 'http://85.237.89.160:9590/usa-s/ESPN-2-HD/index.m3u8';  // Known-alive IPTV stream to test against

// Known public proxy list URLs (free, no API key required)
const PROXY_LIST_SOURCES = [
  { url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt', parser: 'ip:port' },
  { url: 'https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/http.txt', parser: 'ip:port' },
  { url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt', parser: 'ip:port' },
  { url: 'https://raw.githubusercontent.com/roosterkid/openproxylist/main/HTTPS_RAW.txt', parser: 'ip:port' },
  { url: 'https://raw.githubusercontent.com/rdavydov/proxy-list/main/proxies/http.txt', parser: 'ip:port' },
  { url: 'https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-http.txt', parser: 'ip:port' },
];

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// ── In-memory pool (fallback when Redis is unavailable) ───────────────────────
let _memoryPool = [];
// ── Scrape proxies from public lists ──────────────────────────────────────────
async function scrapeProxyLists() {
  const allIps = new Set();
  const errors = [];

  for (const source of PROXY_LIST_SOURCES) {
    try {
      const res = await axios.get(source.url, {
        timeout: 10000,
        headers: { 'User-Agent': USER_AGENT },
      });
      if (!res.data) continue;

      const lines = String(res.data).split('\n').map(l => l.trim()).filter(Boolean);
      let count = 0;

      for (const line of lines) {
        if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:\d{2,5}$/.test(line)) {
          allIps.add(line);
          count++;
        }
      }

      console.log(`[ProxyPool] Scraped ${count} proxies from ${source.url}`);
    } catch (err) {
      errors.push(`${source.url}: ${err.message}`);
    }
  }

  if (allIps.size === 0) {
    console.warn(`[ProxyPool] No proxies scraped! Errors: ${errors.join('; ')}`);
  } else {
    console.log(`[ProxyPool] Total unique proxies scraped: ${allIps.size}`);
  }

  return [...allIps];
}

// ── Test if a proxy can actually stream an .m3u8 ──────────────────────────────
async function testProxy(ipPort, timeoutMs = PROBE_TIMEOUT_MS) {
  const start = Date.now();
  try {
    const host = ipPort.split(':')[0];
    const port = parseInt(ipPort.split(':')[1], 10);

    const res = await axios.get(PROXY_TEST_URL, {
      proxy: { host, port, protocol: 'http' },
      timeout: timeoutMs,
      responseType: 'arraybuffer',
      headers: { 'User-Agent': USER_AGENT, 'Accept': '*/*' },
      validateStatus: s => s >= 200 && s < 400,
      maxRedirects: 0,
    });

    const latency = Date.now() - start;
    const body = Buffer.from(res.data).slice(0, 256).toString('utf8');
    const isHls = body.includes('#EXTM3U');

    if (res.status >= 200 && res.status < 400 && isHls) {
      return { alive: true, latency, status: res.status };
    }

    return { alive: false, latency, status: res.status, reason: 'no-htm3u' };
  } catch (err) {
    return { alive: false, latency: Date.now() - start, status: 0, reason: err.code || err.message };
  }
}
// ── Build the ranked pool ─────────────────────────────────────────────────────
async function refreshPool() {
  console.log('[ProxyPool] 🔄 Refreshing proxy pool...');
  const t0 = Date.now();

  const candidates = await scrapeProxyLists();
  if (candidates.length === 0) {
    console.warn('[ProxyPool] No proxies scraped — keeping existing pool');
    return _memoryPool;
  }

  const results = [];
  const batches = [];
  for (let i = 0; i < candidates.length; i += PROBE_CONCURRENCY) {
    batches.push(candidates.slice(i, i + PROBE_CONCURRENCY));
  }

  let tested = 0;
  for (const batch of batches) {
    const batchResults = await Promise.allSettled(
      batch.map(ipPort => testProxy(ipPort))
    );
    for (let i = 0; i < batch.length; i++) {
      const res = batchResults[i];
      if (res.status === 'fulfilled' && res.value.alive) {
        results.push({
          ipPort: batch[i],
          latency: res.value.latency,
          testedAt: new Date().toISOString(),
        });
      }
    }
    tested += batch.length;
    if (batches.length > 1) await new Promise(r => setTimeout(r, 200));
  }

  results.sort((a, b) => a.latency - b.latency);
  const pool = results.slice(0, MAX_POOL_SIZE);

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`[ProxyPool] ✅ Pool refreshed: ${pool.length}/${tested} proxies alive in ${elapsed}s`);
  if (pool.length < MIN_POOL_SIZE) {
    console.warn(`[ProxyPool] ⚠️ Pool small (${pool.length}) — streams may be slow`);
  }

  _memoryPool = pool;
  try {
    await redisService.setCached(POOL_CACHE_KEY, pool, POOL_TTL);
  } catch (_) {}

  return pool;
}

// ── Get the current pool ──────────────────────────────────────────────────────
async function getPool() {
  try {
    const cached = await redisService.getCached(POOL_CACHE_KEY);
    if (Array.isArray(cached) && cached.length >= MIN_POOL_SIZE) {
      return cached;
    }
  } catch (_) {}

  if (_memoryPool.length >= MIN_POOL_SIZE) return _memoryPool;
  return refreshPool();
}

// ── Get pool status summary ───────────────────────────────────────────────────
async function getPoolStatus() {
  const pool = await getPool();
  const fastest = pool.length > 0
    ? { ipPort: pool[0].ipPort, latency: pool[0].latency }
    : null;
  const avgLatency = pool.length > 0
    ? Math.round(pool.reduce((s, p) => s + p.latency, 0) / pool.length)
    : 0;

  return {
    healthy: pool.length >= MIN_POOL_SIZE,
    total: pool.length,
    minHealthy: MIN_POOL_SIZE,
    maxPool: MAX_POOL_SIZE,
    fastest,
    avgLatencyMs: avgLatency,
    updatedAt: new Date().toISOString(),
  };
}

// ── Mark a proxy as dead (remove from pool) ───────────────────────────────────
async function markProxyDead(ipPort) {
  if (!ipPort) return;
  _memoryPool = _memoryPool.filter(p => p.ipPort !== ipPort);
  try {
    const pool = await getPool();
    const filtered = pool.filter(p => p.ipPort !== ipPort);
    await redisService.setCached(POOL_CACHE_KEY, filtered, POOL_TTL);
  } catch (_) {}
}

// ── Manual proxy test endpoint (for debugging) ────────────────────────────────
async function manualTestProxy(ipPort) {
  return testProxy(ipPort, 15000);
}

// ── Init: auto-refresh on a schedule ──────────────────────────────────────────
let _refreshTimer = null;
function init(intervalMs = POOL_TTL * 1000) {
  refreshPool().catch(err => {
    console.error('[ProxyPool] Initial refresh failed:', err.message);
  });

  _refreshTimer = setInterval(() => {
    refreshPool().catch(err => {
      console.error('[ProxyPool] Scheduled refresh failed:', err.message);
    });
  }, intervalMs);

  console.log(`[ProxyPool] Initialized — refreshing every ${Math.round(intervalMs / 1000)}s`);
}

function shutdown() {
  if (_refreshTimer) {
    clearInterval(_refreshTimer);
    _refreshTimer = null;
  }
}

module.exports = {
  init, shutdown,
  refreshPool, getPool, getPoolStatus,
  markProxyDead, manualTestProxy,
  scrapeProxyLists, testProxy,
  CONFIG: {
    POOL_CACHE_KEY, POOL_TTL, PROBE_TIMEOUT_MS,
    PROBE_CONCURRENCY, MAX_POOL_SIZE, MIN_POOL_SIZE,
    PROXY_TEST_URL, PROXY_LIST_SOURCES,
  },
};
