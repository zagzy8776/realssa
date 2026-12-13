/**
 * RealSSA Cloudflare Worker — Edge API + SPA
 * ==========================================
 * Two-platform architecture:
 *   • Neon PostgreSQL (via Hyperdrive) — permanent relational data
 *   • Cloudflare Workers/R2/KV/Queues — edge delivery, media, caching, background jobs
 */

function json(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      ...extraHeaders,
    },
  });
}

function corsPreflight() {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type, Authorization',
      'access-control-max-age': '86400',
    },
  });
}

async function queryNeon(env, sql, params = []) {
  const { Pool } = require('pg');
  const hyperdriveConnectionString = env.HYPERDRIVE?.connectionString;
  const connectionString = hyperdriveConnectionString || env.HYPERDRIVE_DATABASE_URL || env.DATABASE_URL;
  if (!connectionString) throw new Error('Neon database connection is not configured');
  const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
  });
  try {
    const result = await pool.query(sql, params);
    return result.rows;
  } finally {
    await pool.end();
  }
}

async function handleHealth(env) {
  let dbStatus = 'unknown';
  try {
    const rows = await queryNeon(env, 'SELECT NOW() as now');
    dbStatus = rows.length > 0 ? 'connected' : 'error';
  } catch (e) {
    dbStatus = `error: ${e.message}`;
  }
  return json(200, {
    status: 'ok', timestamp: new Date().toISOString(),
    services: {
      database: dbStatus,
      neon_via_hyperdrive: dbStatus === 'connected' ? 'connected' : 'disconnected',
      kv: env.REALSSA_KV ? 'configured' : 'missing',
      r2: env.REALSSA_R2 ? 'configured' : 'missing',
      queues: env.REALSSA_QUEUE ? 'configured' : 'missing',
    },
  });
}

async function handleArticles(env, url) {
  try {
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '20', 10), 100);
    const offset = parseInt(url.searchParams.get('offset') || '0', 10);
    const category = url.searchParams.get('category') || null;
    let sql = `SELECT id, title, excerpt, category, image, read_time, author, date, created_at
      FROM articles WHERE status = 'published'`;
    const params = []; let idx = 1;
    if (category) { sql += ` AND category = $${idx++}`; params.push(category); }
    sql += ` ORDER BY date DESC LIMIT $${idx++} OFFSET $${idx++}`;
    params.push(limit, offset);
    let rows = await queryNeon(env, sql, params);
    if (rows.length === 0) {
      const rssParams = [];
      let rssSql = `SELECT 'rss-' || id AS id,
          title,
          COALESCE(ai_summary, original_excerpt) AS excerpt,
          category,
          image,
          '5 min read' AS read_time,
          source_name AS author,
          published_at AS date,
          created_at,
          external_link AS external_link,
          content_type AS content_type,
          'published' AS status
        FROM rss_articles`;
      if (category) {
        rssSql += ` WHERE category = $1`;
        rssParams.push(category);
      }
      rssSql += ` ORDER BY published_at DESC LIMIT $${rssParams.length + 1} OFFSET $${rssParams.length + 2}`;
      rssParams.push(limit, offset);
      rows = await queryNeon(env, rssSql, rssParams);
    }
    return json(200, { articles: rows, count: rows.length, limit, offset });
  } catch (e) { return json(500, { error: 'Failed to fetch articles', detail: e.message }); }
}

async function handleArticleById(env, id) {
  try {
    const rows = await queryNeon(env, `SELECT * FROM articles WHERE id = $1`, [parseInt(id, 10)]);
    if (rows.length === 0) return json(404, { error: 'Article not found' });
    return json(200, rows[0]);
  } catch (e) { return json(500, { error: 'Failed to fetch article', detail: e.message }); }
}

