"""Adapter base class + shared fixture observation shape.

Every adapter returns a list of dicts shaped like a `match_observations` row:
    {source, match_id, home_team, away_team, competition, competition_slug,
     home_score, away_score, status, minute, kickoff_at, raw}
plus optional `home_crest` / `away_crest` (upstream URLs) for the crest
migration to pull into R2.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

from normalize import match_id, normalize_status


@dataclass
class Adapter:
    source: str = "base"

    async def fetch_day(self, day: datetime) -> list[dict[str, Any]]:  # pragma: no cover
        raise NotImplementedError

    async def fetch_range(self, start: datetime, end: datetime) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        d = start
        while d <= end:
            try:
                out.extend(await self.fetch_day(d))
            except Exception as e:  # pragma: no cover
                print(f"[{self.source}] day fetch {d.date()} failed: {e}")
            d += timedelta(days=1)
        return out

    def build_obs(
        self,
        *,
        home_team: str,
        away_team: str,
        competition: str,
        kickoff_at: str | None,
        home_score: Any = None,
        away_score: Any = None,
        status: Any = "scheduled",
        minute: Any = None,
        home_crest: str | None = None,
        away_crest: str | None = None,
        raw: Any = None,
    ) -> dict[str, Any]:
        mid = match_id(kickoff_at, competition, home_team, away_team)
        return {
            "source": self.source,
            "match_id": mid,
            "home_team": home_team,
            "away_team": away_team,
            "competition": competition,
            "home_score": _to_int(home_score),
            "away_score": _to_int(away_score),
            "status": normalize_status(str(status) if status is not None else "scheduled"),
            "minute": _to_int(minute),
            "kickoff_at": kickoff_at,
            "home_crest": home_crest,
            "away_crest": away_crest,
            "raw": raw,
        }


def _to_int(v: Any) -> int | None:
    if v is None or v == "":
        return None
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def epoch_to_iso(ts: Any) -> str | None:
    """Accept epoch seconds/millis or ISO strings; return ISO8601 UTC."""
    if ts is None or ts == "":
        return None
    try:
        n = float(ts)
        if n > 1e12:        # milliseconds
            n = n / 1000.0
        return datetime.fromtimestamp(n, tz=timezone.utc).isoformat()
    except (TypeError, ValueError):
        pass
    s = str(ts).strip()
    return s or None


def ts_to_date(ts: str | None) -> str:
    """YYYY-MM-DD (UTC) for a date-keyed upstream endpoint."""
    if not ts:
        return datetime.now(timezone.utc).strftime("%Y-%m-%d")
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone(timezone.utc).strftime("%Y-%m-%d")
    except Exception:
        return str(ts)[:10]
