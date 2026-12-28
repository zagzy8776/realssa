/**
 * Room bot runner — event hooks (hard allowlist), argument engine, closing arc.
 */
const { BEATS } = require('./archetypes');
const { composeLine } = require('./fragments');
const { runArgument } = require('./argumentEngine');
const { PersonaState } = require('./stateMachine');
const { ensureRoom, loadPersonas, getMatchState } = require('./roomSchema');

const ALLOWED_BEATS = new Set(BEATS.concat(['ft-winddown']));

async function applyEvent(pool, matchId, beat) {
  if (!ALLOWED_BEATS.has(beat)) return { posted: 0, skipped: 'beat_not_allowed' };
  const room = await ensureRoom(pool, { match_id: matchId });
  if (!room) return { posted: 0, skipped: 'no_room' };
  if (room.kill_switch) return { posted: 0, skipped: 'killed' };
  if ((room.messages_sent || 0) >= (room.message_budget || 200)) return { posted: 0, skipped: 'budget' };

  const personas = await loadPersonas(pool, room.id);
  const state = await getMatchState(pool, matchId);
  if (!personas.length) return { posted: 0, skipped: 'no_personas' };

  const states = new Map(personas.map(p => [p.id, new PersonaState(p)]));
  for (const p of personas) states.get(p.id).onEvent(beat);

  const speaker = personas[Math.floor(Math.random() * personas.length) % personas.length];
  const text = composeLine(
    { archetype: speaker.archetype, beat, style: speaker.typing_style, typoRate: speaker.typo_rate, emojiSet: speaker.emoji_set },
    state, Math.random
  );

  await pool.query(
    `INSERT INTO messages (room_id, persona_id, author_name, is_bot, content, beat)
     VALUES ($1,$2,$3,true,$4,$5)`, [room.id, speaker.id, speaker.name, text, beat]
  );
  await pool.query('UPDATE rooms SET messages_sent = messages_sent + 1, updated_at = NOW() WHERE id = $1', [room.id]);
  await pool.query('UPDATE match_state SET last_beat = $1, last_event_at = NOW(), updated_at = NOW() WHERE match_id = $2', [beat, matchId]).catch(() => {});

  // The designated "wrong one" gets corrected by another bot after a goal.
  const wrong = personas.find(p => p.is_wrong_one);
  if (wrong && (beat === 'goal-for' || beat === 'goal-against')) {
    const others = personas.filter(p => p.id !== wrong.id);
    if (others.length) {
      const c = others[Math.floor(Math.random() * others.length) % others.length];
      const base = beat === 'goal-for'
        ? `easy ${c.club || 'fan'}, that was all {home} — {score}`
        : `calm down, {home} are still {score}, plenty of time`;
      const line = base.replace(/\{home\}/g, state.home_team || 'home').replace(/\{score\}/g, `${state.home_score ?? 0}-${state.away_score ?? 0}`);
      await pool.query(
        `INSERT INTO messages (room_id, persona_id, author_name, is_bot, content, beat)
         VALUES ($1,$2,$3,true,$4,'correction')`, [room.id, c.id, c.name, line]
      );
      await pool.query('UPDATE rooms SET messages_sent = messages_sent + 1 WHERE id = $1', [room.id]);
    }
  }
  return { posted: 1, speaker: speaker.name, beat };
}

async function kickOffArgument(pool, matchId, topic) {
  const room = await ensureRoom(pool, { match_id: matchId });
  if (!room || room.kill_switch) return [];
  const personas = await loadPersonas(pool, room.id);
  if (personas.length < 3) return [];
  const state = await getMatchState(pool, matchId);
  const lines = runArgument({ state, topic });
  const [a, b, c] = personas;
  const out = [];
  for (const ln of lines) {
    const sp = ln.speakerRole === 'claim' ? a : ln.speakerRole === 'rebuttal' ? b : c;
    await pool.query(
      `INSERT INTO messages (room_id, persona_id, author_name, is_bot, content, beat, claim_type)
       VALUES ($1,$2,$3,true,$4,'argument',$5)`, [room.id, sp.id, sp.name, ln.text, ln.claimType]
    );
    out.push({ person: sp.name, text: ln.text, role: ln.speakerRole });
    await pool.query('UPDATE rooms SET messages_sent = messages_sent + 1 WHERE id = $1', [room.id]);
  }
  return out;
}

/** Pre-written closing arc so the 80th minute never goes dead. */
async function windDown(pool, matchId) {
  const room = await ensureRoom(pool, { match_id: matchId });
  if (!room || room.kill_switch) return { posted: 0 };
  const personas = await loadPersonas(pool, room.id);
  const state = await getMatchState(pool, matchId);
  const lead = personas[0];
  if (!lead) return { posted: 0 };
  const filled = '80 minutes gone, {home} {score} {away} — final stretch, everybody breathe'
    .replace(/\{home\}/g, state.home_team || 'home')
    .replace(/\{away\}/g, state.away_team || 'away')
    .replace(/\{score\}/g, `${state.home_score ?? 0}-${state.away_score ?? 0}`);
  await pool.query(
    `INSERT INTO messages (room_id, persona_id, author_name, is_bot, content, beat)
     VALUES ($1,$2,$3,true,$4,'ft-winddown')`, [room.id, lead.id, lead.name, filled]
  );
  await pool.query('UPDATE rooms SET messages_sent = messages_sent + 1 WHERE id = $1', [room.id]);
  return { posted: 1 };
}

module.exports = { applyEvent, kickOffArgument, windDown, ALLOWED_BEATS };