async function handleSports(env, url) {
  try {
    const mode = url.searchParams.get('mode') || 'all';
    if (env.REALSSA_KV) {
      const cached = await env.REALSSA_KV.get(`sports:${mode}`, { type: 'json' });
      if (cached) return json(200, { matches: cached, source: 'kv-cache' });
    }
    let sql = `SELECT match_id as id, competition as league, home_team as home, away_team as away,
      home_score, away_score, status, match_minute as minute, kickoff_at, updated_at
      FROM live_matches`;
    const params = [];
    if (mode === 'live') sql += " WHERE status = 'live'";
    else if (mode === 'finished') sql += " WHERE status = 'finished'";
    else if (mode === 'scheduled') sql += " WHERE status = 'scheduled'";
    sql += ' ORDER BY updated_at DESC LIMIT 100';
    const rows = await queryNeon(env, sql, params);
    if (env.REALSSA_KV) await env.REALSSA_KV.put(`sports:${mode}`, JSON.stringify(rows), { expirationTtl: 120 });
    return json(200, { matches: rows, count: rows.length, source: 'neon' });
  } catch (e) { return json(500, { error: 'Failed to fetch sports', detail: e.message }); }
}

async function handleLiveChannels(env) {
  try {
    if (env.REALSSA_KV) {
      const cached = await env.REALSSA_KV.get('live:youtube:channels:v1', { type: 'json' });
      if (cached) return json(200, cached);
    }
    return json(200, []);
  } catch (e) { return json(500, { error: 'Failed to fetch live channels', detail: e.message }); }
}

async function handleLiveStreams(env) {
  try {
    const rows = await queryNeon(env, `SELECT * FROM live_streams WHERE is_live = true ORDER BY created_at DESC LIMIT 20`);
    return json(200, rows);
  } catch (e) { return json(200, []); }
}

async function handleCronRssIngestion(env) {
  console.log('[Cron] RSS ingestion starting...');
  try {
    const categories = ['nigerian-news', 'world', 'sports'];
    if (env.REALSSA_QUEUE) {
      for (const category of categories) {
        await env.REALSSA_QUEUE.send({ type: 'rss-ingest', category, timestamp: new Date().toISOString() });
      }
      console.log('[Cron] Neon RSS ingestion jobs enqueued');
    } else {
      console.warn('[Cron] RSS queue is not configured');
    }
  } catch (e) { console.error('[Cron] RSS ingestion failed:', e.message); }
}

async function handleEnqueueJob(env, request) {
  if (!env.REALSSA_QUEUE) return json(503, { error: 'Queue is not configured' });
  try {
    const body = await request.json().catch(() => ({}));
    const type = String(body.type || '').trim();
    const category = String(body.category || '').trim().toLowerCase();
    if (type !== 'rss-ingest' || !['nigerian-news', 'world', 'sports'].includes(category)) {
      return json(400, { error: 'Only Nigerian, world, and sports RSS ingestion jobs are supported' });
    }
    await env.REALSSA_QUEUE.send({ type, category, timestamp: new Date().toISOString() });
    return json(202, { ok: true, queued: true, type, category, database: 'neon' });
  } catch (e) {
    return json(500, { error: 'Failed to enqueue job', detail: e.message });
  }
}

async function handleCronSportsRefresh(env) {
  console.log('[Cron] Sports refresh starting...');
  try {
    if (env.REALSSA_KV) {
      await env.REALSSA_KV.delete('sports:all');
      await env.REALSSA_KV.delete('sports:live');
      await env.REALSSA_KV.delete('sports:finished');
      await env.REALSSA_KV.delete('sports:scheduled');
    }
    console.log('[Cron] Sports cache invalidated');
  } catch (e) { console.error('[Cron] Sports refresh failed:', e.message); }
}

async function handleCronLiveChannelCheck(env) {
  console.log('[Cron] Live channel check starting...');
  try {
    if (env.REALSSA_KV) await env.REALSSA_KV.delete('live:youtube:channels:v1');
    console.log('[Cron] Live channel cache invalidated');
  } catch (e) { console.error('[Cron] Live channel check failed:', e.message); }
}

