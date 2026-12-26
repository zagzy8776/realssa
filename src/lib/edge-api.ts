/**
 * Edge-Optimized API Module
 * Designed for African/European users with parallel fetching and smart caching
 *
 * IMPORTANT: All fetch calls must use ABSOLUTE URLs (https://realssanews.com.ng/...)
 * Relative paths like '/api/foo' break inside the Android Capacitor WebView because
 * they resolve to capacitor://localhost/api/foo instead of the real server.
 */

import { API_BASE_URL } from './api-base';

// Absolute base URL for all API calls — works in both web browser and Capacitor native app.
// Delegates to the shared API origin (api.realssanews.com.ng) instead of the
// bare www host, which does not serve /api/* directly.
const BASE_URL = API_BASE_URL;

// Cache configuration for different data types.
// TTL = how long data is considered fresh.
// staleWhileRevalidate = how long we serve stale data while revalidating in background.
// After TTL + staleWhileRevalidate, the entry is fully expired and must be refetched.
const CACHE_CONFIG = {
  headlines: { ttl: 30_000, staleWhileRevalidate: 60_000 },      // 30s fresh, 60s stale window
  liveScores: { ttl: 15_000, staleWhileRevalidate: 30_000 },     // 15s fresh, 30s stale window
  newsFeed: { ttl: 60_000, staleWhileRevalidate: 120_000 },      // 1min fresh, 2min stale window
  static: { ttl: 120_000, staleWhileRevalidate: 300_000 },       // 2min fresh, 5min stale window
};

// In-memory cache with strict stale-while-revalidate.
// Entries are NEVER served beyond TTL + staleWhileRevalidate.
const cache = new Map<string, { data: unknown; timestamp: number; ttl: number; staleWhileRevalidate: number }>();

/**
 * Get data from cache with strict stale-while-revalidate logic.
 * Returns null data if the entry has fully expired (beyond TTL + SWR).
 */
function getFromCache<T>(key: string): { data: T | null; isStale: boolean; isExpired: boolean } {
  const entry = cache.get(key);
  if (!entry) return { data: null, isStale: false, isExpired: true };

  const now = Date.now();
  const age = now - entry.timestamp;
  const isExpired = age > entry.ttl + entry.staleWhileRevalidate; // fully expired
  const isStale = age > entry.ttl && age <= entry.ttl + entry.staleWhileRevalidate; // stale but still usable

  return { data: isExpired ? null : entry.data, isStale, isExpired };
}

/**
 * Set data in cache
 */
function setCache(key: string, data: unknown, config: typeof CACHE_CONFIG.headlines): void {
  cache.set(key, { data, timestamp: Date.now(), ttl: config.ttl, staleWhileRevalidate: config.staleWhileRevalidate });
}

/**
 * Clear a single cache entry by key
 */
function clearCacheKey(key: string): void {
  cache.delete(key);
}

/**
 * Clear all cache entries
 */
export function clearCache(): void {
  cache.clear();
}

/**
 * Fetch with timeout and graceful fallback
 */
async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 3000): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(timeoutId);
    return response;
  } catch (error) {
    clearTimeout(timeoutId);
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('Request timeout');
    }
    throw error;
  }
}

/**
 * Fetch from edge-optimized endpoint with caching.
 * Never returns stale data beyond the stale-while-revalidate window.
 * On total fetch failure with no usable cache, throws so callers can show retry UI.
 */
