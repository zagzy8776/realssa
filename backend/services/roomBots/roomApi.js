/** Room controls: kill switch per room, human join path, coin scoreboard. */
const { ensureRoom, loadPersonas } = require('./roomSchema');

async function setKillSwitch(pool, matchId, on = true) {
  const room = await ensureRoom(pool, { match_id: matchId });
  if (!room) return;
  await pool.query('UPDATE rooms SET kill_switch = $1, updated_at = NOW() WHERE id = $2', [!!on, room.id]);
}

async function joinAsHuman(pool, matchId, userKey, displayName) {
  const room = await ensureRoom(pool, { match_id: matchId });
  if (!room) return null;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS room_members (
      id SERIAL PRIMARY KEY, room_id INTEGER REFERENCES rooms(id) ON DELETE CASCADE,
      persona_id INTEGER REFERENCES personas(id) ON DELETE SET NULL,
      member_type TEXT NOT NULL DEFAULT 'bot', display_name TEXT, user_key TEXT,
      joined_at TIMESTAMPTZ DEFAULT NOW(), UNIQUE (room_id, user_key)
    )`).catch(() => {});
  const res = await pool.query(
    `INSERT INTO room_members (room_id, member_type, display_name, user_key)
     VALUES ($1, 'human', $2, $3)
     ON CONFLICT (room_id, user_key) DO UPDATE SET display_name = EXCLUDED.display_name
     RETURNING id`, [room.id, displayName || 'Fan', String(userKey)]
  );
  return res.rows[0]?.id || null;
}

/** Coin scoreboard: counts for the room (bots, humans, messages). */
async function scoreboard(pool, matchId) {
  const room = await ensureRoom(pool, { match_id: matchId });
  if (!room) return { messages: 0, humans: 0, bots: 0 };
  const m = await pool.query('SELECT COUNT(*)::int AS c FROM messages WHERE room_id = $1', [room.id]);
  const h = await pool.query(
    "SELECT COUNT(*)::int AS c FROM room_members WHERE room_id = $1 AND member_type = 'human'",
    [room.id]
  ).catch(() => ({ rows: [{ c: 0 }] }));
  const b = await pool.query('SELECT COUNT(*)::int AS c FROM personas WHERE room_id = $1', [room.id]);
  return { messages: m.rows[0]?.c || 0, humans: h.rows[0]?.c || 0, bots: b.rows[0]?.c || 0 };
}

/** Recent transcript for a room (for reading the test room). */
async function transcript(pool, matchId, limit = 60) {
  const room = await ensureRoom(pool, { match_id: matchId });
  if (!room) return [];
  const res = await pool.query(
    `SELECT author_name, content, beat, claim_type, created_at
     FROM messages WHERE room_id = $1 ORDER BY id DESC LIMIT $2`, [room.id, limit]
  );
  return (res.rows || []).reverse();
}

module.exports = { setKillSwitch, joinAsHuman, scoreboard, transcript };
