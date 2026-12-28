/** Room schema helpers: ensure a room + personas for a match (Postgres). */
const { generatePersonas } = require('./personas');

async function ensureRoom(pool, match) {
  if (!pool || !match?.match_id) return null;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS rooms (
      id SERIAL PRIMARY KEY, match_id TEXT UNIQUE NOT NULL, title TEXT,
      is_active BOOLEAN DEFAULT true, kill_switch BOOLEAN DEFAULT false,
      message_budget INTEGER DEFAULT 200, messages_sent INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);
  const res = await pool.query(
    `INSERT INTO rooms (match_id, title) VALUES ($1, $2)
     ON CONFLICT (match_id) DO UPDATE SET updated_at = NOW()
     RETURNING id, kill_switch, message_budget, messages_sent`,
    [match.match_id, `${match.home_team || 'Home'} vs ${match.away_team || 'Away'}`]
  );
  const room = res.rows[0];
  await pool.query(`
    CREATE TABLE IF NOT EXISTS personas (
      id SERIAL PRIMARY KEY, room_id INTEGER REFERENCES rooms(id) ON DELETE CASCADE,
      name TEXT NOT NULL, archetype TEXT NOT NULL, club TEXT, temperament TEXT,
      typing_style TEXT, emoji_set TEXT[], typo_rate DOUBLE PRECISION DEFAULT 0.02,
      speaking_weight DOUBLE PRECISION DEFAULT 1.0, is_wrong_one BOOLEAN DEFAULT false,
      joined_at TIMESTAMPTZ DEFAULT NOW()
    )`);
  const existing = await pool.query('SELECT COUNT(*)::int AS c FROM personas WHERE room_id = $1', [room.id]);
  if ((existing.rows[0]?.c || 0) === 0) {
    const personas = generatePersonas(match.match_id, {
      clubs: [match.home_team, match.away_team].filter(Boolean),
    });
    for (const p of personas) {
      await pool.query(
        `INSERT INTO personas (room_id, name, archetype, club, temperament, typing_style, emoji_set, typo_rate, speaking_weight, is_wrong_one)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [room.id, p.name, p.archetype, p.club, p.temperament, p.typing_style,
         p.emoji_set, p.typo_rate, p.speaking_weight, p.is_wrong_one]
      );
    }
  }
  return room;
}

async function loadPersonas(pool, roomId) {
  const res = await pool.query('SELECT * FROM personas WHERE room_id = $1', [roomId]);
  return res.rows || [];
}

async function getMatchState(pool, matchId) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS match_state (
      match_id TEXT PRIMARY KEY, home_team TEXT, away_team TEXT,
      home_score INTEGER DEFAULT 0, away_score INTEGER DEFAULT 0,
      minute INTEGER, status TEXT DEFAULT 'scheduled', last_beat TEXT,
      last_event_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT NOW()
    )`).catch(() => {});
  const res = await pool.query('SELECT * FROM match_state WHERE match_id = $1', [matchId]);
  return res.rows[0] || { match_id: matchId, home_team: 'Home', away_team: 'Away', home_score: 0, away_score: 0, minute: null };
}

module.exports = { ensureRoom, loadPersonas, getMatchState };
