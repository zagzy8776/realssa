'use strict';
const fs = require('fs');
const path = require('path');
const { buildCategoryUrls } = require('./feedValidator');

const REGISTRY_PATH = path.join(__dirname, '..', 'data', 'validated_feeds.json');
let cache = null;

// Synchronous, cached load. Returns {} when the registry is missing/unreadable
// so callers can fall back to their incumbent static lists.
// Env override: VALIDATED_FEEDS_OFF=1 disables the registry entirely.
function loadValidatedFeeds() {
  if (process.env.VALIDATED_FEEDS_OFF === '1') return {};
  if (cache) return cache;
  try {
    cache = buildCategoryUrls(JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8')));
  } catch {
    cache = {};
  }
  return cache;
}

// Hard ceiling per category per cycle. Without it the validated+incumbent
// merge grows monotonically and risks saturating the 0.2 vCPU host.
// Env override: MAX_FEEDS_PER_CATEGORY (validated first, then incumbents).
const MAX_FEEDS_PER_CATEGORY = Math.max(
  1,
  Number.parseInt(process.env.MAX_FEEDS_PER_CATEGORY || '100', 10) || 100
);

// Merge validated URLs ahead of (and de-duplicated against) incumbent lists.
// Validated URLs come first so healthy feeds are tried before legacy ones.
function mergeValidated(incumbent, category) {
  const validated = loadValidatedFeeds()[category] || [];
  if (!validated.length) return (incumbent || []).slice(0, MAX_FEEDS_PER_CATEGORY);
  const seen = new Set();
  const out = [];
  for (const u of [...validated, ...(incumbent || [])]) {
    const k = String(u).toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(u);
  }
  if (out.length > MAX_FEEDS_PER_CATEGORY) {
    console.warn(
      `[validatedFeeds] ${category}: truncating ${out.length} -> ${MAX_FEEDS_PER_CATEGORY} feeds (validated first)`
    );
    return out.slice(0, MAX_FEEDS_PER_CATEGORY);
  }
  return out;
}

module.exports = { loadValidatedFeeds, mergeValidated, REGISTRY_PATH, MAX_FEEDS_PER_CATEGORY };
