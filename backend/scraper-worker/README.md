# RealSSA Sports Scraper Worker (Python)

Standalone, keyless, multi-source football fixture scraper. Runs on its own
Fly machine (a different crash domain and egress IP pool than the Node API),
writes to Postgres, and does nothing else. Node keeps serving reads.

## Why

The Sports page was empty at 3am because `featuredMatch` required a live
match. Five independent keyless sources now feed one reconciled `matches`
table, so the page keeps working when any one source breaks.

## Sources (ranked by usefulness)

| Source | Transport | Endpoint |
|---|---|---|
| Sofascore | JSON | `api.sofascore.com/api/v1/sport/football/scheduled-events/{date}` |
| FotMob | JSON | `www.fotmob.com/api/matches?date=YYYYMMDD` (+ `x-mas` header) |
| ESPN | JSON | `site.api.espn.com/apis/site/v2/sports/soccer/{league}/scoreboard` |
| Flashscore.mobi | HTML | `/` + `/?d=YYYY-MM-DD` |
| Soccerway | HTML | per-competition pages (`competitions.scrape_url`) |

## Politeness (see `politeness.py` / `fetcher.py`)

- Proxies rotate per request from the shared pool (`proxy:pool:v1` in Redis,
  published by Node's `proxyPoolService`; or `SCRAPER_PROXIES`).
- Random browser UA per domain from a real list.
- Jitter 0.8–2.5s between requests.
- Concurrency capped at 2 per domain.
- Every fetch cached ≥ 60s.
- On 429: exponential per-domain backoff; other sources carry the feed.

## Reconciliation

- `match_id = sha1(date|competition_slug|home_slug|away_slug)[:32]` — ours, not
  the upstream id.
- Every source's version lands in `match_observations`.
- Majority vote: 3+ agreeing = `confirmed`, 2 = `probable`, 1 = `single-source`.
- On conflict the highest-trust source wins and the disagreement is kept in
  `matches.reconciliation_notes` (a stuck 2-1 against three 3-1s is a broken
  parser you want to see).
- `source_accuracy` tracks wins/losses per source and demotes a source that
  keeps losing consensus (`weight` feeds the conflict tiebreak).

## Teams

`teams` (canonical names + self-hosted crest URL), `team_aliases` (per-source).
Seed: `python seed_teams.py` (top clubs + common aliases). The tail is fuzzy
matched on trigram similarity; below threshold lands in the review queue
(`needs_review = true`).

## Crests

`crests.py` downloads an upstream logo once, hashes the bytes into a
cache-busting filename `crests/<slug>-<hash>.png`, PUTs it to R2, and stores
the CDN URL on the team row. Nothing hotlinks upstream.

## Run

```bash
cp .env.example .env   # fill DATABASE_URL, REDIS_URL, R2 creds
pip install -r requirements.txt
python seed_teams.py   # once
python main.py         # loops: scrape / reconcile (60s) / standings / crests
python dashboard.py    # per-source accuracy report
```

Deploy: `fly deploy -c fly.toml` (from this directory).
