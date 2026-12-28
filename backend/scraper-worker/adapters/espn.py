"""ESPN adapter — site.api.espn.com/apis/site/v2/sports/soccer/{league}/scoreboard

Keyless JSON, already used by Node. We sweep the soccer leagues the Node code
already knows about (eng.1, uefa.champions, esp.1, ita.1, ger.1, usa.1, plus the
Asia/Oceania block) so the feed covers every league worth listing.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from adapters.base import Adapter
from fetcher import fetcher
from normalize import normalize_status

BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer/{league}/scoreboard"

LEAGUES = [
    ("eng.1", "Premier League"),
    ("uefa.champions", "Champions League"),
    ("esp.1", "La Liga"),
    ("ita.1", "Serie A"),
    ("ger.1", "Bundesliga"),
    ("fra.1", "Ligue 1"),
    ("usa.1", "MLS"),
    ("jpn.1", "J1 League"),
    ("chn.1", "Chinese Super League"),
    ("ind.1", "Indian Super League"),
    ("tha.1", "Thai League 1"),
    ("idn.1", "Liga 1 Indonesia"),
    ("mys.1", "Malaysia Super League"),
    ("sgp.1", "Singapore Premier League"),
    ("aus.1", "A-League"),
    ("afc.champions", "AFC Champions League"),
    ("caf.champions", "CAF Champions League"),
    ("nga.1", "Nigeria Premier League"),
]


class EspnAdapter(Adapter):
    source = "espn"

    async def fetch_day(self, day: datetime) -> list[dict[str, Any]]:
        date = day.astimezone(timezone.utc).strftime("%Y%m%d")
        out: list[dict[str, Any]] = []
        for slug, name in LEAGUES:
            url = BASE.format(league=slug) + f"?dates={date}"
            data = await fetcher.fetch_json(url, cache_ttl=60)
            if not data:
                continue
            for ev in data.get("events") or []:
                try:
                    obs = self._parse_event(ev, name)
                    if obs:
                        out.append(obs)
                except Exception:
                    continue
        return out

    def _parse_event(self, ev: dict[str, Any], league_name: str) -> dict[str, Any] | None:
        comps = (ev.get("competitions") or [{}])[0].get("competitors") or ev.get("competitors") or []
        if not comps:
            return None
        home_c = next((c for c in comps if c.get("homeAway") == "home"), comps[0])
        away_c = next((c for c in comps if c.get("homeAway") == "away"), comps[1] if len(comps) > 1 else None)
        if not away_c:
            return None

        def side(c: dict[str, Any]) -> tuple[str, str | None, Any]:
            team = c.get("team") or {}
            name = team.get("displayName") or team.get("shortDisplayName") or team.get("name") or ""
            logo = (team.get("logo") or team.get("logos", [{}])[0].get("href") if team.get("logos") else None)
            return name, logo, c.get("score")

        home_name, home_logo, hs = side(home_c)
        away_name, away_logo, as_ = side(away_c)
        if not home_name or not away_name:
            return None

        status_type = (((ev.get("competitions") or [{}])[0].get("status") or {}).get("type")
                       or (ev.get("status") or {}).get("type") or {})
        state = str(status_type.get("state") or "").lower()   # pre | in | post
        status = {"pre": "scheduled", "in": "live", "post": "finished"}.get(state, "scheduled")
        if status == "scheduled":
            hs = as_ = None

        kickoff = ev.get("date")

        comp_name = league_name
        c0 = (ev.get("competitions") or [{}])[0]
        if c0.get("league", {}).get("name"):
            comp_name = c0["league"]["name"]

        return self.build_obs(
            home_team=home_name,
            away_team=away_name,
            competition=comp_name,
            kickoff_at=kickoff,
            home_score=hs,
            away_score=as_,
            status=status,
            minute=status_type.get("shortDetail") if status == "live" else None,
            home_crest=home_logo,
            away_crest=away_logo,
            raw={"id": ev.get("id"), "state": state},
        )
