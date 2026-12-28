/**
 * Tests for tvFeedMatcher — signing, verification, matching, and crawlers.
 * Uses node:test (project convention for backend services).
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const {
  signStreamUrl, verifyStreamToken, signFeed, verifyFeedSignature,
  buildLiveSportsFeed, getLiveSportsFeed, startTvFeedScheduler,
  mergeCrawledEvents, fixtureKey, hasValue,
  _test,
} = require('../services/tvFeedMatcher');

const { normalizeTeam, fuzzyMatch } = _test;

// ═══════════════════════════════════════════════════════════════════════════
//  1. HMAC Signing & Tamper-Proof Verification
// ═══════════════════════════════════════════════════════════════════════════
describe('signStreamUrl / verifyStreamToken', () => {
  test('signs a URL and the token verifies successfully', () => {
    const signed = signStreamUrl('https://cdn.example/live.m3u8', 'match-42', 'sofascore');
    assert.ok(signed.url, 'URL must be preserved');
    assert.ok(signed.sig, 'Signature must exist');
    assert.ok(signed.expiry, 'Expiry must exist');
    assert.ok(signed.token.includes('.'), 'Token must be sig.expiry format');
    assert.ok(verifyStreamToken(signed.token, signed.url, 'match-42', 'sofascore'),
      'Fresh token must verify');
  });

  test('tampered URL fails verification', () => {
    const signed = signStreamUrl('https://cdn.example/live.m3u8', 'match-42', 'sofascore');
    const ok = verifyStreamToken(signed.token, 'https://EVIL.example/live.m3u8', 'match-42', 'sofascore');
    assert.equal(ok, false, 'Changed URL must not verify');
  });

  test('tampered matchId fails verification', () => {
    const signed = signStreamUrl('https://cdn.example/live.m3u8', 'match-42', 'sofascore');
    assert.equal(verifyStreamToken(signed.token, signed.url, 'match-99', 'sofascore'), false);
  });

  test('tampered source fails verification', () => {
    const signed = signStreamUrl('https://cdn.example/live.m3u8', 'match-42', 'sofascore');
    assert.equal(verifyStreamToken(signed.token, signed.url, 'match-42', 'espn'), false);
  });

  test('empty/null token fails verification', () => {
    assert.equal(verifyStreamToken(null, 'url', 'id', 'src'), false);
    assert.equal(verifyStreamToken('', 'url', 'id', 'src'), false);
    assert.equal(verifyStreamToken(undefined, 'url', 'id', 'src'), false);
  });

  test('expired token fails verification', () => {
    const url = 'https://cdn.example/live.m3u8';
    const past = Date.now() - 5 * 60 * 1000; // 5 min ago
    const payload = `${url}|m1|src|${past}`;
    const crypto = require('crypto');
    const sig = crypto.createHmac('sha256', process.env.REALSSA_FEED_KEY || process.env.CRON_SECRET || 'realssa-tv-feed-2026')
      .update(payload).digest('hex').slice(0, 16);
    const token = `${sig}.${past}`;
    assert.equal(verifyStreamToken(token, url, 'm1', 'src'), false,
      'Expired token must not verify');
  });
});

describe('signFeed / verifyFeedSignature', () => {
  test('signed feed verifies', () => {
    const feed = signFeed({
      generatedAt: '2026-12-27T12:00:00Z',
      count: 3,
      matches: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    });
    assert.ok(feed.feed_signature, 'Feed must carry a signature');
    assert.ok(verifyFeedSignature(feed), 'Fresh feed must verify');
  });

  test('tampered feed fails signature', () => {
    const feed = signFeed({
      generatedAt: '2026-12-27T12:00:00Z',
      count: 2,
      matches: [{ id: 'a' }, { id: 'b' }],
    });
    feed.count = 999; // tamper
    assert.equal(verifyFeedSignature(feed), false, 'Changed count must not verify');
  });

  test('feed without signature fails', () => {
    assert.equal(verifyFeedSignature({ count: 0, matches: [] }), false);
    assert.equal(verifyFeedSignature(null), false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
//  2. Team Name Normalization & Fuzzy Matching
// ═══════════════════════════════════════════════════════════════════════════
describe('normalizeTeam', () => {
  test('lowercases, strips accents and punctuation', () => {
    assert.equal(normalizeTeam('Atlético Madrid'), 'atletico madrid');
    assert.equal(normalizeTeam('FC Barcelona'), 'fc barcelona');
  });
  test('collapses multiple spaces', () => {
    assert.equal(normalizeTeam('  Manchester   United  '), 'manchester united');
  });
  test('returns empty string for null/undefined', () => {
    assert.equal(normalizeTeam(null), '');
    assert.equal(normalizeTeam(undefined), '');
  });
});

describe('fuzzyMatch', () => {
  test('exact match scores 10', () => {
    assert.equal(fuzzyMatch('Arsenal', 'Arsenal'), 10);
  });
  test('partial match scores 5 (shared 1-word)', () => {
    assert.equal(fuzzyMatch('Manchester United', 'Manchester City'), 5);
  });
  test('strong partial match scores 8 (shared 2+ words)', () => {
    assert.equal(fuzzyMatch('Real Madrid Castilla', 'Real Madrid'), 8);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
//  3. Crawler Output Shape Validation
// ═══════════════════════════════════════════════════════════════════════════
describe('Crawler output shapes', () => {
  test('all crawlers return arrays without crashing', async () => {
    const names = ['crawlSofascore','crawlEspn','crawlStreamed','crawlRockyVideo',
      'crawlStreamFree','crawlLiveScore','crawlOneFootball','crawlSofascoreMulti'];
    for (const name of names) {
      const fn = _test[name];
      assert.ok(typeof fn === 'function', `${name} must be a function`);
      const result = await fn('football');
      assert.ok(Array.isArray(result), `${name} must return an array`);
      for (const item of result) {
        assert.ok(item.id, `${name} item must have id`);
        assert.ok(item.source, `${name} item must have source`);
      }
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
//  4. buildLiveSportsFeed Integration
// ═══════════════════════════════════════════════════════════════════════════
describe('buildLiveSportsFeed', () => {
  test('returns a signed feed with expected shape', async () => {
    const feed = await buildLiveSportsFeed({ limit: 5 });
    assert.ok(feed.generatedAt, 'Must have generatedAt');
    assert.ok(typeof feed.count === 'number', 'Must have count');
    assert.ok(Array.isArray(feed.matches), 'Must have matches array');
    assert.ok(feed.matches.length <= 5, 'Limit must be respected');
    assert.ok(feed.feed_signature, 'Must be signed');
    assert.ok(verifyFeedSignature(feed), 'Signature must verify');
    assert.ok(feed.providers.length >= 5, 'Must crawl 5+ providers');
  });

  test('each match has required fields and valid confidence', async () => {
    const feed = await buildLiveSportsFeed({ limit: 3 });
    for (const m of feed.matches) {
      assert.ok(m.id && m.event, 'Must have id and event');
      assert.equal(m.isLive, true);
      assert.equal(m.status, 'live');
      assert.ok(Array.isArray(m.directSources), 'Must have directSources');
      assert.ok(m.liveConfidence, 'Must have liveConfidence');
      assert.ok(['match','channel','generic','none'].includes(m.liveConfidence.level));
    }
  });

  test('matches are sorted by source quality (most sources first)', async () => {
    const feed = await buildLiveSportsFeed({ limit: 10 });
    for (let i = 1; i < feed.matches.length; i++) {
      const prev = (feed.matches[i-1].directSources?.length||0)*10+(feed.matches[i-1].liveConfidence?.exact?5:0);
      const curr = (feed.matches[i].directSources?.length||0)*10+(feed.matches[i].liveConfidence?.exact?5:0);
      assert.ok(prev >= curr, `Match ${i} should not outrank ${i-1}`);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
//  5. Deduplication
// ═══════════════════════════════════════════════════════════════════════════
//  6. PHASE 4 — Cross-Style Merge (the combiner)
// ═══════════════════════════════════════════════════════════════════════════
describe('fixtureKey / hasValue helpers', () => {
  test('fixtureKey is order-independent (A vs B ≡ B vs A)', () => {
    assert.equal(fixtureKey('Arsenal', 'Chelsea'), fixtureKey('Chelsea', 'Arsenal'));
    assert.equal(fixtureKey('Real Madrid', 'Barcelona'), fixtureKey('Barcelona', 'Real Madrid'));
  });

  test('fixtureKey distinguishes different pairings', () => {
    assert.notEqual(fixtureKey('Arsenal', 'Chelsea'), fixtureKey('Arsenal', 'Liverpool'));
  });

  test('hasValue rejects placeholders and nullish', () => {
    assert.equal(hasValue('Home Team'), false);
    assert.equal(hasValue('Away Team'), false);
    assert.equal(hasValue(null), false);
    assert.equal(hasValue(undefined), false);
    assert.equal(hasValue(''), false);
    assert.equal(hasValue('   '), false);
  });

  test('hasValue accepts real values', () => {
    assert.equal(hasValue('Arsenal'), true);
    assert.equal(hasValue('2-1'), true);
    assert.equal(hasValue(0), true);
    assert.equal(hasValue(NaN), false);
  });
});

describe('mergeCrawledEvents (cross-style merge)', () => {
  test('merges the same fixture from two sources into one', () => {
    const merged = mergeCrawledEvents([
      { id: 'a', home: 'Arsenal', away: 'Chelsea', source: 'sofascore', isLive: true },
      { id: 'b', home: 'Arsenal', away: 'Chelsea', source: 'espn', isLive: true },
    ]);
    assert.equal(merged.length, 1);
    assert.deepEqual(merged[0]._sources.sort(), ['espn', 'sofascore']);
  });

  test('keeps the best crest from whichever source has it', () => {
    const merged = mergeCrawledEvents([
      { id: 'a', home: 'Arsenal', away: 'Chelsea', homeCrest: null, awayCrest: null, source: 'sofascore' },
      { id: 'b', home: 'Arsenal', away: 'Chelsea', homeCrest: 'https://c.test/57.png', awayCrest: 'https://c.test/61.png', source: 'espn' },
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].homeCrest, 'https://c.test/57.png');
    assert.equal(merged[0].awayCrest, 'https://c.test/61.png');
  });

  test('keeps the score from a source that has it', () => {
    const merged = mergeCrawledEvents([
      { id: 'a', home: 'Arsenal', away: 'Chelsea', score: null, source: 'sofascore' },
      { id: 'b', home: 'Arsenal', away: 'Chelsea', score: '2-1', source: 'espn' },
    ]);
    assert.equal(merged[0].score, '2-1');
  });

  test('keeps the embed URL from a source that has it', () => {
    const merged = mergeCrawledEvents([
      { id: 'a', home: 'Arsenal', away: 'Chelsea', embedUrl: null, source: 'sofascore' },
      { id: 'b', home: 'Arsenal', away: 'Chelsea', embedUrl: 'https://embed.test/x', source: 'streamed' },
    ]);
    assert.equal(merged[0].embedUrl, 'https://embed.test/x');
  });

  test('reversed team order still merges (B vs A ≡ A vs B)', () => {
    const merged = mergeCrawledEvents([
      { id: 'x', home: 'Chelsea', away: 'Arsenal', source: 'livescore' },
      { id: 'y', home: 'Arsenal', away: 'Chelsea', source: 'espn' },
    ]);
    assert.equal(merged.length, 1);
    assert.deepEqual(merged[0]._sources.sort(), ['espn', 'livescore']);
  });

  test('reversed source swaps crests so each team keeps its own logo', () => {
    const merged = mergeCrawledEvents([
      { id: 'x', home: 'Chelsea', away: 'Arsenal', homeCrest: null, awayCrest: null, source: 'livescore' },
      {
        id: 'y', home: 'Arsenal', away: 'Chelsea',
        homeCrest: 'https://c.test/57.png', awayCrest: 'https://c.test/61.png',
        source: 'espn',
      },
    ]);
    assert.equal(merged.length, 1);
    // Kept orientation is Chelsea (home) vs Arsenal (away) — the ESPN row is
    // reversed, so its home crest (Arsenal) must land on the away slot.
    assert.equal(merged[0].homeCrest, 'https://c.test/61.png');
    assert.equal(merged[0].awayCrest, 'https://c.test/57.png');
  });

  test('reversed source swaps scores so the scoreline matches the kept orientation', () => {
    const merged = mergeCrawledEvents([
      { id: 'x', home: 'Chelsea', away: 'Arsenal', score: null, source: 'livescore' },
      { id: 'y', home: 'Arsenal', away: 'Chelsea', score: '2-1', homeScore: 2, awayScore: 1, source: 'espn' },
    ]);
    assert.equal(merged[0].score, '1-2');
    assert.equal(merged[0].homeScore, 1);
    assert.equal(merged[0].awayScore, 2);
  });

  test('does not overwrite an existing crest with a later empty one', () => {
    const merged = mergeCrawledEvents([
      { id: 'a', home: 'Arsenal', away: 'Chelsea', homeCrest: 'https://c.test/57.png', source: 'espn' },
      { id: 'b', home: 'Arsenal', away: 'Chelsea', homeCrest: null, source: 'sofascore' },
    ]);
    assert.equal(merged[0].homeCrest, 'https://c.test/57.png');
  });

  test('marks live when ANY source says live', () => {
    const merged = mergeCrawledEvents([
      { id: 'a', home: 'Arsenal', away: 'Chelsea', isLive: false, source: 'sofascore' },
      { id: 'b', home: 'Arsenal', away: 'Chelsea', isLive: true, source: 'espn' },
    ]);
    assert.equal(merged[0].isLive, true);
  });

  test('events with no teams fall back to title-key dedup', () => {
    const merged = mergeCrawledEvents([
      { id: 'a', title: 'Sky Sports F1 Live', home: null, away: null, source: 'espn' },
      { id: 'b', title: 'Sky Sports F1 Live', home: null, away: null, source: 'rocky' },
    ]);
    assert.equal(merged.length, 1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
//  7. fuzzyMatch edge cases (moved out of the dedup describe block)
// ═══════════════════════════════════════════════════════════════════════════
describe('fuzzyMatch edge cases', () => {
  test('no match scores 0', () => {
    assert.equal(fuzzyMatch('Chelsea', 'Bayern Munich'), 0);
  });
  test('empty strings score 0', () => {
    assert.equal(fuzzyMatch('', 'Arsenal'), 0);
    assert.equal(fuzzyMatch(null, undefined), 0);
  });
  test('short tokens (< 3 chars) are ignored', () => {
    assert.equal(fuzzyMatch('FC Barcelona', 'CD Lokomotiv'), 0);
  });
});