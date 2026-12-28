/**
 * Persona generator — seeds a room from the archetype matrix.
 *
 * Deterministic per match_id so a room can be rebuilt identically. Produces
 * ~N personas spread across the archetypes, with a club, temperament, typing
 * style, emoji set, typo rate and speaking weight. One is flagged `is_wrong_one`
 * (the designated bot that gets corrected).
 */
const { ARCHETYPES } = require('./archetypes');

const FIRST = ['Tunde','Chidi','Emeka','Sade','Bola','Kemi','Yemi','Uche','Femi','Ada','Ifeanyi','Ngozi','Segun','Damilola','Chinedu','Aisha','Musa','Tobi','Sola','Kunle','Bashir','Rita','Obi','Nkechi'];
const SUFFIX = ['', '', '', '01', '_NG', '23', '_x', '™', '.', '_9ja'];
const CLUBS_DEFAULT = ['Arsenal','Chelsea','Man Utd','Liverpool','Man City','Super Eagles','NPFL XI','Real Madrid','Barcelona','Spurs'];

function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < String(str).length; i++) {
    h ^= String(str).charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rngFrom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function pick(arr, rng) { return arr[Math.floor(rng() * arr.length) % arr.length]; }

/**
 * @param {string} matchId
 * @param {object} opts { count, clubs }
 * @returns {Array<object>} personas ready to insert (one flagged is_wrong_one)
 */
function generatePersonas(matchId, opts = {}) {
  const count = Math.max(4, opts.count || 8);
  const clubs = (opts.clubs && opts.clubs.length) ? opts.clubs : CLUBS_DEFAULT;
  const rng = rngFrom(hashSeed(matchId || 'room'));
  const out = [];
  const usedNames = new Set();

  for (let i = 0; i < count; i++) {
    const arch = ARCHETYPES[i % ARCHETYPES.length];
    let name;
    let guard = 0;
    do {
      name = pick(FIRST, rng) + pick(SUFFIX, rng);
      guard++;
    } while (usedNames.has(name) && guard < 20);
    usedNames.add(name);

    out.push({
      name: name.slice(0, 40),
      archetype: arch.id,
      club: pick(clubs, rng),
      temperament: arch.temperament,
      typing_style: arch.style,
      emoji_set: arch.emojis,
      typo_rate: arch.typo,
      speaking_weight: arch.weight,
      is_wrong_one: i === count - 1, // last persona is the designated wrong one
    });
  }
  return out;
}

module.exports = { generatePersonas, hashSeed, rngFrom };
