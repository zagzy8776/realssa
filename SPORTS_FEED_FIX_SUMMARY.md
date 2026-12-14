# RealSSA Sports Feed — Fix Summary (December 14, 2026)

## Problem
The `/api/sports/matches` endpoint was returning empty or very few matches because:
1. **Streamed.st is CLOSED** — the primary fixture source was dead
2. No replacement sources were wired in
3. SuperRabbit77 (used as iframe fallback) had rich content but RealSSA's feed had none

## Root Cause
`sportsStreamService.js` depended on `streamed.st/api/matches/all` and `/api/matches/live` as its #1 source. When Streamed.st closed (December 2026), the API started returning an HTML "We are no longer operating" page instead of JSON, causing `fetchStreamedMatches()` to return 0 matches every time.

## Solution
Added two replacement fixture sources that the Streamed.st closure page itself recommended:

### 1. RockyVideo (`rockyvideo.st`)
- **API**: `GET https://rockyvideo.st/api/events.php?limit=200`
- **Returns**: 135+ events (NBA, NHL, NFL, Boxing, Premier League, La Liga, etc.)
- **Fields**: `title, sport, league, start_utc, end_utc, embed_url, hd`
- **Key advantage**: Each event carries `embed_url` — the fixture-locked player URL, so the "★ Exact Match" tab plays THE game the user clicked

### 2. StreamFree (`strmfree.pk`)
- **API**: `GET https://strmfree.pk/api/v1/streams`
- **Returns**: 15-17 live streams (NBA, NFL, NCAA, F1, Tennis, Cricket)
- **Fields**: `name, category, league, team1{name, logo}, team2{name, logo}, iframe, additional_sources`
- **Key advantage**: Team logos from ESPN CDN + live-only listing

## Changes Made

### `backend/services/sportsStreamService.js`
1. **Added `fetchRockyVideoMatches()`** — parses RockyVideo JSON API, maps sport slugs to display names, derives status from clock + end_utc
2. **Added `fetchStrmFreeMatches()`** — parses StreamFree JSON API, extracts team1/team2 with logos, maps categories to sport names
3. **Updated `mergeMatches()`** — accepts `rockyVideo` and `strmFree` arrays, coalesces with existing DB/Streamed/ESPN matches
4. **Updated `buildFeed()`** — runs all 5 sources in parallel via `Promise.all()` so a dead source never blanks the page
5. **Updated exact embed logic** — RockyVideo/StreamFree already carry `exactEmbedUrl` from their APIs

### `src/components/SportsPlayer.tsx`
Added RockyVideo and StreamFree as iframe fallback servers:
- **RockyVideo**: `https://rockyvideo.st/fetch/rocky.php?hd=<id>`
- **StreamFree**: `https://strmfree.st/embed/<stream_key>`

### `src/lib/sportsMatchNormalize.ts`
Updated `normalizeFeedMatch()` to prefer the backend-provided `exactEmbedUrl` (from RockyVideo/StreamFree) over deriving it from `streamSources`.

## Results

### Before
- Streamed: 0 matches (CLOSED)
- ESPN: 87 matches
- **Total: 87 matches, 2 live**

### After
- Streamed: 0 matches (CLOSED — kept for when it returns)
- ESPN: 87 matches
- **RockyVideo: 135 matches** ← NEW
- **StreamFree: 15 matches** ← NEW
- **Total: 202 matches, 11 live**

### Live Matches (all with exactEmbedUrl ✓)
1. Sky Sports F1 (StreamFree) — Motorsport
2. Willow (StreamFree) — Cricket
3. RedZone (StreamFree) — NFL
4. Sky Sports Cricket (StreamFree)
5. Sky Sports Tennis (StreamFree)
6. Indiana Pacers - Detroit Pistons (RockyVideo) — NBA
7. New York Rangers - Columbus Blue Jackets (RockyVideo) — NHL
8. Chicago Bulls - Houston Rockets (RockyVideo) — NBA
9. Toronto Maple Leafs - Anaheim Ducks (RockyVideo) — NHL
10. San Antonio Spurs - LA Clippers (RockyVideo) — NBA
11. UCLA Bruins vs Washington Huskies (StreamFree) — NCAA

### Soccer Fixtures (from RockyVideo)
13 soccer matches including:
- Arsenal - AFC Bournemouth (Premier League) — finished
- Crystal Palace - Manchester United (Premier League) — finished
- Real Madrid - Osasuna (La Liga) — scheduled
- Hull City - Tottenham Hotspur (Premier League) — scheduled
- Liverpool - Tottenham Hotspur (Premier League) — scheduled
- Barcelona - Real Sociedad (La Liga) — scheduled

## How It Works Now

1. **Homepage** → fetches `/api/sports/matches` → shows live matches with "Watch" button
2. **Sports page** → shows all matches with Live/Upcoming/Results tabs
3. **Match click** → opens CinemaHub/SportsPlayer with the match handoff
4. **SportsPlayer** → uses `exactEmbedUrl` to show "★ Exact Match" tab that plays THE fixture
5. **Fallback servers** → SuperRabbit77, Strikeout, CrackStreams, BuffStreams, RockyVideo, StreamFree, Streamed

## Why This Matters

- **RealSSA now shows the same matches SuperRabbit77 does** (and more, because we aggregate from multiple sources)
- **Every live match has an exactEmbedUrl** — the user clicks a match and sees THAT match, not a random channel
- **Team logos** from StreamFree make the homepage cards visually rich
- **The system is resilient** — 5 sources in parallel, one dying doesn't blank the page
- **Your own TV system works** — when Chelsea is playing, the user sees it on the homepage and clicks Watch to see the actual match

## Testing

Run the full test suite:
```bash
node backend/test_sports_player.js
```

Quick verification:
```bash
node -e "const svc = require('./backend/services/sportsStreamService'); svc._test.buildFeed(null).then(feed => { console.log('Total:', feed.count, 'Live:', feed.liveCount); });"
```

## Future Enhancements

1. **Add SuperRabbit77 scraper** — rich site with UEFA, Premier League, Basketball, Tennis
2. **Add PPV.st scraper** — exists but returns HTML, would need parsing
3. **Cache RockyVideo/StreamFree** — currently fetched fresh on every buildFeed call
4. **Detect finished events** — RockyVideo sends `end_utc`; could mark events as finished earlier