async function handleCronCleanup(env) {
  console.log('[Cron] Daily cleanup starting...');
  try {
    await queryNeon(env, `DELETE FROM live_matches WHERE status = 'finished' AND updated_at < NOW() - INTERVAL '24 hours'`);
    console.log('[Cron] Cleanup complete');
  } catch (e) { console.error('[Cron] Cleanup failed:', e.message); }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === 'OPTIONS') return corsPreflight();

    if (pathname.startsWith('/api/')) {
      if (pathname === '/api/health') return handleHealth(env);
      if (pathname === '/api/articles') return handleArticles(env, url);
      const articleMatch = pathname.match(/^\/api\/articles\/(\d+)$/);
      if (articleMatch) return handleArticleById(env, articleMatch[1]);
      if (pathname.startsWith('/api/sports')) return handleSports(env, url);
      if (pathname === '/api/youtube/live-channels') return handleLiveChannels(env);
      if (pathname === '/api/streams/live') return handleLiveStreams(env);
      if (pathname === '/api/queue/jobs' && request.method === 'POST') return handleEnqueueJob(env, request);

      const origins = [env.API_ORIGIN, 'https://p01--realssa--nyh9rdsyb7yb.code.run', 'https://api.realssanews.com.ng'].filter(Boolean);
      for (const origin of origins) {
        try {
          const target = new URL(pathname + url.search, origin);
          const upstream = await fetch(target.toString(), {
            method: request.method,
            headers: request.headers,
            body: request.method !== 'GET' && request.method !== 'HEAD' ? request.body : undefined,
          });
          return new Response(upstream.body, {
            status: upstream.status,
            headers: { 'content-type': upstream.headers.get('content-type') || 'application/json' },
          });
        } catch (_) {}
      }
      return json(404, { error: 'API endpoint not found', path: pathname });
    }

    if (request.method === 'POST' && url.searchParams.has('cron')) {
      const cronType = url.searchParams.get('cron');
      if (cronType === 'rss') { await handleCronRssIngestion(env); return json(200, { ok: true }); }
      if (cronType === 'sports') { await handleCronSportsRefresh(env); return json(200, { ok: true }); }
      if (cronType === 'live-channels') { await handleCronLiveChannelCheck(env); return json(200, { ok: true }); }
      if (cronType === 'cleanup') { await handleCronCleanup(env); return json(200, { ok: true }); }
      return json(400, { error: 'Unknown cron type' });
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return json(404, { error: 'Not found' });
  },

  async scheduled(controller, env, ctx) {
    const cron = controller.cron;
    if (cron === '*/15 * * * *') ctx.waitUntil(handleCronRssIngestion(env));
    else if (cron === '*/30 * * * *') ctx.waitUntil(handleCronSportsRefresh(env));
    else if (cron === '0 */6 * * *') ctx.waitUntil(handleCronLiveChannelCheck(env));
    else if (cron === '0 3 * * *') ctx.waitUntil(handleCronCleanup(env));
  },

  async queue(batch, env, ctx) {
    for (const message of batch.messages) {
      try {
        console.log('[Queue] Processing:', message.body.type);
        if (message.body.type === 'rss-ingest') {
          const category = message.body.category;
          const origin = env.API_ORIGIN || 'https://api.realssanews.com.ng';
          const secret = env.CRON_SECRET;
          if (!secret) throw new Error('CRON_SECRET is not configured');
          const target = new URL('/api/cron/ingest', origin);
          target.searchParams.set('category', category);
          const response = await fetch(target, {
            method: 'POST',
            headers: { Authorization: `Bearer ${secret}` },
          });
          if (!response.ok) throw new Error(`Neon ingestion returned HTTP ${response.status}`);
        }
        message.ack();
      } catch (e) {
        console.error('[Queue] Job failed:', e.message);
        message.retry();
      }
    }
  },
};
