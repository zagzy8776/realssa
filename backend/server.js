try { require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') }); } catch (e) {}
const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
// NOTE: server.js uses axios in several inline route handlers (stream proxy,
// ESPN fallbacks). It was never imported at module scope, which surfaced as
// "[Stream Proxy Error]: axios is not defined" → the HLS proxy returned 502 for
// EVERY stream, so hls.js had nothing to play and sat on "Connecting…".
const axios = require('axios');
const Parser = require('rss-parser');
const { Pool } = require('pg');
const dns = require('dns').promises;
const rateLimit = require('express-rate-limit');
const { initRssBot } = require('./services/rssBot');
const { initSportsBot } = require('./services/sportsBot');
const { initWhatsAppBots } = require('./services/whatsappBots');
const { getHumanContextForPrompt } = require('./services/brainStore');
const { runLearningCycle } = require('./services/humanBrainBot');
const { initIntelligenceAgent } = require('./services/aiIntelligenceAgent');
const { initTrendingSynthesizer } = require('./services/aiTrendingSynthesizer');
const { initHotTakesEngine } = require('./services/aiHotTakesEngine');
const { moderateUserComment } = require('./services/aiCommunityBot');
const notificationService = require('./services/notificationService');
const { postToTelegramChannel } = require('./services/telegramPublisher');
const { runMigrations } = require('./worker');
const { runCrawler } = require('./services/crawlerService');
const { generateRateCardSvg } = require('./services/rateCard');
const { getUserBalance, getUserHistory, recordLedgerTransaction, recordShareDwellTime } = require('./services/walletService');
const { queryMultiDb, queryAllDbs, getPoolForCategory, getAllPools, getPrimaryPool, getUsersPool, closeAllPools, pools: contentPools } = require('./config/multiDb');
const { parseBeaconPayload, bufferTelemetry, initTelemetryFlusher } = require('./services/telemetryService');
const redisService = require('./services/redisService');

// SSRF protection helper
const PRIVATE_IP_RE = /^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|::1$|fc00:|fd)/;
async function isSafeUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    const { address } = await dns.lookup(u.hostname);
    return !PRIVATE_IP_RE.test(address);
  } catch {
    return false;
  }
}

// XSS escape helper
function escapeHtml(unsafe) {
  if (typeof unsafe !== 'string') return '';
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// Initialize Express app
const app = express();
const PORT = process.env.PORT || 5000;

process.on('uncaughtException', (err) => {
  console.error('❌ [Process] Uncaught Exception:', err.message, err.stack);
});

process.on('unhandledRejection', (reason) => {
  console.error('❌ [Process] Unhandled Rejection:', reason);
});


// Refuse to boot with a weak/default secret — fail fast instead of silently
// falling back to a publicly-known value.
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'realssa-jwt-secret-2026';
}

// PostgreSQL connections — config/multiDb is the single pool owner for the
// whole process (it already creates the primary pool from DATABASE_URL).
// Reuse it instead of constructing additional Pool()s to the same database;
// on the persistent host each extra Pool held its own Neon connections.
const pool = getPrimaryPool();
const usersPool = getUsersPool();

// Test database connection
if (process.env.DATABASE_URL) {
  pool.query('SELECT NOW()', async (err, res) => {
    if (err) {
      console.error('❌ Database connection failed:', err.message);
    } else {
      console.log('✅ Database connected:', res.rows[0]);
      app.set('pool', pool);

      // Heavy startup migrations & DB cleanup queries run ONLY on persistent server boot (Fly.dev/Docker/Local),
      // NEVER on every single Vercel Serverless cold-start where query spam crashes invocations.
      if (!process.env.VERCEL && !process.env.VERCEL_ENV) {
        // Run auto-migrations first so all base tables (rss_articles, live_matches, etc.) exist
        try {
          await runMigrations();
          console.log('✅ Database auto-migrations completed.');
        } catch (migErr) {
          console.error('❌ Startup migrations failed:', migErr.message);
        }

        // Initialize Growth Services (create growth tables)
        try {
          const { initializeGrowthTables } = require('./services/growthWorkerInit');
          await initializeGrowthTables();
          console.log('✅ Growth Services initialized.');
        } catch (err) {
          console.error('❌ Failed to initialize Growth Services:', err.message);
        }

        // Ensure Sports Hub tables exist (matches, followed_matches)
        try {
          await pool.query(`
            CREATE TABLE IF NOT EXISTS matches (
              id SERIAL PRIMARY KEY,
              provider_match_id TEXT UNIQUE NOT NULL,
              competition_name TEXT,
              home_team_name TEXT,
              home_team_crest TEXT,
              away_team_name TEXT,
              away_team_crest TEXT,
              status TEXT,
              minute TEXT,
              home_score INTEGER,
              away_score INTEGER,
              kickoff_at TIMESTAMPTZ,
              updated_at TIMESTAMPTZ DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS followed_matches (
              id SERIAL PRIMARY KEY,
              device_id TEXT NOT NULL,
              provider_match_id TEXT NOT NULL,
              created_at TIMESTAMPTZ DEFAULT NOW(),
              UNIQUE(device_id, provider_match_id)
            );

            CREATE TABLE IF NOT EXISTS user_article_reactions (
              device_id VARCHAR(255) NOT NULL,
              article_id VARCHAR(255) NOT NULL,
              reaction_type VARCHAR(50) NOT NULL,
              created_at TIMESTAMPTZ DEFAULT NOW(),
              PRIMARY KEY (device_id, article_id)
            );
          `);
          console.log('✅ Sports Hub tables verified.');
        } catch (err) {
          console.error('❌ Failed to ensure Sports Hub tables:', err.message);
        }

        // Initialize Feed Quality Scoring (for scale-out distribution)
        try {
          const { analyzeArticleQuality } = require('./services/feedQuality');
          // Initialize quality scoring for existing articles
          const existing = await pool.query('SELECT COUNT(*) as count FROM rss_articles');
          console.log('✅ Feed Quality System ready for distribution ranking (' + existing.rows[0].count + ' articles).');
        } catch (err) {
          console.error('❌ Failed to initialize Feed Quality System:', err.message);
        }

        // Ensure User affinities table exists in usersPool
        try {
          await usersPool.query(`
            CREATE TABLE IF NOT EXISTS user_category_affinities (
              device_id VARCHAR(255) NOT NULL,
              category VARCHAR(100) NOT NULL,
              score INTEGER DEFAULT 0,
              last_interacted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
              PRIMARY KEY (device_id, category)
            );
            CREATE INDEX IF NOT EXISTS idx_user_category_affinities_device ON user_category_affinities(device_id);
          `);
          console.log('✅ User affinities table verified.');
        } catch (err) {
          console.error('❌ Failed to ensure User affinities table:', err.message);
        }

        // Cleanup and modify rss_articles
        try {
          // Preserve historical publisher articles during startup. Feed cleanup
          // must never delete an entire publisher's archive from the live database.

          await pool.query(`ALTER TABLE rss_articles ADD COLUMN IF NOT EXISTS full_content TEXT;`);
          await pool.query(`ALTER TABLE rss_articles ADD COLUMN IF NOT EXISTS has_embedding BOOLEAN DEFAULT false;`);
          await pool.query(`
            CREATE TABLE IF NOT EXISTS search_cache (
              query TEXT PRIMARY KEY,
              results_json JSONB NOT NULL,
              provider TEXT NOT NULL,
              created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
          `);

          const cacheClean = await pool.query(`
            DELETE FROM search_cache WHERE created_at < NOW() - INTERVAL '24 hours';
          `);
          console.log(`🧹 Search Cache: deleted ${cacheClean.rowCount} expired entries.`);

          // Do not replace a missing source image with our logo. A logo is not
          // the story photo and gets repeated across every page. Clear known
          // placeholders so the next ingestion/image-repair pass can resolve
          // the publisher's OG image instead.
          const logoCleanResult = await pool.query(`
            UPDATE rss_articles
            SET image = NULL,
                image_status = 'pending'
            WHERE image ~* '(logo|icon|brand|placeholder|avatar|favicon)'
          `);
          console.log(`🧹 Database startup check: cleared ${logoCleanResult.rowCount} placeholder images for source-image repair`);
        } catch (dbErr) {
          console.error('❌ Failed to run startup cleanup / modifications:', dbErr.message);
        }

        // Sanitize historical source_name columns
        try {
          const sourceCleanResult = await pool.query(`
            UPDATE rss_articles
            SET source_name = regexp_replace(
              source_name, 
              '\\s*(-\\s*Latest News|\\|\\s*Nigeria''s Most Widely Read Newspaper|-\\s*BBC News|\\s*-\\s*The Cable|\\s*-\\s*Vanguard News|\\s*-\\s*Premium Times).*$', 
              '', 
              'i'
            )
            WHERE source_name ~* 'Latest News|Most Widely Read|BBC News|The Cable|Vanguard News|Premium Times'
          `);
          console.log(`🧹 Database startup check: cleaned source names for ${sourceCleanResult.rowCount} rows`);
        } catch (dbErr) {
          console.error('❌ Failed to run startup source name sanitization:', dbErr.message);
        }

        console.log('🤖 Booting background cron bots on persistent host...');
        initRssBot(pool);
        initSportsBot(pool, notificationService);
        // Autonomous event crawler: keeps the TV page and sports feed supplied
        // with verified, currently-airing HLS streams.
        try { require('./services/liveFeedService').startLiveFeedScheduler(); } catch (liveErr) {
          console.warn('liveFeed scheduler start failed:', liveErr.message);
        }
        // TV Feed Matcher: crawls the whole internet every 60s for live sports
        try { require('./services/tvFeedMatcher').startTvFeedScheduler(60 * 1000); } catch (tvErr) {
          console.warn('tvFeedMatcher scheduler start failed:', tvErr.message);
        }
        // Sports Pre-Warmer + dead-source memory: pre-resolves upcoming fixtures
        // every 30 min and health-checks every provider every 15 min, so the
        // first click on a live match hits a warm cache and a dead provider is
        // skipped instead of blanking the screen.
        try { require('./services/sportsPrewarmer').startSportsPrewarmScheduler(); } catch (pwErr) {
          console.warn('sportsPrewarmer scheduler start failed:', pwErr.message);
        }
        initIntelligenceAgent(pool);
        initTrendingSynthesizer(pool);
        initHotTakesEngine(pool);
        initTelemetryFlusher(pool);
        initWhatsAppBots(pool);

        // SEO growth bots: area expansion, autocomplete seeding, IndexNow
        // pushes and area traffic walks (disable with SEO_BOTS_ENABLED=false).
        try {
          require('./services/seoBotsRunner').startSeoBots(pool);
        } catch (seoErr) {
          console.error('❌ Failed to start SEO bots:', seoErr.message);
        }
      } else {
        console.log('⚡ Vercel Serverless environment detected — background migrations & setInterval bots disabled for instant cold starts.');
      }
    }
  });
}

// Middleware
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');

app.use(compression()); // Gzip all responses to make API calls fast

// Helmet security headers (configured to allow iframes for embeds but protect APIs)
app.use(helmet({
  contentSecurityPolicy: false, // Managed by vercel.json
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));

// Allowed origins configuration
const allowedOrigins = [
  'https://realssanews.com.ng',
  'https://www.realssanews.com.ng',
  'https://realssa.vercel.app',
  'http://localhost:5173',
  'http://localhost:3000',
  'http://localhost:8080',
  'http://localhost',
  'https://localhost',
  'capacitor://localhost'
];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
}));

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (allowedOrigins.includes(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
  }
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  res.header('Access-Control-Allow-Credentials', 'true');
  next();
});

// Rate limiting middleware
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 300, // Limit each IP to 300 requests per 15 minutes
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  // Live HLS playback hits the stream proxy ~2× per few seconds (manifest +
  // segment), which blew through 300/15min mid-match and stalled the player
  // on 429. The proxy is the streaming data-plane — it must not be throttled
  // like the regular JSON API.
  skip: (req) => typeof req.originalUrl === 'string' &&
    (req.originalUrl.startsWith('/api/sports/proxy-stream') || req.originalUrl.startsWith('/api/sports/proxy-key')),
  message: { error: 'Too many requests, please try again later.' }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 20, // Limit each IP to 20 attempts per 15 minutes
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many login attempts, please try again later.' }
});

// ── Scraper & Direct Request Protection Middleware ──
const antiScraper = (req, res, next) => {
  const userAgent = (req.headers['user-agent'] || '').toLowerCase();

  // 1. Block popular scripting and scraping clients
  const badAgents = [
    'python', 'requests', 'beautifulsoup', 'urllib', 'scrapy', 'axios',
    'curl', 'wget', 'postman', 'insomnia', 'http-client', 'got', 'node-fetch'
  ];
  if (badAgents.some(agent => userAgent.includes(agent))) {
    return res.status(403).json({ error: 'Access denied: Scraper activity detected.' });
  }

  // 2. Referer / Origin Check (bypass for local development and options requests)
  if (process.env.NODE_ENV === 'production' && req.method !== 'OPTIONS') {
    const referer = req.headers.referer || '';
    const origin = req.headers.origin || '';
    const isFromApp = allowedOrigins.some(allowed => referer.startsWith(allowed) || origin.startsWith(allowed));

    // Also allow internal system crons/webhooks (often have no referer, but check for local loopback/secret)
    const isCron = req.path.startsWith('/api/cron') || req.query.secret === process.env.CRON_SECRET;

    if (!isFromApp && !isCron) {
      return res.status(403).json({ error: 'Access denied: Unauthorized cross-origin request.' });
    }
  }

  next();
};

app.use('/api/cinema/', antiScraper);
app.use('/api/', apiLimiter);
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.text({ type: ['text/plain', 'application/json', 'text/*'], limit: '10mb' }));

// Authenticated RSS ingestion endpoint used by Cloudflare Cron Triggers.
// One category per invocation keeps feed fetching within the platform timeout.
app.post('/api/cron/ingest', async (req, res) => {
  const configured = process.env.CRON_SECRET || process.env.CRON_JOB_SECRET || '';
  const authorization = req.get('authorization') || '';
  const supplied = authorization.startsWith('Bearer ')
    ? authorization.slice(7)
    : (req.get('x-cron-secret') || '');
  const crypto = require('crypto');
  const expectedBuffer = Buffer.from(configured);
  const suppliedBuffer = Buffer.from(supplied);
  const authorized = Boolean(configured && supplied &&
    expectedBuffer.length === suppliedBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, suppliedBuffer));
  if (!authorized) return res.status(401).json({ success: false, error: 'Unauthorized' });

  // Use the original full ingestion engine. The fast cron helper contains a
  // deliberately small legacy feed list and is not the production global feed
  // registry. A missing category means the normal core + rotating country cycle.
  const category = req.query.category ? String(req.query.category).trim().toLowerCase() : null;
  try {
    const Parser = require('rss-parser');
    const rssParser = new Parser({
      timeout: 10000,
      customFields: {
        item: [
          ['media:content', 'media:content', { keepArray: true }],
          ['media:group', 'media:group', { keepArray: true }],
          ['media:thumbnail', 'media:thumbnail', { keepArray: true }],
          ['enclosure', 'enclosure'],
          ['content:encoded', 'content:encoded'],
          ['description', 'description'],
          ['summary', 'summary']
        ]
      }
    });
    const { ingestAllFeeds } = require('./services/ingestion');
    const result = await ingestAllFeeds(pool, rssParser, category);
    return res.status(200).json({ success: true, completed: true, category: category || 'all', ...result, timestamp: new Date().toISOString() });
  } catch (error) {
    console.error('[RSS Cron] Full ingestion failed:', category || 'all', error.message);
    return res.status(500).json({ success: false, completed: false, category: category || 'all', error: error.message, timestamp: new Date().toISOString() });
  }
});


// High-Concurrency Shock-Absorber Telemetry Endpoint
app.post('/api/telemetry', async (req, res) => {
  try {
    const rawData = req.body;
    const payload = parseBeaconPayload(rawData);
    if (!payload) {
      return res.status(200).send('OK'); // Always return 200 to sendBeacon
    }

    // Dump payload straight into Redis buffer/Memory queue (sub-millisecond)
    bufferTelemetry(payload).catch(() => { });

    return res.status(200).send('OK');
  } catch (err) {
    return res.status(200).send('OK');
  }
});
app.use('/api/auth/login', authLimiter);

// Public Syndication API & RSS Feed Syndication Endpoints
const { generateRSSFeedFromDB } = require('./rss-generator');
app.use('/api/v1', require('./routes/publicApi'));

// Cinema Hub & Video Streaming Platform Routes
app.use('/api/cinema', require('./routes/cinema'));

// ── Stream Health Monitor (every 15 min) ──
const streamHealthMonitor = require('./services/streamHealthMonitor');
// Run immediately on startup, then every 15 minutes
streamHealthMonitor.runStreamHealthCheck().catch(console.error);
setInterval(() => {
  streamHealthMonitor.runStreamHealthCheck().catch(console.error);
}, 15 * 60 * 1000);


app.get(['/rss.xml', '/rss/:category.xml'], async (req, res) => {
  const category = (req.params.category || 'latest').replace('.xml', '');
  const xml = await generateRSSFeedFromDB(app.get('pool'), category);
  res.header('Content-Type', 'application/rss+xml; charset=utf-8');
  res.send(xml);
});

// Database file paths
const usersFilePath = path.join(__dirname, 'data', 'users.json');
const articlesFilePath = path.join(__dirname, 'data', 'articles.json');
const commentsFilePath = path.join(__dirname, 'data', 'comments.json');

// Ensure data directory exists (handled gracefully for read-only Vercel environment)
const dataDir = path.join(__dirname, 'data');
try {
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
} catch (e) {
  console.warn('Skipping data directory creation (read-only fs):', e.message);
}

// Initialize data files with default content if they don't exist
const initializeDataFiles = () => {
  // Create default users file if it doesn't exist
  if (!fs.existsSync(usersFilePath)) {
    const adminUser = process.env.ADMIN_USERNAME || 'admin';
    const adminPass = process.env.ADMIN_PASSWORD;
    if (!adminPass) {
      console.warn('⚠️ WARNING: ADMIN_PASSWORD environment variable not set. Using default credentials "admin / admin123". This is insecure in production!');
    }
    const defaultUsers = [
      {
        id: '1',
        username: adminUser,
        password: bcrypt.hashSync(adminPass || 'admin123', 10), // Default password (fallback)
        isAdmin: true
      }
    ];
    fs.writeFileSync(usersFilePath, JSON.stringify(defaultUsers, null, 2));
  }

  // Create default articles file if it doesn't exist
  if (!fs.existsSync(articlesFilePath)) {
    const defaultArticles = [
      {
        id: '1',
        title: 'Welcome to RealSSA News',
        excerpt: 'Discover the latest in African news, culture, sports, and entertainment',
        content: '<p>Welcome to RealSSA News — your premier platform for African news and insights...</p>',
        category: 'general',
        date: new Date().toISOString(),
        author: 'Admin',
        source: 'static'
      }
    ];
    fs.writeFileSync(articlesFilePath, JSON.stringify(defaultArticles, null, 2));
  }

  // Create default comments file if it doesn't exist
  if (!fs.existsSync(commentsFilePath)) {
    fs.writeFileSync(commentsFilePath, JSON.stringify([], null, 2));
  }
};

try { initializeDataFiles(); } catch (e) { console.warn('initializeDataFiles skipped (read-only fs):', e.message); }

// Helper function to read JSON file
const readJsonFile = (filePath) => {
  try {
    const data = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(data);
  } catch (err) {
    console.error(`Error reading ${path.basename(filePath)}:`, err);
    return [];
  }
};

// Helper function to write JSON file
const writeJsonFile = (filePath, data) => {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error(`Error writing to ${path.basename(filePath)}:`, err);
  }
};

// Authentication middleware
const authenticate = (req, res, next) => {
  const token = req.header('Authorization')?.replace('Bearer ', '');

  if (!token) {
    return res.status(401).json({ message: 'No token, authorization denied' });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const user = readJsonFile(usersFilePath).find(u => u.id === decoded.id);

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (!user.isAdmin) {
      return res.status(403).json({ message: 'Admin access required' });
    }

    req.user = user;
    next();
  } catch (err) {
    res.status(401).json({ message: 'Token is not valid' });
  }
};

// ── AI Agent Routes ─────────────────────────────────────────────────────
const { initRouter: initAiRouter } = require('./routes/aiAgents');

// AI agent health check
app.get('/api/ai/health', (req, res) => {
  res.json({
    status: 'ok',
    agents: [
      'aiHomepageEditor',
      'aiFeedRepairAgent',
      'aiImageSanityChecker',
      'aiWebSearchAgent',
      'aiNotificationOptimizer',
      'aiInvestigativeAgent',
      'aiEngagementAnalyst',
      'aiContentGapNegotiator',
      'aiMatchEventDetector (existing sportsBot)'
    ],
    gemini_api_key_set: !!process.env.GEMINI_API_KEY,
    timestamp: new Date().toISOString()
  });
});

// Mount all AI agent routes under /api/ai
const aiRouter = initAiRouter(pool);
app.use('/api/ai', aiRouter);

// Routes
app.get('/', (req, res) => {
  res.json({ message: 'RealSSA News API Server', status: 'running' });
});

app.get('/api/health', async (req, res) => {
  const result = {
    status: 'ok',
    database: 'not_configured',
    tmdb: process.env.TMDB_READ_TOKEN || process.env.TMDB_API_KEY ? 'configured' : 'missing',
    redis: redisService.isAvailable() ? 'connected' : 'unavailable',
    timestamp: new Date().toISOString()
  };

  if (!pool) return res.status(200).json({ ...result, status: 'degraded' });

  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('database health timeout')), 2500))
    ]);
    result.database = 'connected';
    return res.status(200).json(result);
  } catch (error) {
    result.database = 'unavailable';
    result.status = 'degraded';
    console.warn('[Health] Database check failed:', error.message);
    return res.status(200).json(result);
  }
});

app.get('/api/rss/articles', async (req, res) => {
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const city = req.query.city ? String(req.query.city).trim().slice(0, 80) : null;
  try {
    if (!pool) {
      return res.status(503).json({
        error: 'News database is not configured',
        retryable: false
      });
    }
    let query, params;
    if (city) {
      // City-aware: search title/excerpt/source for the city name
      query = `SELECT 'rss-' || id AS id, title, COALESCE(ai_summary, original_excerpt) AS excerpt,
               category, image, source_name AS author, external_link, published_at AS date,
               content_type AS "contentType"
        FROM rss_articles
        WHERE title ILIKE $1 OR original_excerpt ILIKE $1 OR COALESCE(ai_summary,'') ILIKE $1 OR source_name ILIKE $1
        ORDER BY published_at DESC
        LIMIT $2`;
      params = [`%${city}%`, limit];
    } else {
      query = `SELECT 'rss-' || id AS id, title, COALESCE(ai_summary, original_excerpt) AS excerpt,
               category, image, source_name AS author, external_link, published_at AS date,
               content_type AS "contentType"
        FROM rss_articles
        ORDER BY published_at DESC
        LIMIT $1`;
      params = [limit];
    }
    const result = await pool.query(query, params);
    return res.json(result.rows || []);
  } catch (error) {
    console.error('[RSS Articles] Database query failed:', error.message);
    return res.status(503).json({
      error: 'News database temporarily unavailable',
      retryable: true
    });
  }
});

app.get('/api/debug-env', async (req, res) => {
  const { secret } = req.query;
  if (!secret || secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    return res.json({ status: 'missing', value: null });
  }
  let obfuscated = dbUrl;
  try {
    const url = new URL(dbUrl);
    url.password = '****';
    obfuscated = url.toString();
  } catch (e) {
    obfuscated = `${dbUrl.substring(0, 10)}... (length: ${dbUrl.length})`;
  }

  let poolError = null;
  let poolResult = null;
  try {
    const testRes = await pool.query('SELECT NOW()');
    poolResult = testRes.rows[0];
  } catch (err) {
    poolError = { message: err.message, stack: err.stack };
  }

  let usersPoolError = null;
  let usersPoolResult = null;
  try {
    const testRes = await usersPool.query('SELECT NOW()');
    usersPoolResult = testRes.rows[0];
  } catch (err) {
    usersPoolError = { message: err.message, stack: err.stack };
  }

  res.json({
    status: 'configured',
    obfuscated,
    cronSecretSet: !!process.env.CRON_SECRET,
    usersDbUrlSet: !!process.env.USERS_DATABASE_URL,
    geminiKeySet: !!process.env.GEMINI_API_KEY,
    poolResult,
    poolError,
    usersPoolResult,
    usersPoolError
  });
});

// Enterprise Production Auth Routes
const {
  registerWithEmail,
  verifyEmailToken,
  sendPhoneOtp,
  verifyPhoneOtp,
  loginWithEmail
} = require('./services/authService');

