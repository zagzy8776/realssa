'use strict';
const fs = require('fs');
const path = require('path');
const { validateFeedUrl, CANDIDATE_FEEDS, feedKey } = require('../services/feedValidator');

// Usage: node backend/scripts/validateFeeds.js [--category sports] [--concurrency 2]
// Validates candidates with the curl -sI-equivalent probe done in Node
// (status + Content-Type + body sniff + real parse, >=1 item) and writes
// backend/data/validated_feeds.json + backend/data/validated_feeds_report.md.
const DATA_DIR = path.join(__dirname, '..', 'data');
const REGISTRY_PATH = path.join(DATA_DIR, 'validated_feeds.json');
const REPORT_PATH = path.join(DATA_DIR, 'validated_feeds_report.md');

const args = process.argv.slice(2);
const catIdx = args.indexOf('--category');
const onlyCat = catIdx >= 0 ? args[catIdx + 1] : null;
const concIdx = args.indexOf('--concurrency');
// Default 2: higher concurrency trips publisher egress throttling and
// produces misleading network_error blocks for healthy feeds.
const concurrency = Math.max(1, Number(args[concIdx >= 0 ? concIdx + 1 : -1]) || 2);

async function pool(items, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  });
  await Promise.all(workers);
  return out;
}

async function main() {
  const cats = onlyCat ? [onlyCat] : Object.keys(CANDIDATE_FEEDS);
  const registry = {};
  let priorRegistry = {};
  try {
    if (fs.existsSync(REGISTRY_PATH)) {
      priorRegistry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
      if (onlyCat) Object.assign(registry, priorRegistry);
    }
  } catch {}

  const rows = [];
  for (const cat of cats) {
    // Dedupe by host+path; keep the first spelling.
    const seen = new Set();
    const urls = (CANDIDATE_FEEDS[cat] || []).filter(u => { const k = feedKey(u); if (seen.has(k)) return false; seen.add(k); return true; });
    const priorByUrl = new Map(
      (priorRegistry[cat] || [])
        .filter(r => r && (r.ok || r.ok_stale))
        .map(r => [feedKey(r.url), r])
    );
    const fresh = await pool(urls, async (url) => ({ url, ...(await validateFeedUrl(url)) }));
    // Transient egress failures (DNS/timeout/throttle) must not silently
    // drop a previously healthy feed. Carry it forward explicitly as
    // ok_stale so the next scheduled run overwrites it with a fresh verdict.
    const results = fresh.map((r) => {
      if (r.ok) return { ...r, ok_stale: false };
      const transient = ['network_error', 'timeout'].includes(r.reason);
      const prior = transient ? priorByUrl.get(feedKey(r.url)) : null;
      if (!prior) return { ...r, ok_stale: false };
      return {
        ...prior,
        ok: true,
        ok_stale: true,
        staleSince: prior.checkedAt || new Date().toISOString(),
        lastError: r.error || r.reason,
        lastErrorAt: r.checkedAt || new Date().toISOString(),
        reason: 'ok_stale',
      };
    });
    registry[cat] = results;
    rows.push(...results.map(r => ({ category: cat, ...r })));
    const ok = results.filter(r => r.ok).length;
    const stale = results.filter(r => r.ok_stale).length;
    console.log(`${cat}: ${ok}/${results.length} validated${stale ? ` (${stale} ok_stale)` : ''}`);
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(REGISTRY_PATH, JSON.stringify(registry, null, 2));
  const md = ['# Feed validation report', '', `Generated: ${new Date().toISOString()}`, ''];
  // Report every category in the registry — a single --category run must not
  // truncate the report (the JSON keeps prior categories via the merge above).
  for (const cat of [...new Set([...cats, ...Object.keys(registry)])]) {
    const list = registry[cat] || [];
    const stale = list.filter(r => r.ok_stale).length;
    md.push(`## ${cat} (${list.filter(r => r.ok).length}/${list.length} ok${stale ? `, ${stale} ok_stale` : ''})`, '', '| URL | Ok | Status | Items | Reason |', '|---|---|---|---|---|');
    for (const r of list) md.push(`| ${r.url} | ${r.ok_stale ? 'yes (stale)' : r.ok ? 'yes' : 'no'} | ${r.status} | ${r.items} | ${r.reason || ''} |`);
    md.push('');
  }
  fs.writeFileSync(REPORT_PATH, md.join('\n'));
  console.log(`Registry: ${REGISTRY_PATH}`);
  console.log(`Report:   ${REPORT_PATH}`);
  for (const r of rows.filter(r => !r.ok)) console.log(`  DROP ${r.category} ${r.url} -> ${r.reason}`);
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
