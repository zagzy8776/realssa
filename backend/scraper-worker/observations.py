"""Observations + source accuracy persistence."""
from __future__ import annotations

import json
from typing import Any, Iterable

from db import conn
from normalize import competition_slug, match_id, normalize_status


async def upsert_observation(obs: dict[str, Any]) -> None:
    """Insert/replace one source's observation for a fixture."""
    mid = obs.get("match_id") or match_id(
        obs.get("kickoff_at"), obs.get("competition"), obs.get("home_team"), obs.get("away_team")
    )
    async with conn() as c:
        if c is None:
            return
        await c.execute(
            """
            INSERT INTO match_observations
              (match_id, source, home_score, away_score, status, minute, home_team, away_team,
               competition, competition_slug, kickoff_at, raw, observed_at)
            VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,NOW())
            ON CONFLICT (match_id, source) DO UPDATE SET
              home_score = EXCLUDED.home_score,
              away_score = EXCLUDED.away_score,
              status = EXCLUDED.status,
              minute = EXCLUDED.minute,
              home_team = EXCLUDED.home_team,
              away_team = EXCLUDED.away_team,
              competition = EXCLUDED.competition,
              competition_slug = EXCLUDED.competition_slug,
              kickoff_at = COALESCE(EXCLUDED.kickoff_at, match_observations.kickoff_at),
              raw = EXCLUDED.raw,
              observed_at = NOW()
            """,
            (
                mid,
                obs["source"],
                obs.get("home_score"),
                obs.get("away_score"),
                normalize_status(obs.get("status")),
                obs.get("minute"),
                obs.get("home_team"),
                obs.get("away_team"),
                obs.get("competition"),
                competition_slug(obs.get("competition")),
                obs.get("kickoff_at"),
                json.dumps(obs.get("raw") or {}, default=str),
            ),
        )


async def upsert_observations(observations: Iterable[dict[str, Any]]) -> int:
    n = 0
    for o in observations:
        try:
            await upsert_observation(o)
            n += 1
        except Exception as e:  # pragma: no cover
            print(f"[worker] observation upsert failed ({o.get('source')}): {e}")
    return n


async def fetch_fresh_observations(window_minutes: int = 30) -> list[dict[str, Any]]:
    """Observations seen recently, grouped-ready for reconciliation."""
    async with conn() as c:
        if c is None:
            return []
        cur = await c.execute(
            """
            SELECT * FROM match_observations
            WHERE observed_at > NOW() - (%s || ' minutes')::interval
            ORDER BY match_id, source
            """,
            (str(window_minutes),),
        )
        return await cur.fetchall()


async def bump_observation_count(source: str) -> None:
    async with conn() as c:
        if c is None:
            return
        await c.execute(
            """
            INSERT INTO source_accuracy (source, observations, last_success, updated_at)
            VALUES (%s, 1, NOW(), NOW())
            ON CONFLICT (source) DO UPDATE SET
              observations = source_accuracy.observations + 1,
              last_success = NOW(),
              consecutive_failures = 0,
              updated_at = NOW()
            """,
            (source,),
        )


async def record_source_failure(source: str, error: str) -> None:
    async with conn() as c:
        if c is None:
            return
        await c.execute(
            """
            INSERT INTO source_accuracy (source, last_error, consecutive_failures, updated_at)
            VALUES (%s, %s, 1, NOW())
            ON CONFLICT (source) DO UPDATE SET
              last_error = EXCLUDED.last_error,
              consecutive_failures = source_accuracy.consecutive_failures + 1,
              updated_at = NOW()
            """,
            (source, error[:500]),
        )


async def apply_consensus_outcome(winners: list[str], losers: list[str]) -> None:
    """Update wins/losses and recompute weight + flag (<70% accuracy)."""
    async with conn() as c:
        if c is None:
            return
        for src in winners:
            await c.execute(
                """
                INSERT INTO source_accuracy (source, consensus_wins, updated_at)
                VALUES (%s, 1, NOW())
                ON CONFLICT (source) DO UPDATE SET
                  consensus_wins = source_accuracy.consensus_wins + 1, updated_at = NOW()
                """,
                (src,),
            )
        for src in losers:
            await c.execute(
                """
                INSERT INTO source_accuracy (source, consensus_losses, updated_at)
                VALUES (%s, 1, NOW())
                ON CONFLICT (source) DO UPDATE SET
                  consensus_losses = source_accuracy.consensus_losses + 1, updated_at = NOW()
                """,
                (src,),
            )
        for src in set(winners + losers):
            await c.execute(
                """
                UPDATE source_accuracy SET
                  weight = GREATEST(0.25, LEAST(1.0,
                    (consensus_wins + 1.0) / (consensus_wins + consensus_losses + 2.0))),
                  flagged = (
                    (consensus_wins + consensus_losses) >= 20
                    AND (consensus_wins::float / NULLIF(consensus_wins + consensus_losses, 0)) < 0.70
                  ),
                  updated_at = NOW()
                WHERE source = %s
                """,
                (src,),
            )


async def source_weights() -> dict[str, float]:
    async with conn() as c:
        if c is None:
            return {}
        cur = await c.execute("SELECT source, weight FROM source_accuracy")
        rows = await cur.fetchall()
        return {r["source"]: float(r["weight"] or 1.0) for r in rows}
