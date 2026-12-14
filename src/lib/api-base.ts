import { Capacitor } from '@capacitor/core';

// Browser API traffic must bypass the Cloudflare Worker. The Worker serves the
// SPA at www.realssanews.com.ng, but its current API_ORIGIN is the Cloudflare
// custom domain api.realssanews.com.ng; Cloudflare rejects that domain when it
// is fetched as a Worker subrequest. The Northflank-backed API already exposes
// CORS for browser clients, so use it directly on web. Native builds may still
// override the endpoint with VITE_API_URL.
const isNative = typeof window !== 'undefined' && Capacitor.isNativePlatform();
const DEFAULT_API_ORIGIN = 'https://api.realssanews.com.ng';

// Decommissioned API hosts that must never be used, even if a stale
// VITE_API_URL (set in CI/Vercel/Cloudflare build env) still points at them.
// The Fly app (realssa-scraper.fly.dev) and the Rust engine host
// (engine.realssanews.com.ng) are suspended; the only live API is the
// Northflank-backed origin behind api.realssanews.com.ng.
const STALE_API_HOSTS = [
  'realssa-scraper.fly.dev',
  'realssa-backend.fly.dev',
  'realssa-engine.fly.dev',
  'engine.realssanews.com.ng',
];

const sanitizeApiOrigin = (value?: string | null) => {
  if (!value) return DEFAULT_API_ORIGIN;
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_API_ORIGIN;
  try {
    const { hostname } = new URL(trimmed);
    if (STALE_API_HOSTS.includes(hostname.toLowerCase())) {
      console.warn(`[api-base] Ignoring stale VITE_API_URL (${trimmed}); using ${DEFAULT_API_ORIGIN}`);
      return DEFAULT_API_ORIGIN;
    }
    return trimmed;
  } catch {
    return trimmed;
  }
};

const browserApiOrigin = sanitizeApiOrigin(import.meta.env?.VITE_API_URL);

export const API_BASE_URL = browserApiOrigin;

// The standalone Rust engine host (engine.realssanews.com.ng) is decommissioned.
// /api/render-page, /api/proxy-page and /api/img now live on the main API
// origin, so this alias simply points at API_BASE_URL for legacy importers.
export const RUST_ENGINE_URL = API_BASE_URL;

export const apiUrl = (path: string) => {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  let finalUrl = `${API_BASE_URL}${normalizedPath}`;
  
  // Auto-append deviceId for /api/ requests to enable batched user reactions
  if (normalizedPath.startsWith('/api/') && !normalizedPath.includes('deviceId=')) {
    const deviceId = typeof window !== 'undefined' ? window.localStorage.getItem('realssa_device_uuid') : null;
    if (deviceId) {
      const sep = finalUrl.includes('?') ? '&' : '?';
      finalUrl = `${finalUrl}${sep}deviceId=${deviceId}`;
    }
  }
  
  return finalUrl;
};

export const getArticleReadTime = (article: any, fallback = '5 min read') =>
  article?.readTime || article?.read_time || fallback;

export const getArticleExternalLink = (article: any, fallback = '#') =>
  article?.externalLink || article?.external_link || article?.url || article?.link || fallback;

export const getArticleContentType = (article: any, fallback = 'article') =>
  article?.contentType || article?.content_type || fallback;

export const normalizeArticle = <T extends Record<string, any>>(article: T) => ({
  ...article,
  readTime: getArticleReadTime(article),
  externalLink: getArticleExternalLink(article),
  contentType: getArticleContentType(article),
});

export const normalizeArticles = <T extends Record<string, any>>(articles: T[]) =>
  articles.map(normalizeArticle);

// Reaction ids must be a single URL-safe path segment. Some legacy items use the
// full article URL as their id, which contains slashes and 404s on /api/reactions/:id.
export const reactionKey = (id: string | number | undefined | null) => {
  const raw = String(id ?? '');
  if (!/^https?:\/\//i.test(raw)) return encodeURIComponent(raw);
  let h = 5381;
  for (let i = 0; i < raw.length; i++) h = ((h << 5) + h + raw.charCodeAt(i)) >>> 0;
  return `url-${h.toString(16)}`;
};
