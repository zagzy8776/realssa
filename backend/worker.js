const { Pool } = require('pg');

// Same SSL policy as config/multiDb: production hosts require SSL, plain
// loopback/staging Postgres servers reject the handshake. Keep in sync.
function sslFor(connectionString) {
  if (/[?&]sslmode=disable\b/i.test(connectionString || '')) return undefined;
  try {
    const host = (new URL(connectionString).hostname || '').toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return undefined;
  } catch { /* unparsable URL: fall through to SSL-on */ }
  return { rejectUnauthorized: false };
}

async function runMigrations() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required to run database migrations');
  }

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: sslFor(process.env.DATABASE_URL),
    max: 1,
    connectionTimeoutMillis: 10000,
  });

  const migrations = [
    'ALTER TABLE feed_schedule ADD COLUMN IF NOT EXISTS failure_count INTEGER DEFAULT 0',
    'ALTER TABLE feed_schedule ADD COLUMN IF NOT EXISTS quarantined_until TIMESTAMP WITH TIME ZONE NULL',
    'ALTER TABLE comments ADD COLUMN IF NOT EXISTS is_ai_starter BOOLEAN DEFAULT false',
    'CREATE TABLE IF NOT EXISTS events (id SERIAL PRIMARY KEY, title TEXT, description TEXT, article_id INTEGER, created_at TIMESTAMP DEFAULT NOW())',
  ];

  try {
    for (const sql of migrations) {
      await pool.query(sql);
      console.log('OK:', sql.substring(0, 60));
    }
    console.log('Database migrations complete.');
  } finally {
    await pool.end();
  }
}

async function start() {
  console.log('====================================');
  console.log('🤖 Unified RealSSA Worker Started');
  await runMigrations();

  console.log('👉 Running Sports Livescore Bot');
  const { initSportsBot } = require('./services/sportsBot');

  console.log('👉 Running RealSSA CountryBot');
  let initCountryBot;
  try { ({ initCountryBot } = require('./services/countryBot')); } catch (e) { console.warn('[Worker] countryBot unavailable:', e.message); }

  console.log('👉 Running RSS Feed Ingestion');
  const { ingestFeeds } = require('./services/ingestion');

  console.log('👉 Running AI Community Bot');
  const { initCommunityBot } = require('./services/aiCommunityBot');

  console.log('👉 Running Growth Services');
  // growthWorker exports runGrowth(pool), not initGrowthServices — wire a
  // pool-bound launcher so the 10-min tick actually runs the growth cycle.
  let initGrowthServices;
  try {
    const { runGrowth } = require('./services/growthWorker');
    const { getPrimaryPool } = require('./config/multiDb');
    initGrowthServices = () => {
      const p = getPrimaryPool();
      if (!p) { console.warn('[Worker] Growth skipped — no primary pool'); return; }
      runGrowth(p).catch(e => console.error('[Worker] Growth run failed:', e.message));
    };
  } catch (e) { console.warn('[Worker] growthWorker unavailable:', e.message); }

  let sportsBotInitialized = false;
  let countryBotInitialized = false;
  let communityBotInitialized = false;

  setInterval(() => {
    if (sportsBotInitialized) return;
    console.log('[Worker] Starting Sports Livescore');
    initSportsBot();
    sportsBotInitialized = true;
  }, 15 * 60 * 1000);

  setInterval(() => {
    if (countryBotInitialized) return;
    console.log('[Worker] Starting CountryBot');
    initCountryBot();
    countryBotInitialized = true;
  }, 30 * 60 * 1000);

  setInterval(() => {
    if (communityBotInitialized) return;
    console.log('[Worker] Starting AI Community Bot');
    initCommunityBot();
    communityBotInitialized = true;
  }, 45 * 60 * 1000);

  // runGrowth is a one-shot cycle, not an init: run it on EVERY tick.
  // (Guarding this with growthServicesInitialized made growth run exactly
  // once 10 minutes after boot and then never again.)
  setInterval(() => {
    console.log('[Worker] Starting Growth Worker');
    initGrowthServices();
  }, 10 * 60 * 1000);

  setInterval(async () => {
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: sslFor(process.env.DATABASE_URL),
      max: 1,
      connectionTimeoutMillis: 10000,
    });
    try {
      await ingestFeeds(pool);
      console.log('[Worker] RSS Feed Ingestion complete');
    } catch (err) {
      console.error('[Worker] RSS Feed Ingestion failed:', err.message);
    } finally {
      await pool.end();
    }
  }, 5 * 60 * 1000);

  console.log('✅ Unified Worker schedules initialized');
}

if (require.main === module) {
  start().catch((err) => {
    console.error('[Worker] Startup failed:', err);
    process.exitCode = 1;
  });
}

module.exports = { start, runMigrations };
