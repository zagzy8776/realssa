/**
 * Product-fix regression tests:
 *   • obscurity layer — no upstream host/source leaks from the API
 *   • fetchDbMatches — the widened window + reconciled crest columns
 *
 * Run: node --test backend/tests/sportsObscurity.test.cjs
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { _test } = require('../services/sportsStreamService');

const { stripUpstreamMatch, proxiedCrestUrl, isSafeCrestUrl, fetchDbMatches } = _test;

describe('obscurity layer — nothing leaks the origin', () => {
  test('strips the source field and adds our RealSSA label', () => {
    const m = { id: 'x', home: 'A', away: 'B', source: 'sofascore', streamSource: 'strmfree', streamId: '123' };
    const out = stripUpstreamMatch(m);
    assert.equal(out.source, undefined);
    assert.equal(out.streamSource, undefined);
    assert.equal(out.streamId, undefined);
    assert.equal(out.sourceLabel, 'RealSSA');
  });

  test('rewrites an upstream crest to our own image route', () => {
    const out = stripUpstreamMatch({
      id: 'x', homeCrest: 'https://api.sofascore.com/api/v1/team/1/image',
      awayCrest: 'https://a.espncdn.com/i/teamlogos/soccer/500/57.png',
    });
    assert.ok(out.homeCrest.startsWith('/api/sports/crest?u='));
    assert.ok(out.awayCrest.startsWith('/api/sports/crest?u='));
    // The upstream host is encoded inside the query, never a direct img src host.
    assert.ok(!/^https?:\/\//.test(out.homeCrest));
  });

  test('leaves self-hosted crests untouched', () => {
    const safe = 'https://realssanews.com.ng/crests/arsenal-abc.png';
    assert.equal(isSafeCrestUrl(safe), true);
    assert.equal(proxiedCrestUrl(safe), safe);
    const r2 = 'https://realssanews.com.ng/crests/x.png';
    assert.equal(proxiedCrestUrl(r2), r2);
  });
});

describe('fetchDbMatches — widened window supplies the 3am page', () => {
  test('reads live + today + tomorrow + yesterday and surfaces crests', async () => {
    const sql = [];
    const pool = { query: async (q) => { sql.push(q); return { rows: [{
      provider_match_id: 'p1', match_id: 'mid1', competition_name: 'Premier League',
      home_team_name: 'Arsenal', away_team_name: 'Chelsea',
      home_team_crest: null, away_team_crest: null,
      crest_home: 'https://realssanews.com.ng/crests/arsenal-1.png',
      crest_away: 'https://realssanews.com.ng/crests/chelsea-2.png',
      status: 'scheduled', minute: null, home_score: null, away_score: null,
      kickoff_at: new Date(Date.now() + 3600e3).toISOString(),
      source: 'sofascore', consensus: 'confirmed', live_detail: null, venue: null,
    }] }; } };
    const rows = await fetchDbMatches(pool);
    assert.match(sql[0], /INTERVAL '30 hours'/);
    assert.match(sql[0], /INTERVAL '54 hours'/);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].homeCrest, 'https://realssanews.com.ng/crests/arsenal-1.png');
    assert.equal(rows[0].consensus, 'confirmed');
  });
});
