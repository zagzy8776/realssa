# Live-Validated RSS Feed Registry

> Problem: dozens of candidate feed URLs return HTML pages, 404s, or empty
> responses. Inserting those into `rss_articles` poisons the DB and wastes
> ingestion cycles. Solution: validate every candidate feed live (HTTP 200 →
> body sniff → real parse → ≥1 item) and wire **only validated feeds** into
> ingestion, with a runtime sniff as a second line of defence.

## Quick start

```bash
# Validate all candidates (sports, entertainment, leisure, education)
node backend/scripts/validateFeeds.js

# Validate one category (merges into the existing registry)
node backend/scripts/validateFeeds.js --category sports

# Tune concurrency
node backend/scripts/validateFeeds.js --concurrency 8
```

Outputs:

| File | Purpose |
|---|---|
| `backend/data/validated_feeds.json` | Machine registry: per-category rows `{url, ok, status, items, reason, …}` |
| `backend/data/validated_feeds_report.md` | Human report with drop reasons |

Latest run (2026-12-12): **already done automatically at first run of the
module — checked-in registry counts: sports 18/24, entertainment 10/14,
leisure 11/15, education 4/12.** Re-run after editing candidates.

## How validation works (`backend/services/feedValidator.js`)

`validateFeedUrl(url)` (via the SSRF-pinned `growthNetwork.request`):

1. `http_*` — non-200 status (404, 403, …) is an immediate drop.
2. `html_not_feed` — body does not start with `<rss`, `<feed`, or `<rdf:RDF`.
   This catches Cloudflare HTML challenges that return 200 with no feed.
3. `parse_failed` — `rss-parser` throws on the body.
4. `empty_feed` — parsed OK but zero items.
5. `timeout` / `network_error` — request never completed.
6. `ok` — 200 + feed-shaped body + real parse + ≥1 item.

`CANDIDATE_FEEDS` in the same module is the editable candidate list per
category. `feedKey()` normalizes URLs for dedupe (host+path, query kept).

## How the registry is consumed

`backend/services/validatedFeeds.js` loads and caches the JSON synchronously.
`mergeValidated(feeds, category)` returns **validated URLs first (deduped),
then incumbent feeds** — nothing is removed, validated feeds just lead.
Returns the incumbent list untouched if the registry is missing, the category
is unknown, or `VALIDATED_FEEDS_OFF=1` is set.

Wired into:

| Consumer | Where |
|---|---|
| Cron fast ingestion | `backend/services/cronIngestionFast.js` — `leisure`/`education` added to the rotation, runtime `sniffFeedBody()` before every insert |
| Main ingestion | `backend/services/ingestion.js` — `leisure`/`education` in `FEED_CATEGORIES`, mergeValidated + sniff before parse |
| Backend server | `backend/server.js` — `sportsFeeds`/`entertainmentFeeds`/`leisureFeeds`/`educationFeeds` wrapped in `mergeValidated(...)`; `GET /api/news/leisure`, `GET /api/news/education` (DB-first + live fallback); sniff in `fetchRSSFeeds` |
| Vercel live network | `api/news.js` — registry overlay leads each category; `leisure`/`education` added |
| Sparse refresh | `api/index.js` — `leisure`/`education` added to the allowlist |
| DB routing | `backend/config/multiDb.js` — `leisure`/`education` in the primary categories |

Frontend: routes `/leisure` and `/education` (`src/App.tsx`, reusing the
entertainment `Newssection` pattern) and header category links
(`src/components/Header.tsx`).

## Extending

1. Add candidate URLs (or new categories) to `CANDIDATE_FEEDS` in
   `backend/services/feedValidator.js`.
2. Re-run `node backend/scripts/validateFeeds.js`.
3. Commit the regenerated `backend/data/validated_feeds.json`.
4. Call `mergeValidated(list, '<category>')` where the list is consumed.
   For a new server route, follow the `makeDbFirstRoute` pattern; for a new
   frontend page, follow the `/entertainment` route in `src/App.tsx`.

## Notes / pitfalls

- `curl -sI` / HEAD alone is insufficient: Cloudflare HTML can return 200,
  some feeds 403 a HEAD request, and Content-Type is often mislabelled.
  GET body-sniff + real parse is authoritative.
- Drop reasons vary between runs (timeouts, 403s). Re-running validation is
  cheap and self-healing — `validateFeeds.js` merges single-category runs
  into the existing registry and reports every category.
- Runtime `sniffFeedBody()` runs on every live fetch, so a feed that dies
  after validation still never inserts HTML into `rss_articles`.
