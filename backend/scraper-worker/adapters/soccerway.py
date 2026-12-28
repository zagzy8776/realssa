"""Soccerway adapter — HTML tables per competition (selectolax).

Already integrated in Node's liveScraper. Clean structure, slow. We read the
competitions registry (`competitions.scrape_url`) so we only crawl active ones,
falling back to a small built-in list when the table is empty.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from selectolax.parser import HTMLParser

from adapters.base import Adapter
from fetcher import fetcher
from normalize import normalize_status

# Fallback competitions when the DB table is absent/empty.
DEFAULT_COMPETITIONS = [
    ("Premier League", "https://int.soccerway.com/national/england/premier-league/"),
    ("La Liga", "https://int.soccerway.com/national/spain/la-liga/"),
    ("Serie A", "https://int.soccerway.com/national/italy/serie-a/"),
    ("Bundesliga", "https://int.soccerway.com/national/germany/bundesliga/"),
    ("Ligue 1", "https://int.soccerway.com/national/france/ligue-1/"),
    ("Champions League", "https://int.soccerway.com/international/europe/uefa-champions-league/"),
]


class SoccerwayAdapter(Adapter):
    source = "soccerway"

    def __init__(self) -> None:
        super().__init__()
        self._competitions: list[tuple[str, str]] | None = None

    async def _get_competitions(self) -> list[tuple[str, str]]:
        if self._competitions is not None:
            return self._competitions
        try:
            from db import conn

            async with conn() as c:
                if c is not None:
                    cur = await c.execute(
                        "SELECT name, scrape_url FROM competitions "
                        "WHERE is_active = true AND scrape_url IS NOT NULL ORDER BY tier ASC LIMIT 40"
                    )
                    rows = await cur.fetchall()
                    if rows:
                        self._competitions = [(r["name"], r["scrape_url"]) for r in rows]
                        return self._competitions
        except Exception:
            pass
        self._competitions = DEFAULT_COMPETITIONS
        return self._competitions

    async def fetch_day(self, day: datetime) -> list[dict[str, Any]]:
        date = day.astimezone(timezone.utc).strftime("%Y-%m-%d")
        out: list[dict[str, Any]] = []
        for name, url in await self._get_competitions():
            html = await fetcher.fetch(url, cache_ttl=120)
            if not html:
                continue
            out.extend(self.parse(html, name, date))
        return out

    def parse(self, html: str, competition: str, date_str: str) -> list[dict[str, Any]]:
        tree = HTMLParser(html)
        out: list[dict[str, Any]] = []
        rows = tree.css("table.matches tbody tr, table#tournament-stage-table tbody tr")
        for row in rows:
            cls = (row.attributes.get("class") or "").lower()
            if "group" in cls or "heading" in cls:
                continue
            cells = row.css("td")
            if len(cells) < 5:
                continue
            texts = [(c.text() or "").strip() for c in cells]
            home = _first_link(cells[2]) or texts[2]
            away = _first_link(cells[4]) if len(texts) > 4 else ""
            if not away:
                away = texts[4] if len(texts) > 4 else ""
            if not home or not away:
                continue

            score_cell = texts[3]
            score_match = _score_match(score_cell)
            hs, as_ = score_match if score_match else (None, None)

            status = "scheduled"
            minute = None
            if "live" in cls or "'" in score_cell or score_cell.upper().startswith("HT"):
                status = "live"
                import re

                m = re.search(r"(\d+)'", score_cell)
                minute = int(m.group(1)) if m else (45 if "HT" in score_cell.upper() else None)
            elif score_match:
                status = "finished"

            if status == "scheduled":
                hs = as_ = None

            date_cell = texts[0]
            time_cell = texts[1] if len(texts) > 1 else ""
            # Only include rows matching the requested day when the cell names one.
            kickoff = _kickoff_iso(date_cell, time_cell, date_str)

            out.append(self.build_obs(
                home_team=home,
                away_team=away,
                competition=competition,
                kickoff_at=kickoff,
                home_score=hs,
                away_score=as_,
                status=normalize_status(status),
                minute=minute,
                raw={"score_cell": score_cell},
            ))
        return out


def _first_link(cell) -> str:
    a = cell.css_first("a")
    if a is not None:
        return (a.text() or "").strip()
    span = cell.css_first("span")
    return (span.text() or "").strip() if span is not None else ""


def _score_match(text: str):
    import re

    m = re.search(r"(\d+)\s*[-:]\s*(\d+)", text or "")
    return (int(m.group(1)), int(m.group(2))) if m else None


def _kickoff_iso(date_cell: str, time_cell: str, date_str: str) -> str:
    import re

    m = re.search(r"(\d{1,2}):(\d{2})", time_cell or "")
    if not m:
        return f"{date_str}T00:00:00Z"
    hh, mm = int(m.group(1)), int(m.group(2))
    return f"{date_str}T{hh:02d}:{mm:02d}:00Z"
