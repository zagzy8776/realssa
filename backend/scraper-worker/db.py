"""Postgres connection pool + idempotent schema safety net for the worker.

The worker ONLY writes: observations, teams/aliases, source_accuracy, the
canonical `matches` table and `league_tables`. Node keeps serving reads.
"""
from __future__ import annotations

from contextlib import asynccontextmanager
from typing import AsyncIterator

import psycopg
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from config import settings

_pool: AsyncConnectionPool | None = None


async def init_pool() -> AsyncConnectionPool | None:
    global _pool
    if not settings.database_url:
        return None
    if _pool is None:
        _pool = AsyncConnectionPool(
            conninfo=settings.database_url,
            max_size=4,
            open=False,
            kwargs={"autocommit": True, "row_factory": dict_row},
        )
        await _pool.open()
    return _pool


async def close_pool() -> None:
    global _pool
    if _pool is not None:
        await _pool.close()
        _pool = None


@asynccontextmanager
async def conn() -> AsyncIterator[psycopg.AsyncConnection | None]:
    pool = await init_pool()
    if pool is None:
        yield None
        return
    async with pool.connection() as c:
        yield c


async def ensure_schema() -> None:
    """Idempotent safety net — migration SQL is the source of truth, but a
    fresh Fly machine may boot before the migration has run."""
    async with conn() as c:
        if c is None:
            return
        await c.execute("""
            CREATE TABLE IF NOT EXISTS teams (
              id SERIAL PRIMARY KEY, slug TEXT UNIQUE NOT NULL, canonical_name TEXT NOT NULL,
              country TEXT, league_slug TEXT, crest_url TEXT, review_status TEXT DEFAULT 'ok',
              created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
            )""")
        await c.execute("""
            CREATE TABLE IF NOT EXISTS team_aliases (
              id SERIAL PRIMARY KEY, team_id INTEGER REFERENCES teams(id) ON DELETE CASCADE,
              source TEXT NOT NULL, alias TEXT NOT NULL, alias_norm TEXT NOT NULL,
              similarity DOUBLE PRECISION, needs_review BOOLEAN DEFAULT false,
              created_at TIMESTAMPTZ DEFAULT NOW(), UNIQUE (source, alias_norm)
            )""")
        await c.execute("""
            CREATE TABLE IF NOT EXISTS match_observations (
              id BIGSERIAL PRIMARY KEY, match_id TEXT NOT NULL, source TEXT NOT NULL,
              home_score INTEGER, away_score INTEGER, status TEXT, minute INTEGER,
              home_team TEXT, away_team TEXT, competition TEXT, competition_slug TEXT,
              kickoff_at TIMESTAMPTZ, raw JSONB, observed_at TIMESTAMPTZ DEFAULT NOW(),
              UNIQUE (match_id, source)
            )""")
        await c.execute("""
            CREATE TABLE IF NOT EXISTS source_accuracy (
              source TEXT PRIMARY KEY, observations BIGINT DEFAULT 0,
              consensus_wins BIGINT DEFAULT 0, consensus_losses BIGINT DEFAULT 0,
              weight DOUBLE PRECISION DEFAULT 1.0, last_success TIMESTAMPTZ,
              last_error TEXT, consecutive_failures INTEGER DEFAULT 0,
              flagged BOOLEAN DEFAULT false, updated_at TIMESTAMPTZ DEFAULT NOW()
            )""")
        # Canonical matches additions (server.js creates the base table).
        for col_sql in (
            "ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS match_id TEXT",
            "ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS source TEXT",
            "ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS consensus TEXT",
            "ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS observation_count INTEGER",
            "ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS competition_slug TEXT",
            "ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS home_team_slug TEXT",
            "ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS away_team_slug TEXT",
            "ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS home_team_crest_url TEXT",
            "ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS away_team_crest_url TEXT",
            "ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS live_detail TEXT",
            "ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS venue TEXT",
            "ALTER TABLE IF EXISTS matches ADD COLUMN IF NOT EXISTS reconciliation_notes JSONB",
            "ALTER TABLE IF EXISTS league_tables ADD COLUMN IF NOT EXISTS source TEXT",
        ):
            try:
                await c.execute(col_sql)
            except Exception:
                pass
