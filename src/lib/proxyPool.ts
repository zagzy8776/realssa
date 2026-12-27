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
}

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

async function getBestProxy(): Promise<{ ipPort: string } | null> {
  const now = Date.now();
  if (_pool.length === 0 || now - _lastFetch > POOL_REFRESH_MS) {
    const persisted = loadPersistedPool();
    _pool = persisted && persisted.length > 0 ? persisted : await fetchPool();
    _lastFetch = now;
    _poolIdx = 0;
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

export async function proxyStreamUrl(url: string): Promise<string> {
  if (!url) return url;
  if (url.includes('/api/sports/proxy-stream')) return url;
  if (!/^https?:\/\//i.test(url)) return url;

  // Our own backend proxy is the single source of truth for playback:
  //   • rewrites child playlist / segment URLs so HLS resolves through us
  //   • strips the AES-128 `#EXT-X-KEY` "license" and returns DECRYPTED MPEG-TS
  //   • adds CORS headers
  // A raw external forward proxy returns the playlist untouched (key + IV
  // still inside), so the player has to fetch a key host that is usually
  // http-only / CORS-blocked. Always route through the backend for playback.
  return `${BACKEND_PROXY_PREFIX}${encodeURIComponent(url)}`;
}

export async function refreshProxyPool(): Promise<void> {
  _pool = await fetchPool();
  _lastFetch = Date.now();
  _poolIdx = 0;
}

export function getProxyPoolStatus() {
  return {
    poolSize: _pool.length,
    lastFetch: _lastFetch,
    currentIndex: _poolIdx,
  };
}