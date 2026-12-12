const test = require('node:test');
const assert = require('node:assert/strict');
const { parseInsights, MIN_SOURCE_WORDS, MAX_SOURCE_CHARS } = require('../services/articleInsights.cjs');

test('rejects malformed and incomplete model output', () => {
  assert.equal(parseInsights('not json'), null);
  assert.equal(parseInsights(JSON.stringify({ summary: 'Too short.' })), null);
});

test('normalizes valid explainer fields and bounds list sizes', () => {
  const result = parseInsights(JSON.stringify({
    summary: 'This report explains a confirmed development and identifies the people and institutions involved. It keeps the account limited to what the supplied source actually states.',
    keyFacts: Array.from({ length: 9 }, (_, i) => `Fact ${i}`),
    whyItMatters: 'The report says the decision affects the named programme.',
    unknowns: ['The report does not state when implementation begins.'],
    timeline: [{ date: 'Monday', event: 'The announcement was made.' }, { date: 42, event: 'Ignored date type.' }],
    entities: [{ name: 'Example Agency', type: 'organization' }, { name: 'Unknown', type: 'made-up' }],
  }));
  assert.ok(result);
  assert.equal(result.keyFacts.length, 6);
  assert.equal(result.timeline.length, 1);
  assert.equal(result.entities[1].type, 'other');
});

test('exports bounded source requirements', () => {
  assert.equal(MIN_SOURCE_WORDS, 80);
  assert.equal(MAX_SOURCE_CHARS, 12000);
});
