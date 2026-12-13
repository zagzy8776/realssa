const crypto = require('crypto');
const { canonicalizeArticleUrl } = require('../backend/services/storyIdentity.cjs');
const { cleanSocialText } = require('../backend/services/socialCaption.cjs');
const {
  isBadImage,
  enrichArticleImages,
  BRAND_FALLBACK,
} = require('../backend/services/enrichFeedImages');
const { conditionalHeaders, recordValidators, cachedBody } = require('../backend/services/conditionalFeedFetch');

// Resilient homepage read path. It does not depend on PostgreSQL being populated.
// Neon remains the persistence/analytics store, while this endpoint can always
// assemble a fresh homepage from the public RSS network.
const FEEDS = {
  'nigerian-news': [
    'https://www.premiumtimesng.com/rss.xml',
    'https://www.vanguardngr.com/feed/',
    'https://guardian.ng/feed/'
  ],
  politics: [
    'https://www.vanguardngr.com/category/politics/feed/',
    'https://www.premiumtimesng.com/category/news/politics/feed',
    'https://news.google.com/rss/search?q=Nigeria%20politics&hl=en-NG&gl=NG&ceid=NG%3Aen'
  ],
  world: [
    'https://feeds.bbci.co.uk/news/world/rss.xml',
    'https://www.aljazeera.com/xml/rss/all.xml',
    'https://www.theguardian.com/world/rss'
  ],
  africa: [
    'https://feeds.bbci.co.uk/news/world/africa/rss.xml',
    'https://www.aljazeera.com/xml/rss/all.xml'
  ],
  ghana: [
    'https://www.graphic.com.gh/rss.xml',
    'https://www.myjoyonline.com/feed/'
  ],
  kenya: [
    'https://www.nation.co.ke/rss.xml',
    'https://www.standardmedia.co.ke/rss/kenya.php'
  ],
  'south-africa': [
    'https://www.news24.com/rss.xml',
    'https://www.timeslive.co.za/rss.xml'
  ],
  uk: [
    'http://feeds.bbci.co.uk/news/uk/rss.xml',
    'https://www.theguardian.com/uk/rss'
  ],
  usa: [
    'https://feeds.bbci.co.uk/news/world/us_and_canada/rss.xml'
  ],
  canada: [
    'https://www.cbc.ca/cmlink/rss-topstories',
    'https://globalnews.ca/feed/'
  ],
  australia: [
    'https://www.abc.net.au/news/feed/51120/rss.xml',
    'https://www.theguardian.com/australia-news/rss'
  ],
  india: [
    'https://timesofindia.indiatimes.com/rssfeedstopstories.cms',
    'https://www.thehindu.com/news/national/feeder/default.rss'
  ],
  china: [
    'https://www.scmp.com/rss/91/feed',
    'https://news.google.com/rss/search?q=China%20news&hl=en&gl=US&ceid=US%3Aen'
  ],
  japan: [
    'https://www.japantimes.co.jp/feed/',
    'https://news.google.com/rss/search?q=Japan%20news&hl=en&gl=JP&ceid=JP%3Aen'
  ],
  sports: [
    'https://www.completesports.com/feed',
    'https://soccernet.ng/feed',
    'https://feeds.bbci.co.uk/sport/rss.xml'
  ],
  business: [
    'https://www.cnbc.com/id/10001147/device/rss/rss.html',
    'https://feeds.bbci.co.uk/news/business/rss.xml',
    'https://howwemadeitinafrica.com/feed'
  ],
  tech: [
    'https://techcabal.com/feed',
    'https://techpoint.africa/feed',
    'https://techcrunch.com/feed/'
  ],
  crypto: [
    'https://cointelegraph.com/rss',
    'https://decrypt.co/feed'
  ],
  entertainment: [
    'https://variety.com/feed/',
    'https://deadline.com/feed/',
    'https://www.hollywoodreporter.com/feed/'
  ],
  culture: [
    'https://www.bellanaija.com/feed',
    'https://okayafrica.com/feed/',
    'https://musicinafrica.net/feed'
  ],
  lifestyle: [
    'https://www.theguardian.com/fashion/rss',
    'https://skift.com/feed/',
    'https://www.eater.com/rss/index.xml'
  ],
  science: [
    'https://www.nature.com/nature.rss',
    'https://www.sciencenews.org/feed',
    'https://www.sciencedaily.com/rss/all.xml'
  ],
  health: [
    'https://feeds.bbci.co.uk/news/health/rss.xml',
    'https://www.theguardian.com/society/health/rss'
  ],
  jobs: [
    'https://weworkremotely.com/remote-jobs.rss',
    'https://reliefweb.int/jobs/rss.xml'
  ],
  // Education was missing from the homepage pool entirely, so the home feed
  // could never surface it even though /api/news/education has feeds.
  education: [
    'https://www.myschoolgist.com/feed/',
    'https://www.theguardian.com/education/rss',
    'https://feeds.bbci.co.uk/news/education/rss.xml',
    'https://news.google.com/rss/search?q=education%20students%20exams&hl=en&gl=NG&ceid=NG%3Aen'
  ]
};

