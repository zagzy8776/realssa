"""Standings crawler — FlashScore.mobi `table.standings` → `league_tables`.

The Node flashScoreStandings.js is repointed here (called via a thin route or
left in place as a fallback) so standings and fixtures share the worker's
proxy pool and dead-source memory. Same output shape the standings endpoint
reads: {position, team, teamCrest, played, won, drawn, lost, gf, ga, gd, points}.
"""
from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any

from selectolax.parser import HTMLParser

from db import conn
from fetcher import fetcher

BASE = "https://www.flashscore.mobi"

LEAGUE_HINTS = [
    ("epl", "Premier League", re.compile(r"premier league", re.I)),
    ("laliga", "La Liga", re.compile(r"la liga|laliga", re.I)),
    ("bundesliga", "Bundesliga", re.compile(r"bundesliga", re.I)),
    ("seriea", "Serie A", re.compile(r"serie a", re.I)),
    ("ligue1", "Ligue 1", re.compile(r"ligue 1", re.I)),
    ("champions", "Champions League", re.compile(r"champions league", re.I)),
    ("eredivisie", "Eredivisie", re.compile(r"eredivisie", re.I)),
    ("primeira", "Primeira Liga", re.compile(r"primeira liga", re.I)),
    ("superlig", "Süper Lig", re.compile(r"s[uü]per lig", re.I)),
    ("scottish", "Scottish Premiership", re.compile(r"scottish", re.I)),
]


async def discover_standings_links() -> list[dict[str, str]]:
    html = await fetcher.fetch(BASE + "/", cache_ttl=600)
    if not html:
        return []
    tree = HTMLParser(html)
    found: list[dict[str, str]] = []
    seen: set[str] = set()
    for a in tree.css('a[href*="/standings/"]'):
        href = a.attributes.get("href") or ""
        if not href or href in seen:
            continue
        context = ((a.text() or "") + " " + ((a.parent.text() or "") if a.parent else ""))[:120]
        for slug, name, pattern in LEAGUE_HINTS:
            if pattern.search(context) or pattern.search(href):
                seen.add(href)
                found.append({"slug": slug, "name": name, "url": BASE + href})
                break
    return found


def parse_flashscore_standings(html: str) -> list[dict[str, Any]]:
    tree = HTMLParser(html)
    rows: list[dict[str, Any]] = []
    table = tree.css_first("table.standings")
    if table is None:
        return rows
    for tr in table.css("tr"):
        cells = tr.css("td")
        if len(cells) < 8:
            continue
        texts = [(c.text() or "").strip() for c in cells]
        m_pos = re.search(r"(\d+)", texts[0])
        position = int(m_pos.group(1)) if m_pos else len(rows) + 1

        left = tr.css_first("td.left")
        team = (left.text() or "").strip() if left is not None else texts[1]
        if not team:
            continue
        played = _int(texts[2])
        won = _int(texts[3])
        drawn = _int(texts[4])
        lost = _int(texts[5])
        gm = re.search(r"(\d+)\s*[:\-–]\s*(\d+)", texts[6] or "")
        gf = int(gm.group(1)) if gm else 0
        ga = int(gm.group(2)) if gm else 0
        points = _int(texts[7])
        rows.append({
            "position": position, "team": team, "teamCrest": None,
            "played": played, "won": won, "drawn": drawn, "lost": lost,
            "gf": gf, "ga": ga, "gd": gf - ga, "points": points,
        })
    return rows


def _int(v: str) -> int:
    try:
        return int(re.sub(r"[^\d-]", "", v or "") or 0)
    except ValueError:
        return 0


async def run_standings() -> dict[str, Any]:
    links = await discover_standings_links()
    by_league: dict[str, int] = {}
    upserted = 0
    async with conn() as c:
        if c is None:
            return {"crawled": len(links), "upserted": 0, "byLeague": by_league}
        for link in links:
            html = await fetcher.fetch(link["url"], cache_ttl=300)
            if not html:
                continue
            rows = parse_flashscore_standings(html)
            if not rows:
                continue
            by_league[link["slug"]] = len(rows)
            try:
                await c.execute(
                    """
                    INSERT INTO league_tables (league_slug, standings, scraped_at, source)
                    VALUES (%s, %s, NOW(), 'flashscore')
                    ON CONFLICT (league_slug, season) DO UPDATE
                      SET standings = EXCLUDED.standings, scraped_at = NOW(), source = 'flashscore'
                    """,
                    (link["slug"], _json(rows)),
                )
                upserted += 1
            except Exception as e:
                print(f"[standings] upsert failed ({link['slug']}): {e}")
    return {"crawled": len(links), "upserted": upserted, "byLeague": by_league}


def _json(obj: Any) -> str:
    import json

    return json.dumps(obj, default=str)
