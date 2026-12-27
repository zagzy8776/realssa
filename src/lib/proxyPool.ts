/**
 * Proxy Pool — Frontend Client
 * =============================
 * Fetches the self-healing proxy pool from the backend and provides
 * automatic failover for HLS stream URLs.
 *
 * How it works:
 *   1. Fetches the ranked proxy list from GET /api/proxy/pool
 *   2. Keeps a local cache (refreshed every 5 min)
 *   3. proxyStreamUrl() wraps a stream URL through the best available proxy
 *   4. If a proxy fails mid-stream, markProxyDead() reports it and the
 *      next call auto-picks the next best proxy
 *   5. Falls back to the backend's own /api/sports/proxy-stream when
 *      no external proxy is available
 */

import { apiUrl, API_BASE_URL } from './api-base';

interface PoolProxy {
  ipPort: string;
  latency: number;
}

interface PoolResponse {
  success: boolean;
  pool: PoolProxy[];
  count: number;
}

let _pool: PoolProxy[] = [];
let _poolIdx = 0;
let _lastFetch = 0;
const POOL_REFRESH_MS = 5 * 60 * 1000;
const PROXY_PROBE_TIMEOUT_MS = 4000;
const LOCAL_STORAGE_KEY = 'realssa_proxy_pool';
const BACKEND_PROXY_PREFIX = `${API_BASE_URL}/api/sports/proxy-stream?url=`;
// ── Load/save pool to localStorage for instant-on across page loads ──
function persistPool(pool: PoolProxy[]) {
  try { localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify({ pool, at: Date.now() })); }
  catch { /* storage full */ }
}

function loadPersistedPool(): PoolProxy[] | null {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.pool) || !parsed?.at) return null;
    if (Date.now() - parsed.at > 10 * 60 * 1000) return null;
    return parsed.pool;
  } catch { return null; }
}

// ── Fetch the proxy pool from backend ──
async function fetchPool(): Promise<PoolProxy[]> {
  try {
    const res = await fetch(apiUrl('/api/proxy/pool'), {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`Pool API ${res.status}`);
    const data: PoolResponse = await res.json();
    if (data.success && Array.isArray(data.pool) && data.pool.length > 0) {
      persistPool(data.pool);
      return data.pool;
    }
    return [];
  } catch (err) {
    console.warn('[ProxyPool] Failed to fetch pool:', err);
    return [];
  }
// ── Quick-probe a proxy to see if it's still alive ──
async function probeProxy(ipPort: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROXY_PROBE_TIMEOUT_MS);
  try {
    const testUrl = `${API_BASE_URL}/api/proxy/test?ipPort=${encodeURIComponent(ipPort)}`;
    const res = await fetch(testUrl, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.alive === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ── Get the best available proxy from the pool ──
async function getBestProxy(): Promise<{ ipPort: string } | null> {
  const now = Date.now();

  if (_pool.length === 0 || now - _lastFetch > POOL_REFRESH_MS) {
    const persisted = loadPersistedPool();
    _pool = persisted && persisted.length > 0 ? persisted : await fetchPool();
    _lastFetch = now;
    _poolIdx = 0;
  }

// ── Report a proxy as dead (remove from local pool + notify backend) ──
async function markProxyDead(ipPort: string) {
  console.log(`[ProxyPool] Marking proxy dead: ${ipPort}`);

  _pool = _pool.filter(p => p.ipPort !== ipPort);
  persistPool(_pool);

  try {
    await fetch(apiUrl('/api/proxy/pool/mark-dead'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ipPort }),
    });
  } catch { /* silent */ }
}

// ── Proxy a stream URL through the best available proxy ──
// Returns a URL routed through a working proxy, or falls back to
// the backend's own /api/sports/proxy-stream when no external proxy works.
export async function proxyStreamUrl(url: string): Promise<string> {
  if (!url) return url;
  if (url.includes('/api/sports/proxy-stream')) return url;
  if (!/^https?:\/\//i.test(url)) return url;

  const proxy = await getBestProxy();
  if (proxy) {
    const proxied = `http://${proxy.ipPort}/${encodeURIComponent(url)}`;
    console.log(`[ProxyPool] Using proxy ${proxy.ipPort} for stream`);
    return proxied;
  }

  const fallback = `${BACKEND_PROXY_PREFIX}${encodeURIComponent(url)}`;
  console.log(`[ProxyPool] No external proxy — using backend fallback`);
  return fallback;
}

// ── Force a fresh pool fetch ──
export async function refreshProxyPool(): Promise<void> {
  _pool = await fetchPool();
  _lastFetch = Date.now();
  _poolIdx = 0;
}

// ── Get pool status for debugging ──
export function getProxyPoolStatus() {
  return {
    poolSize: _pool.length,
    lastFetch: _lastFetch,
    currentIndex: _poolIdx,
  };
}
  if (_pool.length === 0) return null;

  const startIdx = _poolIdx;
  let attempts = 0;
  while (attempts < _pool.length) {
    const candidate = _pool[_poolIdx % _pool.length];
    attempts++;
    _poolIdx = (_poolIdx + 1) % _pool.length;

    const alive = await probeProxy(candidate.ipPort);
    if (alive) return { ipPort: candidate.ipPort };
  }

  _pool = [];
  _lastFetch = 0;
  return null;
}
}