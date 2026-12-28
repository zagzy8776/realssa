-- ============================================================================
-- Sports reconciliation schema, part 2 — source trust + canonical matches.
--
-- Continues 005_sports_reconciliation.sql. Idempotent: safe to run repeatedly.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- source_accuracy — our own trust metric (replaces the keyed API's SLA).
-- A source that repeatedly loses consensus gets demoted — the reconciler
-- reads `weight` when resolving conflicts.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS source_accuracy (
  source               TEXT PRIMARY KEY,
  observations         BIGINT DEFAULT 0,
  consensus_wins       BIGINT DEFAULT 0,
  consensus_losses     BIGINT DEFAULT 0,
  weight               DOUBLE PRECISION DEFAULT 1.0,   -- 0..1 demotion factor
  last_success         TIMESTAMPTZ,
  last_error           TEXT,
  consecutive_failures INTEGER DEFAULT 0,
  flagged              BOOLEAN DEFAULT false,          -- true when accuracy < 70% for a day
  updated_at           TIMESTAMPTZ DEFAULT NOW()
);

-- Seed the sources we expect so the accuracy dashboard shows them before
-- their first observation lands.
INSERT INTO source_accuracy (source) VALUES
  ('sofascore'), ('fotmob'), ('espn'), ('flashscore'), ('soccerway'),
  ('livescore'), ('onefootball'), ('bbc')
ON CONFLICT (source) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Canonical `matches` table additions (created in server.js).
-- The worker's reconciler upserts ONE canonical row per match_id, with
-- normalized lowercase `status` and self-hosted crests.
-- ---------------------------------------------------------------------------
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS match_id TEXT;
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS consensus TEXT;
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS observation_count INTEGER;
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS competition_slug TEXT;
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS competition_country TEXT;
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS home_team_slug TEXT;
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS away_team_slug TEXT;
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS home_team_crest_url TEXT;
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS away_team_crest_url TEXT;
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS live_detail TEXT;
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS venue TEXT;
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS reconciliation_notes JSONB;
-- Notification dedup for keyless sportsBot (mirrors live_matches.last_notified_score).
ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS last_notified_score TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_matches_match_id ON matches (match_id);
CREATE INDEX IF NOT EXISTS idx_matches_recon_kickoff ON matches (kickoff_at);
CREATE INDEX IF NOT EXISTS idx_matches_recon_status ON matches (status, kickoff_at);

-- League table provenance — which source produced the last table.
ALTER TABLE IF EXISTS league_tables ADD COLUMN IF NOT EXISTS source TEXT;