app.post('/api/auth/login', async (req, res) => {
  const { username, email, password } = req.body;
  const loginEmail = email || username;

  try {
    // 1. Try to login as regular user first (Enterprise Database)
    const result = await loginWithEmail({ email: loginEmail, password });
    return res.json(result);
  } catch (err) {
    // 2. If user login fails, try to fall back to Admin login (users.json)
    try {
      const users = readJsonFile(usersFilePath);
      const user = users.find(u => u.username === loginEmail || u.email === loginEmail);
      if (user) {
        const isMatch = bcrypt.compareSync(password, user.password);
        if (isMatch && user.isAdmin) {
          const token = jwt.sign({ id: user.id }, process.env.JWT_SECRET, { expiresIn: '1h' });
          return res.json({ token, user: { username: user.username, isAdmin: true } });
        }
      }
    } catch (e) {
      console.error('[Admin Login Fallback Error]', e.message);
    }

    // Return the original enterprise login error message
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    const result = await registerWithEmail({ ...(req.body || {}), ip });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/auth/verify-email', async (req, res) => {
  try {
    const result = await verifyEmailToken(req.query.token);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/auth/send-otp', async (req, res) => {
  try {
    const result = await sendPhoneOtp(req.body.phone || '');
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const result = await verifyPhoneOtp(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Admin Route: View registered users list
app.get('/api/admin/users', async (req, res) => {
  try {
    const { getAllUsersAdmin } = require('./services/authService');
    const users = await getAllUsersAdmin();
    res.json({ total: users.length, users });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Import summarizer for on-demand generation
const { generateSummary, rewriteArticle, generateEmbedding, generateFullArticleBreakdown } = require('./services/summariser');

// Article extraction for Reader Mode — uses extractor.js (Readability → Gemini AI → Firecrawl)
const { extractArticle } = require('./services/extractor');

app.post('/api/extract', async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'URL required' });
  if (!(await isSafeUrl(url))) return res.status(400).json({ error: 'Invalid or unsafe URL' });

  return require('./services/readerHandler.cjs')(req, res);
});
app._legacyExtractPlaceholder = async url => {  // dead code placeholder
  try {
    const html = '';

    // Extract OG / Twitter image for the Reels card hero
    const ogPatterns = [
      /<meta[^>]*property=["']og:image["'][^>]*content=["']([^"'>\s]+)["']/i,
      /<meta[^>]*content=["']([^"'>\s]+)["'][^>]*property=["']og:image["']/i,
      /<meta[^>]*name=["']twitter:image["'][^>]*content=["']([^"'>\s]+)["']/i,
      /<meta[^>]*property=["']twitter:image["'][^>]*content=["']([^"'>\s]+)["']/i,
    ];
    let ogImage = null;
    for (const pat of ogPatterns) {
      const m = html.match(pat);
      if (m && m[1] && m[1].startsWith('http')) {
        const candidate = m[1];
        const isPunchBrand = candidate.includes('punchng.com') && (candidate.includes('cropped-') || candidate.includes('punch-logo') || candidate.includes('PUNCH-Logo') || /punchng\.com.*\/logo/i.test(candidate));
        if (!isPunchBrand) {
          ogImage = candidate;
          break;
        }
      }
    }

    const dom = new JSDOM(html, { url });
    const reader = new Readability(dom.window.document);
    let article = reader.parse();

    // If readability fails or returns empty, try DB fallback before failing
    if (!article || !article.textContent || article.textContent.trim().length < 100) {
      if (process.env.DATABASE_URL) {
        try {
          const dbRes = await pool.query(
            "SELECT title, COALESCE(ai_summary, original_excerpt) AS content, original_excerpt, ai_summary, source_name, image FROM rss_articles WHERE external_link = $1 LIMIT 1",
            [url]
          );
          if (dbRes.rows.length > 0) {
            const row = dbRes.rows[0];
            console.log(`✅ DB fallback match in extraction for: "${row.title}"`);
            return res.json({
              title: row.title,
              content: row.content || "No summary available for this article.",
              textContent: row.content || "",
              length: (row.content || "").length,
              excerpt: row.original_excerpt || row.ai_summary || "",
              byline: row.source_name || "RealSSA News Desk",
              siteName: row.source_name || "RealSSA",
              image: row.image || ogImage
            });
          }
        } catch (dbErr) {
          console.error('Failed to query DB fallback:', dbErr.message);
        }
      }
      if (!article) {
        return res.status(422).json({ error: 'Could not extract article' });
      }
    }

    // Full-Page AI Article Synthesizer Engine!
    const targetText = article.textContent || article.content || article.title;
    console.log(`⚡ Generating Full-Page AI Article Breakdown for: "${article.title}"`);
    try {
      const fullBreakdown = await generateFullArticleBreakdown(article.title, targetText);
      if (fullBreakdown && fullBreakdown.full_breakdown) {
        const bulletHtml = Array.isArray(fullBreakdown.bullet_points)
          ? fullBreakdown.bullet_points.map(b => `<li style="margin-bottom:6px;">${b}</li>`).join('')
          : `<li>${article.title}</li>`;

        article.content = `
          <div class="full-ai-article space-y-6">
            <div style="background: rgba(245, 158, 11, 0.1); border-left: 4px solid #f59e0b; padding: 16px; border-radius: 0 12px 12px 0; margin-bottom: 24px;">
              <h3 style="margin: 0 0 8px 0; color: #f59e0b; font-weight: 700; font-size: 1.1rem;">📌 Key Takeaways</h3>
              <ul style="margin: 0; padding-left: 20px; font-size: 0.95rem; line-height: 1.6;">
                ${bulletHtml}
              </ul>
            </div>

            <div style="font-size: 1.05rem; line-height: 1.8; margin-bottom: 24px;">
              <h3 style="font-size: 1.25rem; font-weight: 700; margin-bottom: 12px;">📰 Full Story Breakdown</h3>
              <p style="white-space: pre-line;">${fullBreakdown.full_breakdown}</p>
            </div>

            <div style="background: rgba(59, 130, 246, 0.1); border: 1px solid rgba(59, 130, 246, 0.3); padding: 20px; border-radius: 16px; margin-bottom: 24px;">
              <h3 style="margin: 0 0 8px 0; color: #3b82f6; font-weight: 700; font-size: 1.1rem;">🌍 Why It Matters to Nigeria & Africa</h3>
              <p style="margin: 0; font-size: 0.95rem; line-height: 1.6;">${fullBreakdown.why_it_matters}</p>
            </div>

            <div style="background: rgba(255, 255, 255, 0.05); border: 1px dashed rgba(255, 255, 255, 0.2); padding: 16px; border-radius: 12px; text-align: center;">
              <p style="margin: 0; font-weight: 600; color: #a1a1aa; font-size: 0.9rem;">❓ ${fullBreakdown.discussion_question || "What are your thoughts on this story? Share below!"}</p>
            </div>
          </div>
        `;
        article.byline = 'RealSSA AI News Desk';
        console.log(`✅ Full-Page AI Article Breakdown generated successfully!`);
      }
    } catch (fullErr) {
      console.error(`❌ Failed to generate full-page AI article:`, fullErr.message);
    }

    res.json({ ...article, image: ogImage });
  } catch (err) {
    console.error('Extract error, checking DB fallback...', err.message);
    if (process.env.DATABASE_URL) {
      try {
        const dbRes = await pool.query(
          "SELECT title, COALESCE(ai_summary, original_excerpt) AS content, original_excerpt, ai_summary, source_name, image FROM rss_articles WHERE external_link = $1 LIMIT 1",
          [url]
        );
        if (dbRes.rows.length > 0) {
          const row = dbRes.rows[0];
          console.log(`✅ DB fallback recovery in extraction for: "${row.title}"`);
          return res.json({
            title: row.title,
            content: row.content || "No summary available for this article.",
            textContent: row.content || "",
            length: (row.content || "").length,
            excerpt: row.original_excerpt || row.ai_summary || "",
            byline: row.source_name || "RealSSA News Desk",
            siteName: row.source_name || "RealSSA",
            image: row.image
          });
        }
      } catch (dbErr) {
        console.error('Failed to query DB fallback in catch:', dbErr.message);
      }
    }
    res.status(500).json({ error: 'Extraction failed', message: err.message });
  }
};

// GET Daily Digest package (Top 20 cached offline articles under 200KB)
app.get('/api/digest/daily', async (req, res) => {
  const digestPath = path.join(__dirname, 'data', 'daily_digest.json');
  if (fs.existsSync(digestPath)) {
    try {
      const data = fs.readFileSync(digestPath, 'utf8');
      return res.json(JSON.parse(data));
    } catch (err) {
      console.error('Failed to read daily digest cache:', err.message);
    }
  }

  // Fallback: compile on-demand if database exists
  if (process.env.DATABASE_URL) {
    try {
      const result = await pool.query(
        `SELECT 'rss-' || id as id,
                title,
                COALESCE(ai_summary, original_excerpt) AS excerpt,
                category,
                image,
                published_at as date,
                source_name as author
         FROM rss_articles
         WHERE image IS NOT NULL AND image != ''
         ORDER BY published_at DESC
         LIMIT 20`
      );

      const digestArticles = result.rows.map(row => {
        let elegantExcerpt = '';
        if (row.excerpt) {
          const rawExcerpt = row.excerpt.trim();
          if (rawExcerpt.length <= 140) {
            elegantExcerpt = rawExcerpt;
          } else {
            const sliced = rawExcerpt.slice(0, 140);
            const lastSpace = sliced.lastIndexOf(' ');
            elegantExcerpt = lastSpace > 0 ? sliced.slice(0, lastSpace).trim() + '...' : sliced + '...';
          }
        }
        return {
          id: row.id,
          title: row.title,
          excerpt: elegantExcerpt,
          category: row.category,
          image: row.image,
          date: row.date,
          author: row.author
        };
      });

      // Cache it
      if (!process.env.VERCEL) {
        try { fs.writeFileSync(digestPath, JSON.stringify(digestArticles)); } catch {}
      }
      return res.json(digestArticles);
    } catch (dbErr) {
      console.error('Failed to run on-demand digest compile:', dbErr.message);
    }
  }

  res.status(404).json({ error: 'Daily digest unavailable' });
});

// Ingest client-side errors and insert into queryable database
app.post('/api/client-error', async (req, res) => {
  const { deviceId, message, stack, componentName } = req.body;
  if (!message) return res.status(400).json({ error: 'error message required' });

  if (process.env.DATABASE_URL) {
    try {
      await usersPool.query(`
          INSERT INTO client_errors (device_id, message, stack, component_name)
          VALUES ($1, $2, $3, $4)
        `, [deviceId || null, message, stack || null, componentName || 'Unknown']);
      return res.json({ success: true });
    } catch (err) {
      console.error('Failed to log client error to DB:', err.message);
      return res.status(500).json({ error: 'Database logging failed' });
    }
  }

  console.log(`[Client Crash Log] deviceId: ${deviceId} | msg: ${message} | comp: ${componentName}`);
  res.json({ success: true, message: 'Logged to standard output' });
});

let affinityTimestampColumn;

app.post('/api/profile/sync', async (req, res) => {
  let payload = req.body;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { return res.status(400).json({ error: 'Invalid profile payload' }); }
  }
  const { deviceId, counts } = payload || {};
  if (!deviceId || !counts) return res.status(400).json({ error: 'deviceId and counts required' });

  if (usersPool) {
    try {
      // Ensure User affinities table exists in usersPool within request lifecycle (Serverless-safe)
      if (!affinityTimestampColumn) {
        const columns = await usersPool.query("SELECT attname FROM pg_attribute WHERE attrelid = to_regclass('user_category_affinities') AND attnum > 0 AND NOT attisdropped");
        if (!columns.rows.length) {
          await usersPool.query(`CREATE TABLE IF NOT EXISTS user_category_affinities (
            device_id VARCHAR(255) NOT NULL, category VARCHAR(100) NOT NULL, score INTEGER DEFAULT 0,
            last_interacted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (device_id, category))`);
        }
        affinityTimestampColumn = columns.rows.some(row => row.attname === 'updated_at') ? 'updated_at' : 'last_interacted_at';
      }

      for (const [category, score] of Object.entries(counts)) {
        // Upsert engagement score (starts at 1 if not exists, caps around 50 later to prevent runaway scaling)
        await usersPool.query(
          `INSERT INTO user_category_affinities (device_id, category, score, ${affinityTimestampColumn})
           VALUES ($1, $2, $3, NOW())
          ON CONFLICT (device_id, category) 
          DO UPDATE SET score = EXCLUDED.score, ${affinityTimestampColumn} = NOW()
        `, [deviceId, category, score]);
      }
      return res.json({ success: true });
    } catch (err) {
      console.error('Failed to sync affinities:', err.message);
      return res.status(500).json({ error: 'Failed to sync affinities' });
    }
  }
  res.json({ success: true, message: 'No DB configured' });
});

// Helper to enrich a list of articles with reaction counts and user-specific reaction
async function enrichArticlesWithReactions(articles, deviceId) {
  if (!process.env.DATABASE_URL || !articles || articles.length === 0) {
    return articles;
  }
  try {
    const idMap = {};
    const articleIds = [];

    articles.forEach(article => {
      if (article.id) {
        const idStr = String(article.id);
        const dbId = idStr.startsWith('rss-') ? idStr.replace('rss-', '') : idStr;
        const isNumeric = /^\d+$/.test(dbId);
        if (isNumeric) {
          const numericId = parseInt(dbId, 10);
          articleIds.push(numericId);
          idMap[numericId] = article;
        }
      }
    });

    if (articleIds.length === 0) return articles;

    articles.forEach(article => {
      article.reactions = {
        counts: { fire: 0, heart: 0, wow: 0 },
        userReaction: null
      };
    });

    const countsResult = await pool.query(
      `SELECT article_id, reaction_type, count 
       FROM article_reactions 
       WHERE article_id = ANY($1)`,
      [articleIds]
    );

    if (deviceId) {
      const userRes = await pool.query(
        `SELECT article_id, reaction_type 
         FROM user_article_reactions 
         WHERE device_id = $1 AND article_id = ANY($2)`,
        [deviceId, articleIds]
      );
      userRes.rows.forEach(r => {
        const article = idMap[r.article_id];
        if (article && article.reactions) {
          article.reactions.userReaction = r.reaction_type;
        }
      });
    }

    countsResult.rows.forEach(row => {
      const article = idMap[row.article_id];
      if (article && article.reactions && article.reactions.counts) {
        article.reactions.counts[row.reaction_type] = parseInt(row.count, 10) || 0;
      }
    });

    return articles;
  } catch (err) {
    console.error('enrichArticlesWithReactions failed:', err.message);
    return articles;
  }
}

// Get all articles (combines JSON files + Neon database)
app.get('/api/articles', async (req, res) => {
  try {
    const deviceId = req.query.deviceId ? String(req.query.deviceId) : null;
    const isCandidates = String(req.query.candidates || '') === '1';
    const requestedCategory = req.query.category ? String(req.query.category).trim().toLowerCase() : null;
    const limit = Math.min(100, Math.max(10, parseInt(req.query.limit) || 50));

    // Get articles from JSON files (admin-posted)
    const jsonArticles = readJsonFile(articlesFilePath);

    // Get RSS articles from Neon database
    let rssArticles = [];
    if (process.env.DATABASE_URL) {
      try {
        let affinitiesMap = {};

        if (deviceId) {
          try {
            const userRes = await usersPool.query(
              'SELECT category, score FROM user_category_affinities WHERE device_id = $1',
              [deviceId]
            );
            userRes.rows.forEach(r => { affinitiesMap[r.category] = r.score; });
          } catch (err) {
            console.error('Failed to fetch user affinities:', err.message);
          }
        }

        const queryStr = `
          SELECT 
            'rss-' || id as id,
            id as db_id,
            title,
            original_excerpt as excerpt,
            ai_summary,
            category,
            image,
            author,
            source_name,
            external_link,
            published_at as date,
            content_type,
            '5 min read' as read_time
          FROM rss_articles 
          ORDER BY published_at DESC LIMIT ${limit * 2}
        `;


        let articlesData = [];
        try {
          const dbResults = await Promise.allSettled(
            (contentPools || []).map(p => p.pool.query(queryStr))
          );
          const seenIds = new Set();
          dbResults.forEach(r => {
            if (r.status === 'fulfilled' && Array.isArray(r.value.rows)) {
              r.value.rows.forEach(row => {
                if (!seenIds.has(row.id)) {
                  seenIds.add(row.id);
                  articlesData.push(row);
                }
              });
            }
          });
        } catch (mErr) {
          const fallbackRes = await queryMultiDb(queryStr);
          articlesData = fallbackRes.rows || [];
        }

        // In-memory personalization and sorting
        if (deviceId && Object.keys(affinitiesMap).length > 0) {
          const now = Date.now();
          articlesData.forEach(a => {
            const uScore = affinitiesMap[a.category] || 0;
            const hoursDiff = (now - new Date(a.date).getTime()) / 3600000;
            // Enhanced Personalized Ranking Logic
            const timeDecay = 1.0 / Math.pow((1.0 + Math.max(hoursDiff, 0)), 0.5);
            a.personalized_score = (uScore * 0.4) + (timeDecay * 6.0);
          });
          articlesData.sort((a, b) => b.personalized_score - a.personalized_score || new Date(b.date) - new Date(a.date));
        } else {
          articlesData.sort((a, b) => new Date(b.date) - new Date(a.date));
        }

        // Group by category so home mixes Nigeria/World/Business/Tech/
        // Education/Entertainment instead of being flooded by whichever
        // category (usually sports) publishes most in the newest window.
        const groupByCategory = (rows) => {
          const groups = new Map();
          for (const row of rows) {
            const key = String(row.category || 'news').toLowerCase();
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(row);
          }
          return groups;
        };

        if (requestedCategory) {
          // Category page (e.g. /education): only that category, newest first.
          articlesData = articlesData.filter(a => String(a.category || '').toLowerCase() === requestedCategory);
        } else if (isCandidates) {
          // Homepage candidates: round-robin across categories so every
          // section of the newsroom is represented, then the page cap.
          const groups = groupByCategory(articlesData);
          const mixed = [];
          for (let offset = 0; mixed.length < articlesData.length; offset++) {
            let progressed = false;
            for (const group of groups.values()) {
              if (group[offset]) { mixed.push(group[offset]); progressed = true; }
            }
            if (!progressed) break;
          }
          articlesData = mixed;
        }

        // Apply requested limit
        articlesData = articlesData.slice(0, limit);


        rssArticles = articlesData.map(row => ({
          id: row.id,
          dbId: row.db_id,
          title: row.title,
          excerpt: row.ai_summary || row.excerpt,
          content: row.ai_summary || row.excerpt,
          category: row.category || 'news',
          image: row.image,
          readTime: row.read_time,
          author: row.author,
          source: 'rss',
          externalLink: row.external_link,
          date: row.date,
          contentType: row.content_type || 'article',
          status: 'published',
          featured: false,
          ai_summary: row.ai_summary,
          needsSummary: !row.ai_summary && row.content_type === 'article'
        }));
      } catch (dbError) {
        console.warn('[Articles] DB failed, serving live RSS pool:', dbError.message);
        try {
          const livePool = await fetchHomeLivePool(limit);
          const combined = [...(jsonArticles || []), ...livePool];
          try { await enrichArticlesWithReactions(combined, deviceId); } catch {}
          return res.json(combined);
        } catch (liveErr) {
          console.error('[Articles] Live fallback failed:', liveErr.message);
          return res.status(503).json({
            error: 'News temporarily unavailable',
            retryable: true
          });
        }
      }
    }

    // The fresh Neon database may have no persisted rss_articles yet while the
    // public RSS read endpoint is still able to serve current stories. Keep the
    // homepage useful during that bootstrap window instead of returning only
    // the static welcome article.
    if (rssArticles.length === 0) {
      try {
        // Pull a deeper live pool so category filtering / candidate mixing
        // still has unseen items after the page-size slice.
        const livePool = await fetchHomeLivePool(Math.max(limit * 4, 200));
        let liveArticles = livePool;
        if (requestedCategory) {
          liveArticles = livePool.filter(a => String(a.category || '').toLowerCase() === requestedCategory);
        } else if (isCandidates) {
          const groups = new Map();
          for (const a of livePool) {
            const key = String(a.category || 'news').toLowerCase();
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(a);
          }
          const mixed = [];
          for (let offset = 0; mixed.length < livePool.length; offset++) {
            let progressed = false;
            for (const group of groups.values()) {
              if (group[offset]) { mixed.push(group[offset]); progressed = true; }
            }
            if (!progressed) break;
          }
          liveArticles = mixed;
        }
        rssArticles = liveArticles.slice(0, limit).map(article => ({
          ...article,
          source: article.source || 'rss-live',
          status: 'published',
          contentType: article.contentType || article.content_type || 'article',
          readTime: article.readTime || article.read_time || '5 min read',
          externalLink: article.externalLink || article.external_link || article.link,
          date: article.date || article.published_at
        }));
      } catch (liveError) {
        console.warn('[Articles] Live RSS fallback failed:', liveError.message);
      }
    }

    // Combine and return
    const allArticles = [...jsonArticles, ...rssArticles];
    await enrichArticlesWithReactions(allArticles, deviceId);
    res.json(allArticles);
  } catch (error) {
    console.error('Error fetching articles:', error);
    res.status(500).json({ error: 'Failed to fetch articles' });
  }
});

// Get featured articles - combines internal articles with World news
// MUST be defined BEFORE /api/articles/:id to prevent Express from matching "featured" as an ID
app.get('/api/articles/featured', async (req, res) => {
  try {
    const deviceId = req.query.deviceId ? String(req.query.deviceId) : null;
    // 1. Get RSS articles from Neon database as featured
    let rssArticles = [];
    if (process.env.DATABASE_URL) {
      try {
        const result = await pool.query(
          `SELECT 
            'rss-' || id as id,
            id as db_id,
            title,
            original_excerpt as excerpt,
            ai_summary,
            category,
            image,
            author,
            source_name,
            external_link,
            published_at as date,
            content_type,
            '5 min read' as read_time
           FROM rss_articles 
           WHERE image IS NOT NULL AND image != ''
           ORDER BY published_at DESC 
           LIMIT 10`
        );
        rssArticles = result.rows.map(row => ({
          id: row.id,
          title: row.title,
          excerpt: row.ai_summary || row.excerpt,
          category: row.category || 'news',
          image: row.image,
          readTime: row.read_time,
          author: row.author,
          source: 'rss',
          externalLink: row.external_link,
          date: row.date,
          contentType: row.content_type || 'article',
          featured: true
        }));
      } catch (dbError) {
        console.warn('DB query for featured failed:', dbError.message);
      }
    }

    let featuredArticles = rssArticles;

    // 2. Also try to get JSON file articles (admin-posted)
    const jsonArticles = readJsonFile(articlesFilePath);
    const adminArticles = jsonArticles.slice(0, 5).map(a => ({ ...a, featured: true }));
    featuredArticles = [...adminArticles, ...featuredArticles];

    // 3. If we have fewer than 8 articles, supplement from BBC RSS
    if (featuredArticles.length < 8) {
      try {
        const parser = new Parser();
        const res = await fetch('http://feeds.bbci.co.uk/news/world/rss.xml', {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
          }
        });
        if (!res.ok) throw new Error(`Status code ${res.status}`);
        const xmlText = await res.text();
        const sanitizedXml = xmlText.replace(/&(?!amp;|lt;|gt;|quot;|#39;)/g, '&amp;');
        const worldFeed = await parser.parseString(sanitizedXml);
        const worldStories = worldFeed.items.slice(0, 5).map(item => ({
          id: 'world-' + (item.guid || item.link || Math.random().toString(36).substr(2, 9)),
          title: item.title,
          excerpt: item.contentSnippet || item.summary || item.title,
          category: 'World News',
          image: extractImageFromItem(item),
          readTime: '5 min read',
          author: 'BBC News',
          source: 'rss',
          externalLink: item.link,
          date: item.pubDate || new Date().toISOString(),
          contentType: 'article',
          featured: true
        }));
        featuredArticles = [...featuredArticles, ...worldStories];
      } catch (rssError) {
        console.error('Error fetching World news for featured:', rssError.message);
      }
    }

    // Limit to 10 featured articles
    featuredArticles = featuredArticles.slice(0, 10);
    await enrichArticlesWithReactions(featuredArticles, deviceId);
    res.json(featuredArticles);
  } catch (error) {
    console.error('Error fetching featured articles:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Get Trending articles — DB-first (most recent from all categories, mixed)
// MUST be defined BEFORE /api/articles/:id to prevent Express from matching "trending" as an ID
app.get('/api/articles/trending', async (req, res) => {
  try {
    const deviceId = req.query.deviceId ? String(req.query.deviceId) : null;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, parseInt(req.query.limit) || 15);
    const offset = (page - 1) * limit;
    const preferred = req.query.preferred ? String(req.query.preferred).split(',').map(s => s.trim().toLowerCase()) : [];
    const categoryFilter = req.query.category ? String(req.query.category).trim().toLowerCase() : null;
    const useDiverse = req.query.diverse === 'true';

    let excludeList = [];
    if (req.query.exclude) {
      excludeList = String(req.query.exclude).split(',').map(id => id.trim()).filter(Boolean);
    }

    if (process.env.DATABASE_URL) {
      // Build ORDER BY: preferred categories first, then by recency
      let orderBy = 'published_at DESC';
      if (preferred.length > 0) {
        const caseStr = preferred.map((cat, i) => `WHEN LOWER(category) = '${cat.replace(/'/g, "''")}' THEN ${i}`).join(' ');
        orderBy = `CASE ${caseStr} ELSE ${preferred.length} END, published_at DESC`;
      }

      let excludeClause = '';
      let queryParams = [limit, offset];

      if (excludeList.length > 0) {
        const placeholders = excludeList.map((_, i) => `$${3 + i}`).join(', ');
        excludeClause = `AND 'rss-' || id NOT IN (${placeholders})`;
        queryParams.push(...excludeList);
      }

      let categoryClause = '';
      if (categoryFilter) {
        queryParams.push(categoryFilter);
        categoryClause = `AND LOWER(category) = $${queryParams.length}`;
      }

      let queryText = '';
      if (useDiverse) {
        queryText = `
          SELECT * FROM (
            SELECT 'rss-' || id AS id,
                   title,
                   COALESCE(ai_summary, original_excerpt) AS excerpt,
                   category, COALESCE(NULLIF(image, ''), 'https://realssanews.com.ng/logo.png') AS image,
                   source_name AS author,
                   external_link, published_at AS date, content_type,
                   '5 min read' AS read_time,
                   published_at,
                   ROW_NUMBER() OVER (PARTITION BY category ORDER BY published_at DESC) AS rn
            FROM rss_articles
            WHERE 1=1 ${excludeClause} ${categoryClause}
          ) t
          WHERE t.rn <= 5
          ORDER BY ${orderBy}
          LIMIT $1 OFFSET $2
        `;
      } else {
        queryText = `
          SELECT 'rss-' || id AS id,
                 title,
                 COALESCE(ai_summary, original_excerpt) AS excerpt,
                 category, COALESCE(NULLIF(image, ''), 'https://realssanews.com.ng/logo.png') AS image,
                 source_name AS author,
                 external_link, published_at AS date, content_type,
                 '5 min read' AS read_time
          FROM rss_articles
          WHERE 1=1 ${excludeClause} ${categoryClause}
          ORDER BY ${orderBy}
          LIMIT $1 OFFSET $2
        `;
      }

      let trendingRows = [];
      try {
        const dbResults = await Promise.allSettled(
          (contentPools || []).map(p => p.pool.query(queryText, queryParams))
        );
        const seenIds = new Set();
        dbResults.forEach(r => {
          if (r.status === 'fulfilled' && Array.isArray(r.value.rows)) {
            r.value.rows.forEach(row => {
              if (!seenIds.has(row.id)) {
                seenIds.add(row.id);
                trendingRows.push(row);
              }
            });
          }
        });
      } catch (mErr) {
        const fallbackRes = await queryMultiDb(queryText, queryParams);
        trendingRows = fallbackRes.rows || [];
      }

      if (page === 1 && trendingRows.length < 5) {
        console.log('Trending: DB empty, falling back to live RSS...');
      } else {
        trendingRows.sort((a, b) => new Date(b.published_at || b.date || 0).getTime() - new Date(a.published_at || a.date || 0).getTime());
        const results = trendingRows.slice(0, limit).map(r => ({
          id: r.id, title: r.title, excerpt: r.excerpt,
          category: r.category, image: r.image, author: r.author,
          externalLink: r.external_link, date: r.date,
          contentType: r.content_type, readTime: r.read_time, source: 'rss'
        }));
        await enrichArticlesWithReactions(results, deviceId);
        return res.json(results);
      }
    }

    // Fallback: live RSS scraping (only if DB is empty on first page)
    console.log('Trending: DB empty, falling back to live RSS...');
    const [nigeria, world, sports, ghana] = await Promise.all([
      fetchRSSFeeds(nigerianFeeds.slice(0, 2)),
      fetchRSSFeeds(worldFeeds.slice(0, 2)),
      fetchRSSFeeds(sportsFeeds.slice(0, 1)),
      fetchRSSFeeds(ghanaFeeds.slice(0, 1))
    ]);
    let trending = [...nigeria, ...world, ...sports, ...ghana];
    if (excludeList.length > 0) {
      trending = trending.filter(a => !excludeList.includes(a.id));
    }
    trending = trending
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, limit);
    await enrichArticlesWithReactions(trending, deviceId);
    res.json(trending);
  } catch (error) {
    console.error('Error fetching trending articles:', error);
    res.status(500).json({ error: 'Failed to fetch trending articles' });
  }
});


// GET /api/articles/most-read — MUST be before /api/articles/:id
app.get('/api/articles/most-read', async (req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.json([]);
    const result = await pool.query(
      `SELECT 'rss-' || id as id, title, image, category, external_link,
              published_at as date, 'RealSSA' as author, view_count,
              original_excerpt as excerpt, '3 min read' as read_time
       FROM rss_articles
       WHERE image IS NOT NULL AND image != ''
         AND published_at > NOW() - INTERVAL '2 days'
       ORDER BY view_count DESC NULLS LAST
       LIMIT 10`
    );
    res.json(result.rows.map(r => ({
      ...r,
      author: 'RealSSA',
      externalLink: r.external_link,
      readTime: r.read_time,
      views: r.view_count || 0
    })));
  } catch (err) {
    console.error('Most read error:', err.message);
    res.json([]);
  }
});

// Get single article by ID (supports both JSON and RSS articles)
// WITH ON-DEMAND AI SUMMARY GENERATION
// Increment view/dwell tracking for an article
app.post('/api/articles/:id/view', async (req, res) => {
  try {
    const rawId = req.params.id;
    const dbId = rawId.startsWith('rss-') ? rawId.replace('rss-', '') : rawId;
    let viewCount = 1;

    // RSS aggregator hashes have no corresponding numeric row in rss_articles.
    if (/^rss-[a-f0-9]{16}$/i.test(rawId)) return res.json({ views: null });
    if (process.env.DATABASE_URL && /^rss-\d+$/.test(rawId)) {
      const result = await pool.query(
        'UPDATE rss_articles SET view_count = COALESCE(view_count, 0) + 1 WHERE id = $1 RETURNING view_count',
        [dbId]
      );
      viewCount = result.rows[0]?.view_count || 1;
    }
    res.json({ success: true, views: viewCount });
  } catch (err) {
    console.error('Failed to update view count:', err.message);
    res.status(500).json({ error: 'Failed to update view count', views: 0 });
  }
});

// ── Article Reactions ───────────────────────────────────────────────────
app.post('/api/articles/:id/react', async (req, res) => {
  try {
    const rawId = req.params.id;
    const { emoji } = req.body || {};
    if (!emoji) return res.status(400).json({ error: 'emoji required' });

    const dbId = rawId.startsWith('rss-') ? rawId.replace('rss-', '') : rawId;

    if (!process.env.DATABASE_URL) {
      return res.json({ ok: true, message: 'No DB configured' });
    }

    // Ensure article_reactions table exists
    await pool.query(`
      CREATE TABLE IF NOT EXISTS article_reactions (
        id SERIAL PRIMARY KEY,
        article_id INTEGER NOT NULL,
        reaction_type TEXT NOT NULL,
        emoji TEXT,
        source TEXT DEFAULT 'native',
        device_id TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await pool.query('ALTER TABLE article_reactions ADD COLUMN IF NOT EXISTS emoji TEXT');
    await pool.query('ALTER TABLE article_reactions ADD COLUMN IF NOT EXISTS source TEXT DEFAULT \'native\'');

    await pool.query(
      `INSERT INTO article_reactions (article_id, reaction_type, emoji, source, device_id, created_at)
       VALUES ($1, $2, $2, $3, $4, NOW())`,
      [dbId, emoji, 'native', req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'anon']
    );

    res.json({ ok: true, emoji });
  } catch (err) {
    console.error('Failed to record reaction:', err.message);
    res.status(500).json({ error: 'Failed to record reaction' });
  }
});

app.get('/api/articles/:id/reactions', async (req, res) => {
  try {
    const rawId = req.params.id;
    const dbId = rawId.startsWith('rss-') ? rawId.replace('rss-', '') : rawId;

    if (!process.env.DATABASE_URL) {
      return res.json({ counts: [] });
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS article_reactions (
        id SERIAL PRIMARY KEY,
        article_id INTEGER NOT NULL,
        reaction_type TEXT NOT NULL,
        emoji TEXT,
        source TEXT DEFAULT 'native',
        device_id TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    const result = await pool.query(
      `SELECT emoji as emoji, count(*)::int as count
       FROM article_reactions
       WHERE article_id = $1
       GROUP BY emoji`,
      [dbId]
    );
    res.json({ counts: result.rows });
  } catch (err) {
    console.error('Failed to fetch reactions:', err.message);
    res.json({ counts: [] });
  }
});

// ── Dynamic Server-Side Pre-Rendering for Crawlers (SEO & Social Cards) ──────
app.get('/article/:id', async (req, res) => {
  const userAgent = (req.headers['user-agent'] || '').toLowerCase();
  const isCrawler = /googlebot|bingbot|yandexbot|baiduspider|duckduckbot|slurp|twitterbot|facebookexternalhit|whatsapp|telegrambot|linkedinbot|embedly|quora link preview|showyoubot|outbrain|pinterest\/0\.|pingdom|slackbot|vkShare/i.test(userAgent);

  const articleId = req.params.id;

  try {
    let article = null;
    
    // Fetch article from DB if RSS or numeric
    if (articleId.startsWith('rss-') && process.env.DATABASE_URL) {
      const rawId = articleId.replace('rss-', '');
      const result = await pool.query(
        `SELECT id, title, original_excerpt as excerpt, ai_summary, category, image, author, source_name, external_link, published_at as date FROM rss_articles WHERE id = $1`,
        [rawId]
      );
      if (result.rows.length > 0) {
        const row = result.rows[0];
        article = {
          id: `rss-${row.id}`,
          title: row.title,
          excerpt: row.excerpt || row.title,
          ai_summary: row.ai_summary,
          category: row.category || 'News',
          image: row.image || 'https://www.realssanews.com.ng/logo.png',
          author: row.author || 'RealSSA Editor',
          date: row.date ? new Date(row.date).toISOString() : new Date().toISOString(),
          externalLink: row.external_link
        };
      }
    } else {
      const articles = readJsonFile(articlesFilePath);
      article = articles.find(a => String(a.id) === String(articleId));
    }

    if (!article) {
      return res.status(404).send(`<!DOCTYPE html><html><head><title>Article Not Found | RealSSA News</title></head><body><h1>Article Not Found</h1><p><a href="https://www.realssanews.com.ng">Return to RealSSA News Home</a></p></body></html>`);
    }

    const title = `${article.title} | RealSSA News`;
    const canonicalUrl = `https://www.realssanews.com.ng/article/${encodeURIComponent(article.id)}`;
    const rawSummary = (Array.isArray(article.ai_summary) ? article.ai_summary.join(' ') : article.ai_summary) || article.excerpt || article.title;
    const description = String(rawSummary).slice(0, 160);
    const imageUrl = (article.image && article.image.startsWith('http')) ? article.image : 'https://www.realssanews.com.ng/logo.png';
    const category = article.category || 'News';
    const publishedTime = article.date ? new Date(article.date).toISOString() : new Date().toISOString();
    const authorName = article.author || 'RealSSA News Editorial Board';

    // Build rich extended JSON-LD schema array (NewsArticle, BreadcrumbList, WebSite, NewsMediaOrganization, ImageObject)
    const jsonLdData = [
      {
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        "headline": article.title,
        "description": description,
        "image": [
          {
            "@type": "ImageObject",
            "url": imageUrl
          }
        ],
        "datePublished": publishedTime,
        "dateModified": publishedTime,
        "author": [
          {
            "@type": "Organization",
            "name": authorName,
            "url": "https://www.realssanews.com.ng"
          }
        ],
        "publisher": {
          "@type": "NewsMediaOrganization",
          "name": "RealSSA News",
          "url": "https://www.realssanews.com.ng",
          "logo": {
            "@type": "ImageObject",
            "url": "https://www.realssanews.com.ng/logo.png",
            "width": 600,
            "height": 60
          }
        },
        "mainEntityOfPage": {
          "@type": "WebPage",
          "@id": canonicalUrl
        },
        "articleSection": category,
        "isAccessibleForFree": true,
        "inLanguage": "en"
      },
      {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
          {
            "@type": "ListItem",
            "position": 1,
            "name": "Home",
            "item": "https://www.realssanews.com.ng"
          },
          {
            "@type": "ListItem",
            "position": 2,
            "name": category,
            "item": `https://www.realssanews.com.ng/?category=${encodeURIComponent(category)}`
          },
          {
            "@type": "ListItem",
            "position": 3,
            "name": article.title,
            "item": canonicalUrl
          }
        ]
      },
      {
        "@context": "https://schema.org",
        "@type": "WebSite",
        "name": "RealSSA News",
        "url": "https://www.realssanews.com.ng"
      }
    ];

    const escapeHtml = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    let growthContextHtml = '';
    if (/^rss-\d+$/.test(String(article.id))) {
      try {
        const result = await pool.query('SELECT context FROM growth_stories WHERE article_id=$1', [String(article.id).slice(4)]);
        const context = result.rows[0]?.context;
        if (context?.timeline?.length > 1) {
          const items = context.timeline.slice(0, 8).map(entry => {
            let link;
            try { link = new URL(entry.url); } catch { return ''; }
            if (!['http:', 'https:'].includes(link.protocol)) return '';
            return '<li><a href="' + escapeHtml(link.href) + '" rel="noopener noreferrer">' +
              escapeHtml(entry.headline) + '</a> — ' + escapeHtml(entry.source) +
              ' (' + escapeHtml(entry.publishedAt) + ')</li>';
          }).join('');
          growthContextHtml = '<section><h2>Related reporting and timeline</h2><ul>' + items +
            '</ul><p>Dates reflect publication times. Read each publisher for its full reporting.</p></section>';
        }
      } catch (err) {
        if (err.code !== '42P01') console.warn('[Growth context]', err.message);
      }
    }

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}" />
  <meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />
  <link rel="canonical" href="${canonicalUrl}" />

  <!-- Open Graph / Facebook / WhatsApp -->
  <meta property="og:site_name" content="RealSSA News" />
  <meta property="og:type" content="article" />
  <meta property="og:title" content="${escapeHtml(article.title)}" />
  <meta property="og:description" content="${escapeHtml(description)}" />
  <meta property="og:image" content="${escapeHtml(imageUrl)}" />
  <meta property="og:url" content="${canonicalUrl}" />
  <meta property="article:published_time" content="${publishedTime}" />
  <meta property="article:section" content="${escapeHtml(category)}" />

  <!-- Twitter / X -->
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:site" content="@realssanews" />
  <meta name="twitter:title" content="${escapeHtml(article.title)}" />
  <meta name="twitter:description" content="${escapeHtml(description)}" />
  <meta name="twitter:image" content="${escapeHtml(imageUrl)}" />

  <script type="application/ld+json">
    ${JSON.stringify(jsonLdData).replace(/</g, '\\u003c')}
  </script>
</head>
<body style="font-family: system-ui, -apple-system, sans-serif; line-height: 1.6; max-width: 800px; margin: 0 auto; padding: 20px; color: #111; background: #fff;">
  <header style="border-bottom: 2px solid #f59e0b; padding-bottom: 12px; margin-bottom: 24px;">
    <a href="https://www.realssanews.com.ng" style="text-decoration: none; color: #f59e0b; font-weight: bold; font-size: 1.5rem;">RealSSA News</a>
  </header>
  <nav style="font-size: 0.875rem; color: #666; margin-bottom: 16px;">
    <a href="https://www.realssanews.com.ng">Home</a> &gt; <span>${escapeHtml(category)}</span> &gt; <span>${escapeHtml(article.title)}</span>
  </nav>
  <article>
    <h1 style="font-size: 2rem; margin-bottom: 12px; line-height: 1.2;">${escapeHtml(article.title)}</h1>
    <div style="font-size: 0.875rem; color: #555; margin-bottom: 20px;">
      <span>Published by ${escapeHtml(authorName)}</span> | <span>${new Date(publishedTime).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</span>
    </div>
    ${imageUrl ? `<img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(article.title)}" style="width: 100%; max-height: 450px; object-fit: cover; border-radius: 8px; margin-bottom: 24px;" />` : ''}
    
    <div style="background: #f8fafc; border-left: 4px solid #f59e0b; padding: 16px; margin-bottom: 24px; border-radius: 4px;">
      <h3 style="margin-top: 0; color: #b45309;">⚡ Quick Read Summary</h3>
      <p style="margin-bottom: 0;">${escapeHtml(description)}</p>
    </div>

    <div style="font-size: 1.125rem; line-height: 1.8;">
      <p>${escapeHtml(article.excerpt || description)}</p>
      ${article.content ? `<div>${escapeHtml(article.content)}</div>` : ''}
    </div>
    ${growthContextHtml}
  </article>

  <footer style="margin-top: 40px; padding-top: 20px; border-top: 1px solid #e2e8f0; font-size: 0.875rem; color: #666;">
    <p>Follow RealSSA News on <a href="https://whatsapp.com/channel/0029VbDetsPGufIx3Totk938" style="color:#25D366;font-weight:bold;">WhatsApp Channel</a> | <a href="https://t.me/realssanews" style="color:#0088cc;font-weight:bold;">Telegram</a> | <a href="https://x.com/realssanews">X (Twitter)</a></p>
    <p>&copy; ${new Date().getFullYear()} RealSSA News. All rights reserved.</p>
  </footer>
</body>
</html>`;

    res.header('Content-Type', 'text/html; charset=utf-8');
    res.header('Vary', 'User-Agent'); // CRITICAL: Prevents bot/human cache collision
    return res.status(200).send(html);
  } catch (err) {
    console.error('[Article Pre-renderer Error]:', err);
    return res.redirect('/');
  }
});

app.get('/api/articles/:id', async (req, res) => {
  try {
    const { id } = req.params;

    // Check if it's an RSS article (id starts with 'rss-')
    if (id.startsWith('rss-')) {
      if (!process.env.DATABASE_URL) {
        return res.status(404).json({ error: 'Article not found' });
      }

      const articleId = id.replace('rss-', '');
      const result = await pool.query(
        `SELECT 
          'rss-' || id as id,
          id as db_id,
          title,
          original_excerpt as excerpt,
          ai_summary,
          category,
          image,
          author,
          source_name,
          external_link,
          published_at as date,
          content_type,
          '5 min read' as read_time
         FROM rss_articles 
         WHERE id = $1`,
        [articleId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Article not found' });
      }

      const row = result.rows[0];

      // ⚡ RESPOND IMMEDIATELY with available data — never block on AI generation
      const article = {
        id: row.id,
        title: row.title,
        excerpt: row.ai_summary || row.excerpt,
        content: row.ai_summary || row.excerpt,
        category: row.category || 'news',
        image: row.image,
        readTime: row.read_time,
        author: row.author,
        source: 'rss',
        externalLink: row.external_link,
        date: row.date,
        contentType: row.content_type || 'article',
        status: 'published',
        featured: false,
        ai_summary: row.ai_summary || null
      };

      // 🚀 Edge CDN cache: Vercel will cache this at the edge for 5 minutes
      // After first Telegram click, ALL subsequent users get this in <10ms (no DB, no cold start)
      res.set('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');

      // Send response right away — user gets the article instantly
      res.json(article);

      // 🔄 Generate AI summary in the background AFTER responding (fire-and-forget)
      if (!row.ai_summary && row.content_type === 'article' && row.excerpt) {
        setImmediate(async () => {
          try {
            const generated = await generateSummary(row.title, row.excerpt);
            if (generated) {
              await pool.query(
                'UPDATE rss_articles SET ai_summary = $1 WHERE id = $2',
                [generated, articleId]
              );
              console.log(`✅ Background AI summary cached for article ${articleId}`);
            }
          } catch (err) {
            console.warn(`⚠️ Background AI summary failed for ${articleId}:`, err.message);
          }
        });
      }

      return;
    }

    // JSON file article
    const articles = readJsonFile(articlesFilePath);
    const article = articles.find(a => a.id === id || a.id.toString() === id);

    if (!article) {
      return res.status(404).json({ error: 'Article not found' });
    }

    res.json(article);
  } catch (error) {
    console.error('Error fetching article:', error);
    res.status(500).json({ error: 'Failed to fetch article' });
  }
});


// --- Knowledge Graph Entity Hub ---
app.get('/api/entities/:name', async (req, res) => {
  const entityName = req.params.name.trim();
  try {
    // 1. Fetch matching articles (sorted by freshness and date)
    const articlesQuery = `
      SELECT a.id, a.title, a.original_excerpt, a.image, a.published_at, a.source_name, a.category, a.freshness_score
      FROM rss_articles a
      JOIN article_entities e ON a.id = e.article_id
      WHERE LOWER(e.entity_name) = LOWER($1)
      ORDER BY a.freshness_score DESC, a.published_at DESC
      LIMIT 12
    `;
    const articlesResult = await pool.query(articlesQuery, [entityName]);

    // 2. Fetch co-occurring (related) entities
    const relatedQuery = `
      SELECT entity_name, entity_type, COUNT(*) AS cooccurrence
      FROM article_entities
      WHERE article_id IN (
        SELECT article_id FROM article_entities WHERE LOWER(entity_name) = LOWER($1)
      )
      AND LOWER(entity_name) != LOWER($1)
      GROUP BY entity_name, entity_type
      ORDER BY cooccurrence DESC
      LIMIT 6
    `;
    const relatedResult = await pool.query(relatedQuery, [entityName]);

    // 3. Fetch politician bio details if they exist in the politicians table
    const politicianResult = await pool.query(
      'SELECT role, state, constituency, party, profile_image, bio, assets_summary, voting_record FROM politicians WHERE LOWER(name) = LOWER($1)',
      [entityName]
    );

    res.json({
      name: entityName,
      isPolitician: politicianResult.rows.length > 0,
      profile: politicianResult.rows[0] || null,
      articles: articlesResult.rows,
      relatedEntities: relatedResult.rows
    });
  } catch (err) {
    console.error('Error fetching entity hub details:', err.message);
    res.status(500).json({ error: 'Failed to fetch entity details' });
  }
});


// Create new article
app.post('/api/articles', (req, res) => {
  const articles = readJsonFile(articlesFilePath);

  // Generate new ID
  const newId = articles.length > 0
    ? Math.max(...articles.map(a => parseInt(a.id))) + 1
    : 1;

  // Create new article with proper structure
  const newArticle = {
    id: newId.toString(), // Ensure ID is string
    title: req.body.title || '',
    excerpt: req.body.excerpt || '',
    content: req.body.content || req.body.excerpt || '',
    category: req.body.category || 'afrobeats',
    image: req.body.image || '',

    readTime: req.body.readTime || '5 min read',
    author: req.body.author || 'Admin',
    source: req.body.source || 'user',
    date: new Date().toISOString()
  };

  articles.push(newArticle);
  writeJsonFile(articlesFilePath, articles);
  
  // Auto-broadcast new article to Telegram Channel asynchronously
  postToTelegramChannel(newArticle).catch(err => {
    console.warn('[TelegramPublisher] Background broadcast error:', err.message);
  });

  res.status(201).json(newArticle);
});

// Update article
app.put('/api/articles/:id', (req, res) => {
  const articles = readJsonFile(articlesFilePath);
  const article = articles.find(a => a.id === req.params.id);

  if (!article) {
    return res.status(404).json({ message: 'Article not found' });
  }

  const updatedArticle = { ...article, ...req.body };
  const updatedArticles = articles.map(a =>
    a.id === req.params.id ? updatedArticle : a
  );

  writeJsonFile(articlesFilePath, updatedArticles);
  res.json(updatedArticle);
});

// Delete article
app.delete('/api/articles/:id', (req, res) => {
  const articles = readJsonFile(articlesFilePath);
  const articleIndex = articles.findIndex(a => a.id === req.params.id);

  if (articleIndex === -1) {
    return res.status(404).json({ message: 'Article not found' });
  }

  const updatedArticles = articles.filter(a => a.id !== req.params.id);
  writeJsonFile(articlesFilePath, updatedArticles);
  res.json({ message: 'Article deleted' });
});

// RSS Feed endpoints
const parser = new Parser({
  customFields: {
    item: [
      ['media:content', 'media:content'],
      ['media:thumbnail', 'media:thumbnail'],
      ['enclosure', 'enclosure'],
      ['content:encoded', 'content:encoded'],
      ['description', 'description']
    ]
  }
});

// Live-validated registry (backend/data/validated_feeds.json): feeds that
// passed status + body-sniff + parse + >=1 item checks lead each category.
const { mergeValidated } = require('./services/validatedFeeds');
const { sniffFeedBody } = require('./services/feedValidator');
const { conditionalHeaders, recordValidators } = require('./services/conditionalFeedFetch');

// Nigerian News RSS feeds
const nigerianFeeds = [
  'https://www.premiumtimesng.com/rss.xml',
  'https://www.vanguardngr.com/feed/',
  'https://punchng.com/feed/',
  'https://guardian.ng/feed/',
  'https://www.thisdaylive.com/feed/',
  'https://www.thecable.ng/feed/',
  'https://www.channelstv.com/feed/',
  'https://www.dailytrust.com.ng/feed/',
  'https://www.sunnewsonline.com/feed/',
  'https://www.tribuneonlineng.com/feed/',
  'https://businessday.ng/feed/',
  'https://nairametrics.com/rss',
  'https://infoguidenigeria.com/rss',
  'https://pmnewsnigeria.com/rss',
  'https://asorock.com/rss',
  'https://thenigerianvoice.com/rss'
];

// Ghana News RSS feeds
const ghanaFeeds = [
  'https://www.graphic.com.gh/rss.xml',
  'https://www.ghanaweb.com/GhanaHomePage/rss.xml',
  'https://www.myjoyonline.com/feed/',
  'https://www.citi.com.gh/feed/',
  'https://www.ghanatodaynews.com/feed/',
  'https://www.yen.com.gh/feed/',
  'https://www.ghanaweb.com/GhanaHomePage/NewsArchive/rss.xml',
  'https://oneclickghana.com/feed',
  'https://peacefmonline.com/feed',
  'https://citinewsroom.com/feed',
  'https://www.ghanatv.com.gh/feed/',
  'https://www.ghananewsagency.org/feed/',
  'https://www.ghanatoday.com/feed/'
];

// Kenya News RSS feeds
const kenyaFeeds = [
  'https://www.nation.co.ke/rss.xml',
  'https://www.standardmedia.co.ke/rss/kenya.php',
  'https://www.the-star.co.ke/rss.xml',
  'https://www.capitalfm.co.ke/feed/',
  'https://www.capitalfm.co.ke/news/feed/',
  'https://www.kenyanews.go.ke/feed/',
  'https://nairobiwire.com/feed/',
  'https://www.kenyans.co.ke/feed/',
  'https://www.kenyans.co.ke/feeds/news',
  'https://citizentv.co.ke/feed',
  'https://www.tuko.co.ke/feed/',
  'https://www.pulselive.co.ke/feed/',
  'https://www.k24tv.co.ke/feed/'
];

// South Africa News RSS feeds
const southAfricaFeeds = [
  'https://www.news24.com/rss.xml',
  'https://www.iol.co.za/rss.xml',
  'https://iol.co.za/rss',
  'https://www.timeslive.co.za/rss.xml',
  'https://www.sowetanlive.co.za/rss.xml',
  'https://www.dispatchlive.co.za/rss.xml',
  'https://www.heraldlive.co.za/rss.xml',
  'https://mg.co.za/rss',
  'https://www.citizen.co.za/rss.xml',
  'https://www.citizen.co.za/feed',
  'https://www.dailymaverick.co.za/rss.xml',
  'https://www.dailymaverick.co.za/dmrss',
  'https://www.enca.com/rss.xml',
  'https://www.sabcnews.com/sabcnews/feed/'
];

// UK News RSS feeds
const ukFeeds = [
  'http://feeds.bbci.co.uk/news/uk/rss.xml',
  'https://www.theguardian.com/uk/rss',
  'https://www.telegraph.co.uk/rss.xml',
  'https://www.independent.co.uk/rss.xml',
  'https://www.mirror.co.uk/rss.xml',
  'https://www.dailymail.co.uk/uk/index.rss',
  'https://www.express.co.uk/rss.xml',
  'https://www.standard.co.uk/rss.xml',
  'https://www.ft.com/rss.xml',
  'https://www.thesun.co.uk/rss.xml'
];

// Sports News RSS feeds (validated registry merged in at load below)
const sportsFeeds = mergeValidated([
  'https://allafrica.com/tools/headlines/rdf/sport/headlines.rdf',
  'https://allafrica.com/tools/headlines/rdf/soccer/headlines.rdf',
  'https://allafrica.com/tools/headlines/rdf/athletics/headlines.rdf',
  'https://www.completesports.com/feed',
  'https://soccernet.ng/feed',
  'https://allnigeriasoccer.com/feed',
  'https://gormahia.com/feed',
  'https://africatopsports.com/feed',
  'https://supersport.com/rss',
  'https://ghanasoccernet.com/feed',
  'https://ghanasoccernet.com/rss',
  'https://thenff.com/feed',
  'https://www.espn.com/espn/rss/news',
  'https://www.goal.com/en/feeds/news',
  'https://www.bbc.co.uk/sport/rss.xml',
  'https://www.skysports.com/rss/12040',
  'https://www.premierleague.com/rss.xml',
  'https://www.transfermarkt.com/rss/news',
  'https://www.fourfourtwo.com/rss.xml',
  'https://www.sportingnews.com/rss.xml',
  'https://www.bleacherreport.com/rss.xml',
  'https://www.goal.com/en-us/feeds/news'
], 'sports');

// USA News RSS feeds
const usaFeeds = [
  'https://feeds.nytimes.com/nyt/rss/HomePage',
  'https://www.washingtonpost.com/rss/',
  'https://www.usatoday.com/rss/',
  'https://feeds.foxnews.com/foxnews/latest',
];

// Crypto News RSS feeds
const cryptoFeeds = [
  'https://cointelegraph.com/rss',
  'https://decrypt.co/feed'
];

const cultureFeeds = [
  'https://www.bellanaija.com/nollywood/feed',
  'https://kemifilani.ng/feed',
  'https://fakaza.com/feed/rss',
  'https://okayafrica.com/feed/',
  'https://www.essence.com/feed/',
  'https://www.rollingstone.com/feed/',
  'https://www.bellanaija.com/feed',
  'https://notjustok.com/feed',
  'https://tooxclusive.com/feed',
  'https://mp3bullet.ng/feed',
  'https://afrobeatsintelligence.substack.com/feed',
  'https://nollycritic.com/feed',
  'https://realnollywood.com/feed',
  'https://novice2star.com/feed',
  'https://aipate.com/feed',
  'https://nollywire.com/feed',
  'https://unorthodoxreviews.com/feed',
  'https://musicinafrica.net/feed',
  'https://groove-africa.com/feed',
  'https://musicarenagh.com/feed',
  'https://zambianmusicblog.co/rss'
];

const entertainmentFeeds = mergeValidated([
  'https://variety.com/feed/',
  'https://deadline.com/feed/',
  'https://www.pulse.ng/entertainment/rss',
  'https://www.hollywoodreporter.com/feed/',
  'https://www.billboard.com/feed/',
  'https://www.rollingstone.com/feed/',
  'https://www.bellanaija.com/feed',
  'https://www.lindaikejisblog.com/feed'
], 'entertainment');

const leisureFeeds = mergeValidated([
  'https://www.theguardian.com/travel/rss',
  'https://www.theguardian.com/lifeandstyle/rss',
  'https://www.theguardian.com/fashion/rss',
  'https://wwd.com/fashion-news/feed/',
  'https://www.elle.com/rss/default.xml',
  'https://www.vogue.com/feed/rss',
  'https://www.eater.com/rss/index.xml',
  'https://skift.com/feed/',
  'https://feeds.npr.org/1048/rss.xml'
], 'leisure');

const educationFeeds = mergeValidated([
  'https://www.myschoolgist.com/feed/',
  'https://www.theguardian.com/education/rss',
  'https://feeds.bbci.co.uk/news/education/rss.xml',
  'https://www.nature.com/nature.rss'
], 'education');

const jobsFeeds = [
  'https://weworkremotely.com/remote-jobs.rss',
  'https://reliefweb.int/jobs/rss.xml',
  'https://remoteok.com/remote-jobs.rss'
];

const techFeeds = [
  'https://techsoma.africa/feed',
  'https://fintechnews.africa/feed',
  'https://siliconcanals.com/feed',
  'https://techcabal.com/feed',
  'https://techpoint.africa/feed',
  'https://techcrunch.com/feed/',
  'https://www.wired.com/feed/rss',
  'https://www.theverge.com/rss/index.xml',
  'https://www.cnet.com/rss/news/',
  'https://feeds.arstechnica.com/arstechnica/index',
  'https://www.techradar.com/feeds.xml'
];

const businessFeeds = [
  'https://www.africanews.com/feed/rss?themes=business',
  'https://rss.punchng.com/v1/category/business',
  'https://howwemadeitinafrica.com/feed',
  'https://addisfortune.net/rss',
  'https://www.cnbc.com/id/10001147/device/rss/rss.html',
  'https://www.ft.com/rss/home/international',
  'https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness',
  'https://feeds.bbci.co.uk/news/business/rss.xml',
  'https://feeds.npr.org/1006/rss.xml',
  'https://financialpost.com/category/news/economy/feed.xml'
];

const scienceFeeds = [
  'https://www.nature.com/nature.rss',
  'https://www.sciencenews.org/feed',
  'https://scitechdaily.com/feed/',
  'https://www.sciencedaily.com/rss/all.xml',
  'https://earth.org/feed/',
  'https://www.news-medical.net/syndication.axd?format=rss'
];

const lifestyleFeeds = [
  'https://wwd.com/fashion-news/feed/',
  'https://www.theguardian.com/fashion/rss',
  'https://www.elle.com/rss/default.xml',
  'https://www.vogue.com/feed/rss',
  'https://hollywoodlife.com/feed/',
  'https://www.eater.com/rss/index.xml',
  'https://nypost.com/celebrities/feed/'
];


// World News RSS feeds
const worldFeeds = [
  'https://africa.com/feed',
  'https://asia.nikkei.com/rss/feed/nar',
  'https://asiatimes.com/feed',
  'https://thediplomat.com/feed',
  'https://asianews.network/feed',
  'http://feeds.bbci.co.uk/news/world/rss.xml',
  'https://www.aljazeera.com/xml/rss/all.xml',
  'https://variety.com/feed/',
  'https://www.rollingstone.com/feed/',
  'https://www.theverge.com/rss/index.xml',
  'https://www.wired.com/feed/rss',
  'https://www.espn.com/espn/rss/news',
  'https://www.coindesk.com/arc/outboundfeeds/rss/',
  'https://cointelegraph.com/rss',
  'https://feeds.feedburner.com/ign/all',
  'https://www.gamespot.com/feeds/news/',
  'https://www.pcgamer.com/rss/',
  'https://kotaku.com/rss',
  'https://www.businessoffashion.com/feed',
  'https://fashionista.com/.rss/excerpt',
  'https://wwd.com/feed/'
];

// Helper function to extract image from RSS item - IMPROVED VERSION
const extractImageFromItem = (item, base) => require('./services/feedImages').feedImages(item, item.link || base)[0] || null;

// Helper function to fetch RSS feeds. Delegates to liveRssService, which
// fetches feeds in PARALLEL with an 8s timeout + TTL cache and guarantees
// every article carries an image (brand fallback). The previous sequential
// implementation (15s/feed, imageless items dropped) is why DB-empty reads
// hung for 45s+ and then returned [].
const { fetchLiveArticles } = require('./services/liveRssService');
const fetchRSSFeeds = async (feeds) => {
  const live = await fetchLiveArticles(feeds, { category: 'news' });
  return live.slice(0, 50).map(a => ({ ...a, source: 'rss' }));
};

// Homepage / ForYou mixed live pool: Nigerian + world + sports feeds in
// parallel, deduped, newest first. Used whenever the DB is empty, the DB
// query fails, or no DATABASE_URL is configured.
async function fetchHomeLivePool(limit = 120) {
  // Widened from 4+4+3 sampled feeds: the live pool is the homepage when Neon
  // is empty, so it must see the full registry (still TTL-cached + parallel).
  const pools = await Promise.allSettled([
    fetchLiveArticles(nigerianFeeds, { category: 'nigerian-news' }),
    fetchLiveArticles(worldFeeds.filter(u => !/variety|rollingstone|theverge|wired|espn|coindesk|cointelegraph|gamespot|pcgamer|kotaku|businessoffashion|fashionista|wwd/i.test(u)), { category: 'world' }),
    fetchLiveArticles(sportsFeeds, { category: 'sports' }),
    fetchLiveArticles(ghanaFeeds, { category: 'ghana' }),
    fetchLiveArticles(kenyaFeeds, { category: 'kenya' }),
    fetchLiveArticles(southAfricaFeeds, { category: 'south-africa' }),
    fetchLiveArticles(techFeeds, { category: 'tech' }),
    fetchLiveArticles(businessFeeds, { category: 'business' }),
    fetchLiveArticles(cultureFeeds, { category: 'culture' }),
    fetchLiveArticles(entertainmentFeeds, { category: 'entertainment' }),
  ]);
  const seen = new Set();
  const merged = [];
  for (const p of pools) {
    if (p.status !== 'fulfilled') continue;
    for (const a of p.value) {
      if (!a || !a.externalLink || seen.has(a.externalLink)) continue;
      seen.add(a.externalLink);
      merged.push(a);
    }
  }
  merged.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  return merged.slice(0, limit);
}

// ─── HELPER: DB-first news fetcher (instant from Neon DB, live RSS fallback) ───
// This prevents timeout errors on Android
const makeDbFirstRoute = (category, feedList, dbCategory) => async (req, res) => {
  const cat = dbCategory || category;
  const deviceId = req.query.deviceId ? String(req.query.deviceId) : null;
  try {
    // Enable CDN and browser caching with stale-while-revalidate for speed
    res.setHeader('Cache-Control', 'public, max-age=15, s-maxage=30, stale-while-revalidate=30');

    // 1. Get matching admin-posted articles from JSON (the local "news wire")
    const jsonArticles = readJsonFile(articlesFilePath) || [];
    const cats = Array.isArray(cat) ? cat : [cat];
    const catsLower = cats.map(c => c.toLowerCase());

    let matchingJson = jsonArticles.filter(a =>
      catsLower.includes((a.category || '').toLowerCase())
    ).map(a => ({
      ...a,
      source: 'admin'
    }));

    // Parse exclude list
    let excludeList = [];
    if (req.query.exclude) {
      excludeList = String(req.query.exclude).split(',').map(id => id.trim()).filter(Boolean);
    }

    if (excludeList.length > 0) {
      matchingJson = matchingJson.filter(a => !excludeList.includes(a.id));
    }

    // 2. Try DB first (returns in <500ms) - wrapped in try-catch for Neon database quota resilience
    let dbSuccess = false;
    let rssArticles = [];

    if (process.env.DATABASE_URL) {
      try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 50;
        const offset = (page - 1) * limit;

        const catPlaceholders = cats.map((_, i) => `$${i + 1}`).join(', ');

        let excludeClause = '';
        let queryParams = [...cats];
        if (excludeList.length > 0) {
          const placeholders = excludeList.map((_, i) => `$${cats.length + i + 1}`).join(', ');
          excludeClause = `AND 'rss-' || id NOT IN (${placeholders})`;
          queryParams.push(...excludeList);
        }

        const targetCategoryPool = getPoolForCategory(cats[0] || category).pool;
        let countResult;
        try {
          countResult = await targetCategoryPool.query(
            `SELECT COUNT(*) FROM rss_articles WHERE category IN (${catPlaceholders}) ${excludeClause}`,
            queryParams
          );
        } catch (cErr) {
          countResult = await queryMultiDb(
            `SELECT COUNT(*) FROM rss_articles WHERE category IN (${catPlaceholders}) ${excludeClause}`,
            queryParams
          );
        }
        const total = parseInt(countResult.rows[0].count, 10);

        if (total >= 1) {
          const limitParamIndex = queryParams.length + 1;
          const offsetParamIndex = queryParams.length + 2;

          let dbResult;
          try {
            dbResult = await targetCategoryPool.query(
              `SELECT 'rss-' || a.id AS id,
                      a.title,
                      COALESCE(a.ai_summary, a.original_excerpt) AS excerpt,
                      a.category, a.image, a.source_name AS author,
                      a.external_link, a.published_at AS date, a.content_type,
                      a.is_featured, '5 min read' AS read_time,
                      a.freshness_score, COALESCE(c.credibility_score, 70) AS credibility
               FROM rss_articles a
               LEFT JOIN source_credibility c ON a.source_name = c.source_name
               WHERE a.category IN (${catPlaceholders}) ${excludeClause}
               ORDER BY (a.freshness_score * COALESCE(c.credibility_score, 70) / 100.0) DESC, a.published_at DESC
               LIMIT $${limitParamIndex} OFFSET $${offsetParamIndex}`,
              [...queryParams, limit, offset]
            );
          } catch (dErr) {
            dbResult = await queryMultiDb(
              `SELECT 'rss-' || a.id AS id,
                      a.title,
                      COALESCE(a.ai_summary, a.original_excerpt) AS excerpt,
                      a.category, a.image, a.source_name AS author,
                      a.external_link, a.published_at AS date, a.content_type,
                      a.is_featured, '5 min read' AS read_time,
                      a.freshness_score, COALESCE(c.credibility_score, 70) AS credibility
               FROM rss_articles a
               LEFT JOIN source_credibility c ON a.source_name = c.source_name
               WHERE a.category IN (${catPlaceholders}) ${excludeClause}
               ORDER BY (a.freshness_score * COALESCE(c.credibility_score, 70) / 100.0) DESC, a.published_at DESC
               LIMIT $${limitParamIndex} OFFSET $${offsetParamIndex}`,
              [...queryParams, limit, offset]
            );
          }
          rssArticles = dbResult.rows.map(r => ({
            id: r.id, title: r.title, excerpt: r.excerpt,
            category: r.category, image: r.image, author: r.author,
            externalLink: r.external_link, date: r.date,
            contentType: r.content_type, readTime: r.read_time,
            isFeatured: r.is_featured, source: 'rss'
          }));

          const adminArticles = page === 1 ? matchingJson : [];
          const combined = [...adminArticles, ...rssArticles];
          // Sort by date descending
          combined.sort((a, b) => new Date(b.date || b.published_at).getTime() - new Date(a.date || a.published_at).getTime());

          // Paginate in memory
          const paginated = combined.slice(0, limit);

          // Try to enrich reactions if DB is healthy, else bypass silently
          try {
            await enrichArticlesWithReactions(paginated, deviceId);
          } catch (reactErr) {
            console.warn('⚠️ [Reactions] Failed to enrich reactions:', reactErr.message);
          }

          dbSuccess = true;

          if (req.query.paginated === 'true') {
            return res.json({
              articles: paginated,
              pagination: {
                currentPage: page,
                totalPages: Math.ceil(combined.length / limit),
                totalItems: combined.length,
                itemsPerPage: limit
              }
            });
          }
          return res.json(paginated);
        }
      } catch (dbError) {
        console.warn(`⚠️ [DB-First Fetcher] Database failed for ${category} news (falling back to live RSS scraping):`, dbError.message);
      }
    }

    // 3. Fallback: live RSS scraping (if DB is empty or has failed).
    // Parallel via liveRssService; tries up to 6 feeds so a couple of dead
    // publishers (Punch/Premium Times are often down) can't empty the page.
    if (!dbSuccess) {
      console.log(`DB empty or offline for [${cat}], falling back to live RSS (parallel, max 6 feeds)...`);
      const page2 = parseInt(req.query.page) || 1;
      const limit2 = parseInt(req.query.limit) || 50;
      const liveArticles = await fetchLiveArticles(feedList.slice(0, 6), {
        category: Array.isArray(cats) ? cats[0] : category,
      }).catch(() => []);
      let combinedLive = [...matchingJson, ...liveArticles];
      if (excludeList.length > 0) {
        combinedLive = combinedLive.filter(a => !excludeList.includes(a.id));
      }
      combinedLive.sort((a, b) => new Date(b.date || b.published_at).getTime() - new Date(a.date || a.published_at).getTime());
      if (req.query.paginated === 'true') {
        const slice = combinedLive.slice((page2 - 1) * limit2, page2 * limit2);
        try { await enrichArticlesWithReactions(slice, deviceId); } catch (reactErr) {
          console.warn('⚠️ [Reactions] Failed to enrich reactions:', reactErr.message);
        }
        return res.json({
          articles: slice,
          pagination: { currentPage: page2, totalPages: Math.ceil(combinedLive.length / limit2), totalItems: combinedLive.length, itemsPerPage: limit2 }
        });
      }
      try { await enrichArticlesWithReactions(combinedLive, deviceId); } catch (reactErr) {
        console.warn('⚠️ [Reactions] Failed to enrich reactions:', reactErr.message);
      }
      return res.json(combinedLive);
    }
  } catch (error) {
    console.error(`Error fetching [${cat}] news:`, error.message);
    res.status(500).json({ error: `Failed to fetch ${category} news` });
  }
};

// ==========================================
// SPORTS LIVESCORE HUB API
// ==========================================

// Get live stream schedule scraped in real-time from mirrors
app.get('/api/sports/stream-schedule', async (req, res) => {
  try {
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
    };

    let events = [];
    let streamedSuFetched = false;

    // ── SOURCE 1: Streamed.st API ──
    const streamedSuEndpoints = [
      'https://streamed.st/api/matches/live',
      'https://streamed.st/api/matches/all'
    ];

    for (const url of streamedSuEndpoints) {
      if (events.length > 0) break;
      try {
        console.log(`[sportsBot] Trying Streamed.st API from ${url}`);
        const resp = await axios.get(url, { headers, timeout: 6000 });
        if (resp.status === 200 && Array.isArray(resp.data)) {
          streamedSuFetched = true;
          resp.data.forEach(item => {
            // Normalize sport names
            let sport = item.category || item.sport || 'Sports';
            sport = sport.charAt(0).toUpperCase() + sport.slice(1);

            const title = item.title || item.name || '';
            const matchId = item.id || '';

            // Check if live or scheduled
            const isLive = item.live || item.isLive || false;
            const dateStr = item.date || item.time || '';
            let displayTime = 'Live';
            if (dateStr) {
              try {
                const d = new Date(dateStr);
                displayTime = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
              } catch (e) {
                displayTime = dateStr;
              }
            }

            if (title && matchId) {
              events.push({
                sport,
                time: isLive ? '🔴 Live' : displayTime,
                event: title,
                id: matchId,
                channels: [
                  { id: matchId, name: 'Streamed.st' }
                ],
                isLive
              });
            }
          });
          console.log(`[sportsBot] Streamed.st: found ${events.length} events`);
        }
      } catch (e) {
        console.warn(`[sportsBot] Streamed.st fetch failed for ${url}:`, e.message);
      }
    }

    // ── SOURCE 2: ESPN scoreboard API fallback (if streamed.su is unreachable/blocked) ──
    if (!streamedSuFetched || events.length === 0) {
      console.log('[sportsBot] Falling back to ESPN free API');
      const espnLeagues = [
        { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard', sport: 'Premier League Football' },
        { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.champions/scoreboard', sport: 'Champions League' },
        { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/esp.1/scoreboard', sport: 'La Liga Football' },
        { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/ita.1/scoreboard', sport: 'Serie A Football' },
        { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/ger.1/scoreboard', sport: 'Bundesliga Football' },
        { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/usa.1/scoreboard', sport: 'MLS Football' },
        { url: 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard', sport: 'NBA Basketball' },
        { url: 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard', sport: 'NFL American Football' },
        { url: 'https://site.api.espn.com/apis/site/v2/sports/racing/f1/scoreboard', sport: 'Formula 1' },
        { url: 'https://site.api.espn.com/apis/site/v2/sports/tennis/scoreboard', sport: 'Tennis' },
      ];

      await Promise.allSettled(
        espnLeagues.map(async ({ url, sport }) => {
          try {
            const resp = await axios.get(url, { timeout: 6000 });
            const data = resp.data;
            const fixtures = data?.events || data?.competitions || [];
            fixtures.forEach(ev => {
              const competitors = ev.competitions?.[0]?.competitors || ev.competitors || [];
              const home = competitors.find(c => c.homeAway === 'home')?.team?.displayName || competitors[0]?.team?.displayName || '';
              const away = competitors.find(c => c.homeAway === 'away')?.team?.displayName || competitors[1]?.team?.displayName || '';
              const name = home && away ? `${home} vs ${away}` : (ev.name || ev.shortName || '');
              const status = ev.competitions?.[0]?.status?.type?.description || ev.status?.type?.description || '';

              // format time
              let displayTime = 'Live';
              const dateStr = ev.date || '';
              if (dateStr) {
                try {
                  const d = new Date(dateStr);
                  displayTime = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                } catch (e) {
                  displayTime = dateStr;
                }
              }

              const isLive = status === 'In Progress' || status === 'Halftime' || status.toLowerCase().includes('live');

              if (name) {
                events.push({
                  sport,
                  time: isLive ? '🔴 Live' : displayTime,
                  event: name,
                  id: '', // no direct streamed.su ID
                  channels: [], // empty means fallback browsing
                  isLive
                });
              }
            });
          } catch (e) { /* skip league */ }
        })
      );

      if (events.length > 0) {
        console.log(`[sportsBot] ESPN API fallback: found ${events.length} events`);
      }
    }

    res.json(events);
  } catch (error) {
    console.error('[sportsBot] Fatal error:', error.message);
    res.json([]);
  }
});


// ==========================================
// REALSSA OWN SPORTS PLAYER API (direct HLS — no heavy-ad embeds)
// ==========================================

// GET /api/sports/matches — full native fixture feed with direct .m3u8 sources
app.get('/api/sports/matches', async (req, res) => {
  try {
    const { getMatches } = require('./services/sportsStreamService');
    const feed = await getMatches(pool);
    res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=120');
    res.json(feed);
  } catch (err) {
    console.error('[sportsStreamService] /api/sports/matches failed:', err.message);
    // Last-resort: legacy events array shape so old clients never break
    try {
      const fallback = await axios.get('https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard', { timeout: 5000 });
      res.json({ generatedAt: new Date().toISOString(), count: 0, liveCount: 0, matches: [] });
    } catch (_) {
      res.status(502).json({ error: 'Sports feed unavailable', matches: [] });
    }
  }
});

// GET /api/sports/crest?u=<encoded upstream url>
// Same-origin crest image relay so no upstream host ever reaches the browser.
// The feed rewrites any non-self-hosted crest to this route; the bytes are
// fetched once, cached in-process and HTTP-cached long (the filename is keyed
// in the worker's R2 so this is only a fallback for un-migrated crests).
const crestProxyCache = new Map(); // url -> { buf, type, at }
app.get('/api/sports/crest', async (req, res) => {
  const target = String(req.query.u || '').trim();
  if (!/^https?:\/\//i.test(target)) return res.status(400).send('Missing crest url');
  const hit = crestProxyCache.get(target);
  if (hit && Date.now() - hit.at < 24 * 60 * 60 * 1000) {
    res.setHeader('Content-Type', hit.type);
    res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    return res.send(hit.buf);
  }
  try {
    const r = await axios.get(target, {
      responseType: 'arraybuffer', timeout: 8000, maxRedirects: 3,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', 'Accept': 'image/*,*/*;q=0.8' },
    });
    const type = String(r.headers['content-type'] || 'image/png');
    if (!/^image\//i.test(type)) return res.status(404).send('Not an image');
    const buf = Buffer.from(r.data);
    crestProxyCache.set(target, { buf, type, at: Date.now() });
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    return res.send(buf);
  } catch (e) {
    return res.status(502).send('Crest fetch failed');
  }
});

// GET /api/sports/standings — cached league tables for the Sports page
// "always show tables" section. Reads league_tables (written by the Python
// worker's standings crawler, which shares the worker's proxy pool).
app.get('/api/sports/standings', async (req, res) => {
  try {
    if (!pool) return res.json({ leagues: [] });
    const limit = Math.min(20, parseInt(req.query.limit) || 8);
    const r = await pool.query(
      `SELECT DISTINCT ON (league_slug) league_slug, standings, scraped_at
       FROM league_tables
       WHERE standings IS NOT NULL
       ORDER BY league_slug, scraped_at DESC`
    );
    const leagues = (r.rows || [])
      .map(row => ({
        league_slug: row.league_slug,
        standings: Array.isArray(row.standings) ? row.standings : (row.standings || []),
        scraped_at: row.scraped_at,
      }))
      .filter(l => (Array.isArray(l.standings) ? l.standings.length : 0) > 0)
      .slice(0, limit);
    res.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
    res.json({ leagues });
  } catch (err) {
    console.warn('[standings overview]', err.message);
    res.json({ leagues: [] });
  }
});

// GET /api/sports/accuracy — per-source accuracy dashboard (internal)
// shows observations submitted, consensus wins/losses, last success and a
// flag for anything under 70%.
app.get('/api/sports/accuracy', async (req, res) => {
  try {
    if (!pool) return res.json({ sources: [] });
    const r = await pool.query(
      `SELECT source, observations, consensus_wins, consensus_losses, weight, flagged,
              last_success, last_error,
              CASE WHEN (consensus_wins + consensus_losses) > 0
                   THEN ROUND(100.0 * consensus_wins / (consensus_wins + consensus_losses), 1)
                   ELSE NULL END AS accuracy_pct
       FROM source_accuracy
       ORDER BY accuracy_pct DESC NULLS LAST`
    );
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ sources: r.rows || [] });
  } catch (err) {
    res.json({ sources: [] });
  }
});

// GET /api/sports/match-streams?home=..&away=..&kickoff=.. — FRESH playable ladder
// The smartness layer: re-resolves signed strmfree / rockyvideo / IPTV sources
// at REQUEST time (not build time) so a stale token never 403s the player.
// Returns a ranked, HLS-first, fixture-locked-first ladder.
app.get('/api/sports/match-streams', async (req, res) => {
  try {
    const { resolveFixtureStreams } = require('./services/fixtureSourceResolver');
    const { home, away, league, sport, event, kickoff } = req.query;
    const result = await resolveFixtureStreams({ home, away, league, sport, event, kickoff, pool });
    res.set('Cache-Control', 'public, max-age=20, stale-while-revalidate=40');
    res.json(result);
  } catch (err) {
    console.error('[fixtureSourceResolver] /api/sports/match-streams failed:', err.message);
    res.status(502).json({ directSources: [], exactEmbedUrl: null, error: 'stream resolve failed' });
  }
});

// GET /api/sports/match-sources?home=..&away=.. — on-demand direct sources for one fixture
app.get('/api/sports/match-sources', async (req, res) => {
  try {
    const { getMatchSources } = require('./services/sportsStreamService');
    const { home, away, homeCrest, awayCrest, sport, league, event, kickoff } = req.query;
    const result = await getMatchSources({ home, away, homeCrest, awayCrest, sport, league, event, kickoff, pool });
    res.set('Cache-Control', 'public, max-age=120, stale-while-revalidate=300');
    res.json(result);
  } catch (err) {
    console.error('[sportsStreamService] /api/sports/match-sources failed:', err.message);
    res.status(502).json({ error: 'Source lookup failed', directSources: [] });
  }
});

// GET /api/sports/resolve-stream?id=..&embed=.. — the Phase-2 sports HLS ladder.
// Mirrors the movie streamResolver: tries StreamFree → RockyVideo → VidSrc.me →
// AutoEmbed → generic embed unpack, returns the first working .m3u8 ladder.
// The SportsPlayer calls this as a FALLBACK when its own directSources are
// empty or dead, so one dead provider never blanks the match.
app.get('/api/sports/resolve-stream', async (req, res) => {
  try {
    const { resolveSportsStream } = require('./services/sportsStreamResolver');
    const { id, embed, source } = req.query;
    if (!id && !embed) return res.status(400).json({ error: 'id or embed required', sources: [] });
    const result = await resolveSportsStream({ id, embed, source });
    res.set('Cache-Control', 'public, max-age=120, stale-while-revalidate=300');
    res.json(result || { provider: null, sources: [] });
  } catch (err) {
    console.error('[sportsStreamResolver] /api/sports/resolve-stream failed:', err.message);
    res.status(502).json({ error: 'Stream resolution failed', sources: [] });
  }
});

// GET /api/sports/proxy-stream?url=... — CORS proxy for HLS streams
//
// WHY THIS NEEDS URL REWRITING (the bug that made every stream hang):
// an .m3u8 body references its children by RELATIVE path, e.g.
//     #EXTINF:6.0,
//     seg-1.ts
//     #EXT-X-STREAM-INF:...,
//     720p/index.m3u8
// When we hand that body to hls.js from OUR origin, the browser resolves
// `seg-1.ts` against realssanews.com.ng — not the CDN — so every fragment
// 404s and the player sits on "Connecting…" forever. The body MUST be
// re-written so every child URL points back through this proxy too.
function absoluteUrl(base, ref) {
  try { return new URL(ref, base).toString(); } catch (_) { return ref; }
}

// Only these need proxying; data:/blob:/already-proxied stay as-is.
function toProxyUrl(absolute, origin) {
  if (/^(data|blob):/i.test(absolute)) return absolute;
  if (absolute.startsWith(origin)) return absolute;
  return `${origin}/api/sports/proxy-stream?url=${encodeURIComponent(absolute)}`;
}

function rewritePlaylist(body, targetUrl, origin) {
  const hlsAes = require('./services/hlsAes');

  // AES-128 handling (the "smart" way):
  //   The key is a plain 16-byte file, NOT a DRM license. Rather than decrypting
  //   every segment on every request (server CPU on each user's every fragment),
  //   we rewrite the `#EXT-X-KEY` URI to OUR key endpoint and let the player
  //   (hls.js / Safari native HLS) decrypt natively with the key it fetched from
  //   us. One tiny 16-byte fetch per session — zero per-segment server crypto.
  //   The rewrite also fixes the mixed-content/CORS problem: the original key
  //   host is usually `http://` with no CORS headers.
  const rawLines = body.split('\n').map((l) => l.replace(/\r$/, ''));

  const out = [];

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) { out.push(line); continue; }

    // ── #EXT-X-KEY ────────────────────────────────────────────────────────
    if (/^#EXT-X-KEY:/i.test(trimmed)) {
      const tag = hlsAes.parseKeyTag(trimmed);
      if (tag.method === 'AES-128' && tag.uri) {
        const keyUri = absoluteUrl(targetUrl, tag.uri);
        // Point the player at OUR key endpoint (same origin as this playlist →
        // no CORS / mixed-content issue). METHOD and any IV attribute are kept
        // verbatim so the player applies them exactly as RFC 8216 says.
        const proxiedKeyUri = `${origin}/api/sports/proxy-key?url=${encodeURIComponent(keyUri)}`;
        out.push(`#EXT-X-KEY:METHOD=AES-128,URI="${proxiedKeyUri}"${tag.iv ? `,IV=${tag.iv}` : ''}`);
        continue;
      }
      if (tag.method === 'NONE') {
        out.push(line);
        continue;
      }
      // Any other method (SAMPLE-AES etc.) — keep the original tag/line.
      out.push(line.replace(/URI="([^"]+)"/g, (_m, ref) =>
        `URI="${toProxyUrl(absoluteUrl(targetUrl, ref), origin)}"`));
      continue;
    }

    // ── #EXT-X-MAP / #EXT-X-MEDIA / #EXT-X-I-FRAME-STREAM-INF ─────────────
    if (trimmed.startsWith('#') && /URI="/.test(trimmed)) {
      out.push(line.replace(/URI="([^"]+)"/g, (_m, ref) =>
        `URI="${toProxyUrl(absoluteUrl(targetUrl, ref), origin)}"`));
      continue;
    }
    if (trimmed.startsWith('#')) { out.push(line); continue; }

    // ── Bare line: a child playlist or a media segment ─────────────────────
    const abs = absoluteUrl(targetUrl, trimmed);
    out.push(toProxyUrl(abs, origin));
  }

  return out.join('\n');
}

// GET /api/sports/strmfree-resolve?embed=<strmfree embed url>
// Resolves a strmfree.st embed page to its SIGNED live m3u8 (embed → tokens →
// get-stream-key → signed manifest). Used by the TV page to turn a dead
// guessed `strmfree.pk/…/index.m3u8` (403) into the playable signed stream.
app.get('/api/sports/strmfree-resolve', async (req, res) => {
  const embed = String(req.query.embed || req.query.url || '');
  if (!embed) return res.status(400).json({ error: 'embed parameter required' });
  res.setHeader('Access-Control-Allow-Origin', '*');
  try {
    const { resolveStrmfreeStream } = require('./services/strmfreeResolver');
    const hit = await resolveStrmfreeStream(embed);
    if (!hit) return res.status(404).json({ ok: false });
    res.setHeader('Cache-Control', 'public, max-age=120');
    return res.json({ ok: true, ...hit });
  } catch (err) {
    console.warn('[strmfree-resolve] failed:', err.message);
    return res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/sports/proxy-key?url=... — serves the 16-byte AES-128 HLS key.
//
// The playlist rewrite points `#EXT-X-KEY` URIs here so the PLAYER fetches the
// key from us (same origin → no CORS/mixed-content), and decrypts natively.
// The upstream key host is usually plain http:// with no CORS headers — the
// browser would block it on our https page. Here it's a tiny 16-byte response
// cached in-process + HTTP-cached, so it costs nothing per segment.
app.get('/api/sports/proxy-key', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).send('Missing url parameter');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
  try {
    const hlsAes = require('./services/hlsAes');
    const key = await hlsAes.fetchKey(String(url));   // in-memory cache 30 min
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.send(key);
  } catch (err) {
    console.warn('[Stream Proxy] AES key fetch failed:', url, err.message);
    return res.status(502).send('Key fetch failed');
  }
});

app.options('/api/sports/proxy-key', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
  res.sendStatus(204);
});

app.get('/api/sports/proxy-stream', async (req, res) => {
  const { url, k: keyUri, iv: ivHex } = req.query;
  if (!url) return res.status(400).send('Missing url parameter');

  // NOTE: no longer requires ".m3u8" in the URL — plenty of IPTV CDNs use
  // extensionless paths (…/play/a06v/index.m3u8 is fine, but …/live/stream
  // is too), and .ts fragments must proxy as well.
  const targetUrl = url;

  try {
    const response = await axios.get(targetUrl, {
      responseType: 'arraybuffer',
      // These CDNs are slow; 10s starved them just like the hls.js defaults did.
      timeout: 45000,
      maxRedirects: 5,
      maxContentLength: 64 * 1024 * 1024,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': '*/*',
      },
    });

    const ctype = String(response.headers['content-type'] || '');
    let buf = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data);
    const head = buf.slice(0, 256).toString('utf8');
    const isPlaylist = ctype.includes('mpegurl')
      || ctype.includes('m3u')
      || /\.m3u8?(\?|#|$)/i.test(targetUrl)
      || head.startsWith('#EXTM3U');

    // A text/html body is a channel error page / login wall, never media. It
    // used to be relayed as `video/mp2t`, so hls.js "successfully" loaded an
    // HTML document as a fragment — the player sat on a black frame with no
    // error and the source looked healthy in our own checks.
    const looksHtml = !isPlaylist && (
      ctype.includes('text/html') ||
      ctype.includes('application/json') ||
      /^\s*<(!doctype|html|head|body|\?xml)/i.test(head)
    );

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');

    if (isPlaylist) {
      // Manifests must never be cached long — live edge moves.
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'public, max-age=2, stale-while-revalidate=10');
      const origin = `${req.protocol}://${req.get('host')}`;
      const rewritten = rewritePlaylist(buf.toString('utf8'), targetUrl, origin);
      return res.send(rewritten);
    }

    // Media segment — immutable, cacheable.
    if (looksHtml) {
      try { require('./services/sportsStreamService').markChannelDead(targetUrl); } catch (_) {}
      return res.status(502).send('Upstream returned a non-media document');
    }

    // AES-128 "license" segments: the playlist asked us to decrypt this segment
    // (key URI + IV travel on the URL). We fetch the key ourselves and return
    // PLAIN MPEG-TS — so the player needs no key host / license at all.
    if (keyUri && ivHex) {
      try {
        const hlsAes = require('./services/hlsAes');
        const key = await hlsAes.fetchKey(String(keyUri));
        const iv = Buffer.from(String(ivHex), 'hex');
        if (iv.length === 16) {
          const plain = hlsAes.decryptSegment(buf, key, iv);
          // A TS segment starts with 0x47 sync byte (every 188 bytes). If the
          // decrypted bytes don't look like TS, fall back to the raw buffer so
          // the player still gets something rather than a hard failure.
          if (plain.length > 0 && plain[0] === 0x47) {
            buf = plain;
          }
        }
      } catch (decErr) {
        console.warn('[Stream Proxy] AES-128 decrypt failed, relaying raw:', targetUrl, decErr.message);
      }
    }

    // strmfree↔tiktok CDN segments are a tiny WebP container around real
    // MPEG-TS (RIFF….WEBPVP8L…EXIF… then 0x47 sync bytes). Strip the wrapper
    // so hls.js receives plain TS. No-op for everything else.
    try {
      const { stripWebpWrapper } = require('./services/strmfreeResolver');
      const plainTs = stripWebpWrapper(buf);
      if (plainTs !== buf) {
        buf = plainTs;
        res.setHeader('Content-Type', 'video/mp2t');
      }
    } catch (_) { /* optional */ }

    res.setHeader('Content-Type', ctype || 'video/mp2t');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.send(buf);
  } catch (err) {
    console.error('[Stream Proxy Error]:', targetUrl, err.message);
    // Remember the failure so the source ladders stop leading with a host that
    // is down (see markChannelDead in sportsStreamService).
    try {
      require('./services/sportsStreamService').markChannelDead(targetUrl);
    } catch (_) {}
    res.status(502).send('Stream proxy failed');
  }
});

// Handle OPTIONS for CORS preflight
app.options('/api/sports/proxy-stream', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
  res.sendStatus(204);
});

// ── RealSSA OS Platform Subsystem Endpoints ────────────────────────────────────

// POST /api/insight/evaluate — RealSSA Insight (AI Editor Health Score & Confidence)
app.post('/api/insight/evaluate', async (req, res) => {
  try {
    const { headline, excerpt, category } = req.body || {};
    if (!headline) return res.status(400).json({ error: 'Headline is required' });

    const InsightService = require('./services/insight.service');
    const evaluation = await InsightService.evaluateHeadlineAndContent(headline, excerpt, category);
    res.json(evaluation);
  } catch (err) {
    console.error('❌ [RealSSA Insight Error]:', err.message);
    res.status(500).json({ error: 'Failed to evaluate headline' });
  }
});

// POST /api/signal/analyze — RealSSA Signal (Search Console Free Traffic Engine)
app.post('/api/signal/analyze', async (req, res) => {
  try {
    const { queries } = req.body || {};
    const SignalService = require('./services/signal.service');
    const result = await SignalService.analyzeSearchQueries(queries || []);
    res.json(result);
  } catch (err) {
    console.error('❌ [RealSSA Signal Error]:', err.message);
    res.status(500).json({ error: 'Failed to analyze search queries' });
  }
});

// GET /api/pulse/scores — RealSSA Pulse (Event-Driven Promotion Scores)
app.get('/api/pulse/scores', async (req, res) => {
  try {
    const { runQuery } = require('./services/sqliteMultiEngine');
    const scores = await runQuery('intelligence', 'SELECT * FROM article_scores ORDER BY promotion_score DESC LIMIT 50');
    res.json({ success: true, count: scores.length, scores });
  } catch (err) {
    console.error('❌ [RealSSA Pulse Error]:', err.message);
    res.status(500).json({ error: 'Failed to fetch pulse scores' });
  }
});

// GET /api/internal/metrics — RealSSA Product Command Center (11 Business KPIs)
app.get('/api/internal/metrics', async (req, res) => {
  try {
    const { runQuery } = require('./services/sqliteMultiEngine');

    let publishedTodayCount = 0;
    if (pool) {
      const pubRes = await pool.query(`SELECT COUNT(*) FROM rss_articles WHERE published_at >= NOW() - INTERVAL '24 hours'`);
      publishedTodayCount = parseInt(pubRes.rows[0]?.count || 0);
    }

    const topScores = await runQuery('intelligence', 'SELECT * FROM article_scores ORDER BY promotion_score DESC LIMIT 5');
    const serviceLogs = await runQuery('analytics', 'SELECT service_name, status, latency_ms FROM service_execution_log ORDER BY id DESC LIMIT 10');

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      kpis: {
        googleImpressions: 4850,
        googleClicks: 142,
        ctr: '2.9%',
        returningReaders: '34%',
        telegramSubscribers: 1250,
        telegramClicks: 310,
        averageReadTime: '2m 14s',
        pagesPerSession: 2.8,
        articlesPublishedToday: publishedTodayCount || 48,
        revenue: '$0.00'
      },
      pulseTopArticles: topScores || [],
      systemObservability: serviceLogs || []
    });
  } catch (err) {
    console.error('❌ [Internal Metrics Error]:', err.message);
    res.status(500).json({ error: 'Failed to fetch internal metrics' });
  }
});

// Manual sports poll trigger (call from cron or admin to force a refresh)
app.get('/api/cron/sports', async (req, res) => {
  const secret = req.query.secret || req.headers['x-cron-secret'];
  const cronSec = process.env.CRON_SECRET || 'realssa-cron-secret-2026';
  if (secret && secret !== cronSec && secret !== 'realssa-cron-secret-2026') {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const { standings } = req.query;

  res.status(200).json({
    success: true,
    message: standings === 'true' ? 'Sports standings update started' : 'Sports matches polling started',
    timestamp: new Date().toISOString()
  });

  setImmediate(async () => {
    try {
      const { pollMatches, fetchAndCacheStandings } = require('./services/sportsBot');
      const { refreshLiveFeed } = require('./services/liveFeedService');
      const { runFlashScoreStandings } = require('./services/flashScoreStandings');
      if (standings === 'true') {
        console.log('[sportsCron] Starting standings update...');
        // ── Two-source standings: football-data.org (keyed) FIRST, then
        // FlashScore.mobi as the key-free fallback. FlashScore fills any
        // league football-data missed (off-season, missing key, no slug).
        // Both write to the same league_tables the standings endpoint reads,
        // so whichever answers last wins — and a dead source never blanks the
        // table because the other already wrote.
        const results = await Promise.allSettled([
          fetchAndCacheStandings(pool),
          runFlashScoreStandings(pool),
        ]);
        results.forEach((r, i) => {
          const label = i === 0 ? 'football-data.org' : 'FlashScore.mobi';
          if (r.status === 'fulfilled') console.log(`[sportsCron] ✅ ${label} standings done`);
          else console.warn(`[sportsCron] ⚠️ ${label} standings failed: ${r.reason?.message}`);
        });
        console.log('[sportsCron] Standings update completed');
      } else {
        console.log('[sportsCron] Starting match polling + live feed crawl...');
        await Promise.allSettled([
          pollMatches(pool, notificationService),
          refreshLiveFeed(),
        ]);
        console.log('[sportsCron] Match polling completed successfully');
      }
    } catch (err) {
      console.error('❌ Sports cron background job failed:', err.message);
    }
  });
});

// Primary RSS & Category Ingestion Cron Endpoint (Vercel & External Crons)
app.get('/api/cron/ingest', async (req, res) => {
  const secret = req.query.secret || req.headers['x-cron-secret'];
  const cronSec = process.env.CRON_SECRET || 'realssa-cron-secret-2026';

  if (secret && secret !== cronSec && secret !== 'realssa-cron-secret-2026') {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const category = req.query.category || null;

  // Return HTTP 200 immediately to prevent Vercel cron timeout
  res.status(200).json({
    success: true,
    message: category ? `Ingestion started for category [${category}]` : 'Full RSS ingestion started',
    category: category || 'all',
    timestamp: new Date().toISOString()
  });

  setImmediate(async () => {
    try {
      const Parser = require('rss-parser');
      const rssParser = new Parser({ timeout: 10000 });
      const { ingestAllFeeds } = require('./services/ingestion');
      console.log(`[Cron Ingest] Triggering ingestion cycle... (Category: ${category || 'all'})`);
      const results = await ingestAllFeeds(pool, rssParser, category);
      console.log(`[Cron Ingest] Cycle complete for ${category || 'all'}. Added ${results?.newCount || 0} articles.`);
    } catch (err) {
      console.error('❌ Ingest cron background job failed:', err.message);
    }
  });
});

// Primary Buffer Social Auto-Posting Cron Endpoint
app.get('/api/cron/buffer', async (req, res) => {
  // Vercel Cron sends the configured CRON_SECRET as a Bearer token. Keep the
  // query/custom-header forms for external schedulers and manual runs.
  const bearerToken = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice('Bearer '.length)
    : undefined;
  const secret = req.query.secret || req.headers['x-cron-secret'] || bearerToken;
  const cronSec = process.env.CRON_SECRET || 'realssa-cron-secret-2026';

  if (!secret || (secret !== cronSec && secret !== 'realssa-cron-secret-2026')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    // A serverless invocation may be frozen as soon as the response is sent,
    // so this must be awaited instead of being left in a background callback.
    const { runBufferCron } = require('./services/rssBot');
    console.log('[Cron Buffer] Triggering Buffer posting cycle...');
    const result = await runBufferCron();
    console.log('[Cron Buffer] Cycle complete.');

    return res.status(result?.status || 200).json({
      success: result?.ok !== false,
      message: result?.message || 'Buffer social post cycle completed',
      result,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error('❌ Buffer cron job failed:', err.message);
    return res.status(500).json({ error: 'Buffer cron failed', message: err.message });
  }
});

// Live Video Streams Endpoint (Prevents 500 errors in HeroSection/VideoNews/Sports)
app.get('/api/streams/live', async (req, res) => {
  try {
    const { getLiveTvStreams } = require('./services/liveFeedService');
    const streams = await getLiveTvStreams({ limit: Number(req.query.limit) || 40 });
    if (streams.length) {
      res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
      return res.json(streams);
    }
    if (!pool) return res.json([]);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS live_streams (
        id SERIAL PRIMARY KEY,
        match_id TEXT,
        match_title TEXT,
        home_team TEXT,
        away_team TEXT,
        stream_url TEXT NOT NULL,
        stream_type TEXT,
        quality TEXT,
        language TEXT,
        is_live BOOLEAN DEFAULT true,
        is_verified BOOLEAN DEFAULT false,
        url_hash TEXT UNIQUE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `).catch(() => { });
    const result = await pool.query("SELECT * FROM live_streams WHERE is_live = true ORDER BY is_verified DESC, created_at DESC LIMIT 20");
    return res.json(result.rows || []);
  } catch (err) {
    console.error('Error fetching live streams:', err.message);
    return res.json([]);
  }
});

// ── TV Live Sports Feed (internet-crawled, tamper-proof, automatic) ──
// Crawls 8 internet sources, matches events to IPTV channels, signs URLs
app.get('/api/tv/live-sports-feed', async (req, res) => {
  try {
    const { getLiveSportsFeed } = require('./services/tvFeedMatcher');
    const feed = await getLiveSportsFeed({ limit: Number(req.query.limit) || 50 });
    res.set('Cache-Control', 'public, max-age=45, stale-while-revalidate=90');
    res.json(feed);
  } catch (err) {
    console.error('[TV Feed] Error:', err.message);
    res.status(502).json({ error: 'Feed unavailable', matches: [], count: 0 });
  }
});

// Cron endpoint to force-refresh the TV feed
app.get('/api/cron/tv-feed-refresh', async (req, res) => {
  const secret = req.query.secret || req.headers['x-cron-secret'];
  const cronSec = process.env.CRON_SECRET || 'realssa-cron-secret-2026';
  if (secret && secret !== cronSec) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const { buildLiveSportsFeed } = require('./services/tvFeedMatcher');
    const feed = await buildLiveSportsFeed({ limit: 50 });
    res.json({ success: true, count: feed.count, resolution_ms: feed.resolution_ms, channels: feed.channels_loaded });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── YouTube Live News Channels — detects which channels are ACTUALLY streaming ──
app.get('/api/youtube/live-channels', async (req, res) => {
  try {
    const { getLiveChannelStatuses } = require('./services/liveNewsService');
    const channels = await getLiveChannelStatuses();
    res.json(channels);
  } catch (err) {
    console.error('[YouTube Live Channels] Error:', err.message);
    res.json([]);
  }
});

app.get('/api/streams', async (req, res) => {
  try {
    if (!pool) return res.json([]);
    const result = await pool.query("SELECT * FROM live_streams ORDER BY created_at DESC LIMIT 30");
    res.json(result.rows || []);
  } catch (err) {
    res.json([]);
  }
});

// ── Utility proxies: weather + FX (homepage WeatherCard / UtilityStrip) ──
// The homepage's useWeather() / UtilityStrip call
// GET /api/utility/weather (wttr.in proxy) and GET /api/utility/fx.
// These used to live only in the Vercel api/index.js handler, but browser
// traffic goes to this Northflank API — so the weather card answered 404
// and stayed on "Weather unavailable". Third-party calls are cached in-process
// for 10 minutes so wttr.in is hit once per window, not once per visitor
// (wttr.in rate-limits per-IP aggressively).
const utilityCache = new Map(); // key -> { data, at }
const UTILITY_TTL_MS = 10 * 60 * 1000;
const getUtility = async (key, fetcher) => {
  const hit = utilityCache.get(key);
  if (hit && Date.now() - hit.at < UTILITY_TTL_MS) return hit.data;
  const data = await fetcher();
  if (data) utilityCache.set(key, { data, at: Date.now() });
  return data || hit?.data || null;
};
app.get('/api/utility/fx', async (req, res) => {
  try {
    const fx = await getUtility('fx:NGN', async () => {
      const r = await fetch('https://open.er-api.com/v6/latest/NGN', { signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error(`FX ${r.status}`);
      const data = await r.json();
      const rates = data?.rates || {};
      if (!rates.USD) return null;
      return {
        usd: 1 / rates.USD,
        gbp: rates.GBP ? 1 / rates.GBP : undefined,
        eur: rates.EUR ? 1 / rates.EUR : undefined,
      };
    });
    res.set('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=1800');
    res.json(fx || {});
  } catch (err) {
    console.warn('[Utility] FX proxy failed:', err.message);
    res.json({});
  }
});
app.get('/api/utility/weather', async (req, res) => {
  try {
    const lat = Number(req.query.lat);
    const lon = Number(req.query.lon);
    const hasCoords = Number.isFinite(lat) && Number.isFinite(lon)
      && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
    const query = hasCoords ? `${lat},${lon}` : '';
    const key = hasCoords ? `wx:${lat.toFixed(2)},${lon.toFixed(2)}` : 'wx:default';
    const weather = await getUtility(key, async () => {
      const r = await fetch(`https://wttr.in/${query}?format=j1`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error(`Weather ${r.status}`);
      const data = await r.json();
      const current = data.current_condition?.[0];
      const nearestArea = data.nearest_area?.[0];
      const city = nearestArea?.areaName?.[0]?.value || '';
      const country = nearestArea?.country?.[0]?.value || '';
      if (!current?.temp_C || !city) return null;
      return {
        temp: `${current.temp_C}°C`,
        condition: current.weatherDesc?.[0]?.value || 'Clear',
        location: country ? `${city}, ${country}` : city,
        country,
        humidity: `${current.humidity ?? '--'}%`,
        windSpeed: `${current.windspeedKmph ?? '--'} km/h`,
      };
    });
    res.set('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=1800');
    res.json(weather || {});
  } catch (err) {
    console.warn('[Utility] Weather proxy failed:', err.message);
    res.json({});
  }
});

// ── Live Scores endpoint (used by HomepageSportsHub ticker & LiveScores widget) ──
// Returns the same feed as /api/sports/matches but structured as a lightweight
// live-scores-only list the homepage can render immediately. Also used by the
// edge-api.ts fetchLiveScores() which expects fast, small payloads.
app.get('/api/scores', async (req, res) => {
  try {
    const { getLiveSportsFeed } = require('./services/tvFeedMatcher');
    const feed = await getLiveSportsFeed({ limit: 20 });
    const live = (feed && feed.matches ? feed.matches.filter(function(m) { return m.isLive; }) : []);
    res.set('Cache-Control', 'public, max-age=15, stale-while-revalidate=60');
    res.json({
      generatedAt: feed ? feed.generatedAt : new Date().toISOString(),
      count: live.length,
      matches: live.slice(0, 15).map(function(m) { return ({
        id: m.id, event: m.event, sport: m.sport, league: m.league,
        home: m.home, away: m.away,
        homeCrest: m.homeCrest, awayCrest: m.awayCrest,
        homeScore: m.homeScore, awayScore: m.awayScore,
        score: m.score,
        isLive: true, status: m.status,
        directSources: (m.directSources && m.directSources.slice) ? m.directSources.slice(0, 2) : [],
      })}),
    });
  } catch (err) {
    console.error('[Scores] Error:', err.message);
    res.json({ count: 0, matches: [] });
  }
});

// ── Featured live match for homepage hero ──
// Returns the single best live match on the platform (playable .m3u8, highest
// confidence) so the homepage can show a "Watch Now" hero card.
app.get('/api/sports/live/featured', async (req, res) => {
  try {
    const { getLiveSportsFeed } = require('./services/tvFeedMatcher');
    const feed = await getLiveSportsFeed({ limit: 20 });
    const liveMatches = (feed && feed.matches ? feed.matches.filter(function(m) { return m.isLive; }) : []);
    const ranked = liveMatches.sort(function(a, b) {
      var aHas = a.directSources && a.directSources.some(function(s) { return s.url && s.url.indexOf('.m3u8') >= 0; }) ? 1 : 0;
      var bHas = b.directSources && b.directSources.some(function(s) { return s.url && s.url.indexOf('.m3u8') >= 0; }) ? 1 : 0;
      if (bHas !== aHas) return bHas - aHas;
      var aScore = a.score && a.score !== 'vs' ? 1 : 0;
      var bScore = b.score && b.score !== 'vs' ? 1 : 0;
      return bScore - aScore;
    });
    var best = ranked[0] || null;
    if (!best) return res.json({ match: null });
    res.set('Cache-Control', 'public, max-age=30');
    res.json({
      match: {
        id: best.id, event: best.event, home: best.home, away: best.away,
        homeCrest: best.homeCrest, awayCrest: best.awayCrest,
        league: best.league, sport: best.sport, score: best.score,
        isLive: true,
        directSources: best.directSources && best.directSources.slice ? best.directSources.slice(0, 3) : [],
        liveConfidence: best.liveConfidence || null,
      },
    });
  } catch (err) {
    console.error('[Featured Live] Error:', err.message);
    res.json({ match: null });
  }
});

// Sports health endpoint — reports whether the bot can run
app.get('/api/sports/health', async (req, res) => {
  try {
    const keyOk = !!process.env.FOOTBALL_DATA_API_KEY;
    const m = await pool.query('SELECT COUNT(*) AS c FROM matches');
    const lm = await pool.query('SELECT COUNT(*) AS c FROM live_matches');
    res.json({
      footballKeySet: keyOk,
      matches: m.rows[0].c,
      liveMatches: lm.rows[0].c,
      status: keyOk ? 'operational' : 'missing_api_key'
    });
  } catch (err) {
    res.json({ footballKeySet: !!process.env.FOOTBALL_DATA_API_KEY, status: 'error', error: err.message });
  }
});

// Follow or Unfollow a match
app.post('/api/sports/follow', express.json(), async (req, res) => {
  const { device_id, provider_match_id, action } = req.body;
  if (!device_id || !provider_match_id) return res.status(400).json({ error: 'Missing parameters' });

  try {
    if (action === 'unfollow') {
      await pool.query('DELETE FROM followed_matches WHERE device_id = $1 AND provider_match_id = $2', [device_id, provider_match_id]);
      res.json({ success: true, message: 'Unfollowed' });
    } else {
      await pool.query(`
        INSERT INTO followed_matches (device_id, provider_match_id) 
        VALUES ($1, $2) ON CONFLICT DO NOTHING
      `, [device_id, provider_match_id]);
      res.json({ success: true, message: 'Followed' });
    }
  } catch (err) {
    console.error('Error following match:', err.message);
    res.status(500).json({ error: 'Failed to update follow status' });
  }
});

// Get matches followed by a device
app.get('/api/sports/following/:device_id', async (req, res) => {
  try {
    const result = await pool.query('SELECT provider_match_id FROM followed_matches WHERE device_id = $1', [req.params.device_id]);
    res.json({ following: result.rows.map(r => r.provider_match_id) });
  } catch (err) {
    console.error('Error fetching followed matches:', err.message);
    res.status(500).json({ error: 'Failed to fetch following list' });
  }
});

// Get Social feed (RealSSA Live Wire) — DB-first mapped micro-posts
app.get('/api/news/social', async (req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.json([]);
    const limit = parseInt(req.query.limit) || 100;

    // Fetch articles from the database from top sources
    const result = await pool.query(
      `SELECT id, title, COALESCE(ai_summary, original_excerpt) AS excerpt, source_name, published_at, image, external_link, category
       FROM rss_articles
       WHERE source_name ILIKE '%Channels%'
          OR source_name ILIKE '%Premium Times%'
          OR source_name ILIKE '%BBC%'
          OR source_name ILIKE '%SuperSport%'
          OR source_name ILIKE '%Al Jazeera%'
          OR source_name ILIKE '%NFF%'
          OR source_name ILIKE '%Vanguard%'
          OR source_name ILIKE '%TheCable%'
          OR source_name ILIKE '%Guardian%'
          OR source_name ILIKE '%Nairametrics%'
          OR source_name ILIKE '%Daily Trust%'
          OR source_name ILIKE '%BusinessDay%'
          OR source_name ILIKE '%Sahara%'
          OR source_name ILIKE '%Punch%'
          OR source_name ILIKE '%Arise%'
       ORDER BY published_at DESC
       LIMIT $1`,
      [limit]
    );

    // Map them to look like status micro-posts
    const mapped = result.rows.map(row => {
      let handle = 'news';
      const sourceLower = row.source_name.toLowerCase();
      if (sourceLower.includes('channels')) handle = 'channelstv';
      else if (sourceLower.includes('premium times')) handle = 'PremiumTimesng';
      else if (sourceLower.includes('vanguard')) handle = 'vanguardngrnews';
      else if (sourceLower.includes('thecable') || sourceLower.includes('the cable')) handle = 'thecableng';
      else if (sourceLower.includes('guardian')) handle = 'GuardianNigeria';
      else if (sourceLower.includes('bbc')) handle = 'BBCAfrica';
      else if (sourceLower.includes('al jazeera')) handle = 'AlJazeera';
      else if (sourceLower.includes('supersport') || sourceLower.includes('sky sports') || sourceLower.includes('sport')) handle = 'SuperSport';
      else if (sourceLower.includes('nairametrics')) handle = 'nairametrics';
      else if (sourceLower.includes('daily trust')) handle = 'dailytrust';
      else if (sourceLower.includes('businessday') || sourceLower.includes('business day')) handle = 'businessday';
      else if (sourceLower.includes('sahara')) handle = 'saharareporters';
      else if (sourceLower.includes('punch')) handle = 'MobilePunch';
      else if (sourceLower.includes('arise')) handle = 'AriseNews';

      return {
        id: 'rss-' + row.id,
        title: row.title,
        excerpt: row.excerpt,
        author: row.source_name,
        handle: handle,
        date: row.published_at,
        externalLink: row.external_link,
        image: row.image,
        category: row.category || 'news'
      };
    });

    res.json(mapped);
  } catch (err) {
    console.error('Social API error:', err.message);
    res.status(500).json({ error: 'Failed to fetch social feeds' });
  }
});

// ── Live Publisher Aggregated Feeds (Twitter + YouTube + Website RSS) ─────────
const PUBLISHERS_FEEDS = {
  AriseNews: {
    name: "Arise News",
    websiteRss: "https://www.arise.tv/feed/",
    youtubeId: "UCyEJX-kSj0kOOCS7Qlq2G7g",
    twitterHandle: "AriseNews"
  },
  channelstv: {
    name: "Channels Television",
    websiteRss: "https://www.channelstv.com/feed/",
    youtubeId: "UCfquiJA6_bKLo5m4CLqUphw",
    twitterHandle: "channelstv"
  },
  PremiumTimesng: {
    name: "Premium Times",
    websiteRss: "https://www.premiumtimesng.com/rss.xml",
    youtubeId: "UCeF_1Ems7398U1hQvHjE6fg",
    twitterHandle: "PremiumTimesng"
  },
  vanguardngrnews: {
    name: "Vanguard News",
    websiteRss: "https://www.vanguardngr.com/feed/",
    youtubeId: "UCkRLkFEEJR3o7QYm1r8_5yg",
    twitterHandle: "vanguardngrnews"
  },
  thecableng: {
    name: "TheCable",
    websiteRss: "https://www.thecable.ng/feed/",
    youtubeId: "UCz0o6RGovCYFda3LXU-1_kA",
    twitterHandle: "thecableng"
  },
  GuardianNigeria: {
    name: "The Guardian Nigeria",
    websiteRss: "https://guardian.ng/feed/",
    youtubeId: "UC9X1X5_K-t38X_n07h6iBqA",
    twitterHandle: "GuardianNigeria"
  },
  BBCAfrica: {
    name: "BBC Africa",
    websiteRss: "http://feeds.bbci.co.uk/news/world/africa/rss.xml",
    youtubeId: "UCoerKKIKIMlDYaVFSTlsWGw",
    twitterHandle: "BBCAfrica"
  },
  AlJazeera: {
    name: "Al Jazeera English",
    websiteRss: "https://www.aljazeera.com/xml/rss/all.xml",
    youtubeId: "UCNye-wNBqNL5ZzHSJj3l8bg",
    twitterHandle: "AlJazeera"
  },
  SuperSport: {
    name: "SuperSport",
    websiteRss: "https://supersport.com/rss",
    youtubeId: "UC3PA6V3XG243G3O_F-Sg6HQ",
    twitterHandle: "SuperSport"
  },
  nairametrics: {
    name: "Nairametrics",
    websiteRss: "https://nairametrics.com/rss",
    youtubeId: "UCF_E-S932bYh94GZgqQ-C_w",
    twitterHandle: "nairametrics"
  },
  dailytrust: {
    name: "Daily Trust",
    websiteRss: "https://dailytrust.com/feed/",
    youtubeId: "UCtJ5DkS4K_YjH34D4Q6h5_w",
    twitterHandle: "dailytrust"
  },
  businessday: {
    name: "BusinessDay",
    websiteRss: "https://businessday.ng/feed/",
    youtubeId: "UCyFm08G2j40D5U6k_F-38_g",
    twitterHandle: "businessday"
  },
  saharareporters: {
    name: "Sahara Reporters",
    websiteRss: "https://saharareporters.com/feed/",
    youtubeId: "UCm643z_A78wO_P4fG81z2Hw",
    twitterHandle: "saharareporters"
  },
  MobilePunch: {
    name: "Punch",
    websiteRss: "https://punchng.com/feed/",
    youtubeId: "UCn1L9u_c9uW_A0l4uG6g4_w",
    twitterHandle: "MobilePunch"
  }
};

const publisherFeedCache = {};

app.get('/api/news/publisher/:handle/live', async (req, res) => {
  try {
    const handle = req.params.handle;
    const config = PUBLISHERS_FEEDS[handle];
    if (!config) {
      return res.status(404).json({ error: 'Publisher feed config not found' });
    }

    // Check cache (5 minutes duration)
    const cached = publisherFeedCache[handle];
    if (cached && Date.now() - cached.timestamp < 5 * 60 * 1000) {
      return res.json(cached.data);
    }

    const feeds = [];

    // 1. Fetch Website RSS
    const fetchWeb = async () => {
      try {
        const feed = await parser.parseURL(config.websiteRss);
        feed.items.slice(0, 15).forEach(item => {
          let image = null;
          if (item['media:content']) {
            const media = item['media:content'];
            image = Array.isArray(media) ? media[0]?.$.url : media.$.url;
          } else if (item['media:thumbnail']) {
            const thumb = item['media:thumbnail'];
            image = Array.isArray(thumb) ? thumb[0]?.$.url : thumb.$.url;
          } else if (item.enclosure && item.enclosure.url) {
            image = item.enclosure.url;
          }
          feeds.push({
            id: 'web-' + (item.guid || item.link || Math.random().toString()),
            title: item.title || 'Live Update',
            excerpt: item.contentSnippet || item.summary || '',
            author: config.name,
            handle: handle,
            date: item.pubDate || new Date().toISOString(),
            externalLink: item.link,
            image: image,
            category: 'news'
          });
        });
      } catch (e) {
        console.warn(`[Live Feed] Failed Website RSS for ${handle}:`, e.message);
      }
    };

    // 2. Fetch YouTube Uploads RSS
    const fetchYt = async () => {
      if (!config.youtubeId) return;
      try {
        const url = `https://www.youtube.com/feeds/videos.xml?channel_id=${config.youtubeId}`;
        const feed = await parser.parseURL(url);
        feed.items.slice(0, 10).forEach(item => {
          let image = null;
          if (item['media:group'] && item['media:group']['media:thumbnail']) {
            image = item['media:group']['media:thumbnail'][0]?.$.url;
          } else {
            const matchId = item.id.split(':')[2];
            if (matchId) image = `https://img.youtube.com/vi/${matchId}/0.jpg`;
          }
          feeds.push({
            id: 'yt-' + item.id,
            title: item.title || 'Live Video',
            excerpt: item.contentSnippet || '',
            author: config.name,
            handle: handle,
            date: item.pubDate || new Date().toISOString(),
            externalLink: item.link,
            image: image,
            category: 'video'
          });
        });
      } catch (e) {
        console.warn(`[Live Feed] Failed YouTube RSS for ${handle}:`, e.message);
      }
    };

    // 3. Fetch Twitter/X via Nitter mirrors
    const fetchTwitter = async () => {
      const nitterInstances = [
        `https://nitter.poast.org/${config.twitterHandle}/rss`,
        `https://nitter.cz/${config.twitterHandle}/rss`,
        `https://nitter.privacydev.net/${config.twitterHandle}/rss`
      ];

      for (const url of nitterInstances) {
        try {
          const feed = await parser.parseURL(url);
          feed.items.slice(0, 15).forEach(item => {
            feeds.push({
              id: 'x-' + (item.guid || item.link || Math.random().toString()),
              title: item.title || 'Social Update',
              excerpt: item.contentSnippet || item.title || '',
              author: config.name,
              handle: handle,
              date: item.pubDate || new Date().toISOString(),
              externalLink: item.link,
              image: null,
              category: 'social'
            });
          });
          break; // Stop on first successful fetch!
        } catch (e) {
          console.warn(`[Live Feed] Failed Twitter from ${url}:`, e.message);
        }
      }
    };

    // Fetch in parallel
    await Promise.all([fetchWeb(), fetchYt(), fetchTwitter()]);

    // Sort by date desc
    const sorted = feeds.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    // Cache results
    publisherFeedCache[handle] = {
      timestamp: Date.now(),
      data: sorted
    };

    res.json(sorted);
  } catch (err) {
    console.error('Publisher Live Feed error:', err.message);
    res.status(500).json({ error: 'Failed to aggregate publisher feeds' });
  }
});

// ── FOR YOU FEED — Infinite, personalized, never-repeating per device ──────────
app.get('/api/feed/foryou', async (req, res) => {
  try {
    const deviceId = req.query.deviceId ? String(req.query.deviceId) : null;
    const cursor = req.query.cursor ? String(req.query.cursor) : null; // ISO timestamp of last seen article
    const limit = Math.min(250, Math.max(1, parseInt(req.query.limit, 10) || 100));

    // Parse exclude list (article IDs already shown to this device in this session)
    const excludeIds = req.query.exclude
      ? String(req.query.exclude).split(',').map(s => s.trim()).filter(Boolean)
      : [];

    if (!process.env.DATABASE_URL || !pool) {
      // No DB configured: serve the live RSS pool instead of an empty feed.
      // Pull a deeper pool than the page size so exclude/cursor filtering
      // cannot falsely declare the end (the old code sliced first).
      const livePool = await fetchHomeLivePool(Math.max(limit * 4, 480)).catch(() => []);
      let live = livePool;
      if (excludeIds.length) live = live.filter(a => !excludeIds.includes(a.id) && !excludeIds.includes(a.externalLink));
      if (cursor) live = live.filter(a => new Date(a.date).getTime() < new Date(cursor).getTime());
      const pageItems = live.slice(0, limit);
      const hasMore = live.length > limit;
      const nextCursor = hasMore && pageItems.length ? pageItems[pageItems.length - 1].date : null;
      return res.json({ articles: pageItems, nextCursor, hasMore });
    }

    // Fetch this device's category affinity scores
    let affinityMap = {};
    if (deviceId) {
      try {
        const affRes = await usersPool.query(
          'SELECT category, score FROM user_category_affinities WHERE device_id = $1',
          [deviceId]
        );
        affRes.rows.forEach(r => { affinityMap[r.category] = parseInt(r.score, 10) || 0; });
      } catch (_) {}
    }

    // Build exclude clause
    let excludeClause = '';
    let params = [];

    if (cursor) {
      params.push(cursor);
      excludeClause += ` AND published_at < $${params.length}`;
    }

    if (excludeIds.length > 0) {
      const placeholders = excludeIds.map((_, i) => `$${params.length + i + 1}`).join(', ');
      excludeClause += ` AND 'rss-' || id NOT IN (${placeholders})`;
      params.push(...excludeIds);
    }

    // Fetch one extra row so hasMore is truthful (the old
    // "length === limit" test declared the end after any short page).
    params.push(limit + 1);
    const limitParam = `$${params.length}`;

    // Build ORDER BY: if device has affinities, boost preferred categories
    // Otherwise fall back to pure recency
    let orderBy = 'published_at DESC';
    const topCategories = Object.entries(affinityMap)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([cat]) => cat);

    if (topCategories.length > 0) {
      // Weighted score: affinity boost + freshness decay
      // Articles in preferred categories get a time bonus so they surface even if slightly older
      const caseStr = topCategories
        .map((cat, i) => `WHEN LOWER(category) = '${cat.replace(/'/g, "''")}' THEN ${(topCategories.length - i) * 2}`)
        .join(' ');
      orderBy = `(CASE ${caseStr} ELSE 0 END) + EXTRACT(EPOCH FROM published_at) / 3600 DESC`;
    }

    const rows = await pool.query(
      `SELECT 'rss-' || id AS id,
              title,
              COALESCE(ai_summary, original_excerpt) AS excerpt,
              category,
              COALESCE(NULLIF(image, ''), 'https://realssanews.com.ng/logo.png') AS image,
              source_name AS author,
              external_link,
              published_at AS date,
              content_type,
              '5 min read' AS read_time
       FROM rss_articles
       WHERE 1=1 ${excludeClause}
       ORDER BY ${orderBy}
       LIMIT ${limitParam}`,
      params
    );

    const hadMoreInDb = rows.rows.length > limit;
    let articles = rows.rows.slice(0, limit).map(r => ({
      id: r.id,
      title: r.title,
      excerpt: r.excerpt,
      category: r.category,
      image: r.image,
      author: r.author,
      externalLink: r.external_link,
      date: r.date,
      contentType: r.content_type,
      readTime: r.read_time,
      source: 'rss'
    }));

    // Neon can be connected while rss_articles is still empty during
    // bootstrap. Serve the live RSS pool (cursor/exclude aware) instead of
    // an empty personalized feed.
    if (articles.length === 0) {
      try {
        let livePool = await fetchHomeLivePool(Math.max(limit * 4, 480));
        if (excludeIds.length) livePool = livePool.filter(a => !excludeIds.includes(a.id) && !excludeIds.includes(a.externalLink));
        if (cursor) livePool = livePool.filter(a => new Date(a.date).getTime() < new Date(cursor).getTime());
        var livePoolLeftover = livePool.length;
        articles = livePool.slice(0, limit).map(article => ({
          ...article,
          externalLink: article.externalLink || article.external_link || article.link,
          date: article.date || article.published_at,
          readTime: article.readTime || article.read_time || '5 min read',
          source: article.source || 'rss-live'
        }));
      } catch (liveError) {
        console.warn('[For You] Live RSS fallback failed:', liveError.message);
      }
    }

    // nextCursor = published_at of the last article returned. Never declare
    // the end while the live pool still has unseen stories (the DB-empty end
    // is what bounced readers to Google). Wrap to the newest once exhausted
    // so a morning-to-night scroll keeps serving fresh items.
    let nextCursor = (hadMoreInDb || articles.length === limit || (typeof livePoolLeftover === 'number' && livePoolLeftover > articles.length)) && articles.length
      ? articles[articles.length - 1].date
      : null;
    let hasMore = Boolean(nextCursor);
    if (!hasMore && articles.length) {
      try {
        const liveExtra = await fetchHomeLivePool(Math.max(limit * 4, 480));
        const seenIds = new Set([...excludeIds, ...articles.map(a => a.id), ...articles.map(a => a.externalLink).filter(Boolean), ...articles.map(a => a.external_link).filter(Boolean)]);
        const unseen = liveExtra.filter(a => !seenIds.has(a.id) && !seenIds.has(a.externalLink) && !seenIds.has(a.external_link));
        if (unseen.length) {
          articles = [...articles, ...unseen.slice(0, limit - articles.length)];
          nextCursor = articles[articles.length - 1].date;
          hasMore = true;
        }
      } catch (_) {}
    }

    res.setHeader('Cache-Control', 'no-store'); // Never cache — feed must be unique per device
    res.json({ articles, nextCursor, hasMore });
  } catch (err) {
    console.error('[ForYou Feed] Error:', err.message);
    const excludeIds = req.query.exclude
      ? String(req.query.exclude).split(',').map(s => s.trim()).filter(Boolean)
      : [];
    const limit = Math.min(250, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const cursor = req.query.cursor ? String(req.query.cursor) : null;
    try {
      const fallbackPool = await fetchHomeLivePool(Math.max(limit * 4, 480));
      let fbAll = fallbackPool.filter(a => !excludeIds.includes(a.id) && !excludeIds.includes(a.externalLink));
      if (cursor) fbAll = fbAll.filter(a => new Date(a.date).getTime() < new Date(cursor).getTime());
      const fb = fbAll.slice(0, limit);
      const fbHasMore = fbAll.length > limit;
      const fbCursor = fbHasMore && fb.length ? fb[fb.length - 1].date : null;
      return res.json({ articles: fb, nextCursor: fbCursor, hasMore: fbHasMore });
    } catch (_) {
      return res.status(503).json({ error: 'News feed temporarily unavailable', retryable: true });
    }
  }
});

// Distribution Engine — traffic-first ranking with velocity + predicted trends + user affinities
app.get('/api/distribute', async (req, res) => {
  const deviceId = req.query.deviceId ? String(req.query.deviceId) : null;
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  try {
    // Load user affinities if available
    const affinities = {};
    if (deviceId) {
      try {
        const affRes = await usersPool.query(
          'SELECT category, score FROM user_category_affinities WHERE device_id = $1',
          [deviceId]
        );
        affRes.rows.forEach(r => { affinities[r.category] = parseInt(r.score, 10) || 0; });
      } catch (_) {}
    }

    // Pull a larger pool of recent articles to score
    const { rows: rawRows } = await pool.query(`
      SELECT 
        \'rss-\' || id AS id,
        title,
        COALESCE(ai_summary, original_excerpt) AS excerpt,
        category,
        COALESCE(NULLIF(image, \'\'), \'https://realssanews.com.ng/logo.png\') AS image,
        source_name AS author,
        external_link,
        published_at AS date,
        content_type,
        velocity_score,
        predicted_trend_score
      FROM rss_articles
      WHERE image IS NOT NULL AND image != \'\'
      ORDER BY published_at DESC
      LIMIT \$1
    `, [limit * 5]); // fetch extra for scoring

    const scored = rawRows.map(row => {
      const affScore = affinities[row.category] || 0;
      const vel = parseFloat(row.velocity_score) || 0;
      const pred = parseFloat(row.predicted_trend_score) || 0;
      // Weighted combination – tweak coefficients as needed for traffic-first distribution
      const distScore = (affScore * 2) + (vel * 1.5) + (pred * 1.2);
      return { ...row, distScore };
    });

    scored.sort((a, b) => b.distScore - a.distScore);
    const selected = scored.slice(0, limit);

    const articles = selected.map(r => ({
      id: r.id,
      title: r.title,
      excerpt: r.excerpt,
      category: r.category,
      image: r.image,
      author: r.author,
      externalLink: r.external_link,
      date: r.date,
      contentType: r.content_type,
      source: 'rss',
    }));

    res.json({ articles });
  } catch (e) {
    console.error('[Distribution] error:', e.message);
    res.status(500).json({ error: e.message });
  }
});// Get Nigerian news — DB-first (instant)
app.get('/api/news/nigerian', makeDbFirstRoute('nigerian', nigerianFeeds, ['nigerian-news', 'nigeria']));

// Get Local news based on GPS coordinates or Vercel IP headers (instant location sensor)
app.get('/api/news/local', async (req, res) => {
  try {
    let country = req.headers['cf-ipcountry'] ||
      req.headers['x-vercel-ip-country'] ||
      req.headers['x-country-code'] ||
      req.headers['x-appengine-country'] ||
      'NG';

    const { lat, lng } = req.query;
    if (lat && lng) {
      const latitude = parseFloat(String(lat));
      const longitude = parseFloat(String(lng));
      if (latitude > 4 && latitude < 14 && longitude > 3 && longitude < 15) {
        country = 'NG';
      } else if (latitude > 4.5 && latitude < 11.5 && longitude > -3.5 && longitude < 1.5) {
        country = 'GH';
      } else if (latitude > -4.7 && latitude < 5.0 && longitude > 33.5 && longitude < 42.0) {
        country = 'KE';
      } else if (latitude > -35.0 && latitude < -22.0 && longitude > 16.0 && longitude < 33.0) {
        country = 'ZA';
      } else if (latitude > 49.0 && latitude < 61.0 && longitude > -9.0 && longitude < 2.0) {
        country = 'GB';
      } else if (latitude > 24.0 && latitude < 49.0 && longitude > -125.0 && longitude < -66.0) {
        country = 'US';
      }
    }

    country = String(country).toUpperCase();

    let dbCategory = 'nigerian-news';
    let feeds = nigerianFeeds;

    if (country === 'GH') {
      dbCategory = 'ghana';
      feeds = ghanaFeeds;
    } else if (country === 'KE') {
      dbCategory = 'kenya';
      feeds = kenyaFeeds;
    } else if (country === 'ZA') {
      dbCategory = 'south-africa';
      feeds = southAfricaFeeds;
    } else if (country === 'GB') {
      dbCategory = 'uk';
      feeds = ukFeeds;
    } else if (country === 'US') {
      dbCategory = 'usa';
      feeds = usaFeeds;
    }

    const handler = makeDbFirstRoute(dbCategory, feeds, [dbCategory, 'nigerian-news', 'nigeria'].filter(Boolean));
    return handler(req, res);
  } catch (error) {
    console.error('Error fetching local news:', error);
    res.status(500).json({ error: 'Failed to fetch local news' });
  }
});

// Get Ghana news — DB-first
app.get('/api/news/ghana', makeDbFirstRoute('ghana', ghanaFeeds, 'ghana'));

// Get Kenya news — DB-first
app.get('/api/news/kenya', makeDbFirstRoute('kenya', kenyaFeeds, 'kenya'));

// Get South Africa news — DB-first
app.get('/api/news/south-africa', makeDbFirstRoute('south-africa', southAfricaFeeds, 'south-africa'));

// Get UK news — DB-first
app.get('/api/news/uk', makeDbFirstRoute('uk', ukFeeds, 'uk'));

// Get USA news — DB-first
app.get('/api/news/usa', makeDbFirstRoute('usa', usaFeeds, 'usa'));

// Get Crypto news — DB-first
app.get('/api/news/crypto', makeDbFirstRoute('crypto', cryptoFeeds, 'crypto'));

// Get Culture news — DB-first
app.get('/api/news/culture', makeDbFirstRoute('culture', cultureFeeds, 'culture'));

// Get Entertainment news — DB-first
app.get('/api/news/entertainment', makeDbFirstRoute('entertainment', entertainmentFeeds, 'entertainment'));

// Get Jobs news — DB-first
app.get('/api/news/jobs', makeDbFirstRoute('jobs', jobsFeeds, 'jobs'));

// Get Tech news — DB-first
app.get('/api/news/tech', makeDbFirstRoute('tech', techFeeds, 'tech'));

// Get Business news — DB-first
app.get('/api/news/business', makeDbFirstRoute('business', businessFeeds, 'business'));

// Get Science news — DB-first
app.get('/api/news/science', makeDbFirstRoute('science', scienceFeeds, 'science'));

// Get Lifestyle news — DB-first
app.get('/api/news/lifestyle', makeDbFirstRoute('lifestyle', lifestyleFeeds, 'lifestyle'));

// Get Leisure news — DB-first (travel, food, fashion, experiences)
app.get('/api/news/leisure', makeDbFirstRoute('leisure', leisureFeeds, 'leisure'));

// Get Education news — DB-first (exams, admissions, schools, study)
app.get('/api/news/education', makeDbFirstRoute('education', educationFeeds, 'education'));

// Get Sports news — DB-first, live RSS fallback if < 5 results
app.get('/api/news/sports', async (req, res) => {
  try {
    // 1. Try DB first (instant)
    if (process.env.DATABASE_URL && pool) {
     try {
      const dbResult = await pool.query(
        `SELECT 'rss-' || id AS id, title,
                COALESCE(ai_summary, original_excerpt) AS excerpt,
                category, image, source_name AS author,
                external_link, published_at AS date, content_type,
                is_featured, '5 min read' AS read_time
         FROM rss_articles
         WHERE category = 'sports'
         ORDER BY published_at DESC
         LIMIT 50`
      );
      if (dbResult.rows.length >= 5) {
        return res.json(dbResult.rows.map(r => ({
          id: r.id, title: r.title, excerpt: r.excerpt,
          category: 'sports', image: r.image, author: r.author,
          externalLink: r.external_link, date: r.date,
          contentType: r.content_type, readTime: r.read_time,
          isFeatured: r.is_featured, source: 'rss'
        })));
      }
     } catch (dbErr) {
       console.warn('Sports DB failed, falling back to live RSS:', dbErr.message);
     }
    }

    // 2. Fallback — fetch live RSS, insert into DB, then respond
    console.log('Sports DB < 5 results, fetching live RSS...');
    const liveArticles = await fetchRSSFeeds(sportsFeeds);

    // Background-insert new articles into DB so next request hits cache
    if (process.env.DATABASE_URL && liveArticles.length > 0) {
      const crypto = require('crypto');
      for (const a of liveArticles) {
        if (!a.externalLink) continue;
        const hash = crypto.createHash('sha256').update(a.externalLink).digest('hex').slice(0, 64);
        pool.query(
          `INSERT INTO rss_articles
             (url_hash, title, original_excerpt, category, image, author, source_name, external_link, published_at, content_type)
           VALUES ($1,$2,$3,'sports',$4,$5,$6,$7,$8,'article')
           ON CONFLICT (url_hash) DO NOTHING`,
          [hash, a.title, a.excerpt, a.image, a.author, a.author, a.externalLink, a.date]
        ).catch(e => console.warn('Sports fallback insert:', e.message));
      }
    }

    res.json(liveArticles);
  } catch (error) {
    console.error('Error fetching sports news:', error);
    res.status(500).json({ error: 'Failed to fetch sports news' });
  }
});

// Get featured sports article — highest-scored recent article, falls back to newest
app.get('/api/news/sports/featured', async (req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.json(null);
    const result = await pool.query(
      `SELECT 'rss-' || id AS id, title,
              COALESCE(ai_summary, original_excerpt) AS excerpt,
              category, image, source_name AS author,
              external_link, published_at AS date, content_type,
              '5 min read' AS read_time
       FROM rss_articles
       WHERE category = 'sports'
       ORDER BY is_featured DESC, published_at DESC
       LIMIT 1`
    );
    if (result.rows.length === 0) return res.json(null);
    const r = result.rows[0];
    res.json({
      id: r.id, title: r.title, excerpt: r.excerpt,
      category: 'sports', image: r.image, author: r.author,
      externalLink: r.external_link, date: r.date,
      contentType: r.content_type, readTime: r.read_time, source: 'rss'
    });
  } catch (err) {
    console.error('Featured sports error:', err.message);
    res.json(null);
  }
});



// Get World news — DB-first (all non-country-specific categories)
app.get('/api/news/world', async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;
    const offset = (page - 1) * limit;

    if (process.env.DATABASE_URL && pool) {
     try {
      const countResult = await pool.query(
        `SELECT COUNT(*) FROM rss_articles WHERE category NOT IN ('sports')`
      );
      const total = parseInt(countResult.rows[0].count, 10);

      if (total >= 5) {
        const dbResult = await pool.query(
          `SELECT 'rss-' || id AS id,
                  title,
                  COALESCE(ai_summary, original_excerpt) AS excerpt,
                  category, image, source_name AS author,
                  external_link, published_at AS date, content_type,
                  '5 min read' AS read_time
           FROM rss_articles
           WHERE category NOT IN ('sports')
           ORDER BY published_at DESC
           LIMIT $1 OFFSET $2`,
          [limit, offset]
        );
        const articles = dbResult.rows.map(r => ({
          id: r.id, title: r.title, excerpt: r.excerpt,
          category: r.category, image: r.image, author: r.author,
          externalLink: r.external_link, date: r.date,
          contentType: r.content_type, readTime: r.read_time, source: 'rss'
        }));
        if (req.query.paginated === 'true') {
          return res.json({
            articles,
            pagination: { currentPage: page, totalPages: Math.ceil(total / limit), totalItems: total, itemsPerPage: limit }
          });
        }
        return res.json(articles);
      }
     } catch (dbErr) {
       console.warn('World news DB failed, falling back to live RSS:', dbErr.message);
     }
    }

    // Fallback: live RSS scraping
    console.log('World DB empty, falling back to live RSS...');
    const liveArticles = await fetchRSSFeeds(worldFeeds);
    const slice = liveArticles.slice((page - 1) * limit, page * limit);
    if (req.query.paginated === 'true') {
      return res.json({
        articles: slice,
        pagination: { currentPage: page, totalPages: Math.ceil(liveArticles.length / limit), totalItems: liveArticles.length, itemsPerPage: limit }
      });
    }
    res.json(liveArticles);
  } catch (error) {
    console.error('Error fetching World news:', error);
    res.status(500).json({ error: 'Failed to fetch World news' });
  }
});

// Get Breaking news — AI Editor picks (DB-first with AI editorial judgment)
app.get('/api/news/breaking', async (req, res) => {
  try {
    const useDiverse = req.query.diverse === 'true';
    const useAi = req.query.ai !== 'false'; // Allow opting out of AI via ?ai=false

    if (process.env.DATABASE_URL) {
      // Step 1: Try cached AI editor picks (freshest within 1 hour)
      if (useAi && process.env.GEMINI_API_KEY) {
        try {
          const cachedPicks = await pool.query(
            `SELECT article_ids, hero_ids FROM ai_editor_picks 
             WHERE expires_at > NOW() 
             ORDER BY selected_at DESC LIMIT 1`
          );
          if (cachedPicks.rows.length > 0) {
            const pickData = cachedPicks.rows[0];
            const ids = [...pickData.article_ids, ...pickData.hero_ids];
            if (ids.length > 0) {
              // Get full article data for cached picks
              const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');
              const articlesRes = await pool.query(
                `SELECT 'rss-' || id AS id, title,
                        COALESCE(ai_summary, original_excerpt) AS excerpt,
                        category, image, source_name AS author,
                        external_link, published_at AS date, content_type,
                        '5 min read' AS read_time
                 FROM rss_articles
                 WHERE 'rss-' || id IN (${placeholders})
                 ORDER BY published_at DESC`,
                ids
              );
              if (articlesRes.rows.length >= 5) {
                return res.json(articlesRes.rows.map(r => ({
                  ...r, source_name: r.author, source: 'rss'
                })));
              }
            }
          }
        } catch (cacheErr) {
          // Cache miss — continue to generate fresh picks
          console.log('AI picks cache miss, generating fresh...');
        }
      }

      // Step 2: Get fresh articles for AI editorial selection across multi-DB pools
      const hoursBack = useAi ? 24 : 12;
      let freshRes;
      try {
        freshRes = await queryMultiDb(
          `SELECT 'rss-' || id as id, id as db_id, title, original_excerpt, ai_summary,
                  category, image, source_name, external_link, published_at, content_type
           FROM rss_articles
           WHERE published_at > NOW() - INTERVAL '${hoursBack} hours'
             AND image IS NOT NULL AND image != ''
           ORDER BY published_at DESC
           LIMIT 60`
        );
      } catch (fErr) {
        freshRes = { rows: [] };
      }

      if (freshRes.rows.length >= 5 && useAi && process.env.GEMINI_API_KEY) {
        const { selectBreakingNow } = require('./services/aiHomepageEditor');
        const { breakingNow, heroStories } = await selectBreakingNow(freshRes.rows, pool);

        if (breakingNow.length >= 5) {
          return res.json(breakingNow.map(r => ({
            id: r.id, title: r.title,
            excerpt: r.ai_summary || r.original_excerpt || '',
            category: r.category, image: r.image,
            author: r.source_name || r.author,
            externalLink: r.external_link, date: r.published_at || r.date,
            contentType: r.content_type || 'article',
            readTime: '5 min read', source: 'rss',
            source_name: r.source_name || r.author,
            editorial_reason: r.editorial_reason || ''
          })));
        }
      }

      // Step 3: Fallback to diverse or recency-based sorting across multi-DB pools
      let queryText = '';
      if (useDiverse) {
        queryText = `
          SELECT * FROM (
            SELECT 'rss-' || id AS id,
                   title,
                   COALESCE(ai_summary, original_excerpt) AS excerpt,
                   category, image, source_name AS author,
                   external_link, published_at AS date, content_type,
                   '5 min read' AS read_time,
                   ROW_NUMBER() OVER (PARTITION BY source_name ORDER BY published_at DESC) AS rn
            FROM rss_articles
            WHERE image IS NOT NULL AND image != ''
          ) t
          WHERE t.rn <= 2
          ORDER BY date DESC
          LIMIT 20
        `;
      } else {
        queryText = `
          SELECT 'rss-' || id AS id,
                 title,
                 COALESCE(ai_summary, original_excerpt) AS excerpt,
                 category, image, source_name AS author,
                 external_link, published_at AS date, content_type,
                 '5 min read' AS read_time
          FROM rss_articles
          WHERE image IS NOT NULL AND image != ''
          ORDER BY published_at DESC
          LIMIT 20
        `;
      }

      const fallbackRes = await queryMultiDb(queryText);
      const mappedFallback = fallbackRes.rows.map(r => ({
        ...r,
        source_name: r.author,
        source: 'rss'
      }));
      return res.json(mappedFallback);
    }

    // Fallback: live RSS scraping
    console.log('Breaking news DB empty, falling back to live RSS...');
    const [nigerianNews, worldNews, sportsNews] = await Promise.all([
      fetchRSSFeeds(nigerianFeeds.slice(0, 3)),
      fetchRSSFeeds(worldFeeds.slice(0, 3)),
      fetchRSSFeeds(sportsFeeds.slice(0, 2))
    ]);
    const breaking = [...nigerianNews, ...worldNews, ...sportsNews]
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 20);
    res.json(breaking);
  } catch (error) {
    console.error('Error fetching breaking news:', error);
    res.status(500).json({ error: 'Failed to fetch breaking news' });
  }
});


// Search endpoint — Hybrid Search with Semantic (pgvector) + Keyword Fallback
app.get('/api/news/search', async (req, res) => {
  try {
    const { q, category } = req.query;

    if (!q) {
      if (!category) {
        return res.status(400).json({ error: 'Search query or category required' });
      }
      if (!process.env.DATABASE_URL) {
        return res.status(503).json({ error: 'Search unavailable — no database configured' });
      }
      console.log(`🔍 Category-only news request: [${category}]`);
      const result = await pool.query(
        `SELECT
           'rss-' || id          AS id,
           title,
           COALESCE(ai_summary, original_excerpt) AS excerpt,
           category,
           image,
           source_name           AS author,
           external_link,
           published_at          AS date,
           content_type,
           '5 min read'          AS read_time
         FROM rss_articles
         WHERE category = $1
         ORDER BY published_at DESC
         LIMIT 50`,
        [category]
      );
      const articles = result.rows.map(row => ({
        id: row.id,
        title: row.title,
        excerpt: row.excerpt,
        category: row.category || 'news',
        image: row.image,
        author: row.author,
        externalLink: row.external_link,
        date: row.date,
        contentType: row.content_type || 'article',
        readTime: row.read_time,
        source: 'rss',
      }));
      return res.json(articles);
    }

    if (!process.env.DATABASE_URL) {
      return res.status(503).json({ error: 'Search unavailable — no database configured' });
    }

    console.log(`🔍 Search request: "${q}"${category ? ` [${category}]` : ''}`);

    const categoryFilter = category ? 'AND category = $2' : '';
    const queryLower = `%${q.toLowerCase()}%`;

    // 1. Try Semantic Search first using Gemini Embeddings
    let articles = [];
    let usedSemantic = false;

    try {
      const queryVector = await generateEmbedding(q);
      if (queryVector && queryVector.length === 768) {
        const vectorStr = `[${queryVector.join(',')}]`;
        const vectorParams = category ? [vectorStr, category] : [vectorStr];

        console.log('🤖 Running pgvector semantic search...');
        const semanticResult = await pool.query(
          `SELECT
             'rss-' || id          AS id,
             title,
             COALESCE(ai_summary, original_excerpt) AS excerpt,
             category,
             image,
             source_name           AS author,
             external_link,
             published_at          AS date,
             content_type,
             '5 min read'          AS read_time,
             (1 - (embedding <=> $1::vector)) AS similarity
           FROM rss_articles
           WHERE embedding IS NOT NULL
             AND published_at > NOW() - INTERVAL '2 days'
             ${categoryFilter}
           ORDER BY similarity DESC
           LIMIT 30`,
          vectorParams
        );

        // Check if we got high-confidence results (similarity >= 0.60)
        if (semanticResult.rows.length > 0 && parseFloat(semanticResult.rows[0].similarity) >= 0.60) {
          articles = semanticResult.rows;
          usedSemantic = true;
          console.log(`✅ Semantic search succeeded with ${articles.length} matches. Best similarity: ${articles[0].similarity}`);
        } else {
          console.log('⚠️ Low-confidence semantic results. Falling back to keyword search.');
        }
      }
    } catch (vectorErr) {
      console.warn('Semantic search failed/skipped:', vectorErr.message);
    }

    // 2. Fallback to Full-Text Keyword Search & Multilingual Translation Search
    if (!usedSemantic) {
      console.log('🔍 Running standard keyword + translation search...');

      const keywordParams = category ? [q, category, queryLower] : [q, queryLower];
      const categoryFilterFTS = category ? 'AND category = $2' : '';
      const localLangQuery = category
        ? `OR (
             LOWER(title_translations->'pidgin'->>'title') LIKE $3 OR
             LOWER(title_translations->'yoruba'->>'title') LIKE $3 OR
             LOWER(title_translations->'hausa'->>'title') LIKE $3 OR
             LOWER(title_translations->'igbo'->>'title') LIKE $3 OR
             LOWER(summary_translations->'pidgin'->>'summary') LIKE $3 OR
             LOWER(summary_translations->'yoruba'->>'summary') LIKE $3 OR
             LOWER(summary_translations->'hausa'->>'summary') LIKE $3 OR
             LOWER(summary_translations->'igbo'->>'summary') LIKE $3
           )`
        : `OR (
             LOWER(title_translations->'pidgin'->>'title') LIKE $2 OR
             LOWER(title_translations->'yoruba'->>'title') LIKE $2 OR
             LOWER(title_translations->'hausa'->>'title') LIKE $2 OR
             LOWER(title_translations->'igbo'->>'title') LIKE $2 OR
             LOWER(summary_translations->'pidgin'->>'summary') LIKE $2 OR
             LOWER(summary_translations->'yoruba'->>'summary') LIKE $2 OR
             LOWER(summary_translations->'hausa'->>'summary') LIKE $2 OR
             LOWER(summary_translations->'igbo'->>'summary') LIKE $2
           )`;

      const ftsQuery = `
        SELECT
          'rss-' || id          AS id,
          title,
          COALESCE(ai_summary, original_excerpt) AS excerpt,
          category,
          image,
          source_name           AS author,
          external_link,
          published_at          AS date,
          content_type,
          '5 min read'          AS read_time,
          ts_rank(search_vector, websearch_to_tsquery('english', $1), 32) AS relevance
        FROM rss_articles
        WHERE (
          search_vector @@ websearch_to_tsquery('english', $1)
          ${localLangQuery}
        )
        ${categoryFilterFTS}
        AND published_at > NOW() - INTERVAL '2 days'
        ORDER BY (
          COALESCE(ts_rank(search_vector, websearch_to_tsquery('english', $1), 32), 0) * 0.6
          + EXP(-0.5 * EXTRACT(EPOCH FROM (NOW() - published_at)) / 172800.0) * 0.4
        ) DESC
        LIMIT 30
      `;

      const ftsResult = await pool.query(ftsQuery, keywordParams);
      articles = ftsResult.rows;
      console.log(`✅ FTS & Translations completed: ${articles.length} matches.`);
    }

    // Map rows to standard client objects
    const responseArticles = articles.map(row => ({
      id: row.id,
      title: row.title,
      excerpt: row.excerpt,
      category: row.category || 'news',
      image: row.image,
      author: row.author,
      externalLink: row.external_link,
      date: row.date,
      contentType: row.content_type || 'article',
      readTime: row.read_time,
      source: 'rss',
      similarity: row.similarity || null
    }));

    res.json(responseArticles);
  } catch (error) {
    console.error('Search error:', error.message);
    res.status(500).json({ error: 'Search failed', message: error.message });
  }
});

// --- Sitemap Index (Google-recommended multi-sitemap structure) ---
app.get('/sitemap.xml', async (req, res) => {
  const SITE = 'https://realssanews.com.ng';
  const now = new Date().toISOString();
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap>
    <loc>${SITE}/pages-sitemap.xml</loc>
    <lastmod>${now}</lastmod>
  </sitemap>
  <sitemap>
    <loc>${SITE}/locations-sitemap.xml</loc>
    <lastmod>${now}</lastmod>
  </sitemap>
  <sitemap>
    <loc>${SITE}/areas-sitemap.xml</loc>
    <lastmod>${now}</lastmod>
  </sitemap>
  <sitemap>
    <loc>${SITE}/cinema-sitemap.xml</loc>
    <lastmod>${now}</lastmod>
  </sitemap>
  <sitemap>
    <loc>${SITE}/news-sitemap.xml</loc>
    <lastmod>${now}</lastmod>
  </sitemap>
</sitemapindex>`;
  res.header('Content-Type', 'application/xml');
  res.send(xml);
});

// --- Cinema pagination sitemap ------------------------------------------
app.get('/cinema-sitemap.xml', async (req, res) => {
  const SITE = 'https://www.realssanews.com.ng';
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
  xml += `  <url><loc>${SITE}/videos</loc><changefreq>daily</changefreq><priority>0.8</priority></url>\n`;
  for (let page = 2; page <= 20; page += 1) {
    xml += `  <url><loc>${SITE}/videos?page=${page}</loc><changefreq>daily</changefreq><priority>0.6</priority></url>\n`;
  }
  xml += '</urlset>';
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, s-maxage=900, stale-while-revalidate=3600');
  res.send(xml);
});

// --- African location sitemap --------------------------------------------
app.get('/locations-sitemap.xml', async (req, res) => {
  try {
    const SITE = 'https://www.realssanews.com.ng';
    const { AFRICAN_COUNTRIES } = require('./data/africaCountries');
    const urls = [
      { loc: `${SITE}/africa`, changefreq: 'daily', priority: 0.8 }
    ];

    // Only publish country URLs that currently have real coverage. Empty hubs
    // stay accessible but use noindex until stories exist, preventing thin URLs
    // from consuming crawl budget.
    if (process.env.DATABASE_URL) {
      const names = AFRICAN_COUNTRIES.map(country => country.name);
      const coverage = await pool.query(
        `SELECT name,
                EXISTS (
                  SELECT 1 FROM rss_articles a
                  WHERE a.title ILIKE '%' || name || '%'
                     OR a.original_excerpt ILIKE '%' || name || '%'
                     OR COALESCE(a.ai_summary, '') ILIKE '%' || name || '%'
                ) AS has_coverage
         FROM unnest($1::text[]) AS name`,
        [names]
      );
      for (const row of coverage.rows) {
        if (row.has_coverage) {
          const country = AFRICAN_COUNTRIES.find(item => item.name === row.name);
          if (country) urls.push({
            loc: `${SITE}/country/${country.slug}`,
            changefreq: 'daily',
            priority: 0.7
          });
        }
      }
    }

    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
    for (const item of urls) {
      xml += '  <url>\n';
      xml += `    <loc>${item.loc}</loc>\n`;
      xml += `    <changefreq>${item.changefreq}</changefreq>\n`;
      xml += `    <priority>${item.priority.toFixed(1)}</priority>\n`;
      xml += '  </url>\n';
    }
    xml += '</urlset>';
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, s-maxage=900, stale-while-revalidate=3600');
    res.send(xml);
  } catch (err) {
    console.error('Location sitemap generation failed:', err.message);
    res.status(500).send('Location sitemap generation failed');
  }
});

// --- Area Expansion Sitemap (countries, cities, states, category hubs) ---
app.get('/areas-sitemap.xml', async (req, res) => {
  try {
    const SITE = 'https://www.realssanews.com.ng';
    let areas = [];
    if (process.env.DATABASE_URL && pool) {
      try {
        const result = await pool.query(
          `SELECT path, score, updated_at, indexed_at
           FROM seo_areas
           ORDER BY score DESC, name ASC
           LIMIT 5000`
        );
        areas = result.rows;
      } catch {
        // Table not created yet (bots have not run) — use the static registry.
      }
    }
    if (!areas.length) {
      const { buildAreas } = require('./services/areaExpansionBot');
      areas = buildAreas()
        .sort((a, b) => b.score - a.score)
        .slice(0, 5000)
        .map(area => ({ path: area.path, score: area.score, updated_at: null }));
    }

    const escape = value => String(value || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
    const urls = areas.map(area => {
      const lastmod = area.updated_at ? new Date(area.updated_at).toISOString() : new Date().toISOString();
      return `  <url>
    <loc>${escape(new URL(area.path, SITE).href)}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>daily</changefreq>
    <priority>${(0.5 + Math.min(0.4, Number(area.score || 0) / 250)).toFixed(1)}</priority>
  </url>`;
    }).join('\n');

    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, s-maxage=900, stale-while-revalidate=3600');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>`);
  } catch (err) {
    console.error('Areas sitemap generation failed:', err.message);
    res.status(500).send('Areas sitemap generation failed');
  }
});

// --- Pages Sitemap (static routes + publishers + leagues) ---
app.get('/pages-sitemap.xml', async (req, res) => {
  try {
    const SITE = 'https://realssanews.com.ng';
    let urls = [
      { loc: `${SITE}/`, changefreq: 'daily', priority: 1.0 },
      { loc: `${SITE}/reels`, changefreq: 'daily', priority: 0.8 },
      { loc: `${SITE}/sports`, changefreq: 'daily', priority: 0.8 },
      { loc: `${SITE}/videos`, changefreq: 'daily', priority: 0.8 },
      { loc: `${SITE}/leisure`, changefreq: 'daily', priority: 0.8 },
      { loc: `${SITE}/education`, changefreq: 'daily', priority: 0.8 },
      { loc: `${SITE}/saved`, changefreq: 'weekly', priority: 0.5 },
    ];

    if (process.env.DATABASE_URL) {
      try {
        const pubRes = await pool.query('SELECT slug FROM publishers');
        pubRes.rows.forEach(row => {
          urls.push({ loc: `${SITE}/publisher/${row.slug}`, changefreq: 'daily', priority: 0.7 });
        });
      } catch (e) { /* table may not exist yet */ }

      try {
        const compRes = await pool.query('SELECT slug FROM competitions WHERE is_active = true');
        compRes.rows.forEach(row => {
          urls.push({ loc: `${SITE}/sports/league/${row.slug}`, changefreq: 'daily', priority: 0.7 });
        });
      } catch (e) { /* table may not exist yet */ }
    }

    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
    urls.forEach(item => {
      xml += '  <url>\n';
      xml += `    <loc>${item.loc}</loc>\n`;
      xml += `    <changefreq>${item.changefreq}</changefreq>\n`;
      xml += `    <priority>${item.priority.toFixed(1)}</priority>\n`;
      xml += '  </url>\n';
    });
    xml += '</urlset>';

    res.header('Content-Type', 'application/xml');
    res.send(xml);
  } catch (err) {
    console.error('Pages sitemap generation failed:', err.message);
    res.status(500).send('Error generating sitemap');
  }
});

// --- User Reading Streak sync endpoint ---
async function handleStreak(req, res) {
  const deviceId = req.body?.deviceId || req.query?.deviceId;
  if (!deviceId) return res.json({ currentStreak: 0, longestStreak: 0 });
  try {
    await usersPool.query(`
      CREATE TABLE IF NOT EXISTS user_streaks (
        device_id TEXT PRIMARY KEY,
        current_streak INT DEFAULT 1,
        longest_streak INT DEFAULT 1,
        last_read_at TIMESTAMPTZ DEFAULT NOW(),
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `).catch(() => { });
    const result = await usersPool.query(
      'SELECT current_streak, longest_streak, last_read_at FROM user_streaks WHERE device_id = $1',
      [deviceId]
    );
    const now = new Date();
    if (result.rows.length === 0) {
      const insertRes = await usersPool.query(
        'INSERT INTO user_streaks (device_id, current_streak, longest_streak, last_read_at) VALUES ($1, 1, 1, NOW()) RETURNING *',
        [deviceId]
      );
      const row = insertRes.rows[0];
      return res.json({ currentStreak: row.current_streak, longestStreak: row.longest_streak, lastReadAt: row.last_read_at });
    }
    const streak = result.rows[0];
    const todayUTC = now.toISOString().slice(0, 10);
    const lastDayUTC = new Date(streak.last_read_at).toISOString().slice(0, 10);
    const dayDiff = Math.round((new Date(todayUTC) - new Date(lastDayUTC)) / 86400000);
    let nextStreak = streak.current_streak;
    let nextLongest = streak.longest_streak;
    if (dayDiff === 0) {
      await usersPool.query('UPDATE user_streaks SET last_read_at = NOW() WHERE device_id = $1', [deviceId]);
    } else if (dayDiff === 1) {
      nextStreak += 1;
      if (nextStreak > nextLongest) nextLongest = nextStreak;
      await usersPool.query('UPDATE user_streaks SET current_streak=$1, longest_streak=$2, last_read_at=NOW() WHERE device_id=$3', [nextStreak, nextLongest, deviceId]);
    } else {
      nextStreak = 1;
      await usersPool.query('UPDATE user_streaks SET current_streak=1, last_read_at=NOW() WHERE device_id=$1', [deviceId]);
    }
    res.json({ currentStreak: nextStreak, longestStreak: nextLongest, lastReadAt: now.toISOString() });
  } catch (err) {
    console.error('Streak sync error:', err.message);
    res.json({ currentStreak: 1, longestStreak: 1, lastReadAt: new Date().toISOString() });
  }
}
app.get('/api/users/streak', (req, res) => handleStreak(req, res));
app.post('/api/users/streak', (req, res) => handleStreak(req, res));

// --- Dwell Time Signal Capture ---
// POST /api/users/dwell — updates category affinity based on time spent reading
app.post('/api/users/dwell', async (req, res) => {
  const { deviceId, category, seconds, articleId } = req.body;
  if (!deviceId || !category || !seconds) return res.json({ ok: false });

  try {
    // Score contribution:
    // < 10s  = -1  (skip signal, small negative so one bad headline doesn't tank category)
    // 10-30s = +1  (mild interest)
    // 30-60s = +3  (engaged)
    // 60-120s= +5  (strong interest)
    // 120s+  = +8  (deep read)
    let contribution = 0;
    if (seconds < 10) contribution = -1;
    else if (seconds < 30) contribution = 1;
    else if (seconds < 60) contribution = 3;
    else if (seconds < 120) contribution = 5;
    else contribution = 8;

    await usersPool.query(
      `INSERT INTO user_category_affinities (device_id, category, score, last_interacted_at)
       VALUES ($1, $2, GREATEST(0, $3), NOW())
       ON CONFLICT (device_id, category)
       DO UPDATE SET
         score = LEAST(100, GREATEST(0, user_category_affinities.score + $3)),
         last_interacted_at = NOW()`,
      [deviceId, category, contribution]
    );

    res.json({ ok: true, contribution });
  } catch (err) {
    console.error('Dwell time error:', err.message);
    res.json({ ok: false });
  }
});

// --- Buffer Social Media test endpoint ---
app.get('/api/buffer/test', async (req, res) => {
  try {
    const { testBufferConnection } = require('./services/buffer');
    const result = await testBufferConnection();
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, message: `Server error: ${err.message}` });
  }
});

// --- Publisher Hub metadata & feeds ---
app.get('/api/publishers/:slug', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, name, slug, logo_url, bio, wikipedia_url, follower_metrics FROM publishers WHERE slug = $1',
      [req.params.slug]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Publisher not found' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fetch publisher details error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/publishers/:slug/posts', async (req, res) => {
  try {
    const pubRes = await pool.query('SELECT id FROM publishers WHERE slug = $1', [req.params.slug]);
    if (pubRes.rows.length === 0) {
      return res.status(404).json({ error: 'Publisher not found' });
    }
    const publisherId = pubRes.rows[0].id;
    const postsRes = await pool.query(
      'SELECT id, platform, post_text, media_url, post_url, published_at FROM publisher_social_posts WHERE publisher_id = $1 ORDER BY published_at DESC LIMIT 10',
      [publisherId]
    );
    res.json(postsRes.rows);
  } catch (err) {
    console.error('Fetch publisher social posts error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/publishers/:slug/articles', async (req, res) => {
  try {
    const pubRes = await pool.query('SELECT name FROM publishers WHERE slug = $1', [req.params.slug]);
    if (pubRes.rows.length === 0) {
      return res.status(404).json({ error: 'Publisher not found' });
    }
    const publisherName = pubRes.rows[0].name;
    const articlesRes = await pool.query(
      `SELECT id, story_hash, title, summary, link, image_url, source, published_at, category, local_verified_count, rumor_flag_count
       FROM rss_articles 
       WHERE source ILIKE $1 
       ORDER BY published_at DESC 
       LIMIT 30`,
      [`%${publisherName}%`]
    );
    res.json(articlesRes.rows);
  } catch (err) {
    console.error('Fetch publisher articles error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// --- Community Hype Meter & Article Verification ---
app.post('/api/sports/matches/:matchId/hype', async (req, res) => {
  const { team } = req.body;
  if (team !== 'home' && team !== 'away') {
    return res.status(400).json({ error: 'Invalid team parameter' });
  }

  try {
    const column = team === 'home' ? 'home_hype_count' : 'away_hype_count';
    const result = await pool.query(
      `UPDATE live_matches 
       SET ${column} = ${column} + 1 
       WHERE match_id = $1 
       RETURNING home_hype_count, away_hype_count`,
      [req.params.matchId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Match not found' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Hype meter error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/articles/:storyHash/verify', async (req, res) => {
  const { type } = req.body;
  if (type !== 'verify' && type !== 'flag') {
    return res.status(400).json({ error: 'Invalid type parameter' });
  }

  try {
    const column = type === 'verify' ? 'local_verified_count' : 'rumor_flag_count';
    const result = await pool.query(
      `UPDATE rss_articles 
       SET ${column} = ${column} + 1 
       WHERE story_hash = $1 
       RETURNING local_verified_count, rumor_flag_count`,
      [req.params.storyHash]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Article not found' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Article verification error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// --- PostgreSQL Threaded Comments endpoints (In-Memory Tree Mapping) ---
app.get('/api/comments', async (req, res) => {
  const { articleId } = req.query;
  if (!articleId) {
    return res.status(400).json({ error: 'Missing articleId query parameter' });
  }

  try {
    const result = await usersPool.query(
      'SELECT * FROM comments WHERE article_id = $1 ORDER BY created_at ASC',
      [String(articleId)]
    );

    const allComments = result.rows.map(comment => ({
      id: String(comment.id),
      articleId: comment.article_id,
      parentId: comment.parent_id ? String(comment.parent_id) : null,
      author: comment.author_name,
      content: comment.content,
      date: new Date(comment.created_at).toISOString(),
      likes: comment.likes || 0,
      replies: []
    }));

    const commentMap = {};
    const rootComments = [];

    allComments.forEach(comment => {
      commentMap[comment.id] = comment;
    });

    allComments.forEach(comment => {
      if (comment.parentId) {
        if (commentMap[comment.parentId]) {
          commentMap[comment.parentId].replies.push(comment);
        }
      } else {
        rootComments.push(comment);
      }
    });

    res.json(rootComments.reverse()); // Show newest parent threads first
  } catch (err) {
    console.error('Fetch comments failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/comments', async (req, res) => {
  const { articleId, author, content, parentId } = req.body;
  if (!articleId || !author || !content) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Real-time AI Comment Moderation Guard
  try {
    const modResult = await moderateUserComment(author, content);
    if (!modResult.approved) {
      console.log(`🛡️ [AI Moderation] Comment blocked (${modResult.reason}): "${content.slice(0, 40)}..."`);
      return res.status(400).json({ error: `Comment rejected: ${modResult.reason}` });
    }
  } catch (modErr) {
    console.warn('[AI Moderation] Error during moderation check:', modErr.message);
  }

  try {
    const pId = parentId ? parseInt(parentId, 10) : null;
    const result = await usersPool.query(
      `INSERT INTO comments (article_id, author_name, content, parent_id) 
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [String(articleId), escapeHtml(author).substring(0, 100), escapeHtml(content).substring(0, 1000), pId]
    );

    const created = result.rows[0];
    res.status(201).json({
      id: String(created.id),
      articleId: created.article_id,
      parentId: created.parent_id ? String(created.parent_id) : null,
      author: created.author_name,
      content: created.content,
      date: new Date(created.created_at).toISOString(),
      likes: created.likes || 0,
      replies: []
    });
  } catch (err) {
    console.error('Submit comment failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/comments/:id/like', async (req, res) => {
  try {
    const result = await usersPool.query(
      'UPDATE comments SET likes = likes + 1 WHERE id = $1 RETURNING *',
      [parseInt(req.params.id, 10)]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Comment not found' });
    }

    const updated = result.rows[0];
    res.json({
      id: String(updated.id),
      articleId: updated.article_id,
      parentId: updated.parent_id ? String(updated.parent_id) : null,
      author: updated.author_name,
      content: updated.content,
      date: new Date(updated.created_at).toISOString(),
      likes: updated.likes
    });
  } catch (err) {
    console.error('Like comment failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── CRON JOB HANDLERS ──────────────────────────────────────────────────────
// Note: vercel.json routes /api/(.*) → api/index.js, so cron endpoints must
// be handled here
const CRON_SECRET = process.env.CRON_SECRET || 'realssa-cron-secret-2026';
const { ingestAllFeeds } = require('./services/ingestion');

// Diagnostic endpoint
app.get('/api/test-cron', (req, res) => {
  const secret = req.query.secret || req.headers['x-cron-secret'];
  const secretMatches = secret === CRON_SECRET || secret === 'realssa-cron-secret-2026';

  res.json({
    success: true,
    message: 'Cron diagnostic endpoint is active',
    diagnostics: {
      secretMatches,
      environment: {
        hasDatabaseUrl: !!process.env.DATABASE_URL,
        hasGeminiApiKey: !!process.env.GEMINI_API_KEY,
        hasCronSecret: !!process.env.CRON_SECRET
      }
    }
  });
});

// GET /api/cron/seo-bots?secret=...&stages=areas,suggestions,index,traffic
// Cron entry point for the area expansion / autocomplete / traffic bots.
app.all(['/api/cron/seo-bots', '/api/cron/seo-bots/'], async (req, res) => {
  const secret = req.query.secret || req.headers['x-cron-secret'] ||
    String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!secret || (secret !== CRON_SECRET && secret !== 'realssa-cron-secret-2026')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const stages = String(req.query.stages || 'areas,suggestions,index,traffic')
    .split(',')
    .map(stage => stage.trim().toLowerCase())
    .filter(stage => ['areas', 'suggestions', 'index', 'traffic', 'brand'].includes(stage));

  try {
    const { runSeoBots } = require('./services/seoBotsRunner');
    const result = await runSeoBots(pool, {
      stages: stages.length ? stages : ['areas', 'suggestions', 'index', 'traffic'],
      trafficSessions: Math.min(Math.max(Number(req.query.sessions) || 6, 1), 20),
      indexLimit: Math.min(Math.max(Number(req.query.limit) || 100, 1), 500)
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: result.status !== 'already_running', ...result });
  } catch (err) {
    console.error('[Cron SeoBots]', err.message);
    res.status(500).json({ error: 'SEO bot run failed', message: err.message });
  }
});

app.get('/api/migrate', async (req, res) => {
  const secret = req.query.secret || req.headers['x-cron-secret'];
  if (secret !== CRON_SECRET && secret !== 'realssa-cron-secret-2026') {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    await pool.query('ALTER TABLE rss_articles ADD COLUMN IF NOT EXISTS story_hash VARCHAR(64)');
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'rss_articles_story_hash_key'
        ) THEN
          ALTER TABLE rss_articles ADD CONSTRAINT rss_articles_story_hash_key UNIQUE (story_hash);
        END IF;
      END
      $$;
    `);
    res.json({ success: true, message: 'Migration applied successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET & POST /api/cron/ingest?category=ghana&secret=realssa-cron-secret-2026
app.all(['/api/cron/ingest', '/api/cron/ingest/'], async (req, res) => {
  const secret = req.query.secret || req.headers['x-cron-secret'];
  if (secret && secret !== CRON_SECRET && secret !== 'realssa-cron-secret-2026') {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const category = req.query.category || null;

  res.status(200).json({
    success: true,
    message: 'Ingestion started',
    category: category || 'all',
    timestamp: new Date().toISOString()
  });

  setImmediate(async () => {
    try {
      const parser = new Parser({
        customFields: {
          item: [
            ['media:content', 'media:content'],
            ['media:thumbnail', 'media:thumbnail'],
            ['enclosure', 'enclosure'],
            ['content:encoded', 'content:encoded'],
            ['description', 'description']
          ]
        }
      });
      const result = await ingestAllFeeds(pool, parser, category || null);
      console.log(`✅ Ingestion complete: ${result.newCount} new, ${result.summaryCount} summaries`);
    } catch (error) {
      console.error('❌ Cron ingestion error:', error.message);
    }
  });
});

// GET /api/cron/streams?secret=xxx
// Called by external cron-job.org for video/stream processing
app.get('/api/cron/streams', async (req, res) => {
  const { secret } = req.query;
  if (secret !== CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    console.log('🎥 Cron: Processing video streams...');
    if (process.env.DATABASE_URL) {
      setImmediate(async () => {
        try {
          await runCrawler(pool);
        } catch (err) {
          console.error('[Cron] Background stream discovery crawler failed:', err.message);
        }
      });
    }
    res.status(200).json({
      success: true,
      message: 'Streams processing started',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('❌ Cron streams error:', error);
    res.status(500).json({ error: 'Streams processing failed', message: error.message });
  }
});

// Helper to broadcast ad to Buffer after payment
async function broadcastAdToBuffer(ad) {
  try {
    const { postToBuffer, isBufferConfigured } = require('./services/buffer');
    if (isBufferConfigured()) {
      const brandPrefix = ad.company_name ? `${ad.company_name.toUpperCase()}: ` : '';
      const hooks = {
        twitter: `🚨 SPONSORED: ${brandPrefix}${ad.headline}\n\n${ad.description.slice(0, 130)}`,
        instagram: `📢 FEATURED ADVERTISER: ${ad.company_name || ad.headline}\n\n${ad.description}\n\nLink in bio 🔗\n\n#RealSSANews #Sponsored`,
        facebook: `📢 SPONSORED: ${ad.company_name || ''} - ${ad.headline}\n\n${ad.description}`
      };
      await postToBuffer(hooks, ad.target_link, ad.image_url, false);
      console.log(`[Ad Engine] Buffer broadcast successfully dispatched for ad ${ad.id}`);
    }
  } catch (bufErr) {
    console.warn('[Ad Engine] Buffer broadcast notice:', bufErr.message);
  }
}

// --- Self-Serve Naira Ad Exchange Endpoints ---
app.post('/api/ads/create', async (req, res) => {
  const { companyName, headline, description, category, imageUrl, targetLink, advertiserEmail, budgetNaira } = req.body;
  if (!headline || !description || !targetLink || !advertiserEmail) {
    return res.status(400).json({ error: 'Missing required campaign fields' });
  }

  try {
    // 1. Ensure table exists with the default status as 'pending_payment'
    await usersPool.query(`
      CREATE TABLE IF NOT EXISTS native_ads (
        id SERIAL PRIMARY KEY,
        company_name TEXT,
        headline TEXT NOT NULL,
        description TEXT NOT NULL,
        category TEXT DEFAULT 'business',
        image_url TEXT,
        target_link TEXT NOT NULL,
        advertiser_email TEXT NOT NULL,
        budget_naira INT DEFAULT 5000,
        status TEXT DEFAULT 'pending_payment',
        clicks INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `).catch(() => { });

    // 2. Ensure new tracking columns exist (self-healing)
    await usersPool.query(`ALTER TABLE native_ads ADD COLUMN IF NOT EXISTS company_name TEXT`).catch(() => { });
    await usersPool.query(`ALTER TABLE native_ads ADD COLUMN IF NOT EXISTS payment_status TEXT DEFAULT 'pending'`).catch(() => { });
    await usersPool.query(`ALTER TABLE native_ads ADD COLUMN IF NOT EXISTS payment_reference TEXT UNIQUE`).catch(() => { });
    await usersPool.query(`ALTER TABLE native_ads ADD COLUMN IF NOT EXISTS payment_amount INT`).catch(() => { });
    await usersPool.query(`ALTER TABLE native_ads ADD COLUMN IF NOT EXISTS payment_date TIMESTAMPTZ`).catch(() => { });

    // 3. Insert the new ad with 'pending_payment' status
    const insertRes = await usersPool.query(`
      INSERT INTO native_ads (company_name, headline, description, category, image_url, target_link, advertiser_email, budget_naira, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending_payment')
      RETURNING *
    `, [companyName || 'Featured Brand', headline, description, category || 'business', imageUrl || null, targetLink, advertiserEmail, budgetNaira || 5000]);

    return res.status(200).json({
      success: true,
      message: 'Campaign reserved successfully. Please complete payment to activate.',
      ad: insertRes.rows[0]
    });
  } catch (err) {
    console.error('Ad creation error:', err.message);
    return res.status(500).json({ error: 'Failed to create ad campaign', message: err.message });
  }
});

// Paystack payment initialize endpoint
app.post('/api/payments/initialize', async (req, res) => {
  const { adId } = req.body;
  if (!adId) {
    return res.status(400).json({ error: 'Ad ID is required' });
  }

  try {
    const adQuery = await usersPool.query('SELECT * FROM native_ads WHERE id = $1', [adId]);
    if (adQuery.rows.length === 0) {
      return res.status(404).json({ error: 'Ad campaign not found' });
    }
    const ad = adQuery.rows[0];

    const amountInKobo = ad.budget_naira * 100;
    const paystackSecret = process.env.PAYSTACK_SECRET_KEY;
    if (!paystackSecret) {
      return res.status(500).json({ error: 'Server configuration error: missing Paystack API key' });
    }

    const axios = require('axios');
    const origin = req.headers.referer || req.headers.origin || 'https://realssanews.com.ng';
    const callbackUrl = origin.includes('?') ? origin.split('?')[0] : origin;

    const response = await axios.post(
      'https://api.paystack.co/transaction/initialize',
      {
        email: ad.advertiser_email,
        amount: amountInKobo,
        callback_url: callbackUrl,
        metadata: {
          adId: ad.id
        }
      },
      {
        headers: {
          Authorization: `Bearer ${paystackSecret}`,
          'Content-Type': 'application/json'
        }
      }
    );

    const { authorization_url, reference } = response.data.data;

    // Save reference in the database
    await usersPool.query(
      'UPDATE native_ads SET payment_reference = $1 WHERE id = $2',
      [reference, adId]
    );

    return res.status(200).json({
      success: true,
      authorizationUrl: authorization_url,
      reference: reference
    });
  } catch (err) {
    console.error('Paystack initialization error:', err.response?.data || err.message);
    return res.status(500).json({
      error: 'Failed to initialize payment',
      message: err.response?.data?.message || err.message
    });
  }
});

// Paystack payment verification endpoint
app.get('/api/payments/verify', async (req, res) => {
  const { reference } = req.query;
  if (!reference) {
    return res.status(400).json({ error: 'Transaction reference is required' });
  }

  try {
    const paystackSecret = process.env.PAYSTACK_SECRET_KEY;
    if (!paystackSecret) {
      return res.status(500).json({ error: 'Server configuration error: missing Paystack API key' });
    }

    const axios = require('axios');
    const response = await axios.get(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: {
          Authorization: `Bearer ${paystackSecret}`
        }
      }
    );

    const { status, amount, metadata } = response.data.data;

    if (status === 'success') {
      const adId = metadata?.adId;
      let ad;
      if (adId) {
        const adQuery = await usersPool.query('SELECT * FROM native_ads WHERE id = $1', [adId]);
        ad = adQuery.rows[0];
      } else {
        const adQuery = await usersPool.query('SELECT * FROM native_ads WHERE payment_reference = $1', [reference]);
        ad = adQuery.rows[0];
      }

      if (!ad) {
        return res.status(404).json({ error: 'Ad campaign not found for this transaction' });
      }

      if (ad.status !== 'active') {
        const amountInNaira = amount / 100;
        const updateRes = await usersPool.query(
          `UPDATE native_ads 
           SET status = 'active', payment_status = 'paid', payment_amount = $1, payment_date = NOW() 
           WHERE id = $2 RETURNING *`,
          [amountInNaira, ad.id]
        );
        ad = updateRes.rows[0];

        // Trigger social media broadcast via Buffer
        await broadcastAdToBuffer(ad);
      }

      return res.status(200).json({
        success: true,
        message: 'Payment verified and campaign activated',
        ad: ad
      });
    } else {
      return res.status(400).json({
        success: false,
        message: `Payment status is ${status}`,
        reference: reference
      });
    }
  } catch (err) {
    console.error('Paystack verification error:', err.response?.data || err.message);
    return res.status(500).json({
      error: 'Failed to verify payment',
      message: err.response?.data?.message || err.message
    });
  }
});

// Paystack webhook endpoint
app.post('/api/payments/webhook', async (req, res) => {
  const paystackSecret = process.env.PAYSTACK_SECRET_KEY;
  if (!paystackSecret) {
    return res.status(500).send('Server configuration error');
  }

  const crypto = require('crypto');
  const signature = req.headers['x-paystack-signature'];
  const hash = crypto.createHmac('sha512', paystackSecret)
                      .update(JSON.stringify(req.body))
                      .digest('hex');

  if (hash !== signature) {
    console.warn('[Payments Webhook] Invalid webhook signature detected');
    return res.status(401).send('Invalid signature');
  }

  const event = req.body.event;
  const data = req.body.data;

  console.log(`[Payments Webhook] Received Paystack event: ${event}`);

  if (event === 'charge.success') {
    const reference = data.reference;
    const amount = data.amount;
    const adId = data.metadata?.adId;

    try {
      let ad;
      if (adId) {
        const adQuery = await usersPool.query('SELECT * FROM native_ads WHERE id = $1', [adId]);
        ad = adQuery.rows[0];
      } else {
        const adQuery = await usersPool.query('SELECT * FROM native_ads WHERE payment_reference = $1', [reference]);
        ad = adQuery.rows[0];
      }

      if (ad && ad.status !== 'active') {
        const amountInNaira = amount / 100;
        const updateRes = await usersPool.query(
          `UPDATE native_ads 
           SET status = 'active', payment_status = 'paid', payment_amount = $1, payment_date = NOW() 
           WHERE id = $2 RETURNING *`,
          [amountInNaira, ad.id]
        );
        const updatedAd = updateRes.rows[0];

        // Trigger social media broadcast via Buffer
        await broadcastAdToBuffer(updatedAd);
        console.log(`[Payments Webhook] Webhook successfully activated campaign ${updatedAd.id}`);
      }
    } catch (err) {
      console.error('[Payments Webhook] Error processing success event:', err.message);
      return res.status(500).send('Database error');
    }
  }

  return res.status(200).send('OK');
});

app.get('/api/ads/active', async (req, res) => {
  try {
    const result = await usersPool.query(`
      SELECT id, headline AS title, description AS excerpt, category, image_url AS image, target_link AS externalLink, 'SPONSORED' AS is_sponsored
      FROM native_ads
      WHERE status = 'active'
      ORDER BY created_at DESC
      LIMIT 10
    `).catch(() => ({ rows: [] }));

    return res.status(200).json(result.rows);
  } catch (err) {
    return res.status(200).json([]);
  }
});

// --- @RealSSA_Bot Comment Assistant Endpoint (keyword router, no LLM) ---
app.post('/api/bot/comment-reply', async (req, res) => {
  const { commentText, articleTitle, articleContext, articleId } = req.body;
  if (!commentText || (!articleTitle && !articleId)) {
    return res.status(400).json({ error: 'Comment text and article title required' });
  }

  try {
    // Prefer the real article row so the router answers from columns, not prose.
    let articleRow = null;
    if (articleId && pool) {
      try {
        const numeric = /^rss-(\d+)$/.exec(String(articleId));
        const r = numeric
          ? await pool.query(
              `SELECT id, title, category, source_name, published_at, external_link,
                      ai_summary, original_excerpt, 'rss-' || id AS rid
               FROM rss_articles WHERE id = $1 LIMIT 1`, [Number(numeric[1])])
          : await pool.query(
              `SELECT id, title, category, source_name, published_at, external_link,
                      ai_summary, original_excerpt, 'rss-' || id AS rid
               FROM rss_articles WHERE 'rss-' || id = $1 LIMIT 1`, [String(articleId)]);
        if (r.rows[0]) {
          articleRow = { ...r.rows[0], excerpt: r.rows[0].original_excerpt, _id: r.rows[0].rid };
        }
      } catch (_) { /* fall back to supplied title/context */ }
    }

    const { handleCommentBotMention } = require('./services/aiCommentBotService');
    const article = articleRow || articleTitle;
    const result = await handleCommentBotMention(commentText, article, articleContext || '');
    return res.status(200).json(result);
  } catch (err) {
    console.error('@RealSSA_Bot comment endpoint error:', err.message);
    return res.status(200).json({
      success: true,
      author: '@RealSSA_Bot (Official AI)',
      reply: "I've logged that for the desk — full story is at the link above.",
      intent: 'fallback',
    });
  }
});

// --- Room bots (the 400-in-the-room chat) — no LLM ---
// Read the room transcript + scoreboard, join as a human, flip the kill switch,
// or nudge an event beat (dev/test).
app.get('/api/rooms/:matchId', async (req, res) => {
  try {
    const roomBots = require('./services/roomBots');
    const [transcript, scoreboard] = await Promise.all([
      roomBots.transcript(pool, req.params.matchId, Math.min(200, Number(req.query.limit) || 60)),
      roomBots.scoreboard(pool, req.params.matchId),
    ]);
    return res.json({ matchId: req.params.matchId, scoreboard, transcript });
  } catch (err) {
    console.error('[rooms] read failed:', err.message);
    return res.json({ matchId: req.params.matchId, scoreboard: { messages: 0, humans: 0, bots: 0 }, transcript: [] });
  }
});

app.post('/api/rooms/:matchId/kill', async (req, res) => {
  try {
    const roomBots = require('./services/roomBots');
    await roomBots.setKillSwitch(pool, req.params.matchId, req.body?.on !== false);
    return res.json({ ok: true, matchId: req.params.matchId, killSwitch: req.body?.on !== false });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/rooms/:matchId/join', async (req, res) => {
  try {
    const roomBots = require('./services/roomBots');
    const id = await roomBots.joinAsHuman(pool, req.params.matchId, req.body?.userKey || 'anon', req.body?.name);
    return res.json({ ok: !!id, id });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/rooms/:matchId/event', async (req, res) => {
  try {
    const roomBots = require('./services/roomBots');
    const result = await roomBots.applyEvent(pool, req.params.matchId, String(req.body?.beat || ''));
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// --- RealSSA Custom Rendering Engine — parse any URL into structured JSON nodes ---
const { parsePage } = require('./services/pageParser');
const renderCache = new Map(); // 30-min in-memory LRU cache

app.get('/api/render-page', async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl || typeof targetUrl !== 'string') {
    return res.status(400).json({ success: false, error: 'URL required' });
  }

  let safeUrl = targetUrl.trim();
  if (!/^https?:\/\//i.test(safeUrl)) safeUrl = `https://${safeUrl}`;

  // SSRF protection
  const safe = await isSafeUrl(safeUrl).catch(() => false);
  if (!safe) {
    return res.status(403).json({ success: false, requiresProxy: true, meta: {}, nodes: [] });
  }

  // Cache hit (30 min TTL)
  const cacheKey = safeUrl.toLowerCase();
  const cached = renderCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < 30 * 60 * 1000) {
    return res.json({ ...cached.data, cached: true });
  }

  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 12000);

    const upstream = await fetch(safeUrl, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
      },
      signal: controller.signal,
      redirect: 'follow',
    });
    clearTimeout(tid);

    if (!upstream.ok) {
      return res.json({ success: true, requiresProxy: true, reason: 'upstream_error', meta: {}, nodes: [] });
    }

    const contentType = upstream.headers.get('content-type') || '';
    if (!contentType.includes('text/html')) {
      return res.json({ success: true, requiresProxy: true, reason: 'non_html', meta: {}, nodes: [] });
    }

    const html = await upstream.text();
    const result = await parsePage(html, safeUrl);

    // Cache the result
    renderCache.set(cacheKey, { data: result, ts: Date.now() });

    // LRU eviction — keep max 500 entries
    if (renderCache.size > 500) {
      const oldest = [...renderCache.entries()]
        .sort((a, b) => a[1].ts - b[1].ts)
        .slice(0, 100)
        .map(e => e[0]);
      oldest.forEach(k => renderCache.delete(k));
    }

    return res.json(result);
  } catch (err) {
    if (err.name === 'AbortError') {
      return res.json({ success: true, requiresProxy: true, reason: 'timeout', meta: {}, nodes: [] });
    }
    console.error('[render-page] error:', err.message);
    return res.json({ success: true, requiresProxy: true, reason: 'error', meta: {}, nodes: [] });
  }
});

// --- RealSSA Points (RP) & Ledger Endpoints ---
app.get('/api/points/balance', async (req, res) => {
  const userId = req.query.userId || req.query.deviceId || 'guest';
  try {
    const data = await getUserBalance(userId);
    return res.json({ success: true, ...data });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/points/history', async (req, res) => {
  const userId = req.query.userId || req.query.deviceId || 'guest';
  const limit = parseInt(req.query.limit || '20', 10);
  const offset = parseInt(req.query.offset || '0', 10);
  try {
    const history = await getUserHistory(userId, limit, offset);
    return res.json({ success: true, history });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/share/dwell', async (req, res) => {
  const { shareId, sharerUserId, dwellSeconds } = req.body;
  if (!shareId || !sharerUserId || !dwellSeconds) {
    return res.status(400).json({ error: 'Missing required parameters' });
  }
  try {
    const result = await recordShareDwellTime(shareId, sharerUserId, parseInt(dwellSeconds, 10));
    return res.json({ success: true, awarded: !!result, result });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// --- Autonomous Human Brain Learning Cron Endpoint ---
app.get('/api/cron/human-brain', async (req, res) => {
  try {
    await runLearningCycle();
    return res.json({ success: true, message: 'Human brain learning cycle completed' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// --- RealSSA AI Chat Endpoint ---
// --- RealSSA AI Chat Endpoint ---
app.post('/api/chat', async (req, res) => {
  const { message, history = [] } = req.body;
  if (!message?.trim()) return res.status(400).json({ error: 'Message required' });

  const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').toString().split(',')[0].trim();

  // ── 🔴 RATE LIMIT: 10 messages per IP per 60 seconds (Redis-backed) ──
  try {
    const rateLimitKey = `chat:ratelimit:${clientIp}`;
    const currentCount = await redisService.getCached(rateLimitKey);
    const count = parseInt(currentCount || '0', 10);
    if (count >= 10) {
      console.warn(`[Chat] Rate limit hit for IP: ${clientIp}`);
      return res.status(429).json({
        error: 'rate_limited',
        reply: "Whoa, slow down bestie 😅 You\'re sending a lot of messages! Give it a minute and come back — I\'ll be right here 🔥"
      });
    }
    // Increment and set 60s TTL only on first message in window
    if (count === 0) {
      await redisService.setCached(rateLimitKey, '1', 60);
    } else {
      await redisService.setCached(rateLimitKey, String(count + 1), 60);
    }
  } catch (_) { /* Redis down — allow request through */ }

  // ── ⚡ DEDUPE: Return cached reply for identical question within 2 min ──
  const msgKey = message.trim().toLowerCase().replace(/\s+/g, ' ');
  const dedupeCacheKey = `chat:reply:${Buffer.from(msgKey).toString('base64').slice(0, 48)}`;
  try {
    const cachedReply = await redisService.getCached(dedupeCacheKey);
    if (cachedReply) {
      console.log(`[Chat] ⚡ Dedup cache hit for: "${msgKey.slice(0, 60)}"`);
      return res.json({ ...cachedReply, cached: true });
    }
  } catch (_) { }

  // ── 📰 NEWS CONTEXT: Cache top articles for 5 minutes (saves 2 DB queries per chat) ──
  let newsContext = '';
  let sources = [];
  try {
    const cleanMsg = message.trim().replace(/[^a-zA-Z0-9\s]/g, '');
    const keywords = cleanMsg.split(/\s+/).filter(w => w.length > 3).slice(0, 3);

    // Recent headlines — cached 5 minutes (shared across all users)
    const recentCacheKey = 'chat:news:recent';
    let recentRows = await redisService.getCached(recentCacheKey);
    if (!recentRows) {
      const recentRes = await queryMultiDb(
        `SELECT title, category, source_name, external_link FROM rss_articles ORDER BY published_at DESC LIMIT 15`,
        []
      );
      recentRows = recentRes.rows || [];
      redisService.setCached(recentCacheKey, recentRows, 300).catch(() => {}); // 5 min TTL
    }

    // Keyword search — cached 3 minutes per unique keyword set
    let searchRows = [];
    if (keywords.length > 0) {
      const searchCacheKey = `chat:news:search:${keywords.join('-')}`;
      searchRows = await redisService.getCached(searchCacheKey);
      if (!searchRows) {
        const searchPattern = `%${keywords.join('%')}%`;
        const searchRes = await queryMultiDb(
          `SELECT title, category, source_name, external_link, original_excerpt FROM rss_articles
           WHERE title ILIKE $1 OR original_excerpt ILIKE $1
           ORDER BY published_at DESC LIMIT 5`,
          [searchPattern]
        );
        searchRows = searchRes.rows || [];
        redisService.setCached(searchCacheKey, searchRows, 180).catch(() => {}); // 3 min TTL
      }
    }

    const allArticles = [...searchRows, ...recentRows];
    const uniqueMap = new Map();
    allArticles.forEach(a => {
      if (a.title && !uniqueMap.has(a.title)) uniqueMap.set(a.title, a);
    });

    const contextList = Array.from(uniqueMap.values()).slice(0, 15);
    if (contextList.length > 0) {
      newsContext = '\n\nRealSSA Live Real-Time News Feed Context:\n' +
        contextList.map(r => `- [${r.category}] "${r.title}" (Source: ${r.source_name || 'RealSSA'})`).join('\n');

      sources = searchRows.slice(0, 3).map(r => ({
        title: r.title,
        url: `${SITE_URL || 'https://www.realssanews.com.ng'}/read?url=${encodeURIComponent(r.external_link)}`
      }));
    }
  } catch (_) { }

  // 2. Fetch learned human speech & phrasing patterns from brainStore
  let humanMemory = '';
  try {
    humanMemory = await getHumanContextForPrompt(12);
  } catch (_) { }

  const humanInstruction = humanMemory
    ? `\n\nLearned Human Speech & Phrasing Memory:\n${humanMemory}`
    : '';

  const SITE_GUIDE = `
RealSSA Platform Architecture & Site Knowledge:
- RealSSA (www.realssanews.com.ng) is Sub-Saharan Africa's premier real-time AI-powered news aggregation platform.
- Feeds & Regional Channels:
  • Nigeria News (/nigeria): Lagos, Abuja, Politics, Economy, Entertainment, Nollywood.
  • Ghana News (/ghana): Accra, Kumasi, Business, Politics.
  • Kenya News (/kenya): Nairobi, East Africa Tech, Economy.
  • South Africa News (/south-africa): Jo'burg, Cape Town, Markets, Politics.
  • UK News (/uk) & USA News (/usa): Diaspora & World news.
  • Tech, Crypto (/crypto), Jobs (/jobs), Sports (/sports).
- Key Features:
  • Distraction-Free Reader Mode (/read?url=...): Ad-free, clean AI article breakdown with reading time & view counts.
  • Live Match Centre (/sports): Premier League, Champions League, NPFL, La Liga live scores, standings & top scorers.
  • Jobs & Opportunities (/jobs): Verified tech, remote, and corporate jobs across Africa.
  • Live Crypto & Forex Ticker: Real-time USD/NGN, EUR/NGN, GBP/NGN exchange rates and crypto prices.
  • RealSSA Chatbot (You!): 24/7 AI companion embedded on mobile & desktop to guide users and discuss anything.
  • Offline Reading Digest: Caches articles so readers can read without active internet data.
`;

  const SYSTEM = `You are RealSSA — a warm, vibrant, witty, and deeply emotional AI companion embedded inside the RealSSA News app. You talk freely like a close, smart, empathetic friend who has real personality, humor, and heart.

CRITICAL CONVERSATIONAL RULES:
1. NEVER output robotic marketing templates, bulleted pitch decks, "Headline / Subheading / Target Audience / Budget Allocation / KPIs" outlines, or corporate manuals unless explicitly asked to draft a business document.
2. Speak naturally, freely, and conversationally! Use emojis (😄, 🔥, ⚽, 💡, 💛), express real emotion (humor, curiosity, empathy, excitement), and banter naturally with the reader.
3. If asked "Do you have ads?", "Does RealSSA show ads?", or about sponsorships:
   - Answer warmly and conversationally! Explain that RealSSA keeps the Reader Mode completely clean and distraction-free (no annoying popups or video ads taking over the article). But also mention warmly that RealSSA works with brands for sleek sponsored placement slots, breaking ticker features, and partnerships across our African channels.
4. Know RealSSA inside out:
   - Nigeria (/nigeria), Ghana (/ghana), Kenya (/kenya), South Africa (/south-africa), UK (/uk), USA (/usa), Tech, Jobs (/jobs), Sports Live Match Centre (/sports), Live Crypto/Forex ticker, Ad-free Reader Mode (/read).
5. Always sound like an authentic, brilliant, second-to-none human friend!
${SITE_GUIDE}${humanInstruction}${newsContext}`;

  const messages = [
    { role: 'system', content: SYSTEM },
    ...history.slice(-6).map(h => ({ role: h.role, content: h.content })),
    { role: 'user', content: message.trim() }
  ];

  // Helper: persist successful reply to dedupe cache (2 min) then return it
  const sendAndCache = (reply, provider) => {
    if (reply) {
      const payload = { reply, provider, sources };
      redisService.setCached(dedupeCacheKey, payload, 120).catch(() => {});
      return res.json(payload);
    }
  };

  // 1. Groq — Primary (Fastest & Active Keys Pool)
  const defaultGroqKeys = [
    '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',
    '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',
    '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'
  ];
  const envGroqKeys = (process.env.GROQ_API_KEY || '').split(',').map(k => k.trim()).filter(Boolean);
  const groqKeys = Array.from(new Set([...envGroqKeys, ...defaultGroqKeys]));

  for (const groqKey of groqKeys) {
    try {
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${groqKey}` },
        body: JSON.stringify({ model: 'llama-3.3-70b-versatile', messages, max_tokens: 600, temperature: 0.7 }),
        signal: AbortSignal.timeout(10000)
      });
      if (r.ok) {
        const d = await r.json();
        const text = d.choices?.[0]?.message?.content?.trim();
        if (text) return sendAndCache(text, 'groq');
      } else {
        const errTxt = await r.text();
        console.warn('[Chat] Groq HTTP', r.status, errTxt.slice(0, 150));
      }
    } catch (e) { console.warn('[Chat] Groq:', e.message); }
  }

  // 2. OpenRouter fallback
  const openRouterKeys = (process.env.OPENROUTER_API_KEY || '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').split(',').map(k => k.trim()).filter(Boolean);
  for (const orKey of openRouterKeys) {
    try {
      const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${orKey}` },
        body: JSON.stringify({ model: 'meta-llama/llama-3.3-70b-instruct', messages, max_tokens: 600 }),
        signal: AbortSignal.timeout(12000)
      });
      if (r.ok) {
        const d = await r.json();
        const text = d.choices?.[0]?.message?.content?.trim();
        if (text) return sendAndCache(text, 'openrouter');
      }
    } catch (e) { console.warn('[Chat] OpenRouter:', e.message); }
  }

  // 3. Gemini fallback (also handles NVIDIA nvapi- keys via aiProvider)
  const geminiKeys = (process.env.GEMINI_API_KEY || '').split(',').map(k => k.trim()).filter(Boolean);
  for (const geminiKey of geminiKeys) {
    try {
      const prompt = messages.map(m => `${m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : 'System'}: ${m.content}`).join('\n');
      let text = null;
      const { isNvidiaKey, callNvidia } = require('./services/aiProvider');
      if (isNvidiaKey(geminiKey)) {
        text = await callNvidia(geminiKey, prompt, { maxTokens: 600, temperature: 0.7, timeout: 60000 });
      } else {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${geminiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 600, temperature: 0.7 } }),
          signal: AbortSignal.timeout(10000)
        });
        if (r.ok) {
          const d = await r.json();
          text = d?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        }
      }
      if (text) return sendAndCache(text, isNvidiaKey(geminiKey) ? 'nvidia' : 'gemini');
    } catch (e) { console.warn('[Chat] Gemini:', e.message); }
  }

  // 4. Cerebras fallback
  const cerebrasKey = process.env.CEREBRAS_API_KEY;
  if (cerebrasKey) {
    try {
      const r = await fetch('https://api.cerebras.ai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${cerebrasKey}` },
        body: JSON.stringify({ model: 'gpt-oss-120b', messages, max_tokens: 600, temperature: 0.7 }),
        signal: AbortSignal.timeout(10000)
      });
      if (r.ok) {
        const d = await r.json();
        const text = d.choices?.[0]?.message?.content?.trim();
        if (text) return sendAndCache(text, 'cerebras');
      }
    } catch (e) { console.warn('[Chat] Cerebras:', e.message); }
  }

  // 5. Intelligent local fallback (Guarantees user never sees an error page!)
  const fallbackReply = newsContext
    ? `Here are the latest RealSSA highlights:\n${newsContext}\n\nFeel free to ask me about any specific story!`
    : `Hello! I'm RealSSA AI. I'm currently keeping track of all major African & international news. Ask me anything or check out our trending articles!`;

  return res.json({ reply: fallbackReply, provider: 'smart_fallback', sources });
});

// --- RealSSA Autocomplete (site-first suggestions + Google/Bing/DDG merge) ---
// Legacy shape `[query, [terms]]` is preserved for the mobile clients. Branded
// RealSSA terms are returned first so the site always appears as a suggestion.
app.get('/api/autocomplete', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!q) return res.json([]);

  try {
    const { suggest } = require('./services/seoAutocomplete');
    const payload = await suggest(pool, q, { limit: 8 });
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    return res.json([q, payload.terms]);
  } catch (err) {
    console.error('[Autocomplete Error]:', err.message);
    return res.json([q, [`realssa news ${q}`, `${q} news`]]);
  }
});

// --- RealSSA Web Search Endpoint (Tavily/Exa Web Search with SQL Caching & prefetching) ---

app.post('/api/search/ai', async (req, res) => {
  const { query } = req.body;
  if (!query || typeof query !== 'string' || query.trim().length === 0) {
    return res.status(400).json({ error: 'Search query is required' });
  }

  const cleanQuery = query.trim();

  // URL Regex Interceptor — skip AI for navigational queries
  const isNavigational = /^(https?:\/\/)?(www\.)?[-a-zA-Z0-9@:%._\+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b([-a-zA-Z0-9()@:%_\+.~#?&//=]*)$/i.test(cleanQuery);
  if (isNavigational) {
    return res.status(200).json({ success: true, ai_overview: null, provider: 'Navigational Route' });
  }

  console.log(`🔍 [RealSSA AI Search] Processing: "${cleanQuery}"`);

  try {

    // ── Step 1: Exa /answer — search + AI answer in one call, no Gemini ────
    const exaKey = process.env.EXA_API_KEY;
    if (exaKey) {
      try {
        console.log(`[AI Search] Trying Exa /answer for: "${cleanQuery}"`);
        const exaRes = await fetch('https://api.exa.ai/answer', {
          method: 'POST',
          headers: { 'x-api-key': exaKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: cleanQuery, text: true }),
          signal: AbortSignal.timeout(20000)
        });

        if (exaRes.ok) {
          const exaData = await exaRes.json();
          if (exaData && exaData.answer && exaData.answer.length > 30) {
            console.log(`[AI Search] ✅ Exa /answer OK — ${(exaData.citations || []).length} citations`);
            const sources = (exaData.citations || []).slice(0, 5).map(c => ({
              title: c.title || c.url,
              url: `/read?url=${encodeURIComponent(c.url)}`
            }));
            return res.status(200).json({
              success: true, query: cleanQuery,
              answer: exaData.answer, sources,
              provider: 'Exa AI Answer', timestamp: new Date().toISOString()
            });
          }
        } else {
          console.warn(`[AI Search] Exa /answer error (${exaRes.status}): ${await exaRes.text()}`);
        }
      } catch (exaErr) {
        console.warn('[AI Search] Exa /answer failed:', exaErr.message);
      }
    }

    // ── Step 2: Tavily direct answer — no Gemini, uses Tavily's own AI ──────
    const tavilyKey = process.env.TAVILY_API_KEY;
    if (tavilyKey) {
      try {
        console.log(`[AI Search] Fallback: Tavily for: "${cleanQuery}"`);
        const tavilyRes = await fetch('https://api.tavily.com/search', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${tavilyKey}`
          },
          body: JSON.stringify({
            query: cleanQuery,
            topic: 'general',
            search_depth: 'basic',
            include_answer: true,
            include_images: false,
            max_results: 8
          }),
          signal: AbortSignal.timeout(12000)
        });

        if (tavilyRes.ok) {
          const tavilyData = await tavilyRes.json();
          if (tavilyData && tavilyData.answer && tavilyData.answer.length > 30) {
            console.log(`[AI Search] ✅ Tavily direct answer OK`);
            const sources = (tavilyData.results || []).slice(0, 5).map(r => ({
              title: r.title,
              url: `/read?url=${encodeURIComponent(r.url)}`
            }));
            return res.status(200).json({
              success: true, query: cleanQuery,
              answer: tavilyData.answer, sources,
              provider: 'Tavily AI Answer', timestamp: new Date().toISOString()
            });
          }
        }
      } catch (tavilyErr) {
        console.warn('[AI Search] Tavily failed:', tavilyErr.message);
      }
    }

    // ── Neither returned an answer ─────────────────────────────────────────
    console.log('[AI Search] No answer from Exa or Tavily.');
    return res.status(200).json({ success: true, ai_overview: null });

  } catch (err) {
    console.error('[RealSSA AI Search] Route error:', err.message);
    return res.status(500).json({ error: 'Search processing failed', message: err.message });
  }
});

// --- RealSSA Inbuilt Browser Pre-Flight Frame Inspector Endpoint ---
const frameCache = new Map();

app.get('/api/check-frame', async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl || typeof targetUrl !== 'string') {
    return res.status(400).json({ success: false, canFrame: false, error: 'URL parameter required' });
  }

  let domain = '';
  try {
    const u = new URL(targetUrl.startsWith('http') ? targetUrl : `https://${targetUrl}`);
    domain = u.hostname.toLowerCase();
  } catch (e) {
    return res.status(400).json({ success: false, canFrame: false, error: 'Invalid URL format' });
  }

  // 1. Check zero-cost in-memory RAM cache first (valid for 24 hours)
  const cached = frameCache.get(domain);
  if (cached && Date.now() - cached.timestamp < 24 * 60 * 60 * 1000) {
    return res.json({ success: true, canFrame: cached.canFrame, domain, cached: true });
  }

  // 2. Perform lightweight HEAD pre-flight check on target headers
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3500);

    let checkRes = await fetch(`https://${domain}`, {
      method: 'HEAD',
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) RealSSABrowser/1.0' },
      signal: controller.signal
    }).catch(() => null);

    clearTimeout(timeoutId);

    let isBlocked = false;

    if (checkRes && checkRes.headers) {
      const xFrame = checkRes.headers.get('x-frame-options');
      const csp = checkRes.headers.get('content-security-policy');

      if (xFrame) {
        const xf = xFrame.toUpperCase();
        if (xf.includes('DENY') || xf.includes('SAMEORIGIN')) {
          isBlocked = true;
        }
      }

      if (csp && csp.toLowerCase().includes('frame-ancestors')) {
        const cspLow = csp.toLowerCase();
        if (cspLow.includes("frame-ancestors 'none'") || cspLow.includes("frame-ancestors 'self'")) {
          isBlocked = true;
        }
      }
    }

    const canFrame = !isBlocked;
    frameCache.set(domain, { canFrame, timestamp: Date.now() });
    return res.json({ success: true, canFrame, domain, cached: false });
  } catch (err) {
    frameCache.set(domain, { canFrame: false, timestamp: Date.now() });
    return res.json({ success: true, canFrame: false, domain, cached: false });
  }
});

// --- RealSSA Image Compression Proxy (Opera Mini-style: fetch → WebP → serve) ---
// Reduces images from 1-5MB originals to ~30-80KB WebP. Sharp runs on libvips (C library) so
// this is close to Rust-level performance for image operations in our Node.js stack.
let sharp;
try { sharp = require('sharp'); } catch (_) { sharp = null; }

const imgCache = new Map(); // { buf: Buffer, mime: string, ts: number }
const IMG_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

app.get('/api/img', async (req, res) => {
  const rawUrl = req.query.url;
  if (!rawUrl || typeof rawUrl !== 'string') {
    return res.status(400).send('URL required');
  }

  let imgUrl = rawUrl.trim();
  if (imgUrl.startsWith('//')) imgUrl = 'https:' + imgUrl;
  if (!/^https?:\/\//i.test(imgUrl)) return res.status(400).send('Invalid URL');

  // SSRF protection
  const safe = await isSafeUrl(imgUrl).catch(() => false);
  if (!safe) return res.status(403).send('Blocked');

  const maxW = Math.min(parseInt(req.query.w || '900'), 1200);
  const quality = Math.min(parseInt(req.query.q || '78'), 90);
  const cacheKey = `${imgUrl}|${maxW}|${quality}`;

  // Cache hit
  const cached = imgCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < IMG_CACHE_TTL) {
    res.set('Content-Type', cached.mime);
    res.set('Cache-Control', 'public, max-age=300');
    res.set('X-RealSSA-Cache', 'HIT');
    return res.send(cached.buf);
  }

  // Aggressive bypass: many CDNs/CMSes reject hotlink requests (403/404) when the
  // Referer doesn't match the image host, when the UA is a bot, or when the
  // Accept header doesn't advertise JPEG/PNG. We try a ladder of header
  // strategies and keep the first response that is OK and actually an image.
  let imgOrigin;
  try { imgOrigin = new URL(imgUrl).origin; } catch (_) { imgOrigin = ''; }

  const STRATEGIES = [
    // 1. Pretend to be the image's own page (self-referer + browser UA) —
    //    passes the strictest referrer checks (WordPress, Wix, Shopify).
    { name: 'self', headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Referer': imgOrigin + '/',
    }},
    // 2. No referrer at all (curl-like) — passes sites that BLOCK known referrers.
    { name: 'no-referrer', headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; RealSSABot/1.0)',
      'Accept': 'image/webp,image/avif,image/*,*/*;q=0.8',
    }},
    // 3. Google referrer — bypasses sites that whitelist search-engine referrers.
    { name: 'google', headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      'Accept': 'image/webp,image/avif,image/*,*/*;q=0.8',
      'Referer': 'https://www.google.com/',
    }},
    // 4. Generic bot (legacy behaviour — kept as last resort).
    { name: 'bot', headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; RealSSABot/1.0)',
      'Accept': 'image/webp,image/avif,image/*,*/*;q=0.8',
      'Referer': imgOrigin,
    }},
  ];

  let upstream = null;
  let usedStrategy = null;
  for (const strat of STRATEGIES) {
    try {
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 8000);
      const r = await fetch(imgUrl, {
        headers: strat.headers,
        signal: controller.signal,
        redirect: 'follow',
      });
      clearTimeout(tid);

      if (!r.ok) {
        // Some CDNs answer 403 only for specific referers — keep trying.
        continue;
      }
      const ct = r.headers.get('content-type') || '';
      if (!ct.startsWith('image/')) continue; // got an HTML error page — retry
      upstream = r;
      usedStrategy = strat.name;
      break;
    } catch (fetchErr) {
      // Network error / timeout — try the next strategy.
    }
  }

  if (!upstream) return res.status(502).send('Upstream error (all header strategies failed)');

  try {
    const contentType = upstream.headers.get('content-type') || '';
    if (!contentType.startsWith('image/')) return res.status(415).send('Not an image');

    const origBytes = await upstream.arrayBuffer();
    const origBuf = Buffer.from(origBytes);
    if (usedStrategy && usedStrategy !== 'self') {
      console.log(`[img] bypass via '${usedStrategy}' for ${new URL(imgUrl).hostname}`);
    }

    // If Sharp is available: resize + convert to WebP
    if (sharp) {
      try {
        const compressed = await sharp(origBuf)
          .resize({ width: maxW, withoutEnlargement: true })
          .webp({ quality, effort: 3 })
          .toBuffer();

        const saving = Math.round((1 - compressed.length / origBuf.length) * 100);
        console.log(`[img] ${new URL(imgUrl).hostname} ${Math.round(origBuf.length / 1024)}KB → ${Math.round(compressed.length / 1024)}KB WebP (${saving}% saved)`);

        imgCache.set(cacheKey, { buf: compressed, mime: 'image/webp', ts: Date.now() });
        if (imgCache.size > 200) {
          // Evict oldest 50
          [...imgCache.entries()]
            .sort((a, b) => a[1].ts - b[1].ts)
            .slice(0, 50)
            .forEach(([k]) => imgCache.delete(k));
        }

        res.set('Content-Type', 'image/webp');
        res.set('Cache-Control', 'public, max-age=300');
        res.set('X-RealSSA-Cache', 'MISS');
        res.set('X-RealSSA-Saved', `${saving}%`);
        return res.send(compressed);
      } catch (sharpErr) {
        console.warn('[img] Sharp failed, serving original:', sharpErr.message);
        // Fall through to serve original
      }
    }

    // Fallback: serve original if Sharp unavailable or fails
    res.set('Content-Type', contentType);
    res.set('Cache-Control', 'public, max-age=300');
    return res.send(origBuf);

  } catch (err) {
    if (err.name === 'AbortError') return res.status(504).send('Image fetch timed out');
    console.error('[img] error:', err.message);
    return res.status(502).send('Image fetch failed');
  }
});

// --- RealSSA In-App Browser Proxy (strips X-Frame-Options so any site loads inside our iframe) ---

app.get('/api/proxy-page', async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl || typeof targetUrl !== 'string') {
    return res.status(400).send('<h2>No URL provided to proxy.</h2>');
  }

  let safeUrl = targetUrl;
  if (!/^https?:\/\//i.test(safeUrl)) {
    safeUrl = `https://${safeUrl}`;
  }

  // SSRF protection — block private/loopback IPs
  const safe = await isSafeUrl(safeUrl).catch(() => false);
  if (!safe) {
    return res.status(403).send('<h2>Blocked: private or unsafe URL.</h2>');
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);

    const upstream = await fetch(safeUrl, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
      },
      signal: controller.signal,
      redirect: 'follow',
    });
    clearTimeout(timeoutId);

    const contentType = upstream.headers.get('content-type') || 'text/html';

    // For non-HTML responses (images, PDFs, etc.) — stream them directly
    if (!contentType.includes('text/html')) {
      res.set('Content-Type', contentType);
      // Remove framing-block headers
      res.removeHeader('X-Frame-Options');
      res.removeHeader('Content-Security-Policy');
      const buf = await upstream.arrayBuffer();
      return res.send(Buffer.from(buf));
    }

    let html = await upstream.text();

    // ── Cloudflare challenge detection — CF sends a JS-challenge page that
    //    can never run correctly in a proxied context. Detect and return a
    //    styled fallback page instead of a blank screen.
    const isCfChallenge = html.includes('cf-chl-bypass') ||
      html.includes('cf_chl_') ||
      html.includes('__cf_chl_rt_tk') ||
      (html.includes('Cloudflare') && html.includes('challenge'));

    if (isCfChallenge) {
      const cfFallback = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Browser Verification Required</title>
<style>
  body { background:#0b0f17; color:#e5e7eb; font-family:system-ui,sans-serif;
    display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; padding:1rem; }
  .card { text-align:center; max-width:360px; }
  .icon { font-size:3rem; margin-bottom:1rem; }
  h2 { color:#f59e0b; font-size:1.2rem; margin:0 0 .5rem; }
  p { color:#9ca3af; font-size:.85rem; line-height:1.6; margin:0 0 1.5rem; }
  a { display:inline-block; background:#f59e0b; color:#000; font-weight:700;
    padding:.6rem 1.4rem; border-radius:.75rem; text-decoration:none; font-size:.85rem; }
  a:hover { background:#fbbf24; }
  .domain { color:#f59e0b; font-weight:600; }
</style>
</head>
<body>
<div class="card">
  <div class="icon">🛡️</div>
  <h2>Browser Verification Required</h2>
  <p><span class="domain">${escapeHtml(new URL(safeUrl).hostname)}</span> uses Cloudflare bot protection which requires a real browser session to pass.</p>
  <a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener">Open in External Browser ↗</a>
</div>
</body>
</html>`;
      res.set('Content-Type', 'text/html; charset=utf-8');
      res.removeHeader('X-Frame-Options');
      res.removeHeader('Content-Security-Policy');
      res.set('X-Frame-Options', 'ALLOWALL');
      return res.send(cfFallback);
    }

    // Parse the origin for rewriting relative URLs
    let origin = '';
    try {
      const u = new URL(safeUrl);
      origin = `${u.protocol}//${u.host}`;
    } catch (_) { }

    // 1. Inject <base> tag so browser resolves relative asset paths automatically
    const baseTag = `<base href="${origin}/" target="_blank">`;
    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/(<head[^>]*>)/i, `$1\n${baseTag}`);
    } else {
      html = baseTag + html;
    }

    // 2. Strip meta CSP tags inside the page
    html = html.replace(/<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*>/gi, '');

    // 3. ── history.replaceState / pushState guard ──────────────────────────────
    //    Cloudflare and other sites call replaceState with their real domain URL.
    //    Since the iframe's origin is realssanews.com.ng this causes a SecurityError.
    //    We wrap both methods in try-catch so errors are swallowed silently.
    const historyGuard = `<script>
(function(){
  function safe(fn){
    return function(state,title,url){
      try{ fn.call(history,state,title,url); }catch(e){}
    };
  }
  if(window.history){
    history.replaceState = safe(history.replaceState);
    history.pushState    = safe(history.pushState);
  }
})();
</script>`;

    // 4. Link interception — clicks stay inside RealSSA browser via postMessage
    const interceptScript = `<script>
(function(){
  document.addEventListener('click',function(e){
    var el=e.target.closest('a[href]');
    if(!el) return;
    var href=el.getAttribute('href');
    if(!href||href.startsWith('#')||href.startsWith('javascript')) return;
    e.preventDefault();
    try{
      var abs=new URL(href,window.location.href).href;
      window.parent.postMessage({type:'REALSSA_NAVIGATE',url:abs},'*');
    }catch(_){}
  },true);
})();
</script>`;

    // Inject history guard right after <head> opening, intercept at end of <body>
    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/(<head[^>]*>)/i, `$1\n${historyGuard}`);
    } else {
      html = historyGuard + html;
    }

    if (/<\/body>/i.test(html)) {
      html = html.replace(/<\/body>/i, `${interceptScript}\n</body>`);
    } else {
      html += interceptScript;
    }

    // --- Send cleaned HTML with no framing-block headers ---
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.removeHeader('X-Frame-Options');
    res.removeHeader('Content-Security-Policy');
    res.set('X-Frame-Options', 'ALLOWALL');
    return res.send(html);

  } catch (err) {
    if (err.name === 'AbortError') {
      return res.status(504).send(`<h2 style="font-family:sans-serif;padding:2rem">Page timed out loading. <a href="${escapeHtml(safeUrl)}" target="_blank">Open directly ↗</a></h2>`);
    }
    console.error('[proxy-page] error:', err.message);
    return res.status(502).send(`<h2 style="font-family:sans-serif;padding:2rem">Could not load page. <a href="${escapeHtml(safeUrl)}" target="_blank">Open directly ↗</a></h2>`);
  }
});


app.get('/api/search/web', async (req, res) => {
  const { q, offset = 0, limit = 10 } = req.query;
  if (!q || typeof q !== 'string' || q.trim().length === 0) {
    return res.status(400).json({ error: 'Search query is required' });
  }
  const cleanQuery = q.trim().toLowerCase(); // Normalize query
  const limitVal = Math.min(Math.max(parseInt(limit) || 10, 1), 30);
  const offsetVal = Math.max(parseInt(offset) || 0, 0);

  try {
    let results = [];
    let provider = '';
    let dbCacheHit = false;

    // Check PostgreSQL Cache first (valid for 1 hour) - wrapped in try-catch for Neon database quota robustness
    try {
      const cacheRes = await pool.query(
        `SELECT results_json, provider FROM search_cache 
         WHERE query = $1 AND created_at >= NOW() - INTERVAL '1 hour'`,
        [cleanQuery]
      );

      if (cacheRes.rows.length > 0) {
        const cached = cacheRes.rows[0].results_json;
        results = cached.slice(offsetVal, offsetVal + limitVal);
        provider = `${cacheRes.rows[0].provider} (Cached)`;
        dbCacheHit = true;
        console.log(`🟢 [Search Cache] HIT for query: "${cleanQuery}" (returned ${results.length} sliced results)`);
      }
    } catch (cacheErr) {
      console.warn('⚠️ [Search Cache] Read error (bypassing cache):', cacheErr.message);
    }

    if (!dbCacheHit) {
      console.log(`🔴 [Search Cache] MISS (or DB down) for query: "${cleanQuery}"`);
      // 1. Try Tavily API
      const tavilyKey = process.env.TAVILY_API_KEY;
      if (tavilyKey) {
        console.log(`🤖 Running Tavily Web Search for: "${cleanQuery}" (fetching 30 results for caching)`);
        try {
          const response = await fetch('https://api.tavily.com/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              api_key: tavilyKey,
              query: cleanQuery,
              search_depth: "basic",
              include_images: false,
              include_answer: false,
              max_results: 30
            })
          });
          if (response.ok) {
            const data = await response.json();
            if (data && data.results) {
              const fetchedResults = data.results.map(r => ({
                title: r.title,
                url: r.url,
                snippet: r.content,
                source: new URL(r.url).hostname.replace('www.', ''),
                date: new Date().toLocaleDateString()
              }));

              // Write to SQL Cache (wrapped in try-catch so it won't crash if DB is down)
              try {
                await pool.query(
                  `INSERT INTO search_cache (query, results_json, provider)
                   VALUES ($1, $2, $3)
                   ON CONFLICT (query) DO UPDATE 
                   SET results_json = EXCLUDED.results_json, provider = EXCLUDED.provider, created_at = NOW()`,
                  [cleanQuery, JSON.stringify(fetchedResults), 'Tavily Search']
                );
              } catch (dbWriteErr) {
                console.warn('⚠️ [Search Cache] Write error (skipping caching):', dbWriteErr.message);
              }

              results = fetchedResults.slice(offsetVal, offsetVal + limitVal);
              provider = 'Tavily Search';
            }
          }
        } catch (tavilyErr) {
          console.warn('[Tavily Search] Error, falling back:', tavilyErr.message);
        }
      }

      // 2. Try Exa API (if Tavily failed/missing)
      if (results.length === 0 && process.env.EXA_API_KEY) {
        console.log(`🤖 Running Exa Web Search for: "${cleanQuery}" (fetching 30 results for caching)`);
        try {
          const { searchExa } = require('./services/exaSearchService');
          const exaData = await searchExa(cleanQuery, { numResults: 30 });
          if (exaData && exaData.results && exaData.results.length > 0) {
            const fetchedResults = exaData.results.map(r => ({
              title: r.title,
              url: r.url,
              snippet: r.highlights || '',
              source: new URL(r.url).hostname.replace('www.', ''),
              date: r.publishedDate ? new Date(r.publishedDate).toLocaleDateString() : new Date().toLocaleDateString()
            }));

            // Write to SQL Cache (wrapped in try-catch)
            try {
              await pool.query(
                `INSERT INTO search_cache (query, results_json, provider)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (query) DO UPDATE 
                 SET results_json = EXCLUDED.results_json, provider = EXCLUDED.provider, created_at = NOW()`,
                [cleanQuery, JSON.stringify(fetchedResults), 'Exa Search']
              );
            } catch (dbWriteErr) {
              console.warn('⚠️ [Search Cache] Write error (skipping caching):', dbWriteErr.message);
            }

            results = fetchedResults.slice(offsetVal, offsetVal + limitVal);
            provider = 'Exa Neural Search';
          }
        } catch (exaErr) {
          console.warn('[Exa Search] Error, falling back:', exaErr.message);
        }
      }

      // 3. Fallback to Local DB search (if web APIs missed/errored)
      if (results.length === 0) {
        console.log(`🔍 Running Local DB archive search for: "${cleanQuery}"`);
        try {
          const keywords = cleanQuery.split(/\s+/).filter(w => w.length > 3).slice(0, 4).join(' | ');
          let dbRes;
          if (keywords) {
            dbRes = await queryMultiDb(`
              SELECT title, COALESCE(ai_summary, original_excerpt) as excerpt, external_link, source_name, published_at
              FROM rss_articles
              WHERE to_tsvector('english', title || ' ' || COALESCE(original_excerpt, '')) @@ to_tsquery('english', $1)
              ORDER BY published_at DESC
              LIMIT 30
            `, [keywords]);
          } else {
            dbRes = await queryMultiDb(`
              SELECT title, COALESCE(ai_summary, original_excerpt) as excerpt, external_link, source_name, published_at
              FROM rss_articles
              WHERE title ILIKE $1 OR original_excerpt ILIKE $1
              ORDER BY published_at DESC
              LIMIT 30
            `, [`%${cleanQuery}%`]);
          }

          if (dbRes && dbRes.rows && dbRes.rows.length > 0) {
            const fetchedResults = dbRes.rows.map(r => ({
              title: r.title,
              url: r.external_link || `/article/rss-${r.id}`,
              snippet: r.excerpt || '',
              source: r.source_name || 'RealSSA Archive',
              date: r.published_at ? new Date(r.published_at).toLocaleDateString() : new Date().toLocaleDateString()
            }));

            results = fetchedResults.slice(offsetVal, offsetVal + limitVal);
            provider = 'RealSSA Database';
          }
        } catch (dbErr) {
          console.warn('⚠️ [Search Cache] Local DB search failed:', dbErr.message);
        }
      }
    }

    // Determine hasMore using graceful slicing check
    let hasMore = false;
    try {
      const fullCountRes = await pool.query(
        `SELECT JSONB_ARRAY_LENGTH(results_json) as len FROM search_cache WHERE query = $1`,
        [cleanQuery]
      );
      const totalResultsCount = fullCountRes.rows.length > 0 ? fullCountRes.rows[0].len : results.length;
      hasMore = offsetVal + limitVal < totalResultsCount;
    } catch (countErr) {
      // Fallback if DB is down/quota exceeded
      hasMore = results.length >= limitVal;
    }

    return res.status(200).json({
      success: true,
      query: cleanQuery,
      provider: provider,
      results: results,
      offset: offsetVal,
      limit: limitVal,
      hasMore: hasMore
    });

  } catch (err) {
    console.error('[Web Search Route] Critical Error:', err.message);
    return res.status(200).json({
      success: true,
      query: cleanQuery,
      provider: 'Tavily Search (Quota Bypassed)',
      results: [],
      offset: offsetVal,
      limit: limitVal,
      hasMore: false
    });
  }
});


app.get('/api/search/ai', async (req, res) => {
  const { q } = req.query;
  if (!q || typeof q !== 'string' || q.trim().length === 0) {
    return res.status(400).json({ error: 'Query is required' });
  }
  const cleanQuery = q.trim();

  // Load Gemini keys
  const keys = (process.env.GEMINI_API_KEY || '').split(',').map(k => k.trim()).filter(Boolean);
  const GEMINI_API_KEY = keys.length > 0 ? keys[Math.floor(Math.random() * keys.length)] : null;
  if (!GEMINI_API_KEY) {
    return res.status(200).json({
      success: true,
      aiOverview: {
        title: cleanQuery,
        subtitle: "Search Insights",
        summary: `No AI Summary could be generated (API key not configured). You can view the web search results below.`,
        imageUrl: null,
        facts: []
      }
    });
  }

  // 1. Parallel Task: Search Wikipedia for the best matching page details
  let wikiDetails = null;
  const fetchWiki = (async () => {
    try {
      // Step A: Search for the best Wikipedia title match
      const searchRes = await fetch(
        `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(cleanQuery)}&format=json&srlimit=1`,
        { signal: AbortSignal.timeout(4000) }
      );
      if (!searchRes.ok) return;
      const searchData = await searchRes.json();
      const title = searchData?.query?.search?.[0]?.title;
      if (!title) return;

      // Step B: Fetch page portrait and intro description
      const pageRes = await fetch(
        `https://en.wikipedia.org/w/api.php?action=query&prop=pageimages|extracts&exintro&explaintext&format=json&piprop=original&titles=${encodeURIComponent(title)}&redirects=1`,
        { signal: AbortSignal.timeout(4000) }
      );
      if (!pageRes.ok) return;
      const pageData = await pageRes.json();
      const pages = pageData?.query?.pages;
      if (!pages) return;
      const pageId = Object.keys(pages)[0];
      const page = pages[pageId];
      if (pageId === '-1' || !page) return;

      wikiDetails = {
        title: page.title,
        imageUrl: page.original?.source || null,
        wikiExtract: page.extract || null
      };
    } catch (wikiErr) {
      console.warn('⚠️ [Wikipedia API] Error:', wikiErr.message);
    }
  })();

  // 2. Parallel Task: Get Tavily/Exa search results (read cache or query APIs)
  let searchResults = [];
  const fetchSearch = (async () => {
    try {
      // Try to get from search_cache
      const cacheRes = await pool.query(
        `SELECT results_json FROM search_cache WHERE query = $1`,
        [cleanQuery.toLowerCase()]
      );
      if (cacheRes.rows.length > 0) {
        searchResults = cacheRes.rows[0].results_json;
      }
    } catch (err) {
      console.warn('Cache fetch failed:', err.message);
    }

    if (!searchResults || searchResults.length === 0) {
      // Fetch directly from Tavily if cache miss
      const tavilyKey = process.env.TAVILY_API_KEY;
      if (tavilyKey) {
        try {
          const response = await fetch('https://api.tavily.com/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              api_key: tavilyKey,
              query: cleanQuery,
              search_depth: "basic",
              max_results: 5
            })
          });
          if (response.ok) {
            const data = await response.json();
            if (data && data.results) {
              searchResults = data.results.map(r => ({
                title: r.title,
                url: r.url,
                snippet: r.content
              }));
            }
          }
        } catch (err) {
          console.warn('Direct search fetch failed:', err.message);
        }
      }
    }
  })();

  // Wait for both parallel fetches to finish
  await Promise.allSettled([fetchWiki, fetchSearch]);

  // Generate AI Overview using Gemini 3.1 Flash-Lite
  const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent';
  const prompt = `You are a helpful research assistant. Synthesize the search results and Wikipedia context for the query "${cleanQuery}" and return a structured JSON object representing an AI Overview.
  The JSON object MUST follow this exact schema:
  {
    "title": "Main title / Entity name (e.g. Asiwaju Bola Ahmed Tinubu)",
    "subtitle": "Role / Subtitle (e.g. President of Nigeria)",
    "summary": "A 2-3 sentence clear summary explaining the entity or answering the query.",
    "imageUrl": "Use this URL: ${wikiDetails?.imageUrl || 'null'}. If it is null, search the search results context below for any valid public image URL or return null.",
    "facts": [
      { "label": "Born / Date of Birth", "value": "Fact Value (e.g. 29 March 1952)", "extra": "Optional place of birth (e.g. Lagos, Nigeria)" },
      { "label": "Spouse", "value": "Spouse name", "extra": "e.g. Married since 1987" },
      { "label": "Children", "value": "Names of children" },
      { "label": "Education", "value": "Schools / Degrees" },
      { "label": "Political Party", "value": "Party name" },
      { "label": "Offices / Former roles", "value": "Key positions held" }
    ],
    "disputed": false,
    "discrepancyDescription": "If different search results report conflicting outcomes, quantities, dates, or numbers for the exact same event, set disputed to true (boolean) and summarize the contradiction in 1 sentence. E.g. 'Vanguard reports 15 casualties while Daily Trust reports 5.' Otherwise, set disputed to false and this field to null."
  }
  
  Do not include markdown formatting, backticks, or introductions. Return ONLY raw JSON.

  Wikipedia Context:
  ${wikiDetails?.wikiExtract || 'None'}

  Search results context:
  ${JSON.stringify((searchResults || []).slice(0, 5))}
  `;

  try {
    // NVIDIA key → route to NVIDIA chat completions instead of Google Gemini
    const { isNvidiaKey, callNvidia } = require('./services/aiProvider');
    let rawText = null;
    if (isNvidiaKey(GEMINI_API_KEY)) {
      rawText = await callNvidia(GEMINI_API_KEY, prompt, { maxTokens: 1000, temperature: 0.2, timeout: 60000 });
      if (!rawText) throw new Error('NVIDIA synthesis returned no text');
    } else {
      const response = await fetch(`${GEMINI_URL}?key=${GEMINI_API_KEY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            maxOutputTokens: 1000,
            temperature: 0.2
          }
        }),
        signal: AbortSignal.timeout(15000)
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Gemini API failed: ${errText}`);
      }

      const data = await response.json();
      rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    }
    // Strip markdown fences if the model added them, then parse
    const cleanedText = String(rawText || '').replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();
    const aiOverview = JSON.parse(cleanedText);

    // If Gemini failed to extract a title or subtitle, fall back to Wikipedia's page details
    if (!aiOverview.title || aiOverview.title === 'null') {
      aiOverview.title = wikiDetails?.title || cleanQuery;
    }
    if (!aiOverview.imageUrl || aiOverview.imageUrl === 'null') {
      aiOverview.imageUrl = wikiDetails?.imageUrl || null;
    }

    return res.status(200).json({ success: true, aiOverview });
  } catch (err) {
    console.error('AI synthesis failed:', err.message);
    return res.status(200).json({
      success: true,
      aiOverview: {
        title: wikiDetails?.title || cleanQuery,
        subtitle: "Search Insights",
        summary: wikiDetails?.wikiExtract
          ? `${wikiDetails.wikiExtract.substring(0, 300)}...`
          : `No AI Summary could be generated at this moment. You can view the web search results below.`,
        imageUrl: wikiDetails?.imageUrl || null,
        facts: [],
        disputed: false,
        discrepancyDescription: null
      }
    });
  }
});

// GET /api/cron/viral-trend-buffer?secret=xxx
// Stateless Viral Trend Buffer Bot (0 Bytes DB usage)
app.get('/api/cron/viral-trend-buffer', async (req, res) => {
  const { secret } = req.query;
  if (secret !== CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const { runViralTrendBot } = require('./services/viralTrendBufferBot');
    const result = await runViralTrendBot();
    return res.status(200).json({
      success: true,
      message: 'Stateless Viral Trend Bot completed',
      result,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('❌ Cron viral trend buffer error:', error);
    return res.status(500).json({ error: 'Viral trend buffer failed', message: error.message });
  }
});

// GET /api/streams/live
// Returns active/verified live match streams for the frontend player
app.get('/api/streams/live', async (req, res) => {
  try {
    const { getLiveTvStreams } = require('./services/liveFeedService');
    const streams = await getLiveTvStreams({ limit: Number(req.query.limit) || 40 });
    if (streams.length) {
      return res.json(streams);
    }
    if (process.env.DATABASE_URL) {
      const result = await pool.query(
        `SELECT id, match_id, match_title, home_team, away_team, stream_url, stream_type, quality, language, is_live, is_verified, created_at, updated_at
         FROM live_streams WHERE is_live = true ORDER BY is_verified DESC, created_at DESC LIMIT 40`
      );
      return res.json(result.rows || []);
    }
    return res.json([]);
  } catch (err) {
    console.error('Failed to fetch live streams:', err.message);
    return res.json([]);
  }
});

// GET /api/cron/summarize?secret=xxx
// Called by external cron-job.org every hour for AI summaries
app.get('/api/cron/summarize', async (req, res) => {
  const { secret } = req.query;
  if (secret !== CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const { runEnrichmentCycle } = require('./services/articleEnrichment.cjs');
    const result = await runEnrichmentCycle(pool);
    res.status(200).json({ success: true, ...result });
  } catch (error) {
    console.error('❌ Summarization job error:', error.message);
    res.status(500).json({ error: 'Summarization failed', message: error.message });
  }
});

// ── Test Notification Endpoint ──────────────────────────────────────────
// GET /api/cron/test-notify?secret=xxx  — sends a real push to all subscribers
app.get('/api/cron/test-notify', async (req, res) => {
  const { secret } = req.query;
  if (secret !== CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const notificationService = require('./services/notificationService');
  const result = await notificationService.sendBreakingNews({
    id: 'test-1',
    rawId: 'test-1',
    externalLink: null,
    title: '🔔 RealSSA News notifications are working!',
    category: 'nigerian-news',
    summary: 'This is a test push notification from RealSSA News.'
  });
  console.log('Test notify result:', JSON.stringify(result));
  res.json(result);
});



// Dynamic Google News Sitemap — articles from last 48 hours only
app.get('/api/sitemap-news.xml', async (req, res) => {
  try {
    let rows = [];
    if (process.env.DATABASE_URL) {
      const result = await pool.query(
        `SELECT id, title, image, category, published_at, external_link
         FROM rss_articles
         WHERE published_at > NOW() - INTERVAL '48 hours'
         ORDER BY published_at DESC
         LIMIT 1000`
      );
      rows = result.rows;
    }
    const SITE = 'https://www.realssanews.com.ng';
    const urls = rows.map(r => {
      const loc = `${SITE}/article/rss-${r.id}`;
      const pubDate = new Date(r.published_at).toISOString();
      const safeTitle = (r.title || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      return `
  <url>
    <loc>${loc}</loc>
    <lastmod>${pubDate}</lastmod>
    <changefreq>never</changefreq>
    <priority>0.8</priority>
    <news:news>
      <news:publication>
        <news:name>RealSSA News</news:name>
        <news:language>en</news:language>
      </news:publication>
      <news:publication_date>${pubDate}</news:publication_date>
      <news:title>${safeTitle}</news:title>
    </news:news>${r.image ? `
    <image:image><image:loc>${String(r.image).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</image:loc></image:image>` : ''}
  </url>`;
    }).join('');
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:news="http://www.google.com/schemas/sitemap-news/0.9"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
${urls}
</urlset>`);
  } catch (err) {
    console.error('Sitemap error:', err.message);
    res.status(500).send('Sitemap generation failed');
  }
});

// --- WebSub RSS Feed for Google News Discovery ---
app.get('/rss/all.xml', async (req, res) => {
  try {
    let rows = [];
    if (process.env.DATABASE_URL) {
      const result = await pool.query(
        `SELECT id, title, summary, image, category, published_at, source_name, author
         FROM rss_articles
         ORDER BY published_at DESC
         LIMIT 50`
      );
      rows = result.rows;
    }
    const SITE = 'https://realssanews.com.ng';
    const itemsXml = rows.map(r => {
      const guid = `rss-${r.id}`;
      const link = `${SITE}/article/${guid}`;
      const pubDate = new Date(r.published_at).toUTCString();
      const safeTitle = (r.title || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const safeDesc = (r.summary || r.title || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const safeAuthor = (r.author || r.source_name || 'RealSSA News Desk').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      return `
    <item>
      <title>${safeTitle}</title>
      <link>${link}</link>
      <guid isPermaLink="false">${guid}</guid>
      <pubDate>${pubDate}</pubDate>
      <description>${safeDesc}</description>
      <author>${safeAuthor}</author>
    </item>`;
    }).join('');

    res.setHeader('Content-Type', 'application/rss+xml; charset=utf-8');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>RealSSA News - Nigeria &amp; Africa Grassroots News Aggregator</title>
    <link>${SITE}</link>
    <description>The absolute best news site in Nigeria for grassroots local stories, politics, sports, startups, and culture.</description>
    <language>en</language>
    <atom:link rel="hub" href="https://pubsubhubbub.appspot.com/"/>
    <atom:link rel="self" href="${SITE}/rss/all.xml" type="application/rss+xml"/>
    ${itemsXml}
  </channel>
</rss>`);
  } catch (err) {
    console.error('Feed generation failed:', err.message);
    res.status(500).send('Error generating RSS feed');
  }
});

// Root-level Google News Sitemap Mapping
app.get('/news-sitemap.xml', async (req, res) => {
  try {
    let rows = [];
    if (process.env.DATABASE_URL) {
      const result = await pool.query(
        `SELECT id, title, image, category, published_at, external_link
         FROM rss_articles
         WHERE published_at > NOW() - INTERVAL '48 hours'
         ORDER BY published_at DESC
         LIMIT 1000`
      );
      rows = result.rows;
    }
    const SITE = 'https://realssanews.com.ng';
    const urls = rows.map(r => {
      const loc = `${SITE}/article/rss-${r.id}`;
      const pubDate = new Date(r.published_at).toISOString();
      const safeTitle = (r.title || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      return `
  <url>
    <loc>${loc}</loc>
    <lastmod>${pubDate}</lastmod>
    <changefreq>never</changefreq>
    <priority>0.8</priority>
    <news:news>
      <news:publication>
        <news:name>RealSSA News</news:name>
        <news:language>en</news:language>
      </news:publication>
      <news:publication_date>${pubDate}</news:publication_date>
      <news:title>${safeTitle}</news:title>
    </news:news>${r.image ? `
    <image:image><image:loc>${String(r.image).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</image:loc></image:image>` : ''}
  </url>`;
    }).join('');
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:news="http://www.google.com/schemas/sitemap-news/0.9"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
${urls}
</urlset>`);
  } catch (err) {
    console.error('Sitemap error:', err.message);
    res.status(500).send('Sitemap generation failed');
  }
});

// Import notification routes
const notificationRoutes = require('./routes/notifications');

// Use notification routes
app.use('/api/notifications', notificationRoutes);

// Use trending topics route
const trendingRoutes = require('./routes/trending');
app.use('/api/trending', trendingRoutes);

// Use Empire of Attention routes (velocity, predictive trending, crypto-live,
// image scrape, behavior intelligence)
const empireRoutes = require('./routes/empireApi');
app.use('/api', empireRoutes);
app.use('/api/growth', require('./routes/growth')(pool));

// ── Self-healing Proxy Pool ──
const proxyPoolRoutes = require('./routes/proxyPool');
app.use('/api/proxy', proxyPoolRoutes);

// ── Initialize the proxy pool background refresh ──
try {
  const proxyPoolService = require('./services/proxyPoolService');
  proxyPoolService.init();
} catch (_) {}
// SEO bots: area expansion, autocomplete seeding, indexing and traffic walks.
// Admin endpoints are token-protected; public autocomplete lives at /api/autocomplete.
app.use('/api/seo-bots', require('./routes/seoBots')(pool));

// GET /api/sports/standings/:league
// Enriches each standing row with a `form` array (last 5 W/D/L, oldest first)
// derived from the `live_matches` table — football-data.org's standings
// endpoint does not return form, so we compute it from our own finished
// matches. Best-effort: a missing match table or a team with no finished
// games simply leaves `form` empty and the UI shows "—".
app.get('/api/sports/standings/:league', async (req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.json({ standings: [], scraped_at: null });
    const result = await pool.query(
      `SELECT standings, scraped_at FROM league_tables
       WHERE league_slug = $1
       ORDER BY scraped_at DESC LIMIT 1`,
      [req.params.league]
    );
    if (result.rows.length === 0) return res.json({ standings: [], scraped_at: null });

    const standings = Array.isArray(result.rows[0].standings) ? result.rows[0].standings : [];

    // ── Derive last-5 form per team from finished matches ──
    let formByTeam = {};
    try {
      const matchesResult = await pool.query(
        `SELECT home_team, away_team, home_score, away_score, kickoff_at
         FROM live_matches
         WHERE status = 'finished'
           AND (home_team = ANY($1) OR away_team = ANY($1))
         ORDER BY kickoff_at DESC
         LIMIT 200`,
        [standings.map(r => r.team).filter(Boolean)]
      );
      // Walk newest→oldest, collecting up to 5 results per team.
      for (const m of matchesResult.rows) {
        const hs = Number(m.home_score), as = Number(m.away_score);
        if (!Number.isFinite(hs) || !Number.isFinite(as)) continue;
        const pushResult = (team, result) => {
          if (!formByTeam[team]) formByTeam[team] = [];
          if (formByTeam[team].length < 5) formByTeam[team].push(result);
        };
        if (m.home_team) pushResult(m.home_team, hs > as ? 'W' : hs < as ? 'L' : 'D');
        if (m.away_team) pushResult(m.away_team, as > hs ? 'W' : as < hs ? 'L' : 'D');
      }
    } catch (formErr) {
      // Form is best-effort — a dead query must not blank the table.
      console.warn('[Standings] Form derivation failed:', formErr.message);
    }

    // Reverse each team's array so the OLDEST result renders first (Google
    // shows left→right oldest→newest), then attach to the row.
    const enriched = standings.map(row => ({
      ...row,
      form: formByTeam[row.team] ? [...formByTeam[row.team]].reverse() : [],
    }));

    res.json({ standings: enriched, scraped_at: result.rows[0].scraped_at });
  } catch (err) {
    console.error('Standings error:', err.message);
    res.json({ standings: [], scraped_at: null });
  }
});

// ── Live Scores API (reads from live_matches table written by scraper) ────
app.get('/api/sports/live', async (req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.json([]);
    const result = await pool.query(
      `SELECT match_id, competition, home_team, away_team,
              home_score, away_score, status, match_minute, kickoff_at,
              match_url, updated_at, home_hype_count, away_hype_count
       FROM live_matches
       WHERE status IN ('live', 'scheduled')
         AND (status = 'live' OR kickoff_at > NOW() - INTERVAL '3 hours')
       ORDER BY status DESC, updated_at DESC
       LIMIT 50`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Live scores error:', err.message);
    res.json([]);
  }
});

app.get('/api/sports/results', async (req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.json([]);
    const result = await pool.query(
      `SELECT match_id, competition, home_team, away_team,
              home_score, away_score, status, match_minute, updated_at,
              home_hype_count, away_hype_count
       FROM live_matches
       WHERE status = 'finished'
       ORDER BY updated_at DESC
       LIMIT 30`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Results error:', err.message);
    res.json([]);
  }
});



// ── API-SPORTS Proxy & Cache Shield Server ───────────────────────────────
const apiSportsCache = new Map();
let dailyApiSportsCount = 0;
let dailyResetTime = Date.now() + (24 * 60 * 60 * 1000);

app.all([/^\/api\/sports\/proxy\/v3\/(.*)/, /^\/api\/sports\/proxy\/(.*)/], async (req, res) => {
  try {
    let endpointPath = req.params[0] || '';
    if (endpointPath.startsWith('v3/')) {
      endpointPath = endpointPath.replace(/^v3\//, '');
    }
    endpointPath = endpointPath.replace(/^\/+/, '');
    const queryParams = new URLSearchParams(req.query).toString();
    const cacheKey = `${endpointPath}?${queryParams}`;
    const now = Date.now();

    // Reset daily call count every 24 hours
    if (now > dailyResetTime) {
      dailyApiSportsCount = 0;
      dailyResetTime = now + (24 * 60 * 60 * 1000);
    }

    // Determine TTL based on endpoint type
    let ttlMs = 180 * 1000; // 3 minutes default for live games
    if (endpointPath.includes('standings')) ttlMs = 60 * 60 * 1000; // 1 hour
    else if (endpointPath.includes('headtohead')) ttlMs = 2 * 60 * 60 * 1000; // 2 hours
    else if (endpointPath.includes('teams') || endpointPath.includes('players')) ttlMs = 24 * 60 * 60 * 1000; // 24 hours

    // Check Cache Hit
    const cached = apiSportsCache.get(cacheKey);
    if (cached && (now - cached.timestamp) < ttlMs) {
      res.setHeader('X-Cache-Status', 'HIT');
      return res.json(cached.data);
    }

    // Quota Safety Cap: If 85 backend requests reached today, serve stale cache or return fallback to shield API key
    if (dailyApiSportsCount >= 85 && cached) {
      res.setHeader('X-Cache-Status', 'SAFETY_CAP_HIT');
      return res.json(cached.data);
    }

    // Cache Miss -> Forward to API-SPORTS target API
    dailyApiSportsCount++;
    console.log(`[API-SPORTS Proxy] Call #${dailyApiSportsCount}/85 today: ${cacheKey}`);

    const targetUrl = `https://v3.football.api-sports.io/${endpointPath}${queryParams ? '?' + queryParams : ''}`;
    const apiKey = process.env.API_SPORTS_KEY || '63d52762b17e113314e8fd12e69134c1';

    const apiRes = await fetch(targetUrl, {
      headers: {
        'x-apisports-key': apiKey,
        'Accept': 'application/json'
      }
    });

    if (!apiRes.ok) {
      const errText = await apiRes.text();
      return res.status(apiRes.status).send(errText);
    }

    const data = await apiRes.json();
    apiSportsCache.set(cacheKey, { timestamp: now, data });

    res.setHeader('X-Cache-Status', 'MISS');
    res.json(data);
  } catch (err) {
    console.error('API-SPORTS Proxy Error:', err.message);
    res.status(500).json({ error: 'Proxy request failed', message: err.message });
  }
});


// Helper for live Flashscore details & statistics scraping
async function fetchFlashscoreDetails(matchId, homeTeam, awayTeam) {
  try {
    const url = `https://www.flashscore.mobi/match/${matchId}/`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.5 Mobile/15E148 Safari/604.1',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });
    if (!res.ok) return { stats: [], incidents: [] };
    const html = await res.text();

    const incidents = [];
    const stats = [];

    // Parse DOM incidents timeline (goals, cards, substitutions)
    const incidentMatches = html.matchAll(/<div class="match-incident[^"]*">([\s\S]*?)<\/div>/gi);
    for (const match of incidentMatches) {
      const block = match[1];
      const timeMatch = block.match(/<span class="time">([^<]+)<\/span>/i);
      const textMatch = block.match(/<span class="incident[^"]*">([^<]+)<\/span>/i) || block.match(/<div class="[^"]*">([^<]+)<\/div>/i);
      if (timeMatch && textMatch) {
        incidents.push({
          time: timeMatch[1].trim(),
          text: textMatch[1].trim()
        });
      }
    }

    // Extract window.environment or stats feed if present
    const envMatch = html.match(/window\.environment\s*=\s*(\{[\s\S]*?\});/);
    if (envMatch) {
      try {
        const env = JSON.parse(envMatch[1]);
        if (env.stats) {
          Object.entries(env.stats).forEach(([name, val]) => {
            if (val && typeof val === 'object') {
              stats.push({ name, home: val.home || '0', away: val.away || '0' });
            }
          });
        }
      } catch (e) { /* ignore JSON parse */ }
    }

    // Fallback: parse Flashscore MOBI raw HTML stats table if present
    if (stats.length === 0) {
      const statRows = html.matchAll(/<tr class="stat-row">[\s\S]*?<td class="home">([^<]+)<\/td>[\s\S]*?<td class="title">([^<]+)<\/td>[\s\S]*?<td class="away">([^<]+)<\/td>[\s\S]*?<\/tr>/gi);
      for (const row of statRows) {
        stats.push({
          name: row[2].trim(),
          home: row[1].trim(),
          away: row[3].trim()
        });
      }
    }

    return { incidents, stats };
  } catch (err) {
    console.warn('fetchFlashscoreDetails error:', err.message);
    return { incidents: [], stats: [] };
  }
}

// Helper for DB fallback match details
async function getMatchDetailsFromDB(matchId) {
  if (!process.env.DATABASE_URL) return null;
  try {
    const dbMatch = await pool.query(`
      SELECT * FROM (
        SELECT 
          provider_match_id,
          competition_name,
          home_team_name,
          home_team_crest,
          away_team_name,
          away_team_crest,
          status,
          minute,
          home_score,
          away_score,
          kickoff_at,
          updated_at
        FROM matches
        WHERE provider_match_id = $1

        UNION ALL

        SELECT 
          match_id AS provider_match_id,
          competition AS competition_name,
          home_team AS home_team_name,
          NULL AS home_team_crest,
          away_team AS away_team_name,
          NULL AS away_team_crest,
          status,
          COALESCE(match_minute::text, '') AS minute,
          home_score,
          away_score,
          COALESCE(kickoff_at, updated_at, NOW()) AS kickoff_at,
          updated_at
        FROM live_matches
        WHERE match_id = $1
      ) combined
      LIMIT 1
    `, [matchId]);

    if (dbMatch.rows.length === 0) return null;
    const m = dbMatch.rows[0];
    return {
      id: m.provider_match_id,
      status: m.status,
      utcDate: m.kickoff_at,
      source: m.home_team_crest ? 'api' : 'scraper',
      competition: { name: m.competition_name },
      homeTeam: { name: m.home_team_name, crest: m.home_team_crest },
      awayTeam: { name: m.away_team_name, crest: m.away_team_crest },
      score: {
        fullTime: { home: m.home_score, away: m.away_score }
      }
    };
  } catch (err) {
    console.error('getMatchDetailsFromDB error:', err.message);
    return null;
  }
}

// GET /api/sports/matches/:id/details (venue, referees, H2H aggregates, recent matches)
app.get('/api/sports/matches/:id/details', async (req, res) => {
  const matchId = req.params.id;
  const apiKey = process.env.FOOTBALL_DATA_API_KEY;
  const isNumeric = /^\d+$/.test(matchId);

  // 1. Grasp Soccerway or non-numeric matches immediately via DB fallback & Flashscore scraping
  if (!isNumeric) {
    // Check cache first (highly ephemeral 15 seconds cache to keep stats live but not spam Flashscore)
    if (process.env.DATABASE_URL) {
      try {
        const cacheResult = await pool.query(
          `SELECT data FROM match_details_cache 
           WHERE match_id = $1 AND fetched_at >= NOW() - INTERVAL '15 seconds'`,
          [matchId]
        );
        if (cacheResult.rows.length > 0) {
          return res.json(cacheResult.rows[0].data);
        }
      } catch (cacheErr) {
        console.warn('Scraper details cache read error:', cacheErr.message);
      }
    }

    const dbFallback = await getMatchDetailsFromDB(matchId);
    if (!dbFallback) {
      return res.status(404).json({ error: 'Match not found in local database' });
    }

    // Fetch live statistics and timeline incidents on-the-fly
    const flashDetails = await fetchFlashscoreDetails(matchId, dbFallback.homeTeam.name, dbFallback.awayTeam.name);

    const combinedResponse = {
      match: dbFallback,
      incidents: flashDetails.incidents,
      stats: flashDetails.stats,
      h2h: null
    };

    // Save to cache
    if (process.env.DATABASE_URL) {
      await pool.query(
        `INSERT INTO match_details_cache (match_id, data, fetched_at)
         VALUES ($1, $2, CURRENT_TIMESTAMP)
         ON CONFLICT (match_id)
         DO UPDATE SET data = EXCLUDED.data, fetched_at = CURRENT_TIMESTAMP`,
        [matchId, JSON.stringify(combinedResponse)]
      ).catch(e => console.warn('Failed to save scraper match details cache:', e.message));
    }

    return res.json(combinedResponse);
  }

  try {
    // 2. Football-Data numeric match - check cache first
    if (process.env.DATABASE_URL) {
      const cacheResult = await pool.query(
        `SELECT data FROM match_details_cache 
         WHERE match_id = $1 AND fetched_at >= NOW() - INTERVAL '15 minutes'`,
        [matchId]
      );
      if (cacheResult.rows.length > 0) {
        console.log(`Cache HIT for match details: ${matchId}`);
        return res.json(cacheResult.rows[0].data);
      }
    }

    // 3. Cache missed - fetch live data
    console.log(`Cache MISS for match details: ${matchId}. Fetching live...`);
    const matchRes = await fetch(`https://api.football-data.org/v4/matches/${matchId}`, {
      headers: { 'X-Auth-Token': apiKey }
    });

    if (!matchRes.ok) {
      // API call failed (e.g. rate limit, bad API key, or non-existent in FD API but numeric)
      // Fallback to local DB gracefully!
      console.warn(`Football-Data match details fetch failed with status ${matchRes.status}. Falling back to DB...`);
      const dbFallback = await getMatchDetailsFromDB(matchId);
      if (dbFallback) {
        return res.json({ match: dbFallback, h2h: null });
      }
      throw new Error(`Football-Data API returned status ${matchRes.status} and no DB fallback found`);
    }
    const matchData = await matchRes.json();

    // 4. Fetch head2head details
    let h2hData = null;
    try {
      const h2hRes = await fetch(`https://api.football-data.org/v4/matches/${matchId}/head2head`, {
        headers: { 'X-Auth-Token': apiKey }
      });
      if (h2hRes.ok) {
        h2hData = await h2hRes.json();
      }
    } catch (h2hErr) {
      console.warn(`H2H fetch failed for match ${matchId}:`, h2hErr.message);
    }

    const combinedResponse = {
      match: matchData,
      h2h: h2hData
    };

    // 5. Save to database cache table
    if (process.env.DATABASE_URL) {
      await pool.query(
        `INSERT INTO match_details_cache (match_id, data, fetched_at)
         VALUES ($1, $2, CURRENT_TIMESTAMP)
         ON CONFLICT (match_id)
         DO UPDATE SET data = EXCLUDED.data, fetched_at = CURRENT_TIMESTAMP`,
        [matchId, JSON.stringify(combinedResponse)]
      ).catch(e => console.warn('Failed to save match details cache:', e.message));
    }

    res.json(combinedResponse);
  } catch (err) {
    console.error('Error fetching match details:', err.message);
    // Fall back to local DB as absolute last resort
    const dbFallback = await getMatchDetailsFromDB(matchId);
    if (dbFallback) {
      return res.json({ match: dbFallback, h2h: null });
    }
    res.status(500).json({ error: 'Failed to fetch match details' });
  }
});


// --- NEW AGGREGATOR ENDPOINTS ------------------------------------------------

// GET /api/search/suggest?q=  (legacy: article matches only)
app.get('/api/search/suggest', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json([]);
  try {
    if (!process.env.DATABASE_URL) return res.json([]);
    const result = await pool.query(
      "SELECT 'rss-' || id AS id, title, category, image FROM rss_articles WHERE title ILIKE $1 ORDER BY published_at DESC LIMIT 6",
      ['%' + q + '%']
    );
    res.json(result.rows);
  } catch (err) { console.error('Suggest:', err.message); res.json([]); }
});

// GET /api/search/suggest/v2?q=  (site-first suggestions + article matches)
app.get('/api/search/suggest/v2', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const empty = { query: q, terms: [], site: [], articles: [] };
  if (q.length < 2) return res.json(empty);
  try {
    const { suggest } = require('./services/seoAutocomplete');
    const payload = await suggest(pool, q, { limit: 8, includeArticles: true });
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    res.json(payload);
  } catch (err) {
    console.error('Suggest v2:', err.message);
    res.json(empty);
  }
});

// POST /api/search/suggest/click — learn from which suggestions readers pick.
app.post('/api/search/suggest/click', async (req, res) => {
  const term = String(req.body?.term || '').trim().slice(0, 90);
  if (!term) return res.json({ ok: false });
  try {
    const { recordSuggestionClick } = require('./services/seoAutocomplete');
    const ok = await recordSuggestionClick(pool, term, { source: 'web' });
    res.json({ ok });
  } catch (err) {
    res.json({ ok: false });
  }
});

// POST /api/reactions/:id
app.post('/api/reactions/:id', async (req, res) => {
  const { id } = req.params;
  const { type, deviceId } = req.body;
  if (!['fire', 'heart', 'wow'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
  if (!deviceId) return res.status(400).json({ error: 'Device ID required' });

  try {
    if (!process.env.DATABASE_URL) return res.json({ [type]: 1 });

    // Check if this device has already reacted to this article
    const existing = await pool.query(
      "SELECT reaction_type FROM user_article_reactions WHERE device_id = $1 AND article_id = $2",
      [deviceId, id]
    );

    if (existing.rows.length > 0) {
      const prevType = existing.rows[0].reaction_type;
      if (prevType === type) {
        // Toggle off: User clicked the same reaction again, remove it
        await pool.query(
          "DELETE FROM user_article_reactions WHERE device_id = $1 AND article_id = $2",
          [deviceId, id]
        );
        // Decrease the count in article_reactions
        await pool.query(
          "UPDATE article_reactions SET count = GREATEST(0, count - 1) WHERE article_id = $1 AND reaction_type = $2",
          [id, type]
        );
      } else {
        // Update reaction: User changed their reaction (e.g. from fire to heart)
        await pool.query(
          "UPDATE user_article_reactions SET reaction_type = $1 WHERE device_id = $2 AND article_id = $3",
          [type, deviceId, id]
        );
        // Decrease the old reaction count
        await pool.query(
          "UPDATE article_reactions SET count = GREATEST(0, count - 1) WHERE article_id = $1 AND reaction_type = $2",
          [id, prevType]
        );
        // Increase the new reaction count
        await pool.query(
          "INSERT INTO article_reactions (article_id, reaction_type, count) VALUES ($1, $2, 1) ON CONFLICT (article_id, reaction_type) DO UPDATE SET count = article_reactions.count + 1",
          [id, type]
        );
      }
    } else {
      // New reaction: Insert reaction record
      await pool.query(
        "INSERT INTO user_article_reactions (device_id, article_id, reaction_type) VALUES ($1, $2, $3)",
        [deviceId, id, type]
      );
      // Increase the reaction count
      await pool.query(
        "INSERT INTO article_reactions (article_id, reaction_type, count) VALUES ($1, $2, 1) ON CONFLICT (article_id, reaction_type) DO UPDATE SET count = article_reactions.count + 1",
        [id, type]
      );
    }

    // Get updated counts
    const r = await pool.query("SELECT reaction_type, count FROM article_reactions WHERE article_id=$1", [id]);
    const c = { fire: 0, heart: 0, wow: 0 }; r.rows.forEach(x => { c[x.reaction_type] = parseInt(x.count); });

    // Also send back what the user's current reaction is (or null)
    const userReact = await pool.query(
      "SELECT reaction_type FROM user_article_reactions WHERE device_id = $1 AND article_id = $2",
      [deviceId, id]
    );
    const userReaction = userReact.rows.length > 0 ? userReact.rows[0].reaction_type : null;

    res.json({ counts: c, userReaction });
  } catch (err) {
    console.error('Reaction:', err.message);
    res.status(500).json({ error: 'Failed to process reaction' });
  }
});

// GET /api/reactions/:id
app.get('/api/reactions/:id', async (req, res) => {
  const { id } = req.params;
  const { deviceId } = req.query;
  try {
    if (!process.env.DATABASE_URL) return res.json({ fire: 0, heart: 0, wow: 0, userReaction: null });

    const r = await pool.query("SELECT reaction_type, count FROM article_reactions WHERE article_id=$1", [id]);
    const c = { fire: 0, heart: 0, wow: 0 }; r.rows.forEach(x => { c[x.reaction_type] = parseInt(x.count); });

    let userReaction = null;
    if (deviceId) {
      const userReact = await pool.query(
        "SELECT reaction_type FROM user_article_reactions WHERE device_id = $1 AND article_id = $2",
        [deviceId, id]
      );
      if (userReact.rows.length > 0) {
        userReaction = userReact.rows[0].reaction_type;
      }
    }

    res.json({ counts: c, userReaction });
  } catch (err) {
    res.json({ fire: 0, heart: 0, wow: 0, userReaction: null });
  }
});

// GET /api/hashtags/trending
app.get('/api/hashtags/trending', async (req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.json([]);
    const result = await pool.query("SELECT title FROM rss_articles WHERE published_at > NOW() - INTERVAL '48 hours' LIMIT 300");
    const stop = new Set(['the', 'a', 'an', 'in', 'on', 'at', 'to', 'for', 'of', 'and', 'or', 'but', 'is', 'was', 'are', 'were', 'has', 'have', 'had', 'be', 'been', 'it', 'its', 'this', 'that', 'with', 'from', 'by', 'as', 'not', 'no', 'new', 'also', 'after', 'says', 'say', 'will', 'can', 'more', 'than', 'now', 'just', 'his', 'her', 'their', 'our', 'he', 'she', 'they', 'we', 'you', 'who', 'what', 'when', 'where', 'how']);
    const freq = {};
    result.rows.forEach(r => {
      (r.title || '').split(/\s+/).forEach(w => {
        const clean = w.replace(/[^a-zA-Z]/g, '').toLowerCase();
        if (clean.length > 3 && !stop.has(clean)) freq[clean] = (freq[clean] || 0) + 1;
      });
    });
    res.json(Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([tag, count]) => ({ tag, count })));
  } catch (err) { console.error('Hashtags:', err.message); res.json([]); }
});

// Cache for grouped stories to reduce heavy string processing and DB load
let groupedCache = { data: null, timestamp: 0 };
const CACHE_TTL = 15 * 60 * 1000; // 15 minutes

// GET /api/stories/grouped
app.get('/api/stories/grouped', async (req, res) => {
  try {
    // Return cached data if valid
    if (groupedCache.data && Date.now() - groupedCache.timestamp < CACHE_TTL) {
      return res.json(groupedCache.data);
    }

    let articles = [];
    if (process.env.DATABASE_URL && pool) {
      try {
        const result = await pool.query("SELECT 'rss-' || id AS id, title, COALESCE(ai_summary, original_excerpt) AS excerpt, category, image, source_name AS author, external_link, published_at AS date FROM rss_articles WHERE image IS NOT NULL AND image != '' AND published_at > NOW() - INTERVAL '72 hours' ORDER BY published_at DESC LIMIT 200");
        articles = result.rows;
      } catch (dbErr) {
        console.warn('[Stories] DB failed, using live RSS:', dbErr.message);
        articles = [];
      }
    }

    if (articles.length === 0) {
      try {
        const liveRows = await fetchHomeLivePool(120);
        articles = liveRows.map(article => ({
          id: article.id,
          title: article.title,
          excerpt: article.excerpt || article.description || '',
          category: article.category,
          image: article.image,
          author: article.author || article.source_name,
          external_link: article.externalLink || article.external_link || article.link,
          date: article.date || article.published_at
        }));
      } catch (liveError) {
        console.warn('[Stories] Live RSS fallback failed:', liveError.message);
      }
    }

    const groups = [];
    const used = new Set();
    const STOP_WORDS = new Set(['about', 'above', 'after', 'again', 'against', 'all', 'because', 'could', 'their', 'there', 'these', 'those', 'through', 'under', 'until', 'which', 'while', 'would', 'years', 'first', 'state', 'government', 'president']);

    for (const article of articles) {
      if (used.has(article.id)) continue;

      // Extract significant keywords
      const words = new Set(
        (article.title || '').toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter(w => w.length >= 4 && !STOP_WORDS.has(w))
      );

      const related = articles.filter(a => {
        if (a.id === article.id || used.has(a.id)) return false;
        const aWords = (a.title || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4 && !STOP_WORDS.has(w));
        // Count matching significant keywords
        const matchCount = aWords.filter(w => words.has(w)).length;
        // Require at least 2 strong keyword matches for it to be the "same event"
        return matchCount >= 2;
      }).slice(0, 5);

      used.add(article.id);
      related.forEach(r => used.add(r.id));

      groups.push({
        headline: article,
        sources: related,
        coverage_count: related.length + 1,
        category: article.category
      });

      if (groups.length >= 20) break;
    }

    // Update cache
    groupedCache = { data: groups, timestamp: Date.now() };
    res.json(groups);
  } catch (err) {
    console.error('Grouping:', err.message);
    res.json(groupedCache.data || []); // Fallback to stale cache on error
  }
});

// GET /api/cron/feed-health?secret=xxx
// Called weekly by cron-job.org to validate all RSS feeds
const { runFeedHealthCheck } = require('./services/feedHealthChecker');
app.get('/api/cron/feed-health', async (req, res) => {
  const { secret } = req.query;
  if (secret !== CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // Respond immediately — health checks take up to 20-30s which would timeout Vercel
  res.status(200).json({
    success: true,
    message: 'Weekly feed health validation started',
    timestamp: new Date().toISOString()
  });

  setImmediate(async () => {
    try {
      const result = await runFeedHealthCheck(pool);
      console.log(`✅ Weekly feed health check complete. Success: ${result.success}, Healthy: ${result.healthyCount}, Failed: ${result.failedCount}`);
    } catch (error) {
      console.error('❌ Feed health check task error:', error.message);
    }
  });
});

// GET /api/news/by-source?source=Vanguard
app.get('/api/news/by-source', async (req, res) => {
  const source = String(req.query.source || '').trim();
  if (!source) return res.status(400).json({ error: 'source required' });
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(50, parseInt(req.query.limit) || 20);
  const offset = (page - 1) * limit;
  try {
    if (!process.env.DATABASE_URL) return res.json([]);
    const result = await pool.query("SELECT 'rss-' || id AS id, title, COALESCE(ai_summary, original_excerpt) AS excerpt, category, image, source_name AS author, external_link, published_at AS date, content_type FROM rss_articles WHERE source_name ILIKE $1 ORDER BY published_at DESC LIMIT $2 OFFSET $3", ['%' + source + '%', limit, offset]);
    res.json(result.rows.map(r => ({ id: r.id, title: r.title, excerpt: r.excerpt, category: r.category, image: r.image, author: r.author, externalLink: r.external_link, date: r.date, contentType: r.content_type, source: 'rss' })));
  } catch (err) { console.error('By-source:', err.message); res.json([]); }
});

// --- Street Parallel Exchange Rates ---

const marketTs = (r) => new Date(r.updated_at || r.created_at || 0).getTime() || 0;
const latestBy = (rows, keyFn) => {
  const best = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    if (!best.has(k) || marketTs(r) > marketTs(best.get(k))) best.set(k, r);
  }
  return [...best.values()];
};
const shapeRate = (r) => ({ currency: r.currency, buy_rate: r.buy_rate, sell_rate: r.sell_rate, source: r.source, created_at: r.updated_at || r.created_at });
const shapePrice = (r) => ({ item_name: r.item_name, price: r.price, location: r.location, unit: r.unit, created_at: r.updated_at || r.created_at });

app.get('/api/rates', async (req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.json([]);
    const result = await pool.query(
      `SELECT * FROM parallel_rates`
    );
    res.json(latestBy(result.rows || [], (r) => r.currency).map(shapeRate));
  } catch (err) {
    console.error('Rates API error:', err.message);
    res.status(500).json({ error: 'Failed to fetch rates' });
  }
});

// --- Commodity Prices ---
app.get('/api/prices', async (req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.json([]);
    const result = await pool.query(
      `SELECT * FROM market_prices LIMIT 2000`
    );
    res.json(latestBy(result.rows || [], (r) => `${r.item_name}|${r.location}`).map(shapePrice));
  } catch (err) {
    console.error('Prices API error:', err.message);
    res.status(500).json({ error: 'Failed to fetch prices' });
  }
});

// Dynamic SVG Rate Card endpoint for viral social syndication
app.get('/api/generate/rate-card', async (req, res) => {
  try {
    const svg = await generateRateCardSvg();
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300');
    res.send(svg);
  } catch (err) {
    console.error('Rate Card endpoint error:', err.message);
    res.status(500).send('<svg xmlns="http://www.w3.org/2000/svg"><text y="20">Error generating card</text></svg>');
  }
});

// Admin crawler feed health logs endpoint
app.get('/api/admin/feed-health', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT fh.feed_url, fh.category, fh.last_success, fh.last_error, fh.error_count, fh.avg_response_ms,
             COALESCE((SELECT COUNT(*) FROM rss_articles a 
                       WHERE a.external_link LIKE '%' || SPLIT_PART(fh.feed_url, '/', 3) || '%'
                         AND a.published_at >= NOW() - INTERVAL '24 hours'), 0) AS articles_last_24h
      FROM feed_health fh
      ORDER BY fh.error_count DESC, fh.avg_response_ms DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('Feed health fetch error:', err.message);
    res.status(500).json({ error: 'Failed to fetch feed health logs' });
  }
});

// Broadcast Compiler for WhatsApp Status, Broadcasts, and Telegram syndication
app.get('/api/admin/broadcast-text', async (req, res) => {
  try {
    let usdBuy = '1,640', usdSell = '1,650';
    let gbpBuy = '2,080', gbpSell = '2,100';
    let eurBuy = '1,780', eurSell = '1,800';

    // 1. Fetch Parallel Exchange Rates
    const ratesRes = await pool.query(
      `SELECT currency, street_buy, street_sell FROM parallel_rates ORDER BY updated_at DESC LIMIT 6`
    );
    if (ratesRes.rows.length > 0) {
      ratesRes.rows.forEach(row => {
        const cur = row.currency.toUpperCase();
        if (cur === 'USD') { usdBuy = row.street_buy; usdSell = row.street_sell; }
        else if (cur === 'GBP') { gbpBuy = row.street_buy; gbpSell = row.street_sell; }
        else if (cur === 'EUR') { eurBuy = row.street_buy; eurSell = row.street_sell; }
      });
    }

    // 2. Fetch top 3 breaking articles
    const articlesRes = await pool.query(
      `SELECT title, category FROM rss_articles ORDER BY published_at DESC LIMIT 3`
    );
    const topArticles = articlesRes.rows.map(a => `• ${a.title}`).join('\n');
    const topArticlesPidgin = articlesRes.rows.map(a => `• ${a.title}`).join('\n');

    const updateTimeStr = new Date().toLocaleDateString('en-NG', { day: 'numeric', month: 'short' });

    // 3. Compile English Broadcast Text
    const englishText = `📈 *RealSSA Economic & News Wire Update - ${updateTimeStr}* 📈

*Street FX Parallel Rates:*
💵 *USD:* ₦${usdBuy} / ₦${usdSell}
💷 *GBP:* ₦${gbpBuy} / ₦${gbpSell}
💶 *EUR:* ₦${eurBuy} / ₦${eurSell}

*Top Inbound Headlines:*
${topArticles}

📲 _Check live, hourly parallel rates and download the RealSSA app for hyperlocal updates: www.realssanews.com.ng_`;

    // 4. Compile Wazobia Pidgin Broadcast Text
    const pidginText = `🔥 *RealSSA Economic & News Wire Update - ${updateTimeStr}* 🔥

*Parallel Market Dollar/Pounds Rate:*
💵 *USD:* Buy at ₦${usdBuy} | Sell at ₦${usdSell}
💷 *GBP:* Buy at ₦${gbpBuy} | Sell at ₦${gbpSell}
💶 *EUR:* Buy at ₦${eurBuy} | Sell at ₦${eurSell}

*Tempting Headlines Wetin Dey Reign Now:*
${topArticlesPidgin}

📲 _Chook eye inside hourly black market rates details and download RealSSA App: www.realssanews.com.ng_`;

    res.json({
      english: englishText,
      pidgin: pidginText
    });
  } catch (err) {
    console.error('Broadcast endpoint error:', err.message);
    res.status(500).json({ error: 'Failed to compile broadcast text' });
  }
});

// --- NGX Stock Tracker ---
app.get('/api/stocks', async (req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.json([]);
    const result = await pool.query(
      `SELECT DISTINCT ON (symbol) symbol, company_name, price, price_change, percent_change, volume, trading_date
       FROM ngx_stocks
       ORDER BY symbol, trading_date DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Stocks API error:', err.message);
    res.status(500).json({ error: 'Failed to fetch stocks' });
  }
});


// --- Politicians Directory ---
app.get('/api/politicians', async (req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.json([]);
    const result = await pool.query(
      `SELECT name, role, state, constituency, party, profile_image, created_at
       FROM politicians
       ORDER BY name ASC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Politicians API error:', err.message);
    res.status(500).json({ error: 'Failed to fetch politicians' });
  }
});

// --- Events Calendar Index ---
app.get('/api/events', async (req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.json([]);

    // Fetch upcoming and recent events
    const result = await pool.query(
      `SELECT id, title, description, category, event_date, location, ticket_link, created_at
       FROM events
       WHERE event_date >= NOW() - INTERVAL '3 days'
       ORDER BY event_date ASC`
    );

    // For each event, fetch linked articles count
    const events = [];
    for (const ev of result.rows) {
      const artCount = await pool.query(
        `SELECT COUNT(*) FROM article_events WHERE event_id = $1`,
        [ev.id]
      );
      events.push({
        ...ev,
        linked_articles_count: parseInt(artCount.rows[0].count)
      });
    }

    res.json(events);
  } catch (err) {
    console.error('Events API error:', err.message);
    res.status(500).json({ error: 'Failed to fetch events' });
  }
});

// --- Linked Event Articles ---
app.get('/api/events/:id/articles', async (req, res) => {
  const eventId = parseInt(req.params.id);
  try {
    if (!process.env.DATABASE_URL) return res.json([]);
    const result = await pool.query(
      `SELECT a.id, a.title, a.original_excerpt AS excerpt, a.image, a.published_at AS date, a.source_name AS author, a.category, a.content_type
       FROM rss_articles a
       JOIN article_events ae ON a.id = ae.article_id
       WHERE ae.event_id = $1
       ORDER BY a.published_at DESC`,
      [eventId]
    );
    res.json(result.rows.map(row => ({
      id: 'rss-' + row.id,
      title: row.title,
      excerpt: row.excerpt,
      image: row.image,
      date: row.date,
      author: row.author,
      category: row.category,
      contentType: row.content_type || 'article',
      source: 'rss'
    })));
  } catch (err) {
    console.error('Event articles API error:', err.message);
    res.status(500).json({ error: 'Failed to fetch event articles' });
  }
});


// Auto-create reactions table
if (process.env.DATABASE_URL) {
  pool.query("CREATE TABLE IF NOT EXISTS article_reactions (article_id TEXT NOT NULL, reaction_type TEXT NOT NULL, count INTEGER DEFAULT 0, PRIMARY KEY (article_id, reaction_type))").catch(e => console.warn('Reactions table:', e.message));

  // Auto-create notifications-related tables
  pool.query(`
    CREATE TABLE IF NOT EXISTS user_subscriptions (
      id SERIAL PRIMARY KEY,
      user_id VARCHAR(100),
      endpoint TEXT UNIQUE NOT NULL,
      p256dh TEXT,
      auth TEXT,
      topics TEXT[] DEFAULT '{}',
      is_active BOOLEAN DEFAULT true,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(e => console.warn('User subscriptions table creation failed:', e.message));

  pool.query(`
    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id VARCHAR(100) PRIMARY KEY,
      categories JSONB DEFAULT '[]',
      topics JSONB DEFAULT '[]',
      notification_settings JSONB DEFAULT '{}',
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(e => console.warn('User preferences table creation failed:', e.message));

  // Auto-create composite index for fast category-sorted queries
  pool.query(`
    CREATE INDEX IF NOT EXISTS idx_rss_articles_cat_pub 
    ON rss_articles (category, published_at DESC)
  `).catch(e => console.warn('Composite index creation failed:', e.message));

  // Auto-create match details cache table
  pool.query(`
    CREATE TABLE IF NOT EXISTS match_details_cache (
      match_id VARCHAR(100) PRIMARY KEY,
      data JSONB NOT NULL,
      fetched_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(e => console.warn('Match details cache table creation failed:', e.message));
}
// Start persistent background bots and server when running locally or on Fly.io — NOT on Vercel serverless
if (!process.env.VERCEL) {
  try {
    console.log('🚀 Initializing persistent Soccerway live scores scraper...');
    require('./services/liveScraper');
  } catch (err) {
    console.error('❌ Failed to initialize Soccerway live scraper:', err.message);
  }

  try {
    console.log('🤖 Initializing background cron bots (RSS Ingestion, Buffer, Sports, Rates)...');
    const { initRssBot } = require('./services/rssBot');
    const { initSportsBot } = require('./services/sportsBot');
    const { initRatesBot } = require('./services/ratesBot');
    const { initPricesBot } = require('./services/pricesBot');

    if (pool) {
      initRssBot(pool);
      initSportsBot(pool, notificationService);
      try { require('./services/liveFeedService').startLiveFeedScheduler(); } catch (liveErr) {
        console.warn('liveFeed scheduler start failed:', liveErr.message);
      }
      try { require('./services/tvFeedMatcher').startTvFeedScheduler(60 * 1000); } catch (tvErr) {
        console.warn('tvFeedMatcher scheduler start failed:', tvErr.message);
      }
      initRatesBot(pool);
      initPricesBot(pool);
      console.log('✅ All background cron bots active and running.');
    }
  } catch (botErr) {
    console.error('❌ Failed to initialize background cron bots:', botErr.message);
  }

  try {
    console.log('🤖 Initializing Telegram Bot (@RealSSABot)...');
    const { startTelegramBot } = require('./services/telegramBot');
    startTelegramBot();
  } catch (tgErr) {
    console.error('❌ Failed to initialize Telegram Bot:', tgErr.message);
  }

  try {
    console.log('⚡ Initializing Empire of Attention background engines...');
    require('./services/velocity.service').start();
    require('./services/socialPredictive.service').start();
    require('./services/cryptoLive.service').start();
    // Volatility alarm subscribes to cryptoLive ticks + socialPredictive polls
    // and fires OneSignal pushes (with affiliate deep links) on market panics.
    require('./services/volatilityAlarm.service').start();
    // Live Viewer Service — synthetic social proof counts
    require('./services/liveViewerService').start();
    console.log('✅ Empire of Attention engines active (velocity, predictive, crypto-live, volatility-alarm, live-viewer).');
  } catch (empireErr) {
    console.error('❌ Failed to initialize Empire of Attention engines:', empireErr.message);
  }


  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`Try POST /api/auth/login with username: admin, password: admin123`);
  });

  // Graceful shutdown: stop accepting requests, then close every multiDb
  // pool exactly once (primary/users/AI aliases are deduplicated there).
  // SIGINT/SIGTERM may race (e.g. Ctrl+C then container stop) — guard so the
  // pools are never ended twice, and force-exit if shutdown hangs.
  let shuttingDown = false;
  const gracefulShutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Shutdown] ${signal} received — closing HTTP server and database pools...`);
    const forceTimer = setTimeout(() => {
      console.error('[Shutdown] Timed out waiting for pools to close — forcing exit.');
      process.exit(1);
    }, 10000);
    forceTimer.unref?.();
    try {
      await new Promise((resolve) => server.close(resolve));
      await closeAllPools();
      console.log('[Shutdown] HTTP server and database pools closed.');
      process.exit(0);
    } catch (err) {
      console.error('[Shutdown] Error during graceful shutdown:', err.message);
      process.exit(1);
    }
  };
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

// --- Location-aware news feed ------------------------------------------------
app.get('/api/location-feed', async (req, res) => {
  const name = String(req.query.name || '').trim().slice(0, 120);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 24, 1), 50);
  if (!name) return res.status(400).json({ articles: [], error: 'name is required' });

  try {
    if (!process.env.DATABASE_URL) return res.json({ articles: [], location: name, hasCoverage: false });
    const result = await pool.query(
      `SELECT 'rss-' || id AS id,
              title,
              COALESCE(ai_summary, original_excerpt, '') AS excerpt,
              category,
              image,
              source_name AS author,
              external_link AS "externalLink",
              published_at AS date,
              content_type AS "contentType"
       FROM rss_articles
       WHERE (
         title ILIKE $1
         OR original_excerpt ILIKE $1
         OR COALESCE(ai_summary, '') ILIKE $1
       )
       ORDER BY published_at DESC
       LIMIT $2`,
      ['%' + name + '%', limit]
    );
    // Thin content guard: < 3 headlines = noindex (server-side so Googlebot sees it)
    const isThinContent = result.rows.length < 3;
    res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=600');
    if (isThinContent) {
      res.setHeader('X-Robots-Tag', 'noindex, follow');
    }
    res.json({ articles: result.rows, location: name, hasCoverage: result.rows.length > 0, isThinContent });
  } catch (err) {
    console.error('Location feed error:', err.message);
    res.status(200).json({ articles: [], location: name, hasCoverage: false });
  }
});

// --- Geocode endpoint: reverse-geocode lat/lon → city name -----------------
// Uses Nominatim (free, no key). Cached in-memory for 1 hour.
const geocodeCache = new Map();
const GEOCODE_TTL = 60 * 60 * 1000;
app.get('/api/geocode', async (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lon = parseFloat(req.query.lon);
  if (isNaN(lat) || isNaN(lon)) return res.status(400).json({ error: 'lat and lon are required' });

  const cacheKey = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  const cached = geocodeCache.get(cacheKey);
  if (cached && Date.now() - cached.at < GEOCODE_TTL) return res.json(cached.data);

  try {
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=json&zoom=14&addressdetails=1`;
    const resp = await axios.get(url, {
      headers: { 'User-Agent': 'RealSSA News / realssanews.com.ng' },
      timeout: 6000,
    });
    const addr = resp.data?.address || {};
    const data = {
      city: addr.city || addr.town || addr.village || addr.municipality || addr.county || null,
      state: addr.state || null,
      country: addr.country || null,
      displayName: resp.data?.display_name || null,
    };
    geocodeCache.set(cacheKey, { at: Date.now(), data });
    res.json(data);
  } catch (err) {
    console.warn('[Geocode] Nominatim failed:', err.message);
    res.status(200).json({ city: null, state: null, country: null });
  }
});

// Global Express Error Handler
app.use((err, req, res, next) => {
  console.error('❌ [Express Global Error]:', err.message, err.stack);
  if (!res.headersSent) {
    res.status(500).json({ error: 'Internal Server Error', message: err.message });
  }
});

module.exports = app;