const BLOCKED_HOSTS = new Set(['espn.com', 'skysports.com', 'dailymaverick.co.za', 'edition.cnn.com']);
const cache = { articles: [], timestamp: 0, promise: null };
const CACHE_TTL = 5 * 60 * 1000; // 5 min in-instance; conditional GET handles upstream freshness
const MAX_ARTICLE_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const FEED_TIMEOUT = 5000;
// Bounded fan-out: FEEDS is static today, but cap per category + total
// concurrency so a future registry merge cannot re-download the world.
const MAX_FEEDS_PER_CATEGORY = Math.max(
  1,
  Number.parseInt(process.env.MAX_FEEDS_PER_CATEGORY || '100', 10) || 100
);
const FEED_FETCH_CONCURRENCY = Math.max(
  1,
  Number.parseInt(process.env.HOME_FEED_FETCH_CONCURRENCY || '8', 10) || 8
);

function cleanText(value, max = 1200) {
  return cleanSocialText(cleanSocialText(String(value || '')))
    .replace(/<!\[CDATA\[/gi, '')
    .replace(/\]\]>/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&/gi, '&')
    .replace(/"/gi, '"')
    .replace(/&#39;|'/gi, "'")
    .replace(/</gi, '<')
    .replace(/>/gi, '>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function hostOf(link) {
  try { return new URL(link).hostname.replace(/^www\./, '').toLowerCase(); }
  catch { return ''; }
}

function blocked(link) {
  const host = hostOf(link);
  return !host || [...BLOCKED_HOSTS].some(h => host === h || host.endsWith(`.${h}`));
}

function parseFeed(xml) {
  const items = [];
  const matches = [...String(xml || '').matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)];
  const tag = (block, name) => {
    const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'));
    return m?.[1] || '';
  };
  const attr = (block, name, key) => {
    const m = block.match(new RegExp(`<${name}\\b[^>]*\\b${key}=["']([^"']+)["'][^>]*>`, 'i'));
    return m?.[1] || '';
  };

  for (const match of matches) {
    const block = match[2];
    const title = cleanText(tag(block, 'title'), 500);
    const link = cleanText(tag(block, 'link')) || cleanText(attr(block, 'link', 'href'));
    const guid = cleanText(tag(block, 'guid') || tag(block, 'id'));
    const description = tag(block, 'content:encoded') || tag(block, 'content') || tag(block, 'description') || tag(block, 'summary');
    const published = cleanText(tag(block, 'pubDate') || tag(block, 'published') || tag(block, 'updated') || tag(block, 'dc:date'));
    const author = cleanText(tag(block, 'dc:creator') || tag(block, 'author') || tag(block, 'creator'), 160);

    // Collect every image candidate from media tags + HTML body
    const candidates = [];
    const push = (u) => {
      const url = String(u || '').trim();
      if (url && !isBadImage(url)) candidates.push(url);
    };
    push(attr(block, 'media:content', 'url'));
    push(attr(block, 'media:thumbnail', 'url'));
    push(attr(block, 'enclosure', 'url'));
    for (const m of String(block).matchAll(
      /<(?:media:content|media:thumbnail|enclosure)\b[^>]*\burl=["']([^"']+)["'][^>]*>/gi
    )) push(m[1]);
    for (const m of String(description || '').matchAll(/<img[^>]+src=["']([^"']+)["']/gi))
      push(m[1]);
    for (const m of String(description || '').matchAll(
      /https?:\/\/[^\s"'<>]+\.(?:jpg|jpeg|png|webp)(?:\?[^\s"'<>]*)?/gi
    )) push(m[0]);

    if (title && (link || guid)) {
      const externalLink = link || guid;
      const parsedDate = published ? new Date(published) : null;
      items.push({
        title,
        externalLink,
        description,
        publishedAt: parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : null,
        author,
        image: candidates[0] || '',
      });
    }
  }
  return items;
}

async function fetchFeed(url) {
  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; RealSSA-News/2.2; +https://realssanews.com.ng)',
        'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
        ...conditionalHeaders(url)
      },
      signal: AbortSignal.timeout(FEED_TIMEOUT)
    });
    if (response.status === 304) {
      const cached = cachedBody(url);
      return cached ? parseFeed(cached) : [];
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const xmlText = await response.text();
    recordValidators(url, response.headers, xmlText, { cacheBody: true });
    return parseFeed(xmlText);
  } catch (error) {
    console.warn(`[Home RSS] ${url}: ${error.message}`);
    const cached = cachedBody(url);
    return cached ? parseFeed(cached) : [];
  }
}

