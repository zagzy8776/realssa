/**
 * Unit tests for the de-LLM'd bots + room-bot engine (no DB, no network).
 * Run: node --test backend/tests/botsDeLlm.test.cjs
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const intents = require('../services/commentBotIntents');
const starters = require('../services/starterTemplates');
const { generatePersonas } = require('../services/roomBots/personas');
const { composeLine } = require('../services/roomBots/fragments');
const { runArgument, CLAIM_TYPES } = require('../services/roomBots/argumentEngine');
const { TimingController } = require('../services/roomBots/timing');
const { PersonaState } = require('../services/roomBots/stateMachine');

const ARTICLE = {
  title: 'Super Eagles beat Ghana in Abuja',
  category: 'sports',
  source_name: 'SuperSport',
  published_at: '2026-01-01T15:00:00Z',
  external_link: 'https://example.test/story',
  ai_summary: 'Nigeria won 2-1 in a friendly.',
};

describe('@RealSSA_Bot keyword router (no LLM)', () => {
  test('routes a known intent and answers from columns', () => {
    const m = intents.matchIntent('where is the original link');
    assert.equal(m.id, 'original_link');
    const ans = intents.buildAnswer(m.answer, ARTICLE);
    assert.match(ans, /https:\/\/example\.test\/story/);
  });

  test('category + published answers read the row', () => {
    assert.match(intents.buildAnswer('category', ARTICLE), /sports/);
    const pub = intents.buildAnswer('published', ARTICLE);
    assert.ok(pub.length > 5);
  });

  test('unmatched falls back to the one canned line', () => {
    assert.equal(intents.matchIntent('zzzz qqqq'), null);
    assert.equal(intents.buildAnswer('nope', ARTICLE), intents.CANNED_FALLBACK);
  });

  test('are-you-ai disclosure', () => {
    const m = intents.matchIntent('are you a bot');
    assert.equal(m.id, 'are_you_ai');
    assert.match(intents.buildAnswer(m.answer, ARTICLE), /automated/i);
  });
});

describe('discussion-starter template bank (no LLM)', () => {
  test('sports gets a sports template with the entity slotted in', () => {
    const { text, key } = starters.buildStarter('Super Eagles beat Ghana in Abuja', 'sports', () => 0.1);
    assert.equal(key, 'sports');
    assert.ok(text.length > 5);
    assert.ok(!text.includes('{entity}'));
  });

  test('de-dupes across variants via the index', () => {
    const a = starters.buildStarter('Arsenal win', 'sports', () => 0.0);
    const b = starters.buildStarter('Arsenal win', 'sports', () => 0.99);
    assert.notEqual(a.index, b.index);
  });

  test('unknown category falls back to default', () => {
    assert.equal(starters.categoryKey('mystery'), 'default');
  });
});

describe('persona generator', () => {
  test('deterministic per match id and includes one wrong-one', () => {
    const a = generatePersonas('m1', { count: 8 });
    const b = generatePersonas('m1', { count: 8 });
    assert.deepEqual(a, b);
    assert.equal(a.filter(p => p.is_wrong_one).length, 1);
    assert.ok(a.every(p => p.archetype && p.typing_style));
  });
});

describe('fragment composer', () => {
  const state = { home_team: 'Nigeria', away_team: 'Ghana', home_score: 2, away_score: 1, minute: 67 };
  const persona = { archetype: 'superfan', beat: 'goal-for', style: 'proper', typoRate: 0, emojiSet: [] };

  test('fills slots from match_state (never says a wrong score)', () => {
    for (let i = 0; i < 20; i++) {
      const line = composeLine(persona, state, Math.random);
      assert.ok(!/\{[a-z]+\}/.test(line), `unfilled slot in: ${line}`);
    }
  });

  test('produces varied lines', () => {
    const set = new Set();
    for (let i = 0; i < 30; i++) set.add(composeLine(persona, state, Math.random));
    assert.ok(set.size > 3);
  });
});

describe('argument engine', () => {
  const state = { home_team: 'Nigeria', away_team: 'Ghana', home_score: 1, away_score: 1, minute: 40 };
  test('3 rounds + a settle, capped', () => {
    const lines = runArgument({ state, topic: 'referee', maxRounds: 3 });
    const claims = lines.filter(l => l.speakerRole === 'claim');
    const rebuttals = lines.filter(l => l.speakerRole === 'rebuttal');
    const settles = lines.filter(l => l.speakerRole === 'settle');
    assert.equal(claims.length, 3);
    assert.equal(rebuttals.length, 3);
    assert.equal(settles.length, 1);
    assert.ok(CLAIM_TYPES.includes(lines[0].claimType));
  });
});

describe('timing + state machine', () => {
  test('room cap + per-persona gap + recency', () => {
    const tc = new TimingController();
    for (let i = 0; i < 18; i++) tc.record(`line ${i}`, i, 'ref');
    assert.equal(tc.roomCapReached(), true);
    const tc2 = new TimingController();
    tc2.record('hello world', 1, 'ref');
    assert.equal(tc2.isRepeat('hello world'), true);
    assert.equal(tc2.personaCanSpeak(1), false);
  });

  test('mood shifts and alertness decays', () => {
    const ps = new PersonaState({ id: 1 }, 0);
    ps.onEvent('goal-for', 0);
    assert.equal(ps.mood, 1);
    ps.onEvent('goal-against', 0);
    assert.equal(ps.mood, 0);
    ps.tick(10 * 60000);
    assert.equal(ps.alertness, 0);
    assert.equal(ps.canSpeak(10 * 60000), false);
  });
});
