/**
 * Unit tests for the video "smartness" layer — fixtureSourceResolver.
 * Stubs the network-touching deps via require.cache so it tests the ranking:
 *   • HLS-first, fixture-locked (exact/event) ahead of channel/generic
 *   • fresh signed strmfree manifest is included and ranked first
 *   • dedupes duplicate URLs
 *
 * Run: node --test backend/tests/fixtureStreams.test.cjs
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SVC = path.join(__dirname, '..', 'services');

function stub(moduleRel, exports) {
  const full = require.resolve(path.join(SVC, moduleRel));
  require.cache[full] = { id: full, filename: full, loaded: true, exports };
}

function fresh() {
  const resolverPath = require.resolve(path.join(SVC, 'fixtureSourceResolver.js'));
  delete require.cache[resolverPath];
  return require(resolverPath);
}

describe('fixtureSourceResolver — ordering', () => {
  test('fresh signed strmfree is ranked first; channel embeds deduped', async () => {
    // Stub redis (no-op cache) so every call recomputes.
    stub('redisService', { getCached: async () => null, setCached: async () => {} });

    // Stub match-sources: returns an embed + a channel ladder.
    stub('sportsStreamService.js', {
      getMatchSources: async () => ({
        exactEmbedUrl: 'https://strmfree.pk/embed/soccer/game1080p',
        exactServers: [{ url: 'https://strmfree.pk/embed/soccer/game1080p' }],
        eventEmbeds: [{ url: 'https://strmfree.pk/embed/soccer/game1080p' }],
        directSources: [
          { url: 'https://cdn.example/channel-a/index.m3u8', label: 'Channel A', sourceTier: 'channel' },
          { url: 'https://cdn.example/channel-b/index.m3u8', label: 'Channel B', sourceTier: 'team' },
        ],
      }),
      _test: { resolveRockyVideoStream: async () => [] },
    });

    // Stub strmfree resolver: returns a FRESH signed url.
    stub('strmfreeResolver.js', {
      resolveStrmfreeStream: async () => ({ url: 'https://strmfree.st/live-cdn/game1080p/index.m3u8?_t=1&_e=999' }),
    });

    const { resolveFixtureStreams } = fresh();
    const out = await resolveFixtureStreams({
      home: 'Arsenal', away: 'Chelsea', kickoff: '2026-01-01T15:00:00Z',
      existing: [{ url: 'https://cdn.example/channel-a/index.m3u8', label: 'dup' }],
    });

    assert.ok(out.directSources.length >= 2, 'should return a ladder');
    // Fresh signed strmfree must be FIRST.
    assert.match(out.directSources[0].url, /strmfree\.st\/live-cdn/);
    assert.equal(out.directSources[0].exact, true);
    // No duplicate URLs.
    const urls = out.directSources.map(s => s.url);
    assert.equal(urls.length, new Set(urls).size);
  });

  test('HLS-first when only non-HLS + HLS present', async () => {
    stub('redisService', { getCached: async () => null, setCached: async () => {} });
    stub('sportsStreamService.js', {
      getMatchSources: async () => ({
        directSources: [
          { url: 'https://cdn.example/stream.mp4', label: 'mp4', sourceTier: 'channel' },
          { url: 'https://cdn.example/live/index.m3u8', label: 'hls', sourceTier: 'channel' },
        ],
      }),
      _test: { resolveRockyVideoStream: async () => [] },
    });
    stub('strmfreeResolver.js', { resolveStrmfreeStream: async () => null });

    const { resolveFixtureStreams } = fresh();
    const out = await resolveFixtureStreams({ home: 'X', away: 'Y', kickoff: '2026-02-02T12:00:00Z' });
    const firstHls = out.directSources.findIndex(s => /\.m3u8/i.test(s.url));
    const firstNonHls = out.directSources.findIndex(s => !/\.m3u8/i.test(s.url));
    assert.ok(firstHls === 0 || firstNonHls === -1 || firstHls < firstNonHls);
  });
});