async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }
  );
  await Promise.all(workers);
  return out;
}

async function refreshCache() {
  if (cache.promise) return cache.promise;
  cache.promise = (async () => {
    const jobs = Object.entries(FEEDS).flatMap(([category, urls]) => {
      const capped = (urls || []).slice(0, MAX_FEEDS_PER_CATEGORY);
      if (capped.length < (urls || []).length) {
        console.warn(
          `[Home RSS] ${category}: truncating ${(urls || []).length} -> ${capped.length} feeds (MAX_FEEDS_PER_CATEGORY)`
        );
      }
      return capped.map(url => ({ category, url }));
    });
    const fetched = await mapWithConcurrency(jobs, FEED_FETCH_CONCURRENCY, async job => ({
      category: job.category,
      items: await fetchFeed(job.url),
    }));
    const results = fetched.map(value => ({ status: 'fulfilled', value }));
    const articles = [];
    const seen = new Set();

    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      const { category, items } = result.value;
      for (const item of items.slice(0, 15)) {
        if (!item.externalLink || blocked(item.externalLink)) continue;
        if (!item.publishedAt || Date.now() - item.publishedAt.getTime() > MAX_ARTICLE_AGE_MS || item.publishedAt.getTime() > Date.now() + 6 * 3600 * 1000) continue;
        const key = canonicalizeArticleUrl(item.externalLink) || item.externalLink.split('#')[0];
        if (seen.has(key)) continue;
        seen.add(key);
        const excerpt = cleanText(item.description || item.title, 900);
        const image = !isBadImage(item.image) ? item.image : '';
        articles.push({
          id: 'rss-' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 16),
          title: item.title,
          excerpt,
          content: excerpt,
          category,
          image,
          readTime: '3 min read',
          author: item.author || hostOf(item.externalLink) || 'RSS Source',
          source: 'rss-live',
          externalLink: item.externalLink,
          date: item.publishedAt.toISOString(),
          published_at: item.publishedAt.toISOString(),
          contentType: 'article',
          status: 'published',
          featured: false
        });
      }
    }

    articles.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    // Aggressively scrape real publisher photos for cards that only have logo/empty.
    // Caps to top slice so cold starts stay inside Vercel time budget.
    await enrichArticleImages(articles.slice(0, 40), { limit: 40, concurrency: 8 });
    // Copy enriched images back onto the full list by id
    const byId = new Map(articles.slice(0, 40).map(a => [a.id, a.image]));
    for (const a of articles) {
      if (byId.has(a.id)) a.image = byId.get(a.id);
      if (!a.image || isBadImage(a.image)) a.image = a.image && !isBadImage(a.image) ? a.image : BRAND_FALLBACK;
      if (isBadImage(a.image)) a.image = BRAND_FALLBACK;
    }

    cache.articles = articles.slice(0, 1200);
    cache.timestamp = Date.now();
    return cache.articles;
  })().finally(() => { cache.promise = null; });

  return cache.promise;
}

