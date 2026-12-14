/**
 * Offline verification for the US-league crest fallback in
 * services/sportsStreamService.js.
 *
 * Simulates the crest-less feed rows exactly as /api/sports/matches emits
 * them (RockyVideo/StreamFree fixtures with names but null crests), runs
 * mergeMatches(), and asserts every NBA/NHL/NFL row comes out with a
 * synthesized ESPN-CDN crest while unrelated rows stay untouched.
 *
 *   node backend/test_us_crest_fallback.js
 *
 * Optional: BASE=https://api.realssanews.com.ng replays the LIVE payload
 * through the same merge + enrichment and reports coverage.
 */
'use strict';

const svc = require('./services/sportsStreamService');
const { mergeMatches, enrichUsLeagueCrests, usLeagueKey, espnCrestUrl } = svc._test;

function rockyRow(id, event, home, away, league, sport, kickoff) {
  return {
    id, event, home, away, homeCrest: null, awayCrest: null,
    league, sport, kickoff, isLive: false, status: 'scheduled',
    source: 'rockyvideo', score: null, venue: null, liveDetail: null,
    exactEmbedUrl: 'https://embed.st/embed/admin/x/1',
    streamSources: [{ source: 'admin', id: 'x' }],
    directSources: [{ url: 'https://example.com/x.m3u8', quality: 'Auto', label: 'X' }],
  };
}

const fixtures = [
  rockyRow('r1', 'Ottawa Senators vs Buffalo Sabres', 'Ottawa Senators', 'Buffalo Sabres', 'NHL', 'Ice Hockey', '2026-12-14T23:00:00Z'),
  rockyRow('r2', 'Orlando Magic vs Philadelphia 76ers', 'Orlando Magic', 'Philadelphia 76ers', 'NBA', 'NBA Basketball', '2026-12-15T00:00:00Z'),
  rockyRow('r3', 'Boston Celtics vs Brooklyn Nets', 'Boston Celtics', 'Brooklyn Nets', 'NBA', 'NBA Basketball', '2026-12-15T00:30:00Z'),
  rockyRow('r4', 'Hull City vs Tottenham Hotspur', 'Hull City', 'Tottenham Hotspur', '', 'NFL American Football', '2026-12-15T00:00:00Z'),
  rockyRow('r5', 'San Francisco 49ers vs Seattle Seahawks', 'San Francisco 49ers', 'Seattle Seahawks', 'NFL', 'NFL American Football', '2026-12-15T01:00:00Z'),
  rockyRow('r6', 'Genoa vs Atalanta', 'Genoa', 'Atalanta', 'Serie A', 'Football', '2026-12-15T19:45:00Z'),
  rockyRow('r7', 'St. Louis Blues vs Vegas Golden Knights', 'St. Louis Blues', 'Vegas Golden Knights', 'NHL', 'Ice Hockey', '2026-12-15T02:00:00Z'),
];

let failures = 0;
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures++;
};

// mergeMatches tail loop calls enrichUsLeagueCrests AFTER sport/league
// correction; providers other than ESPN get empty lists here.
const merged = mergeMatches([], [], [], fixtures, []);
console.log(`merged rows: ${merged.length}`);
for (const m of merged) {
  console.log(`  ${m.event} | league=${m.league} sport=${m.sport} crest=[${m.homeCrest || 'null'} / ${m.awayCrest || 'null'}]`);
}

const byEvent = Object.fromEntries(merged.map(m => [m.event, m])) ;
check('NHL Ottawa/Buffalo crests', !!byEvent['Ottawa Senators vs Buffalo Sabres']?.homeCrest && !!byEvent['Ottawa Senators vs Buffalo Sabres']?.awayCrest, byEvent['Ottawa Senators vs Buffalo Sabres']?.homeCrest);
check('Ottawa crest is ESPN ottawa senators logo', (byEvent['Ottawa Senators vs Buffalo Sabres']?.homeCrest || '').includes('/nhl/500/ott.png'));
check('NBA Orlando/76ers crests', !!byEvent['Orlando Magic vs Philadelphia 76ers']?.homeCrest && !!byEvent['Orlando Magic vs Philadelphia 76ers']?.awayCrest);
check('mislabelled NFL Hull/Tottenham NOT given US crest', !byEvent['Hull City vs Tottenham Hotspur']?.homeCrest && !byEvent['Hull City vs Tottenham Hotspur']?.awayCrest);
check('NFL 49ers/Seahawks crests', !!byEvent['San Francisco 49ers vs Seattle Seahawks']?.homeCrest && !!byEvent['San Francisco 49ers vs Seattle Seahawks']?.awayCrest);
check('Serie A untouched', !byEvent['Genoa vs Atalanta']?.homeCrest && !byEvent['Genoa vs Atalanta']?.awayCrest);
check('St. Louis Blues (period) resolves', !!byEvent['St. Louis Blues vs Vegas Golden Knights']?.homeCrest);
check('usLeagueKey detects league', usLeagueKey({ league: 'NHL' }) === 'nhl');
check('usLeagueKey falls back to sport', usLeagueKey({ sport: 'Ice Hockey' }) === 'nhl' && usLeagueKey({ sport: 'NBA Basketball' }) === 'nba');
check('espnCrestUrl unknown team → null', espnCrestUrl('nba', 'Springfield Isotopes') === null);
check('espnCrestUrl null team → null', espnCrestUrl('nba', null) === null);
check('enrich leaves existing crests alone', enrichUsLeagueCrests({ home: 'Boston Celtics', away: 'Brooklyn Nets', homeCrest: 'keep-me', awayCrest: null, league: 'NBA' }).homeCrest === 'keep-me');

async function liveReplay() {
  const base = process.env.BASE;
  if (!base) return;
  console.log(`\n--- live replay from ${base} ---`);
  const res = await fetch(`${base}/api/sports/matches`, { headers: { Accept: 'application/json' } });
  const payload = await res.json();
  const list = payload.matches || payload;
  const mergedLive = mergeMatches([], [], [], list, []);
  let us = 0, usCrested = 0, nonUs = 0, nonUsCrested = 0;
  const stillBare = [];
  for (const m of mergedLive) {
    const hasBoth = m.homeCrest && m.awayCrest;
    if (usLeagueKey(m)) { us++; if (hasBoth) usCrested++; else stillBare.push(`${m.home} vs ${m.away}`); }
    else { nonUs++; if (hasBoth) nonUsCrested++; }
  }
  console.log(`US-league rows with both crests: ${usCrested}/${us}`);
  console.log(`non-US rows with both crests: ${nonUsCrested}/${nonUs}`);
  if (stillBare.length) {
    console.log(`still crest-less US rows (${stillBare.length}):`);
    stillBare.slice(0, 20).forEach(t => console.log(`  - ${t}`));
  }
}

liveReplay()
  .catch(e => { console.error('live replay failed:', e.message); failures++; })
  .finally(() => {
    console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL CHECKS PASSED');
    process.exit(failures ? 1 : 0);
})
