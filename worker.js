/**
 * RealSSA Cloudflare Worker — Edge proxy + SPA + cron/queue ingestion
 * Browser -> www (this Worker): /api/* proxied verbatim to the Northflank
 * backend origin. Do not point API_ORIGIN at api.realssanews.com.ng: that is
 * the Cloudflare custom domain and Cloudflare rejects it as a Worker
 * subrequest. Browser clients call that API directly (see src/lib/api-base.ts).
 * Cron triggers + queue consumer feed POST /api/cron/ingest so Neon
 * rss_articles fills up; the backend serves a live-RSS pool while empty.
 * The previous version used require('pg') in ESM (threw), returned a
 * mismatched {articles} envelope, and tried the dead p01 code.run first.
 */
const DEFAULT_API_ORIGIN = 'https://api-origin.realssanews.com.ng';
function apiOrigin(env) {
  try { const u = new URL(String(env.API_ORIGIN || DEFAULT_API_ORIGIN).trim()); return u.protocol + '//' + u.host; }
  catch { return DEFAULT_API_ORIGIN; }
}
function json(status, payload, extra = {}) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', ...extra } });
}
function corsPreflight() {
  return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization, X-Cron-Secret', 'access-control-max-age': '86400' } });
}
async function proxyToBackend(request, env, url) {
  const target = new URL(url.pathname + url.search, apiOrigin(env));
  const headers = new Headers();
  for (const [k, v] of request.headers.entries()) {
    const lk = k.toLowerCase();
    if (lk === 'host' || lk === 'cf-connecting-ip' || lk === 'cf-ipcountry' || lk === 'cf-ray' || lk === 'cf-visitor') continue;
    headers.set(k, v);
  }
  headers.set('x-realssa-edge', 'cloudflare-worker');
  const init = { method: request.method, headers, redirect: 'manual' };
  if (request.method !== 'GET' && request.method !== 'HEAD') { init.body = request.body; init.duplex = 'half'; }
  try {
    const upstream = await fetch(target.toString(), init);
    const respHeaders = new Headers(upstream.headers);
    respHeaders.set('access-control-allow-origin', '*');
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: respHeaders });
  } catch (err) {
    console.error('[Worker] backend proxy failed:', err && err.message);
    return json(502, { error: 'Bad gateway - backend unreachable', detail: String((err && err.message) || err) });
  }
}
async function handleCronRssIngestion(env) {
  console.log('[Cron] RSS ingestion starting...');
  try {
    // All fast-cron categories (matches cronIngestionFast.js FEEDS) — was 3,
// which starved ghana/kenya/south-africa/uk/usa/crypto/etc. entirely.
const categories = ['nigerian-news', 'ghana', 'kenya', 'south-africa', 'uk', 'usa', 'world', 'crypto', 'culture', 'entertainment', 'sports', 'business', 'tech', 'jobs', 'lifestyle', 'science', 'leisure', 'education'];
    if (env.REALSSA_QUEUE) {
      for (const category of categories) await env.REALSSA_QUEUE.send({ type: 'rss-ingest', category, timestamp: new Date().toISOString() });
      console.log('[Cron] RSS ingestion jobs enqueued');
    } else {
      console.warn('[Cron] Queue not configured - calling backend directly');
      const secret = env.CRON_SECRET;
      if (secret) {
        for (const category of categories) {
          const target = new URL('/api/cron/ingest', apiOrigin(env));
          target.searchParams.set('category', category);
          const response = await fetch(target.toString(), { method: 'POST', headers: { Authorization: 'Bearer ' + secret } });
          if (!response.ok) throw new Error(`direct ingest ${category} returned HTTP ${response.status}`);
          console.log('[Cron] direct ingest', category, response.status);
        }
      }
    }
  } catch (e) {
    console.error('[Cron] RSS ingestion failed:', e.message);
    throw e;
  }
}
async function handleEnqueueJob(env, request) {
  if (!env.REALSSA_QUEUE) return json(503, { error: 'Queue is not configured' });
  try {
    const body = await request.json().catch(() => ({}));
    const type = String(body.type || '').trim();
    const category = String(body.category || '').trim().toLowerCase();
    if (type !== 'rss-ingest' || !['nigerian-news', 'ghana', 'kenya', 'south-africa', 'uk', 'usa', 'world', 'crypto', 'culture', 'entertainment', 'sports', 'business', 'tech', 'jobs', 'lifestyle', 'science', 'leisure', 'education'].includes(category)) return json(400, { error: 'Unsupported RSS ingestion category' });
    await env.REALSSA_QUEUE.send({ type, category, timestamp: new Date().toISOString() });
    return json(202, { ok: true, queued: true, type, category });
  } catch (e) { return json(500, { error: 'Failed to enqueue job', detail: e.message }); }
}
async function callBackendCron(env, path) {
  const secret = env.CRON_SECRET;
  if (!secret) throw new Error('CRON_SECRET is not configured');
  const target = new URL(path, apiOrigin(env));
  const response = await fetch(target.toString(), {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + secret, 'x-cron-secret': secret },
  });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  return response;
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (request.method === 'OPTIONS') return corsPreflight();
    if (pathname.startsWith('/api/')) {
      if (pathname === '/api/queue/jobs' && request.method === 'POST') return handleEnqueueJob(env, request);
      if (pathname === '/api/health') {
        const backendHealth = await fetch(new URL('/api/health', apiOrigin(env)).toString()).then(r => r.json()).catch(() => null);
        return json(backendHealth ? 200 : 502, {
          status: backendHealth ? 'ok' : 'degraded',
          timestamp: new Date().toISOString(),
          edge: { worker: 'realssa', queue: env.REALSSA_QUEUE ? 'configured' : 'missing', apiOrigin: apiOrigin(env) },
          backend: backendHealth,
        });
      }
      return proxyToBackend(request, env, url);
    }
    if (request.method === 'POST' && url.searchParams.has('cron')) {
      const cronType = url.searchParams.get('cron');
      if (cronType === 'rss') { await handleCronRssIngestion(env); return json(200, { ok: true }); }
      return json(400, { error: 'Unknown cron type' });
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return json(404, { error: 'Not found' });
  },
  async scheduled(controller, env, ctx) {
    const cron = controller.cron;
    if (cron === '*/15 * * * *') ctx.waitUntil(handleCronRssIngestion(env));
    else if (cron === '*/30 * * * *') {
      ctx.waitUntil(callBackendCron(env, '/api/cron/sports').then(() => console.log('[Cron] sports refresh started')));
      ctx.waitUntil(callBackendCron(env, '/api/cron/streams').then(() => console.log('[Cron] stream refresh started')));
    } else if (cron === '0 */6 * * *') {
      ctx.waitUntil(callBackendCron(env, '/api/cron/sports?standings=true').then(() => console.log('[Cron] standings refresh started')));
    } else if (cron === '0 3 * * *') {
      // Use the existing authenticated feed-health route for the daily maintenance
      // cycle; failures remain rejected so Cloudflare observability records them.
      ctx.waitUntil(callBackendCron(env, '/api/cron/feed-health').then(() => console.log('[Cron] feed health check completed')));
    }
  },
  async queue(batch, env, ctx) {
    for (const message of batch.messages) {
      try {
        console.log('[Queue] Processing:', message.body && message.body.type);
        if (message.body && message.body.type === 'rss-ingest') {
          const category = message.body.category;
          const secret = env.CRON_SECRET;
          if (!secret) throw new Error('CRON_SECRET is not configured');
          const target = new URL('/api/cron/ingest', apiOrigin(env));
          target.searchParams.set('category', category);
          const response = await fetch(target.toString(), { method: 'POST', headers: { Authorization: 'Bearer ' + secret } });
          if (!response.ok) throw new Error('Backend ingestion returned HTTP ' + response.status);
        }
        message.ack();
      } catch (e) {
        console.error('[Queue] Job failed:', e.message);
        message.retry();
      }
    }
  },
};
