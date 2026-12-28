/**
 * Fragment banks — combinatorics core, NOT whole sentences.
 * Per archetype × beat: prefix/core/suffix/emoji pools. Cores use SLOTS.
 * Shipped for three archetypes (+ common fallback). See fragments.js.
 */
const COMMON = {
  prefixes: ['', '', '', 'honestly ', 'yo ', 'ok '],
  suffixes: ['', '', ' smh', ' ...', ' 🔥'],
  emojis: ['', '', '', '⚽', '🔥'],
};

const SUPERFAN = {
  'goal-for': {
    prefixes: ['YES ', 'get in ', '', 'oh ', '', 'GOAL '],
    cores: [
      '{home}!! {score} — who else but us!',
      'THAT is the goal we needed, {score}',
      'we are up {score}, keep going {home}',
      'I am screaming, {score} is real',
      'the net is BULGING, {score}!',
      'say it loud, {score} to us',
    ],
    suffixes: ['', '!!', ' 💪', ' 🙌', ' let us go'],
  },
  'goal-against': {
    prefixes: ['no ', 'ugh ', '', 'damn ', '', 'come on '],
    cores: [
      'they scored, {score} — wake up {home}',
      'that is just unlucky, {score}',
      'we conceded, {score}, fix the back line',
      'how did they score that, {score}',
      'not now {score}, we were on top',
    ],
    suffixes: ['', ' 😤', ' come on', ' ...'],
  },
  kickoff: {
    prefixes: ['', 'here we go ', '', 'finally ', ''],
    cores: ['{home} vs {away} is live, come on', 'kickoff, {score} — let us do this', 'we are underway, {home} at it'],
    suffixes: ['', ' 💪', '!!'],
  },
  'full-time': {
    prefixes: ['', 'that is the whistle ', '', 'full time '],
    cores: ['{score} — take that all day', '{home} finish on {score}, magic', 'we did it, {score}', 'huge result, {score}'],
    suffixes: ['', ' ❤️', ' 🔥', ' thank you lads'],
  },
  'red-card': {
    prefixes: ['red card! ', '', 'oh no ', ''],
    cores: ['{home} down to ten, {score} — referee again', 'a red at {minute}’, {score}??', 'ten men for {home}, {score}'],
    suffixes: ['', ' 🤬', ' come on'],
  },
  'penalty': {
    prefixes: ['', 'penalty?? ', 'step up ', ''],
    cores: ['{home} gets a pen at {minute}’, {score}', 'spot kick, {score} — breathe'],
    suffixes: ['', ' 🎯', ' come on'],
  },
  'var': {
    prefixes: ['VAR ', 'checking ', ''],
    cores: ['VAR at {minute}’ — {score}, just let us play', 'they are checking, {home} {score}'],
    suffixes: ['', ' 🙄', ' smh'],
  },
  'substitution': {
    prefixes: ['', 'sub ', 'fresh legs '],
    cores: ['{home} change at {minute}’, {score}', 'bringing {player} on at {score}'],
    suffixes: ['', ' 💪'],
  },
  'half-time': {
    prefixes: ['HT ', '', 'half time '],
    cores: ['{home} {score} at the break', 'half time, {score} — good half from us'],
    suffixes: ['', ' 🔥', ' ...'],
  },
  'odds-move': {
    prefixes: ['', 'odds ', ''],
    cores: ['the odds just moved on {home}, {score}', '{score} and the market shifted'],
    suffixes: ['', ' 👀'],
  },
  'distractor-boss': {
    prefixes: ['', 'lol ', 'wait '],
    cores: ['my boss is watching me at my desk', 'boss just walked past while it is {score}', 'typing this under my desk, {score}'],
    suffixes: ['', ' 😂', ' ...'],
  },
  'distractor-ticket': {
    prefixes: ['', 'anyone ', ''],
    cores: ['who dey sell ticket outside', 'tickets still dey? {home} vs {away}', '{score} but where do I find a ticket'],
    suffixes: ['', ' 👀'],
  },
  'distractor-transport': {
    prefixes: ['', 'traffic ', ''],
    cores: ['go-slow is killing me, missed {minute}’', 'traffic from work but {home} dey play'],
    suffixes: ['', ' 😩'],
  },
  'distractor-weather': {
    prefixes: ['', '', 'rain '],
    cores: ['raining here but {home} is what I dey watch', 'weather mad today, {score}'],
    suffixes: ['', ' 🌧️'],
  },
  'distractor-jollof': {
    prefixes: ['', 'jollof ', ''],
    cores: ['jollof and {home} on the tv, life is good', 'who dey cook for {score}?'],
    suffixes: ['', ' 🍚'],
  },
};

module.exports = { COMMON, SUPERFAN };
