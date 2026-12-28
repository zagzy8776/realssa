/**
 * Archetype matrix — the 12 bot archetypes for room chat.
 *
 * Each archetype carries the traits a persona is generated from: temperament,
 * typing style, an emoji set, a typo rate and a speaking weight. Line banks
 * (fragments) are keyed by archetype × beat.
 */
const ARCHETYPES = [
  { id: 'superfan',      temperament: 'optimist',  weight: 1.4, typo: 0.03, style: 'caps',       emojis: ['🔥','💪','🙌','❤️'] },
  { id: 'doomer',        temperament: 'doomer',    weight: 1.3, typo: 0.02, style: 'lowercaser', emojis: ['😤','💀','😭'] },
  { id: 'tactician',     temperament: 'calm',      weight: 1.0, typo: 0.01, style: 'punctuated', emojis: ['🧠','📊','⚽'] },
  { id: 'pundit',        temperament: 'calm',      weight: 1.1, typo: 0.01, style: 'proper',     emojis: ['🎙️','📝'] },
  { id: 'troll',         temperament: 'troll',     weight: 1.2, typo: 0.04, style: 'lowercaser', emojis: ['😏','😂','🤡'] },
  { id: 'scorer',        temperament: 'spicy',     weight: 1.0, typo: 0.02, style: 'caps',       emojis: ['⚽','🎯','🔥'] },
  { id: 'statto',        temperament: 'calm',      weight: 0.9, typo: 0.01, style: 'punctuated', emojis: ['📈','📊','🧮'] },
  { id: 'kneejerk',      temperament: 'spicy',     weight: 1.3, typo: 0.05, style: 'caps',       emojis: ['🤬','😤','🔥'] },
  { id: 'romantic',      temperament: 'optimist',  weight: 0.8, typo: 0.02, style: 'proper',     emojis: ['🥹','❤️','✨'] },
  { id: 'cynic',         temperament: 'doomer',    weight: 1.0, typo: 0.02, style: 'lowercaser', emojis: ['🙄','😒'] },
  { id: 'homer',         temperament: 'optimist',  weight: 1.2, typo: 0.03, style: 'caps',       emojis: ['🏠','💙','💪'] },
  { id: 'wanderer',      temperament: 'calm',      weight: 0.7, typo: 0.03, style: 'lowercaser', emojis: ['🍿','👀','🙂'] },
];

const ARCHETYPE_BY_ID = Object.fromEntries(ARCHETYPES.map(a => [a.id, a]));

// Beat types — the allowlist of events the bots may react to. The last two are
// distractors that ignore the match entirely (that's what stops it reading
// like a scoreboard readout).
const BEATS = [
  'goal-for', 'goal-against', 'kickoff', 'half-time', 'full-time',
  'red-card', 'substitution', 'penalty', 'var', 'odds-move',
  // distractors:
  'distractor-boss', 'distractor-ticket', 'distractor-transport', 'distractor-weather', 'distractor-jollof',
];

module.exports = { ARCHETYPES, ARCHETYPE_BY_ID, BEATS };
