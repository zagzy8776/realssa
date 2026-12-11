# RealSSA distributed free-tier architecture and migration plan

## Objective

Build a resilient global news ingestion and publishing system that can grow beyond the limits of one Northflank service or one free-tier provider. The system must continue serving the live site during migration, avoid duplicate articles, and make source coverage measurable.

This plan intentionally does not promise millions of newly fetched and permanently stored articles per day on free plans. Free quotas are finite and change. The architecture must measure throughput, apply backpressure, prioritize useful stories, and make later provider changes possible without rewriting ingestion.

## Current repository findings (main branch audit)

- `backend/data/world_feeds.json` contains a configured country registry, but configured URLs are not proof of active feeds or stored coverage.
- The ingestion service rotates only a subset of country categories per cycle. A country can therefore exist in the registry without being fetched on every cycle.
- `backend/services/queue.service.js` is a SQLite polling queue, not BullMQ/Redis-backed durable distributed processing.
- Article deduplication currently mixes URL-hash and story-hash conflict targets; the in-memory recent-hash check is not a substitute for database unique constraints.
- Existing feed health is partly tracked by URL, but quarantine/failure handling also uses category-level state. The target is per-source health.
- The enrichment cycle processes only a small batch and does not currently use a summary rewrite fingerprint to skip unchanged content.
- `backend/server.js` imports `runMigrations` from `backend/worker.js`, but worker.js currently exports only `start` and invokes `start()` at module load. This causes an unintended worker startup on API import and leaves the imported migration function undefined.
- Runtime logs and service availability on Northflank have not been independently verified from this repository audit. No production database migration should begin until a full backup and restore test are available.

## Target service responsibilities

| Layer | Initial candidate | Responsibility |
|---|---|---|
| Edge/API routing and cache | Cloudflare Workers | Cache public feeds, route requests, lightweight scheduled dispatch |
| Durable work queue | Cloudflare Queues | Feed batches, article processing, retries and dead-letter routing |
| Primary relational store | Neon PostgreSQL (new account/project) | Articles, sources, country/category mapping, health, dedupe keys and job state |
| Media storage | Cloudflare R2 | Cached article images and generated thumbnails |
| Existing application runtime | Northflank | Existing API until a measured split is ready |
| Optional short-lived cache | Existing Redis/free Redis only if quota permits | Cache and coordination, not the only durable job store |
| Search | PostgreSQL full-text initially | Avoid introducing a second search service before article volume justifies it |

Provider quotas must be checked in the user's actual account before deployment. Do not assume free-tier availability, region, sleeping behavior, or quota from marketing pages.

## Processing pipeline

1. Discover and validate sources; record country, publisher, language, categories, license/terms notes, and last validation.
2. Schedule due sources fairly. Do not fetch only six country buckets forever; rotate across every enabled country and prioritize feeds by freshness, reliability, and reader demand.
3. Dispatch bounded feed-batch jobs.
4. Fetch with per-host concurrency limits, timeouts, conditional requests (ETag/Last-Modified), and SSRF protection.
5. Normalize metadata and canonicalize URLs.
6. Insert with database-enforced unique URL identity; separately cluster near-duplicate stories across publishers.
7. Store article metadata and permitted excerpts. Do not assume full-text republication is permitted.
8. Queue image caching and enrichment separately; failures must not block ingestion.
9. Generate summaries only when content changes, using a deterministic rewrite fingerprint.
10. Publish to category/country feeds and search indexes; record stage-level metrics.

## Required database invariants

- Unique canonical URL hash for an article URL.
- Separate content/story fingerprint for cross-publisher duplicate detection.
- Summary rewrite fingerprint plus model/prompt version.
- Per-source status: consecutive failures, last success, last error, next due time, disabled timestamp and operator override.
- Job idempotency key and bounded attempts.
- Every stage safe to retry without duplicating records or repeating expensive AI work.
- Retention and archival policy; large historical datasets should be partitioned/archived rather than allowing unbounded hot-table growth.

## Queue policy

- Separate queues by work type: source fetch, article normalize/store, media, enrichment, and indexing.
- Bounded concurrency and per-host rate limits.
- Retry transient failures with exponential backoff and jitter.
- Permanent failures go to a dead-letter queue.
- Track attempts and last error. Do not mark jobs complete until durable side effects succeed.
- Free queue quotas are a hard throughput limit; batch messages where safe and use a database-backed outbox so a queue outage cannot lose work.

## Rollout phases

### Phase 0 — protect and measure
- Verify the current production database and create an export/backup.
- Restore that backup into a separate test database.
- Capture article counts, per-country counts, per-category counts, source health, indexes, table sizes and ingestion rate.
- Add no destructive schema changes.

### Phase 1 — repair existing foundations
- Fix worker module side effects and migration export.
- Standardize article URL idempotency and verify unique indexes against existing duplicates.
- Make feed health source-specific.
- Replace country-category starvation with fair source scheduling.
- Add summary rewrite fingerprints.
- Add ingestion metrics and make API database failures observable.

### Phase 2 — provision distributed free-tier services
- Create Neon project only after user supplies the new connection details through a secure secret-management flow.
- Create Cloudflare Queue(s), consumer Worker, R2 bucket and bindings.
- Keep credentials in Northflank/Cloudflare secrets; never commit them.
- Test queue retry, duplicate delivery, dead-letter behavior, and R2 access.

### Phase 3 — shadow and cut over
- Run the new ingestion pipeline in shadow mode against a separate database/schema.
- Compare per-country source success, new unique articles, duplicate rate, latency, errors and storage growth.
- Only cut over after restore and rollback tests pass.
- Keep old database read-only and available through a defined rollback window.

### Phase 4 — scale by evidence
- Increase source coverage and worker concurrency within provider quotas.
- Add partitioning/archive and a dedicated search index only when measured PostgreSQL query load requires it.
- Report discovered, fetched, unique, stored, enriched and published counts separately.

## Acceptance criteria

- Every configured country is either actively covered or explicitly marked as lacking validated sources.
- Each enabled source has independent health and scheduling state.
- No country is starved by a fixed small rotation.
- Re-running a fetch or job does not create duplicate articles or repeat unchanged summaries.
- Queue failures cannot silently lose work.
- The database can be restored from backup and the site can roll back without data loss beyond the documented recovery point.
- Dashboard reports actual article throughput and coverage, not registry size.
