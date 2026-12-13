'use strict';
/**
 * liveRssService — self-contained live RSS reader for the Northflank backend.
 *
 * Why this exists: backend/server.js previously fell back to
 * require('../api/news.js'), but the backend Docker image only ships the
 * backend/ directory, so that module does not exist in production and every
 * DB-empty read silently collapsed to the static welcome article.
 *
 * Design: feeds are fetched IN PARALLEL (old fetchRSSFeeds was sequential,
 * 15s per feed — 3 dead feeds = 45s hang), results are TTL-cached, and
 * imageless items are kept with the brand fallback instead of being dropped.
 */

const crypto = require('crypto');
const Parser = require('rss-parser');

const BRAND_FALLBACK_IMAGE = 'https://realssanews.com.ng/logo.png';
const DEFAULT_TTL_MS = 5 * 60 * 1000;
// Env-tunable: the old hard cap of 6 starved every DB-empty read path.
// Default 18 parallel feeds is still cheap (8s timeout, TTL-cached).
const MAX_FEEDS = Math.max(1, parseInt(process.env.LIVE_RSS_MAX_FEEDS || '18', 10) || 18);
const MAX_ITEMS_PER_FEED = 25;

const parser = new Parser({
  timeout: 8000,
  customFields: {
    item: [
      ['media:content', 'media:content', { keepArray: true }],
      ['media:group', 'media:group', { keepArray: true }],
      ['media:thumbnail', 'media:thumbnail', { keepArray: true }],
      ['enclosure', 'enclosure'],
      ['content:encoded', 'content:encoded'],
      ['description', 'description'],
      ['summary', 'summary'],
    ],
  },
});

let enrichCache = null;
function getEnrichers() {
  if (!enrichCache) {
    try { enrichCache = require('./enrichFeedImages'); } catch { enrichCache = {}; }
  }
  return enrichCache;
}

let feedImagesFn = null;
function getFeedImages() {
  if (!feedImagesFn) {
    try { feedImagesFn = require('./feedImages').feedImages; } catch { feedImagesFn = () => []; }
  }
  return feedImagesFn;
}

function cleanText(value, max = 1000) {
  return String(value || '')
    .replace(/<!\[CDATA\[|\]\]>/gi, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function stableId(link) {
  return 'rss-' + crypto.createHash('sha1').update(String(link)).digest('hex').slice(0, 16);
}

function imageFromItem(item, feedUrl) {
  try {
    const images = getFeedImages()(item, item.link || feedUrl) || [];
    return images[0] || null;
  } catch {
    return null;
  }
}


async function fetchOneFeed(feedUrl, category) {
  try {
    const feed = await parser.parseURL(feedUrl);
    const sourceName = cleanText(feed && feed.title, 120) || 'RSS';
    const items = (feed && feed.items) || [];
    const out = [];
    for (const item of items.slice(0, MAX_ITEMS_PER_FEED)) {
      const link = String(item.link || '').trim();
      const title = cleanText(item.title, 500);
      if (!link || !title || !/^https?:\/\//i.test(link)) continue;
      const date = item.pubDate ? new Date(item.pubDate) : new Date();
      if (Number.isNaN(date.getTime())) continue;
      if (Date.now() - date.getTime() > 30 * 24 * 60 * 60 * 1000) continue;
      if (date.getTime() > Date.now() + 6 * 60 * 60 * 1000) continue;
      const excerpt = cleanText(item.contentSnippet || item.summary || item.description || title, 1000);
      out.push({
        id: stableId(link),
        title,
        excerpt,
        content: cleanText(item.content || item.contentSnippet || excerpt, 4000),
        category: category || 'news',
        image: imageFromItem(item, feedUrl),
        author: sourceName,
        source_name: sourceName,
        source: 'rss-live',
        externalLink: link,
        external_link: link,
        link,
        date: date.toISOString(),
        published_at: date.toISOString(),
        contentType: 'article',
        content_type: 'article',
        readTime: '5 min read',
        read_time: '5 min read',
        status: 'published',
        featured: false,
        is_featured: false,
      });
    }
    return out;
  } catch (err) {
    console.warn(`[liveRss] feed failed ${feedUrl}: ${err && err.message}`);
    return [];
  }
}

async function collectLive(feedList, category) {
  const feeds = [...new Set((feedList || []).filter(Boolean))].slice(0, MAX_FEEDS);
  if (!feeds.length) return [];
  const batches = await Promise.all(feeds.map((url) => fetchOneFeed(url, category)));
  const seen = new Set();
  const articles = [];
  for (const batch of batches) {
    for (const a of batch) {
      if (seen.has(a.externalLink)) continue;
      seen.add(a.externalLink);
      articles.push(a);
    }
  }
  articles.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  // Best-effort: scrape real publisher photos for imageless cards. Never
  // allowed to fail or stall the read path.
  const enrichers = getEnrichers();
  const fallbackImg = enrichers.BRAND_FALLBACK || BRAND_FALLBACK_IMAGE;
  try {
    if (typeof enrichers.enrichArticleImages === 'function') {
      const missing = articles
        .filter((a) => !a.image || (typeof enrichers.isBadImage === 'function' && enrichers.isBadImage(a.image)))
        .slice(0, 24);
      if (missing.length) {
        await Promise.race([
          enrichers.enrichArticleImages(missing, { limit: 24, concurrency: 6 }),
          new Promise((resolve) => setTimeout(resolve, 3500)),
        ]);
      }
    }
  } catch (err) {
    console.warn('[liveRss] image enrichment skipped:', err && err.message);
  }
  for (const a of articles) {
    if (!a.image) a.image = fallbackImg;
  }
  return articles;
}

const cache = new Map();
const inflight = new Map();

/**
 * fetchLiveArticles(feedList, { category, ttlMs }) — cached per category +
 * feed set. Returns [] only when every feed fails.
 */
async function fetchLiveArticles(feedList, opts = {}) {
  const category = opts.category || 'news';
  const ttlMs = opts.ttlMs || DEFAULT_TTL_MS;
  const key = category + '|' + [...new Set(feedList || [])].slice(0, MAX_FEEDS).join('|');
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < ttlMs) return hit.articles;
  if (inflight.has(key)) return inflight.get(key);

  const work = (async () => {
    try {
      const articles = await collectLive(feedList, category);
      if (articles.length) cache.set(key, { at: Date.now(), articles });
      return articles;
    } catch (err) {
      console.warn('[liveRss] collect failed:', err && err.message);
      return hit ? hit.articles : [];
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, work);
  return work;
}

function mapLiveCategory(dbCategory) {
  const c = String(dbCategory || '').toLowerCase();
  if (c === 'nigerian-news' || c === 'nigeria' || c === 'nigerian') return 'nigerian-news';
  if (c === 'world' || c === 'latest' || c === 'foryou') return 'world';
  return c || 'news';
}

module.exports = {
  fetchLiveArticles,
  collectLive,
  mapLiveCategory,
  cleanText,
  stableId,
  BRAND_FALLBACK_IMAGE,
  _cache: cache,
};