async function getHomeArticles() {
  if (cache.articles.length && Date.now() - cache.timestamp < CACHE_TTL) return cache.articles;
  return refreshCache();
}

function balancedCandidates(articles) {
  const groups = new Map();
  for (const article of articles) {
    const key = article.category || 'news';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(article);
  }
  const result = [];
  for (let offset = 0; result.length < articles.length; offset++) {
    for (const group of groups.values()) if (group[offset]) result.push(group[offset]);
  }
  return result;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const forceFresh = String(req.query?.fresh || '') === '1';
    if (forceFresh) cache.timestamp = 0;
    const all = await getHomeArticles();
    const rawPath = String(req.url || '').split('?')[0];
    const isForYou = rawPath.startsWith('/api/feed/foryou');
    const candidates = String(req.query?.candidates || '') === '1';
    const limit = Math.min(Math.max(parseInt(req.query?.limit, 10) || (isForYou ? 20 : 20), 1), candidates ? 240 : 100);
    const rawCursor = req.query?.cursor ? String(req.query.cursor) : '';
    const cursorDate = rawCursor && !/^\d+$/.test(rawCursor) ? new Date(rawCursor) : null;
    const cursorValid = cursorDate && !Number.isNaN(cursorDate.getTime());
    const numericOffset = /^\d+$/.test(rawCursor) ? parseInt(rawCursor, 10) : 0;
    const exclude = new Set(String(req.query?.exclude || '').split(',').filter(Boolean));

    let page;
    let nextCursor;
    if (candidates) {
      // Candidates mode paginates the balanced pool by numeric offset.
      // Older clients send an ISO date cursor instead: map it to the first
      // balanced item older than that date so pagination still advances
      // (parseInt on an ISO string previously collapsed every page to 1).
      const balanced = balancedCandidates(all);
      let start = numericOffset;
      if (cursorValid) {
        const idx = balanced.findIndex(a => new Date(a.date).getTime() < cursorDate.getTime());
        start = idx === -1 ? balanced.length : idx;
      }
      page = [];
      let consumed = 0;
      for (let i = start; i < balanced.length && page.length < limit; i++) {
        consumed = i - start + 1;
        if (!exclude.has(balanced[i].id)) page.push(balanced[i]);
      }
      const hasUnseenMore = balanced.slice(start + consumed).some(a => !exclude.has(a.id));
      nextCursor = hasUnseenMore ? String(start + consumed) : null;
    } else {
      let filtered = all.filter(a => !exclude.has(a.id));
      if (cursorValid) {
        filtered = filtered.filter(a => new Date(a.date).getTime() < cursorDate.getTime());
      }
      page = filtered.slice(0, limit);
      nextCursor = page.length === limit && filtered.length > limit ? page[page.length - 1].date : null;
    }

    res.setHeader('Cache-Control', (isForYou || forceFresh) ? 'private, no-store' : 'public, s-maxage=30, stale-while-revalidate=60');
    if (isForYou) {
      return res.status(200).json({
        articles: page,
        nextCursor,
        hasMore: Boolean(nextCursor),
        source: 'rss-live-home-network',
        totalAvailable: all.length
      });
    }

    return res.status(200).json(page);
  } catch (error) {
    console.error('[Home RSS] handler failed:', error);
    const rawPath = String(req.url || '').split('?')[0];
    if (rawPath.startsWith('/api/feed/foryou')) {
      return res.status(200).json({ articles: [], nextCursor: null, hasMore: false, source: 'rss-live-home-network' });
    }
    return res.status(200).json([]);
  }
};

module.exports.getHomeArticles = getHomeArticles;
module.exports.balancedCandidates = balancedCandidates;
module.exports.cleanText = cleanText;