async function fetchEdgeAPI<T>(endpoint: string, cacheKey: string, config = CACHE_CONFIG.newsFeed, timeoutMs = 3000): Promise<T> {
  const cacheResult = getFromCache<T>(cacheKey);

  // Fresh cache hit — return immediately
  if (cacheResult.data && !cacheResult.isStale && !cacheResult.isExpired) {
    return cacheResult.data;
  }

  // Stale but usable — return stale immediately, revalidate in background
  if (cacheResult.data && cacheResult.isStale && !cacheResult.isExpired) {
    revalidateInBackground(endpoint, cacheKey, config);
    return cacheResult.data;
  }

  // No usable cache — must fetch fresh
  try {
    const response = await fetchWithTimeout(endpoint, {}, timeoutMs);
    if (!response.ok) throw new Error(`HTTP Error: ${response.status}`);
    const data = await response.json();
    setCache(cacheKey, data, config);
    return data;
  } catch (error) {
    // Last resort: serve stale data only if we have it and it's not fully expired
    if (cacheResult.data && cacheResult.isStale && !cacheResult.isExpired) {
      console.warn(`Serving stale data for ${cacheKey} after fetch failure`);
      return cacheResult.data;
    }
    throw error;
  }
}

/**
 * Revalidate cache in background without blocking
 */
function revalidateInBackground(endpoint: string, cacheKey: string, config: typeof CACHE_CONFIG.headlines): void {
  fetchEdgeAPI(endpoint, cacheKey, config).catch(err => console.warn(`Background revalidation failed: ${err}`));
}

/**
 * Append a cache-busting timestamp to a URL to prevent browser/CDN from
 * serving a previously cached response when the caller wants fresh data.
 */
