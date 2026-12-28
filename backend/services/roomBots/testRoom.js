/**
 * Ship a test room and READ it — the build-order step where you learn whether
 * the writing is good enough.
 *
 * Usage: node backend/services/roomBots/testRoom.js [matchId]
 * Prints a synthetic transcript: a kickoff, a goal, a red card, an argument,
 * a couple of distractors and a closing arc. Runs against Postgres if
 * DATABASE_URL is set; otherwise runs the pure composer in-memory.
 */
const { generatePersonas } = require('./personas');
const { composeLine } = require('./fragments');
const { runArgument } = require('./argumentEngine');

const MATCH = {
  match_id: process.argv[2] || 'test-room-1',
  home_team: 'Super Eagles',
  away_team: 'Ghana',
  home_score: 0,
  away_score: 0,
  minute: 0,
};

function simulate(pool) {
  const personas = generatePersonas(MATCH.match_id, { clubs: [MATCH.home_team, MATCH.away_team] });
  const state = { ...MATCH };
  const lines = [];

  const beat = (b, mutate) => {
    if (mutate) mutate(state);
    const p = personas[Math.floor(Math.random() * personas.length)];
    lines.push(`[${b}] ${p.name} (${p.archetype}): ${composeLine(
      { archetype: p.archetype, beat: b, style: p.typing_style, typoRate: p.typo_rate, emojiSet: p.emoji_set },
      state, Math.random
    )}`);
  };

  beat('kickoff');
  beat('goal-for', s => { s.home_score = 1; s.minute = 12; });
  beat('distractor-boss');
  beat('red-card', s => { s.minute = 33; });
  beat('argument');
  lines.push(...runArgument({ state: { ...state, minute: 34 }, topic: 'referee' })
    .map(l => `[argument:${l.speakerRole}] ${l.text}`));
  beat('distractor-jollof');
  beat('goal-against', s => { s.away_score = 1; s.minute = 67; });
  beat('ft-winddown', s => { s.minute = 80; });
  beat('full-time', s => { s.status = 'finished'; });

  return lines;
}

if (require.main === module) {
  for (const line of simulate()) console.log(line);
}

module.exports = { simulate };
