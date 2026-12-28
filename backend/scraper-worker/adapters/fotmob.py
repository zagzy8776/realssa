"""FotMob adapter — www.fotmob.com/api/matches?date=YYYYMMDD (keyless JSON).

Some endpoints now want an `x-mas` header you can pull from the page HTML.
We grab it once and reuse it; if it fails the plain request usually still works.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from adapters.base import Adapter, epoch_to_iso
from fetcher import fetcher
from normalize import normalize_status

MATCHES_URL = "https://www.fotmob.com/api/matches?date={date}"
HOME_URL = "https://www.fotmob.com/"


async def _xmas_header() -> dict[str, str]:
    html = await fetcher.fetch(HOME_URL, cache_ttl=600)
    if not html:
        return {}
    import re

    m = re.search(r'"x-mas"\s*:\s*"([^"]+)"', html) or re.search(r'x-mas["\']?\s*[:=]\s*["\']([^"\']+)', html, re.I)
    if m:
        return {"x-mas": m.group(1)}
    return {}


class FotmobAdapter(Adapter):
    source = "fotmob"

    async def fetch_day(self, day: datetime) -> list[dict[str, Any]]:
        date = day.astimezone(timezone.utc).strftime("%Y%m%d")
        headers = await _xmas_header()
        data = await fetcher.fetch_json(MATCHES_URL.format(date=date), headers=headers, cache_ttl=60)
        if not data:
            return []
        leagues = data.get("leagues") or []
        out: list[dict[str, Any]] = []
        for league in leagues:
            comp = ((league.get("name")) or "Football")
            for match in league.get("matches") or []:
                try:
                    obs = _parse_match(match, comp)
                    if obs:
                        out.append(obs)
                except Exception:
                    continue
        return [self.build_obs(**o) if isinstance(o, dict) else o for o in out]


def _parse_match(match: dict[str, Any], comp: str) -> dict[str, Any] | None:
    home = match.get("home") or {}
    away = match.get("away") or {}
    home_name = home.get("name") or home.get("shortName")
    away_name = away.get("name") or away.get("shortName")
    if not home_name or not away_name:
        return None

    status_obj = match.get("status") or {}
    # FotMob sends booleans for live/finished and a reason string for cancelled.
    started = status_obj.get("started")
    finished = status_obj.get("finished")
    cancelled = status_obj.get("cancelled")
    reason = status_obj.get("reason") or {}
    reason_type = str(reason.get("type") or "").lower()

    if cancelled:
        status = "cancelled"
    elif finished:
        status = "finished"
    elif started:
        status = "live"
    elif "postpon" in reason_type or "postpon" in str(reason.get("short") or "").lower():
        status = "postponed"
    else:
        status = "scheduled"

    hs = (home.get("score"))
    as_ = (away.get("score"))
    # FotMob sometimes exposes `score` as null; fall back to `scores`.
    if hs is None and isinstance(home.get("scores"), (int, float)):
        hs = home.get("scores")
    if as_ is None and isinstance(away.get("scores"), (int, float)):
        as_ = away.get("scores")
    if status == "scheduled":
        hs = as_ = None

    kickoff = epoch_to_iso(match.get("status", {}).get("utcTime") or _from_iso(match))

    minute = None
    if status == "live":
        lv = status_obj.get("liveTime") or {}
        minute = lv.get("short") or None
        if isinstance(minute, str) and minute.isdigit():
            minute = int(minute)
        elif not isinstance(minute, (int, type(None))):
            minute = None

    return {
        "home_team": home_name,
        "away_team": away_name,
        "competition": comp,
        "kickoff_at": kickoff,
        "home_score": hs,
        "away_score": as_,
        "status": normalize_status(status),
        "minute": minute,
        "home_crest": home.get("logoUrl") or home.get("imageUrl"),
        "away_crest": away.get("logoUrl") or away.get("imageUrl"),
        "raw": {"id": match.get("id"), "status": status_obj},
    }


def _from_iso(match: dict[str, Any]) -> str | None:
    # Newer FotMob payloads include `date` / `utcTime` directly.
    return match.get("date") or (match.get("status") or {}).get("utcTime")
