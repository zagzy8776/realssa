const { test } = require('node:test');
const assert = require('node:assert/strict');
const { attachArticleToStoryCluster } = require('../services/storyClustering.cjs');

function mockPool(responses) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next || { rows: [], rowCount: 0 };
    }
  };
}

test('links a new publisher article to a matching recent cluster', async () => {
  const pool = mockPool([
    { rows: [{ id: '12', canonical_title: 'Super Eagles reach AFCON final', normalized_title: 'super eagles reach afcon final' }] },
    { rows: [{ article_id: 99 }] }
  ]);
  const result = await attachArticleToStoryCluster(pool, {
    articleId: 99,
    title: 'The Super Eagles reach the AFCON final!',
    category: 'sports'
  });
  assert.equal(result.clusterId, '12');
  assert.equal(result.linked, true);
  assert.equal(result.matchedExisting, true);
  assert.equal(pool.calls.length, 2);
});

test('creates a new cluster when no suitable recent story exists', async () => {
  const pool = mockPool([
    { rows: [] },
    { rows: [{ id: '33' }] },
    { rows: [{ article_id: 101 }] }
  ]);
  const result = await attachArticleToStoryCluster(pool, {
    articleId: 101,
    title: 'Central bank announces new monetary policy',
    category: 'business'
  });
  assert.equal(result.clusterId, '33');
  assert.equal(result.matchedExisting, false);
  assert.equal(pool.calls.length, 3);
});

test('does not double-link an article already assigned to a cluster', async () => {
  const pool = mockPool([
    { rows: [{ id: '12', canonical_title: 'Nigeria election results', normalized_title: 'nigeria election results' }] },
    { rows: [] }
  ]);
  const result = await attachArticleToStoryCluster(pool, {
    articleId: 99,
    title: 'Nigeria election results',
    category: 'politics'
  });
  assert.equal(result.linked, false);
  assert.equal(pool.calls.length, 2);
});

test('rejects calls without a database pool or article ID', async () => {
  await assert.rejects(() => attachArticleToStoryCluster(null, { articleId: 1, title: 'Headline' }));
  await assert.rejects(() => attachArticleToStoryCluster(mockPool([]), { title: 'Headline' }));
});
