"""Team identity: canonical names, per-source aliases, fuzzy resolution.

`TeamResolver.resolve(source, name)` returns the canonical team row (or a
queued one). Lookup order: exact per-source alias → global alias → canonical
slug → trigram similarity (above threshold: record alias; below: needs_review).
"""
from typing import Any

from config import settings
from db import conn
from fuzzy import trigram_similarity
from normalize import normalize_text, team_slug


async def get_team_by_alias(source, alias_norm):
    async with conn() as c:
        if c is None:
            return None
        cur = await c.execute(
            "SELECT t.* FROM team_aliases a JOIN teams t ON t.id = a.team_id "
            "WHERE a.source = %s AND a.alias_norm = %s", (source, alias_norm))
        row = await cur.fetchone()
        if row:
            return row
        cur = await c.execute(
            "SELECT t.* FROM team_aliases a JOIN teams t ON t.id = a.team_id "
            "WHERE a.alias_norm = %s LIMIT 1", (alias_norm,))
        return await cur.fetchone()


async def find_all_teams():
    async with conn() as c:
        if c is None:
            return []
        cur = await c.execute(
            "SELECT id, slug, canonical_name, country, league_slug, crest_url FROM teams")
        return await cur.fetchall()


async def insert_alias(team_id, source, alias, alias_norm, similarity=None, needs_review=False):
    async with conn() as c:
        if c is None or team_id is None:
            return
        await c.execute(
            "INSERT INTO team_aliases (team_id, source, alias, alias_norm, similarity, needs_review) "
            "VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT (source, alias_norm) DO UPDATE SET "
            "team_id = COALESCE(EXCLUDED.team_id, team_aliases.team_id), "
            "similarity = EXCLUDED.similarity, needs_review = EXCLUDED.needs_review",
            (team_id, source, alias, alias_norm, similarity, needs_review))


async def upsert_team(slug, canonical_name, country=None, league_slug=None, crest_url=None):
    async with conn() as c:
        if c is None:
            return None
        cur = await c.execute(
            "INSERT INTO teams (slug, canonical_name, country, league_slug, crest_url) "
            "VALUES (%s,%s,%s,%s,%s) ON CONFLICT (slug) DO UPDATE SET "
            "canonical_name = COALESCE(NULLIF(teams.canonical_name, ''), EXCLUDED.canonical_name), "
            "country = COALESCE(EXCLUDED.country, teams.country), "
            "league_slug = COALESCE(EXCLUDED.league_slug, teams.league_slug), "
            "crest_url = COALESCE(EXCLUDED.crest_url, teams.crest_url), "
            "updated_at = NOW() RETURNING id",
            (slug, canonical_name, country, league_slug, crest_url))
        row = await cur.fetchone()
        return row["id"] if row else None


async def set_team_crest(slug, crest_url):
    async with conn() as c:
        if c is None:
            return
        await c.execute("UPDATE teams SET crest_url = %s, updated_at = NOW() WHERE slug = %s",
                        (crest_url, slug))


async def team_crest(slug):
    async with conn() as c:
        if c is None:
            return None
        cur = await c.execute("SELECT crest_url FROM teams WHERE slug = %s", (slug,))
        row = await cur.fetchone()
        return row["crest_url"] if row else None


class TeamResolver:
    """Resolve source team names to canonical teams (DB-backed, cached)."""

    def __init__(self):
        self._cache: dict[tuple[str, str], Any] = {}
        self._teams = None

    async def _all_teams(self):
        if self._teams is None:
            self._teams = await find_all_teams()
        return self._teams

    def invalidate(self):
        self._cache.clear()
        self._teams = None

    async def resolve(self, source, name):
        if not name:
            return None
        alias_norm = normalize_text(name)
        key = (source, alias_norm)
        if key in self._cache:
            return self._cache[key]

        hit = await get_team_by_alias(source, alias_norm)
        if hit:
            self._cache[key] = hit
            return hit

        slug = team_slug(name)
        teams = await self._all_teams()
        for t in teams:
            if t["slug"] == slug:
                await insert_alias(t["id"], source, name.strip(), alias_norm, 1.0, False)
                self._cache[key] = t
                return t

        best_sim, best_team = 0.0, None
        for t in teams:
            sim = max(
                trigram_similarity(alias_norm, normalize_text(t["canonical_name"])),
                trigram_similarity(alias_norm, normalize_text(t["slug"])),
            )
            if sim > best_sim:
                best_sim, best_team = sim, t

        if best_team is not None and best_sim >= settings.team_match_threshold:
            await insert_alias(best_team["id"], source, name.strip(), alias_norm,
                               round(best_sim, 3), False)
            self._cache[key] = best_team
            return best_team

        new_id = await upsert_team(slug, name.strip())
        await insert_alias(new_id, source, name.strip(), alias_norm, round(best_sim, 3), True)
        result = {"id": new_id, "slug": slug, "canonical_name": name.strip(),
                  "country": None, "league_slug": None, "crest_url": None}
        self._cache[key] = result
        self._teams = None
        return result


resolver = TeamResolver()
