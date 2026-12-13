const test = require('node:test');
const assert = require('node:assert/strict');

const { rankTrending, scoreMomentum } = require('../../api/trending.js');

test('trending momentum rewards cross-region and cross-source coverage', () => {
  const now = Date.parse('2026-12-13T12:00:00.000Z');
  const ranked = rankTrending([
    { title: 'Fresh local report', country: 'Nigeria', source_name: 'One Desk', published_at: '2026-12-13T10:00:00.000Z' },
    { title: 'Fresh local report', country: 'Ghana', source_name: 'Second Desk', published_at: '2026-12-13T09:30:00.000Z' },
    { title: 'Newer unrelated headline', country: 'Nigeria', source_name: 'One Desk', published_at: '2026-12-13T11:45:00.000Z' },
  ], now);

  assert.equal(ranked[0].clusterSize, 2);
  assert.equal(ranked[0].regionCount, 2);
  assert.equal(ranked[0].sourceCount, 2);
  assert.ok(ranked[0].momentumScore > ranked[1].momentumScore);
});

test('momentum remains bounded and freshness-sensitive', () => {
  const now = Date.parse('2026-12-13T12:00:00.000Z');
  const fresh = scoreMomentum({ published_at: '2026-12-13T11:00:00.000Z' }, now);
  const old = scoreMomentum({ published_at: '2026-12-10T12:00:00.000Z' }, now);
  assert.ok(fresh > old);
  assert.ok(Number.isFinite(fresh));
});