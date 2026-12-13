const Parser = require('rss-parser');
const { request } = require('./growthNetwork');

const parser = new Parser({ timeout: 10000 });

// A feed Content-Type is a signal, not the verdict: several hosts mislabel
// feeds as text/plain (and Cloudflare error pages as text/html with 200).
// The body sniff + real parse below are authoritative.
function isFeedContentType(ct) {
  const v = String(ct || '').toLowerCase();
  if (v.includes('html')) return false;
  return /(rss|atom)\+xml|^(text|application)\/xml|xml|rdf/.test(v);
}

function sniffFeedBody(text) {
  const s = String(text || '').slice(0, 16384);
  return /<(rss|feed|rdf:RDF)\b/i.test(s);
}

function countEntries(text) {
  return (String(text || '').match(/<(item|entry)\b/gi) || []).length;
}

// Validate one candidate URL: HTTP status -> body sniff -> rss-parser parse
// -> at least one item. Uses growthNetwork.request (SSRF-pinned DNS,
// redirect-aware, size-capped) so validation cannot be used to hit
// private/loopback destinations.
async function validateFeedUrl(url, opts = {}) {
  const timeout = opts.timeout || 8000;
  const started = Date.now();
  const base = { url, checkedAt: new Date().toISOString() };
  const done = (extra) => ({ ...base, latencyMs: Date.now() - started, ...extra });
  try {
    const res = await request(url, {
      timeout,
      maxBytes: opts.maxBytes || 2 * 1024 * 1024,
      headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' }
    });
    const body = res.body ? res.body.toString('utf8') : '';
    const ctHeader = res.headers['content-type'];
    const contentType = (Array.isArray(ctHeader) ? ctHeader[0] : ctHeader) || '';
    const sniff = sniffFeedBody(body);
    let parsed = null;
    let parseError = '';
    if (sniff && body.length >= 40) {
      try {
        parsed = await parser.parseString(body.replace(/&(?!amp;|lt;|gt;|quot;|#39;|#\d+;)/g, '&amp;'));
      } catch (e) { parseError = e.message; }
    }
    const items = parsed ? (parsed.items || []) : [];
    let reason = 'ok';
    if (res.status !== 200) reason = `http_${res.status}`;
    else if (!sniff) reason = contentType.includes('html') ? 'html_not_feed' : 'not_feed_body';
    else if (parseError) reason = 'parse_failed';
    else if (!items.length) reason = 'empty_feed';
    return done({
      finalUrl: res.url || url,
      status: res.status,
      contentType,
      contentTypeOk: isFeedContentType(contentType),
      sniff,
      title: parsed ? String(parsed.title || '').slice(0, 200) : '',
      items: items.length,
      entries: countEntries(body),
      ok: reason === 'ok',
      reason,
      ...(parseError ? { parseError: parseError.slice(0, 200) } : {})
    });
  } catch (e) {
    const msg = e.message || String(e);
    let reason = 'network_error';
    if (/timed out|timeout/i.test(msg)) reason = 'timeout';
    else if (/Non-public|Unsupported URL/.test(msg)) reason = 'blocked_url';
    else if (/Response exceeds/.test(msg)) reason = 'too_large';
    else if (/Redirect limit/.test(msg)) reason = 'redirect_limit';
    return done({
      finalUrl: url, status: 0, contentType: '', contentTypeOk: false, sniff: false,
      title: '', items: 0, entries: 0, ok: false, reason, error: msg.slice(0, 200)
    });
  }
}

// Candidate feeds supplied by the operator, by category. These are
// *candidates only* — they enter ingestion only after validateFeedUrl
// passes and the result is recorded in backend/data/validated_feeds.json.
const CANDIDATE_FEEDS = {
  sports: [
    'https://feeds.bbci.co.uk/sport/rss.xml',
    'https://feeds.bbci.co.uk/sport/football/rss.xml',
    'https://www.bbc.co.uk/sport/rss.xml',
    'https://www.theguardian.com/football/rss',
    'https://www.theguardian.com/sport/rss',
    'https://www.espn.com/espn/rss/news',
    'https://www.skysports.com/rss/12040',
    'https://www.completesports.com/feed',
    'https://soccernet.ng/feed',
    'https://allnigeriasoccer.com/feed',
    'https://ghanasoccernet.com/feed',
    // premiereleague.com has no official feed — ESPN/Sky soccer stand in.
    // (espn.com/skysports.com are in Vercel BLOCKED_HOSTS for article links;
    //  validator candidates only feed the registry, blocked-link filtering
    //  still applies at read time.)
    'https://www.espn.com/espn/rss/soccer/news',
    'https://www.skysports.com/rss/11095',
    // goal.com corrected endpoints
    'https://www.goal.com/feeds/en/news.rss',
    'https://www.goal.com/feeds/en/news',
    'https://www.90min.com/posts.rss',
    'https://www.fourfourtwo.com/rss.xml',
    'https://www.sportingnews.com/rss.xml',
    'https://www.bleacherreport.com/rss.xml',
    'https://www.transfermarkt.com/rss/news',
    'https://allafrica.com/tools/headlines/rdf/sport/headlines.rdf',
    'https://allafrica.com/tools/headlines/rdf/soccer/headlines.rdf',
    'https://africatopsports.com/feed',
    'https://thenff.com/feed',
    'https://gormahia.com/feed',
    // supersport.com (apex host returns non-feed) corrected to www host
    'https://www.supersport.com/rss'
  ],
  entertainment: [
    // pulse.ng RSS is gone — Legit.ng / Daily Post stand in.
    'https://www.legit.ng/rss/all.rss',
    'https://dailypost.ng/feed/',
    'https://variety.com/feed/',
    'https://deadline.com/feed/',
    'https://www.hollywoodreporter.com/feed/',
    'https://www.billboard.com/feed/',
    'https://www.rollingstone.com/feed/',
    'https://www.bellanaija.com/feed',
    'https://www.bellanaija.com/nollywood/feed',
    'https://www.lindaikejisblog.com/feed',
    'https://notjustok.com/feed',
    'https://tooxclusive.com/feed',
    'https://www.imdb.com/interfaces/'
  ],
  leisure: [
    'https://www.theguardian.com/travel/rss',
    'https://www.theguardian.com/lifeandstyle/rss',
    'https://www.theguardian.com/fashion/rss',
    'https://wwd.com/fashion-news/feed/',
    'https://www.elle.com/rss/default.xml',
    'https://www.vogue.com/feed/rss',
    'https://www.eater.com/rss/index.xml',
    'https://skift.com/feed/',
    'https://www.traveldailynews.com/feed/',
    // TripAdvisor / Lonely Planet have no public RSS — Skift / T+L stand in.
    'https://www.travelandleisure.com/rss',
    'https://www.timeout.com/feeds/travel/rss.xml',
    'https://www.cntraveler.com/feed/rss',
    'https://www.nationalgeographic.com/travel/rss',
    'https://feeds.npr.org/1048/rss.xml'
  ],
  education: [
    // myschool.ng serves HTML, not a feed — myschoolgist alone covers it
    // (already validates). JAMB/WAEC/NECO-adjacent Nigerian blogs added so
    // the category reaches 6-10 feeds; validator keeps only passing ones.
    'https://www.myschoolgist.com/feed/',
    'https://www.naijastudents.com.ng/feed',
    'https://schoolgist.ng/feed',
    'https://www.edudaily.com.ng/feed',
    'https://www.jamb.gov.ng/feed',
    'https://www.insidehighered.com/rss.xml',
    'https://www.timeshighereducation.com/rss',
    'https://scholarshipandjobs.com/feed',
    'https://www.theguardian.com/education/rss',
    'https://feeds.bbci.co.uk/news/education/rss.xml',
    'https://chronicle.com/feed',
    'https://www.nature.com/nature.rss'
  ]
};

// Normalise a URL for registry keying (scheme + path only).
function feedKey(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname.toLowerCase()}${u.pathname}${u.search}`;
  } catch { return String(url || ''); }
}

// Flatten the registry to { category: [url, ...] } for ingestion use.
function buildCategoryUrls(registry) {
  const out = {};
  for (const [cat, rows] of Object.entries(registry || {})) {
    out[cat] = (rows || []).filter(r => r && r.ok).map(r => r.finalUrl || r.url).filter(Boolean);
  }
  return out;
}

module.exports = { validateFeedUrl, isFeedContentType, sniffFeedBody, countEntries, CANDIDATE_FEEDS, feedKey, buildCategoryUrls };