export function withCacheBust(url: string): string {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}_t=${Date.now()}`;
}

/**
 * Nigerian news RSS endpoints
 */
const NIGERIAN_RSS_FEEDS = {
  punch: 'https://punchng.com/rss/',
  vanguard: 'https://www.vanguardngr.com/rss/',
};

/**
 * Fetch Nigerian headlines with edge optimization
 */
export async function fetchNigerianHeadlines(timeoutMs = 4000): Promise<unknown[]> {
  const cacheKey = 'nigerian-headlines';
  const cacheResult = getFromCache<unknown[]>(cacheKey);

  // Fresh cache hit — return immediately
  if (cacheResult.data && !cacheResult.isStale && !cacheResult.isExpired) {
    return cacheResult.data;
  }

  // Stale but usable — return stale immediately, revalidate in background
  if (cacheResult.data && cacheResult.isStale && !cacheResult.isExpired) {
    // Kick off background fetch of RSS feeds, then update cache
    (async () => {
      try {
        const fresh = await fetchNigerianHeadlinesFromSources(timeoutMs);
        setCache(cacheKey, fresh, CACHE_CONFIG.headlines);
      } catch { /* background refresh failed, keep stale */ }
    })();
    return cacheResult.data;
  }

  // No usable cache — fetch fresh
  try {
    const fresh = await fetchNigerianHeadlinesFromSources(timeoutMs);
    setCache(cacheKey, fresh, CACHE_CONFIG.headlines);
    return fresh;
  } catch (error) {
    // Last resort: serve any stale data we have
    if (cacheResult.data) return cacheResult.data;
    throw error;
  }
}

/**
 * Internal: fetch Nigerian headlines from RSS sources (no cache check).
 */
async function fetchNigerianHeadlinesFromSources(timeoutMs = 4000): Promise<unknown[]> {
  const sources = [
    { name: 'Punch', url: NIGERIAN_RSS_FEEDS.punch },
    { name: 'Vanguard', url: NIGERIAN_RSS_FEEDS.vanguard },
  ];

  const results = await Promise.allSettled(
    sources.map(async (source) => {
      const response = await fetchWithTimeout(source.url, {}, timeoutMs);
      if (!response.ok) return { source: source.name, articles: [] };
      const text = await response.text();
      return { source: source.name, articles: parseRSSArticles(text) };
    })
  );

  const allArticles = results
    .filter((r): r is PromiseFulfilledResult<unknown> => r.status === 'fulfilled')
    .flatMap(r => (r.value as { articles: unknown[] }).articles.slice(0, 10));

  const unique = deduplicateArticles(allArticles as Array<{ title: string; [key: string]: unknown }>);
  return unique.sort((a, b) => new Date((b as { pubDate: string }).pubDate).getTime() - new Date((a as { pubDate: string }).pubDate).getTime());
}

/**
 * Parse RSS articles from XML text
 */
function parseRSSArticles(xmlString: string): unknown[] {
  try {
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(xmlString, 'text/xml');
    const items = xmlDoc.querySelectorAll('item');
    
    return Array.from(items).slice(0, 15).map(item => ({
      title: item.querySelector('title')?.textContent?.trim() || '',
      link: item.querySelector('link')?.textContent?.trim() || '',
      description: item.querySelector('description')?.textContent?.trim() || '',
      pubDate: item.querySelector('pubDate')?.textContent?.trim() || new Date().toISOString(),
      source: 'RSS',
    }));
  } catch {
    return [];
  }
}

/**
 * Deduplicate articles by title
 */
function deduplicateArticles(articles: Array<{ title: string }>): Array<{ title: string }> {
  const seen = new Set<string>();
  return articles.filter(article => {
    const title = article.title.toLowerCase().trim();
    if (seen.has(title)) return false;
    seen.add(title);
    return true;
  });
}

/**
 * Fetch live sports scores
 */
export async function fetchLiveScores(timeoutMs = 2000): Promise<unknown> {
  const cacheKey = 'live-scores';
  const cacheResult = getFromCache(cacheKey);

  // Fresh cache hit — return immediately
  if (cacheResult.data && !cacheResult.isStale && !cacheResult.isExpired) {
    return cacheResult.data;
  }

  // Stale but usable — return stale immediately, revalidate in background
  if (cacheResult.data && cacheResult.isStale && !cacheResult.isExpired) {
    revalidateInBackground(`${BASE_URL}/api/scores`, cacheKey, CACHE_CONFIG.liveScores);
    return cacheResult.data;
  }

  // No usable cache — fetch fresh
  try {
    return await fetchEdgeAPI(`${BASE_URL}/api/scores`, cacheKey, CACHE_CONFIG.liveScores, timeoutMs);
  } catch {
    // Last resort: serve stale data if available
    if (cacheResult.data) return cacheResult.data;
    // Return mock data if fetch fails
    return {
      matches: [
        { league: 'Premier League', home: 'Arsenal', away: 'Liverpool', score: '2-2', time: "74'", status: 'LIVE' },
        { league: 'La Liga', home: 'Real Madrid', away: 'Barcelona', score: '1-1', time: "32'", status: 'LIVE' },
      ],
      lastUpdated: new Date().toISOString(),
    };
  }
}

/**
 * Fetch all content in parallel for homepage
 */
export async function fetchHomepageContent(): Promise<{ headlines: unknown[]; liveScores: unknown; featured: unknown[] }> {
  const [headlines, liveScores, featured] = await Promise.all([
    fetchNigerianHeadlines().catch(() => []),
    fetchLiveScores().catch(() => null),
    fetchEdgeAPI(`${BASE_URL}/api/articles/featured`, 'featured-articles', CACHE_CONFIG.newsFeed).catch(() => []),
  ]);
  
  return { headlines: headlines as unknown[], liveScores: liveScores as unknown, featured: featured as unknown[] };
}

/**
 * Get cache status for debugging
 */
export function getCacheStatus(): Record<string, { age: string; isStale: boolean; isExpired: boolean }> {
  const status: Record<string, { age: string; isStale: boolean; isExpired: boolean }> = {};
  const now = Date.now();
  
  cache.forEach((entry, key) => {
    const age = now - entry.timestamp;
    status[key] = {
      age: `${Math.round(age / 1000)}s`,
      isStale: age > entry.ttl,
      isExpired: age > (entry.ttl + entry.staleWhileRevalidate),
    };
  });
  
  return status;
}

export { fetchEdgeAPI, CACHE_CONFIG, clearCacheKey };
