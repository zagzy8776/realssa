-- ============================================================================
-- Room bots schema — the "400 in the room" football chat, NO LLM anywhere.
--
-- Data model: rooms, room_members, messages, personas, persona_lines,
-- match_state. A persona row carries archetype, club, temperament, typing
-- style, emoji set, typo rate and speaking weight.
--
-- Idempotent: safe to run repeatedly.
-- ============================================================================

-- rooms: one per match; kill_switch stops a room instantly.
CREATE TABLE IF NOT EXISTS rooms (
  id            SERIAL PRIMARY KEY,
  match_id      TEXT UNIQUE NOT NULL,
  title         TEXT,
  is_active     BOOLEAN DEFAULT true,
  kill_switch   BOOLEAN DEFAULT false,
  message_budget INTEGER DEFAULT 200,      -- cap per match
  messages_sent INTEGER DEFAULT 0,
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  updated_at    TIMESTAMPTZ DEFAULT NOW()
);

-- personas: the archetype-driven bots that populate a room.
CREATE TABLE IF NOT EXISTS personas (
  id              SERIAL PRIMARY KEY,
  room_id         INTEGER REFERENCES rooms(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  archetype       TEXT NOT NULL,             -- see ARCHETYPES in roomBots
  club            TEXT,
  temperament     TEXT,                      -- calm | spicy | doomer | optimist | troll | ...
  typing_style    TEXT,                      -- lowercaser | proper | caps | punctuated | ...
  emoji_set       TEXT[],                    -- allowed emoji for this persona
  typo_rate       DOUBLE PRECISION DEFAULT 0.02,
  speaking_weight DOUBLE PRECISION DEFAULT 1.0,
  is_wrong_one    BOOLEAN DEFAULT false,     -- the designated "wrong" bot per room
  joined_at       TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_personas_room ON personas (room_id);

-- room_members: human + bot membership.
CREATE TABLE IF NOT EXISTS room_members (
  id           SERIAL PRIMARY KEY,
  room_id      INTEGER REFERENCES rooms(id) ON DELETE CASCADE,
  persona_id   INTEGER REFERENCES personas(id) ON DELETE SET NULL,
  member_type  TEXT NOT NULL DEFAULT 'bot',  -- bot | human
  display_name TEXT,
  user_key     TEXT,                          -- human device key
  joined_at    TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (room_id, user_key)
);

-- messages: the transcript (bots + humans).
CREATE TABLE IF NOT EXISTS messages (
  id            BIGSERIAL PRIMARY KEY,
  room_id       INTEGER REFERENCES rooms(id) ON DELETE CASCADE,
  persona_id    INTEGER REFERENCES personas(id) ON DELETE SET NULL,
  author_name   TEXT,
  is_bot        BOOLEAN DEFAULT true,
  content       TEXT NOT NULL,
  beat          TEXT,                          -- which beat produced it
  claim_type    TEXT,                          -- argument-engine claim taxonomy
  reply_to      BIGINT,                        -- argument thread parent
  created_at    TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_room_ts ON messages (room_id, created_at DESC);

-- persona_lines: the fragment banks (prefix/core/suffix/emoji pools per
-- archetype per beat). Combinatorics, not whole sentences.
CREATE TABLE IF NOT EXISTS persona_lines (
  id         SERIAL PRIMARY KEY,
  archetype  TEXT NOT NULL,
  beat       TEXT NOT NULL,
  part       TEXT NOT NULL,                   -- prefix | core | suffix | emoji
  text       TEXT NOT NULL,
  mood_gate  TEXT,                            -- optional mood gate (high|low|any)
  weight     DOUBLE PRECISION DEFAULT 1.0
);

CREATE INDEX IF NOT EXISTS idx_persona_lines_key ON persona_lines (archetype, beat, part);

-- match_state: single source of truth for slots (so a bot can't say the
-- wrong score — the score lives here, not in a template).
CREATE TABLE IF NOT EXISTS match_state (
  match_id     TEXT PRIMARY KEY,
  home_team    TEXT,
  away_team    TEXT,
  home_score   INTEGER DEFAULT 0,
  away_score   INTEGER DEFAULT 0,
  minute       INTEGER,
  status       TEXT DEFAULT 'scheduled',
  last_beat    TEXT,
  last_event_at TIMESTAMPTZ,
  updated_at   TIMESTAMPTZ DEFAULT NOW()
);
