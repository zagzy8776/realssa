"""Sofascore adapter — api.sofascore.com/api/v1/sport/football/scheduled-events/{date}

Keyless JSON. Highest signal-to-effort on the list. Aggressive UA blocking —
the shared fetcher's browser UA + proxy rotation is what makes this work.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from adapters.base import Adapter, epoch_to_iso
from fetcher import fetcher
from normalize import normalize_status

DATE_URL = "https://api.sofascore.com/api/v1/sport/football/scheduled-events/{date}"


class SofascoreAdapter(Adapter):
    source = "sofascore"

    async def fetch_day(self, day: datetime) -> list[dict[str, Any]]:
        date = day.astimezone(timezone.utc).strftime("%Y-%m-%d")
        data = await fetcher.fetch_json(DATE_URL.format(date=date), cache_ttl=60)
        if not data:
            return []
        events = data.get("events") or []
        out: list[dict[str, Any]] = []
        for ev in events:
            try:
                home = ev.get("homeTeam") or {}
                away = ev.get("awayTeam") or {}
                home_name = home.get("name") or home.get("shortName")
                away_name = away.get("name") or away.get("shortName")
                if not home_name or not away_name:
                    continue

                tournament = ev.get("tournament") or {}
                unique_tournament = tournament.get("uniqueTournament") or {}
                comp = unique_tournament.get("name") or tournament.get("name") or "Football"

                status_obj = ev.get("status") or {}
                status_code = status_obj.get("code")
                stype = (status_obj.get("type") or "").lower()
                status_map = {
                    "notstarted": "scheduled",
                    "inprogress": "live",
                    "finished": "finished",
                    "canceled": "cancelled",
                    "postponed": "postponed",
                    "interrupted": "live",
                    "suspended": "postponed",
                }
                status = status_map.get(stype, normalize_status(stype or status_code))

                hs = (ev.get("homeScore") or {}).get("current")
                as_ = (ev.get("awayScore") or {}).get("current")
                if stype in ("notstarted",) or status == "scheduled":
                    hs = as_ = None

                kickoff = epoch_to_iso(ev.get("startTimestamp"))

                obs = self.build_obs(
                    home_team=home_name,
                    away_team=away_name,
                    competition=comp,
                    kickoff_at=kickoff,
                    home_score=hs,
                    away_score=as_,
                    status=status,
                    minute=_minute_of(ev),
                    home_crest=_team_logo(home),
                    away_crest=_team_logo(away),
                    raw={"id": ev.get("id"), "status": status_obj},
                )
                out.append(obs)
            except Exception:
                continue
        return out


def _team_logo(team: dict[str, Any]) -> str | None:
    field = team.get("fieldTranslations") or {}
    return team.get("logo") or (field.get("nameTranslation") and None)


def _minute_of(ev: dict[str, Any]) -> int | None:
    time_obj = ev.get("time") or {}
    for key in ("currentPeriodStartTimestamp", "time"):
        v = time_obj.get(key)
        if isinstance(v, (int, float)) and v:
            # Sofascore sends a start timestamp for the current period; the
            # elapsed minute is computed by their UI. Keep None when unsure.
            return None
    se = ev.get("status") or {}
    desc = str(se.get("description") or "")
    if desc.endswith("'"):
        try:
            return int(desc.rstrip("'"))
        except ValueError:
            return None
    return None
