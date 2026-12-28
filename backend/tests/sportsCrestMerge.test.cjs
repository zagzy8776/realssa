/**
 * Regression tests for the sports fixture crest pairing.
 *
 * Homepage / Sports / TV all render two crests per fixture card. A crest may
 * come from a source that lists the same fixture in the OPPOSITE home/away
 * order (ESPN vs RockyVideo vs StreamFree disagree on which side is home).
 * If the merge copies the crests straight over, each team ends up wearing
 * its opponent's badge ("Chelsea showing the opponent's logo").
 *
 * Run: node --test backend/tests/sportsCrestMerge.test.cjs
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { _test } = require('../services/sportsStreamService');

const { mergeMatches } = _test;

const ARSENAL_CREST = 'https://a.espncdn.com/i/teamlogos/soccer/500/57.png';
const CHELSEA_CREST = 'https://a.espncdn.com/i/teamlogos/soccer/500/61.png';

describe('mergeMatches — crest pairing across sources', () => {
  const kickoff = new Date(Date.now() + 3600_000).toISOString();

  test('an alt source (Rocky/StreamFree) in reversed order swaps its crests', () => {
    const dbRow = {
      id: 'db:1', event: 'Arsenal vs Chelsea', sport: 'Football', league: 'Premier League',
      home: 'Arsenal', away: 'Chelsea', homeCrest: null, awayCrest: null,
      kickoff, isLive: false, status: 'scheduled', score: null, source: 'db',
    };
    const altSwapped = {
      id: 'strmfree:x', event: 'Chelsea vs Arsenal', sport: 'Football', league: 'Premier League',
      home: 'Chelsea', away: 'Arsenal',
      homeCrest: CHELSEA_CREST, awayCrest: ARSENAL_CREST,
      kickoff, isLive: false, status: 'scheduled', source: 'strmfree',
    };
    const merged = mergeMatches([], [dbRow], [], [], [altSwapped]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].home, 'Arsenal');
    assert.equal(merged[0].homeCrest, ARSENAL_CREST);
    assert.equal(merged[0].away, 'Chelsea');
    assert.equal(merged[0].awayCrest, CHELSEA_CREST);
  });

  test('an ESPN row in reversed order swaps its crests onto the kept fixture', () => {
    const rockyRow = {
      id: 'rocky:1', event: 'Arsenal vs Chelsea', sport: 'Football', league: 'Premier League',
      home: 'Arsenal', away: 'Chelsea', homeCrest: null, awayCrest: null,
      kickoff, isLive: false, status: 'scheduled', source: 'rockyvideo',
    };
    const espnSwapped = {
      id: 'espn:1', event: 'Chelsea vs Arsenal', sport: 'Football', league: 'Premier League',
      home: 'Chelsea', away: 'Arsenal',
      homeCrest: CHELSEA_CREST, awayCrest: ARSENAL_CREST,
      kickoff, isLive: false, status: 'scheduled', source: 'espn',
    };
    const merged = mergeMatches([], [], [espnSwapped], [rockyRow], []);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].home, 'Arsenal');
    assert.equal(merged[0].homeCrest, ARSENAL_CREST);
    assert.equal(merged[0].away, 'Chelsea');
    assert.equal(merged[0].awayCrest, CHELSEA_CREST);
  });

  test('same-orientation sources keep their crests as-is', () => {
    const dbRow = {
      id: 'db:2', event: 'Arsenal vs Chelsea', sport: 'Football', league: 'Premier League',
      home: 'Arsenal', away: 'Chelsea', homeCrest: null, awayCrest: null,
      kickoff, isLive: false, status: 'scheduled', score: null, source: 'db',
    };
    const sameOrder = {
      id: 'espn:2', event: 'Arsenal vs Chelsea', sport: 'Football', league: 'Premier League',
      home: 'Arsenal', away: 'Chelsea',
      homeCrest: ARSENAL_CREST, awayCrest: CHELSEA_CREST,
      kickoff, isLive: false, status: 'scheduled', source: 'espn',
    };
    const merged = mergeMatches([], [dbRow], [sameOrder], [], []);
    assert.equal(merged[0].homeCrest, ARSENAL_CREST);
    assert.equal(merged[0].awayCrest, CHELSEA_CREST);
  });
});
