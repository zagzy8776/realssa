const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  canonicalizeArticleUrl,
  normalizeHeadline,
  headlineSimilarity,
  createStoryClusterKey
} = require('../services/storyIdentity.cjs');

test('canonical URL removes tracking data and fragments but keeps meaningful query values', () => {
  assert.equal(
    canonicalizeArticleUrl('HTTPS://WWW.Example.com/story/?utm_source=mail&id=7&fbclid=abc#comments'),
    'https://example.com/story?id=7'
  );
});

test('canonical URL sorts meaningful query parameters deterministically', () => {
  assert.equal(
    canonicalizeArticleUrl('https://example.com/story?z=2&a=1'),
    canonicalizeArticleUrl('https://example.com/story?a=1&z=2')
  );
});

test('invalid and non-web URLs are rejected', () => {
  assert.equal(canonicalizeArticleUrl('javascript:alert(1)'), '');
  assert.equal(canonicalizeArticleUrl('not a URL'), '');
});

test('headline normalization is Unicode-aware and ignores common filler words', () => {
  assert.equal(normalizeHeadline('The CAF: Nigeria’s Super Eagles win!'), 'caf nigeria super eagles win');
});

test('similar headlines from different publishers receive a strong overlap score', () => {
  assert.ok(headlineSimilarity(
    'Nigeria Super Eagles qualify for AFCON final',
    'Super Eagles qualify for the AFCON final'
  ) >= 0.75);
});

test('cluster key is stable for punctuation and case variants', () => {
  assert.equal(createStoryClusterKey('Nigeria: Super Eagles WIN!'), createStoryClusterKey('nigeria super eagles win'));
});
