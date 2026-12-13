const test = require('node:test');
const assert = require('node:assert/strict');

function filterForYouCandidates(rows, excludeIds = []) {
  const excluded = new Set(excludeIds.filter(Boolean));
  return rows.filter(row => !row.id || !excluded.has(row.id));
}

test('For You removes Home priority stories while retaining other candidates', () => {
  const result = filterForYouCandidates([
    { id: 'hero' },
    { id: 'side-1' },
    { id: 'new-story' },
    { id: 'new-story-2' },
  ], ['hero', 'side-1']);
  assert.deepEqual(result.map(row => row.id), ['new-story', 'new-story-2']);
});

test('For You refresh exclusions are deterministic for the same candidate set', () => {
  const candidates = [{ id: 'home-1' }, { id: 'fresh-1' }, { id: 'fresh-2' }];
  assert.deepEqual(
    filterForYouCandidates(candidates, ['home-1']),
    filterForYouCandidates(candidates, ['home-1'])
  );
});