/**
 * Fragment composer — picks a fragment combo for (archetype × beat) and fills
 * SLOTS from match_state. This is the combinatoric engine: prefix × core ×
 * suffix × emoji gives ~1,200 combinations from ~51 fragments.
 *
 * Anti-robot rules live here too: vary capitalisation/punctuation, sometimes
 * no emoji / sometimes several, never the same lead as the previous line.
 */
const { COMMON, SUPERFAN } = require('./fragments.data');
const { DOOMER, TACTICIAN } = require('./fragments.b');

const BANKS = { superfan: SUPERFAN, doomer: DOOMER, tactician: TACTICIAN };

function pick(arr, rng) {
  if (!arr || !arr.length) return '';
  return arr[Math.floor(rng() * arr.length) % arr.length];
}

function fillSlots(text, state) {
  return String(text || '')
    .replace(/\{home\}/g, state.home_team || 'us')
    .replace(/\{away\}/g, state.away_team || 'them')
    .replace(/\{score\}/g, `${state.home_score ?? 0}-${state.away_score ?? 0}`)
    .replace(/\{minute\}/g, String(state.minute ?? ''))
    .replace(/\{player\}/g, state.player || 'the new lad')
    .replace(/\{position\}/g, state.position || 'midfield');
}

function jitter(text, rng, typoRate = 0.02) {
  let s = text;
  // ~2 typos per 100 messages: only occasionally, never the same word twice.
  if (rng() < typoRate && s.length > 12) {
    const words = s.split(' ');
    const idx = 1 + Math.floor(rng() * (words.length - 1));
    const w = words[idx];
    if (w && w.length > 3 && /^[a-z]/i.test(w)) {
      // swap two adjacent chars — a plausible typo, not gibberish
      const i = 1;
      words[idx] = w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2);
      s = words.join(' ');
    }
  }
  return s;
}

function applyStyle(text, style, rng) {
  let s = text;
  if (style === 'caps' && rng() < 0.5) s = s.toUpperCase();
  else if (style === 'lowercaser' && rng() < 0.7) s = s.toLowerCase();
  else if (style === 'punctuated' && rng() < 0.5) s = s.replace(/[.!,]+$/, '') + (rng() < 0.5 ? '.' : '!');
  // proper: leave as authored
  return s;
}

/**
 * Compose one line.
 * @param {object} p { archetype, beat, style, typoRate, emojiSet }
 * @param {object} state match_state-row-like (home_team, away_team, ...)
 * @param {function} rng
 * @param {string} prevLead - previous message's leading chars (avoid identical starts)
 */
function composeLine(p, state, rng = Math.random, prevLead = '') {
  const bank = BANKS[p.archetype] || BANKS.superfan;
  const beatBank = bank[p.beat] || null;
  const fallback = { prefixes: COMMON.prefixes, cores: [`{home} {score}`], suffixes: COMMON.suffixes };
  const b = beatBank || fallback;

  let text = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    const prefix = pick(b.prefixes || COMMON.prefixes, rng);
    const core = pick(b.cores || fallback.cores, rng);
    const suffix = pick(b.suffixes || COMMON.suffixes, rng);
    text = `${prefix}${core}${suffix}`;
    text = fillSlots(text, state);
    text = text.replace(/\s+/g, ' ').trim();
    // Never start identically to the previous line.
    if (!prevLead || text.slice(0, 12) !== prevLead) break;
  }

  // Emoji: archetype set; sometimes none, sometimes 2–3 (least often).
  const emojiSet = p.emojiSet && p.emojiSet.length ? p.emojiSet : COMMON.emojis;
  const roll = rng();
  let emojiCount = 0;
  if (roll > 0.7) emojiCount = 1;
  if (roll > 0.95) emojiCount = 2;
  for (let i = 0; i < emojiCount; i++) {
    const e = pick(emojiSet, rng);
    if (e) text += ` ${e}`;
  }

  text = applyStyle(text, p.style, rng);
  text = jitter(text, rng, p.typoRate ?? 0.02);
  return text.trim();
}

module.exports = { composeLine, fillSlots, BANKS };
