"""Reconciler — group fresh observations, resolve, upsert canonical `matches`."""
from __future__ import annotations

import json
from collections import defaultdict
from typing import Any

from consensus import TRUST, resolve_group
from db import conn
from normalize import match_id
from observations import apply_consensus_outcome
from teams import resolver


async def reconcile(observations: list[dict[str, Any]] | None = None) -> int:
    """Group + resolve fresh observations and upsert the canonical matches."""
    from observations import fetch_fresh_observations, source_weights

    if observations is None:
        observations = await fetch_fresh_observations(window_minutes=30)
    if not observations:
        return 0

    weights = await source_weights() or {k: 1.0 for k in TRUST}

    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for o in observations:
        mid = o.get("match_id") or match_id(
            o.get("kickoff_at"), o.get("competition"), o.get("home_team"), o.get("away_team")
        )
        grouped[mid].append(o)

    resolved: list[dict[str, Any]] = []
    winners: list[str] = []
    losers: list[str] = []
    for mid, group in grouped.items():
        row = resolve_group(group, weights)
        row["match_id"] = row.get("match_id") or mid
        resolved.append(row)
        winners.extend(row["winners"])
        losers.extend(row["losers"])

    await _upsert_canonical(resolved)
    await apply_consensus_outcome(winners, losers)
    return len(resolved)


async def _upsert_canonical(rows: list[dict[str, Any]]) -> None:
    async with conn() as c:
        if c is None:
            return
        for r in rows:
            home_t = await resolver.resolve(r["source"] or "reconciler", r["home_team"])
            away_t = await resolver.resolve(r["source"] or "reconciler", r["away_team"])
            home_crest = (home_t or {}).get("crest_url")
            away_crest = (away_t or {}).get("crest_url")
            try:
                await c.execute(
                    """
                    INSERT INTO matches (
                      provider_match_id, match_id, competition_name, home_team_name,
                      home_team_crest, away_team_name, away_team_crest, status, minute,
                      home_score, away_score, kickoff_at, source, consensus,
                      observation_count, competition_slug, home_team_slug, away_team_slug,
                      reconciliation_notes, updated_at
                    ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,NOW())
                    ON CONFLICT (match_id) DO UPDATE SET
                      competition_name = EXCLUDED.competition_name,
                      home_team_name = EXCLUDED.home_team_name,
                      away_team_name = EXCLUDED.away_team_name,
                      home_team_crest = COALESCE(EXCLUDED.home_team_crest, matches.home_team_crest),
                      away_team_crest = COALESCE(EXCLUDED.away_team_crest, matches.away_team_crest),
                      status = EXCLUDED.status,
                      minute = EXCLUDED.minute,
                      home_score = EXCLUDED.home_score,
                      away_score = EXCLUDED.away_score,
                      kickoff_at = COALESCE(EXCLUDED.kickoff_at, matches.kickoff_at),
                      source = EXCLUDED.source,
                      consensus = EXCLUDED.consensus,
                      observation_count = EXCLUDED.observation_count,
                      competition_slug = EXCLUDED.competition_slug,
                      home_team_slug = EXCLUDED.home_team_slug,
                      away_team_slug = EXCLUDED.away_team_slug,
                      reconciliation_notes = EXCLUDED.reconciliation_notes,
                      updated_at = NOW()
                    """,
                    (
                        r["match_id"], r["match_id"], r["competition"], r["home_team"],
                        home_crest, r["away_team"], away_crest, r["status"],
                        r["minute"], r["home_score"], r["away_score"], r.get("kickoff_at"),
                        r["source"], r["consensus"], r["observation_count"],
                        r["competition_slug"], r["home_team_slug"], r["away_team_slug"],
                        json.dumps(r["notes"], default=str),
                    ),
                )
            except Exception as e:  # pragma: no cover
                print(f"[reconciler] upsert failed {r.get('match_id')}: {e}")


async def expire_stale_live(older_than_hours: int = 3) -> None:
    """Age out a frozen `live` row so the Sports hero never sticks on a ghost."""
    async with conn() as c:
        if c is None:
            return
        await c.execute(
            """
            UPDATE matches SET status = 'finished', updated_at = NOW()
            WHERE status = 'live'
              AND COALESCE(kickoff_at, updated_at) < NOW() - (%s || ' hours')::interval
            """,
            (str(older_than_hours),),
        )
