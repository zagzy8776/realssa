const { Pool } = require('pg');

// RealSSA uses one primary news database on the web/API path. The external
// cron/Fly workers own scheduled/background work. Keep this module deliberately
// small so importing the API does not create a fleet of Neon connections.
const PRIMARY_URL = process.env.DATABASE_URL || '';

const DB_CONFIGS = [
  {
    id: 1,
    name: 'Primary News',
    url: PRIMARY_URL,
    categories: [
      'nigerian-news', 'sports', 'business', 'politics',
      'crypto', 'entertainment', 'culture', 'lifestyle',
      'world', 'usa', 'uk', 'africa',
      'ghana', 'kenya', 'south-africa', 'jobs', 'tech', 'leisure', 'education',
      'movies', 'cinema-movies', 'shows', 'series', 'episodes',
      'video_sources', 'stream_links'
    ]
  }
];

const AI_URL = process.env.DATABASE_URL_AI || '';
const USERS_URL = process.env.USERS_DATABASE_URL || '';
const AI_DB_CONFIG = {
  id: 5,
  name: 'AI & Models Brain',
  url: AI_URL,
  categories: ['ai-models', 'embeddings', 'entities', 'memory']
};

// SSL is required by Neon/Aiven in production, but a plain local/staging
// Postgres (no SSL support) rejects the handshake outright — verified by the
// Docker staging test ("The server does not support SSL connections"). Skip
// SSL only for explicit sslmode=disable or loopback hosts; every remote host
// keeps the previous behavior.
function sslFor(connectionString) {
  if (/[?&]sslmode=disable\b/i.test(connectionString)) return undefined;
  try {
    const host = (new URL(connectionString).hostname || '').toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return undefined;
  } catch { /* unparsable URL: fall through to SSL-on */ }
  return { rejectUnauthorized: false };
}

function createPool(connectionString, name, options = {}) {
  if (!connectionString) return null;

  const pool = new Pool({
    connectionString,
    ssl: sslFor(connectionString),
    // These are request/worker pools, not long-lived application servers.
    // Keep the ceiling conservative so a burst cannot create a large number
    // of Neon connections.
    max: options.max || 5,
    idleTimeoutMillis: options.idleTimeoutMillis || 10000,
    connectionTimeoutMillis: options.connectionTimeoutMillis || 8000,
  });

  pool.on('error', (err) => {
    console.warn(`[MultiDb Pool Error on ${name}]: ${err.message}`);
  });

  return pool;
}

const contentPools = DB_CONFIGS
  .map(cfg => ({
    ...cfg,
    pool: createPool(cfg.url, cfg.name, { max: 5 })
  }))
  .filter(item => item.pool);

// IMPORTANT: do not create a second pool to DATABASE_URL when
// DATABASE_URL_AI is absent. The Vercel entrypoint also deduplicates pg pools,
// but keeping this module correct by itself prevents accidental duplication on
// Fly/local workers too.
const primaryPool = contentPools[0] || null;
const aiPoolInstance = AI_URL
  ? createPool(AI_URL, AI_DB_CONFIG.name, { max: 4 })
  : primaryPool?.pool || null;

const aiPoolWrapper = aiPoolInstance
  ? { ...AI_DB_CONFIG, pool: aiPoolInstance }
  : null;

const allPools = [
  ...contentPools,
  ...(aiPoolWrapper && aiPoolWrapper.pool !== primaryPool?.pool ? [aiPoolWrapper] : [])
];

function getNextReadPool() {
  return primaryPool;
}

function getPoolForCategory(_category) {
  return primaryPool;
}

// Single pool owner for the whole process. Reachable modules (brainStore,
// rateCard, trending/notifications routes, authService, walletService,
// liveScraper, server.js) must use these accessors instead of constructing
// their own `new Pool()` against the same database — on Vercel the entrypoint
// deduplicates pg pools by URL, but the persistent host (node server.js) did
// not, so every module-level pool cost real Neon connections.
function getPrimaryPool() {
  return primaryPool?.pool || null;
}

let usersPoolInstance = null;
function getUsersPool() {
  if (!USERS_URL || USERS_URL === PRIMARY_URL) {
    return primaryPool?.pool || null;
  }
  if (!usersPoolInstance) {
    usersPoolInstance = createPool(USERS_URL, 'Users', { max: 5 });
  }
  return usersPoolInstance;
}

function getAiPool() {
  return aiPoolInstance;
}

// End every pool owned by this module exactly once. The users pool is only
// distinct when USERS_DATABASE_URL differs from DATABASE_URL; otherwise it
// aliases the primary pool and must not be ended twice. Safe to call when no
// database is configured (all accessors return null).
async function closeAllPools() {
  const toClose = new Set();
  if (primaryPool?.pool) toClose.add(primaryPool.pool);
  if (aiPoolInstance && aiPoolInstance !== primaryPool?.pool) toClose.add(aiPoolInstance);
  if (usersPoolInstance && !toClose.has(usersPoolInstance)) toClose.add(usersPoolInstance);
  await Promise.all([...toClose].map(pool => pool.end().catch(err =>
    console.warn(`[MultiDb] Pool close failed: ${err.message}`))));
}

async function queryMultiDb(text, params) {
  if (!primaryPool?.pool) throw new Error('Primary news database is not configured');
  return primaryPool.pool.query(text, params);
}

async function queryAllDbs(text, params) {
  if (!primaryPool?.pool) throw new Error('Primary news database is not configured');
  return primaryPool.pool.query(text, params);
}

function getAllPools() {
  return allPools;
}

module.exports = {
  pools: contentPools,
  aiPool: aiPoolInstance,
  closeAllPools,
  getNextReadPool,
  getPoolForCategory,
  getAiPool,
  getPrimaryPool,
  getUsersPool,
  queryMultiDb,
  queryAllDbs,
  getAllPools
};
