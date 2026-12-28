-- ============================================================================
-- Sports reconciliation schema, part 1 — teams, aliases, observations.
--
-- Why: the Sports page used to require a LIVE fixture to render a hero. At 3am
-- there are none, so the whole page was a dashed "check back later" box. The
-- ladder now reads from the canonical `matches` table (filled by the
-- multi-source Python scraper worker) and always shows league tables and the
-- latest sports articles underneath whatever fixtures exist.
--
-- Idempotent: safe to run repeatedly.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- teams — canonical club names + the crest we serve ourselves (R2 CDN URL).
-- Nothing hotlinks to Sofascore / Flashscore.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS teams (
  id              SERIAL PRIMARY KEY,
  slug            TEXT UNIQUE NOT NULL,        -- normalized lowercase, hash component
  canonical_name  TEXT NOT NULL,
  country         TEXT,
  league_slug     TEXT,
  crest_url       TEXT,                         -- our own R2/CDN URL, never upstream
  review_status   TEXT DEFAULT 'ok',            -- ok | needs_review
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_teams_slug ON teams (slug);
CREATE INDEX IF NOT EXISTS idx_teams_league ON teams (league_slug);

-- ---------------------------------------------------------------------------
-- team_aliases — per-source spellings ("Man Utd", "Manchester United FC", …).
-- Seeded by hand for the top ~400 clubs; the tail is fuzzy-matched on trigram
-- similarity with a manual review queue for anything below threshold.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS team_aliases (
  id            SERIAL PRIMARY KEY,
  team_id       INTEGER REFERENCES teams(id) ON DELETE CASCADE,
  source        TEXT NOT NULL,
  alias         TEXT NOT NULL,
  alias_norm    TEXT NOT NULL,                  -- normalized lowercase
  similarity    DOUBLE PRECISION,               -- trigram score when fuzzy-matched
  needs_review  BOOLEAN DEFAULT false,
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (source, alias_norm)
);

CREATE INDEX IF NOT EXISTS idx_team_aliases_team ON team_aliases (team_id);
CREATE INDEX IF NOT EXISTS idx_team_aliases_review ON team_aliases (needs_review);

-- ---------------------------------------------------------------------------
-- match_observations — every source's version of a fixture.
-- Majority vote resolves to confirmed (3+ agreeing) / probable (2) /
-- single-source (1). On conflict, highest-trust source wins but the
-- disagreement is kept so a broken parser surfaces instead of poisoning the feed.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS match_observations (
  id               BIGSERIAL PRIMARY KEY,
  match_id         TEXT NOT NULL,               -- hash(date + competition_slug + home_slug + away_slug)
  source           TEXT NOT NULL,
  home_score       INTEGER,
  away_score       INTEGER,
  status           TEXT,                        -- normalized lowercase
  minute           INTEGER,
  home_team        TEXT,
  away_team        TEXT,
  competition      TEXT,
  competition_slug TEXT,
  kickoff_at       TIMESTAMPTZ,
  raw              JSONB,                       -- source payload slice, for auditing parser drift
  observed_at      TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (match_id, source)
);

CREATE INDEX IF NOT EXISTS idx_mo_match ON match_observations (match_id);
CREATE INDEX IF NOT EXISTS idx_mo_source_ts ON match_observations (source, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_mo_observed ON match_observations (observed_at DESC);
