const crypto = require('crypto');

const TRACKING_PARAMS = /^(utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|ref_src|ref_url)$/i;

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'have', 'has', 'was',
  'were', 'are', 'will', 'after', 'before', 'over', 'under', 'into', 'about',
  'says', 'said', 'report', 'reports', 'news', 'latest', 'update'
]);

function canonicalizeArticleUrl(input) {
  try {
    const url = new URL(String(input || '').trim());
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    url.hash = '';
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    if ((url.protocol === 'https:' && url.port === '443') ||
        (url.protocol === 'http:' && url.port === '80')) url.port = '';
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString();
  } catch {
    return '';
  }
}

function normalizeHeadline(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(word => word.length > 2 && !STOP_WORDS.has(word))
    .join(' ');
}

function headlineSimilarity(a, b) {
  const wordsA = new Set(normalizeHeadline(a).split(' ').filter(Boolean));
  const wordsB = new Set(normalizeHeadline(b).split(' ').filter(Boolean));
  if (!wordsA.size || !wordsB.size) return 0;
  let overlap = 0;
  for (const word of wordsA) if (wordsB.has(word)) overlap++;
  return overlap / Math.min(wordsA.size, wordsB.size);
}

function createStoryClusterKey(title) {
  const normalized = normalizeHeadline(title);
  return normalized ? crypto.createHash('sha256').update(normalized).digest('hex') : '';
}

module.exports = {
  canonicalizeArticleUrl,
  normalizeHeadline,
  headlineSimilarity,
  createStoryClusterKey
};
