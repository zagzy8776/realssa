'use strict';
const fs = require('fs');
const path = require('path');

const DIR = process.env.FEED_COND_CACHE_DIR || path.join(__dirname, '..', 'data', 'feed-cond-cache');
try { fs.mkdirSync(DIR, { recursive: true }); } catch { /* read-only fs: in-memory only */ }
const mem = new Map(); // url -> {etag,lastModified,body?}

function keyOf(url) { return Buffer.from(String(url)).toString('base64url'); }
function load(url) {
  if (mem.has(url)) return mem.get(url);
  try {
    const v = JSON.parse(fs.readFileSync(path.join(DIR, keyOf(url) + '.json'), 'utf8'));
    if (v && typeof v === 'object') { mem.set(url, v); return v; }
  } catch { /* miss */ }
  return null;
}
function save(url, entry) {
  mem.set(url, entry);
  try { fs.writeFileSync(path.join(DIR, keyOf(url) + '.json'), JSON.stringify(entry)); } catch { /* no-op */ }
}
function conditionalHeaders(url) {
  const c = load(url); const h = {};
  if (c && c.etag) h['If-None-Match'] = c.etag;
  if (c && c.lastModified) h['If-Modified-Since'] = c.lastModified;
  return h;
}
// Records validators from a response; stores text body only when opts.cacheBody.
function recordValidators(url, headers, bodyText, opts = {}) {
  const get = (n) => { const v = headers && headers.get ? headers.get(n) : headers && headers[n]; return v ? String(v) : null; };
  save(url, { etag: get('etag'), lastModified: get('last-modified'), body: opts.cacheBody ? bodyText : undefined, updatedAt: Date.now() });
}
function cachedBody(url) { const c = load(url); return c && c.body ? c.body : null; }
module.exports = { conditionalHeaders, recordValidators, cachedBody, _mem: mem };
