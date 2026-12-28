"""Normalization — team slugs, competition slugs, match IDs.

The match ID is OUR identity, not an upstream one:
    sha1(f"{date}|{competition_slug}|{home_slug}|{away_slug}")[:32]
where `date` is the UTC kickoff date (YYYY-MM-DD). Five sources disagree on
spelling and upstream ids, so the canonical hash is what lets the reconciler
group their observations.
"""
from __future__ import annotations

import hashlib
import re
import unicodedata
from datetime import datetime, timezone

# Tokens dropped when slugging a team name. Mirror of normalizeTeam() in the
# Node sportsStreamService so ids agree across the two runtimes.
_DROP_TOKENS = {
    "fc", "cf", "sc", "afc", "ac", "club", "de", "da", "do", "del", "the",
    "team", "if", "fk", "bk", "sk", "cd", "ud", "sd", "cp", "ca", "rc",
    "rcd", "athletic", "atletico", "sporting", "od", "boldklub", "fodbold",
}


def normalize_text(value: str | None) -> str:
    if not value:
        return ""
    s = unicodedata.normalize("NFKD", str(value))
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = s.lower()
    s = s.replace("ø", "o").replace("đ", "d").replace("ł", "l")
    s = s.replace("æ", "ae").replace("þ", "th").replace("ß", "ss")
    s = re.sub(r"[^a-z0-9 ]+", " ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def team_slug(name: str | None) -> str:
    """Canonical lowercase slug for a team name (hash component)."""
    norm = normalize_text(name)
    tokens = [t for t in norm.split(" ") if t and t not in _DROP_TOKENS]
    if not tokens:
        tokens = norm.split(" ")
    return "-".join(tokens) or "unknown"


def competition_slug(name: str | None) -> str:
    """Canonical lowercase slug for a competition name."""
    norm = normalize_text(name)
    return "-".join(norm.split(" ")) or "unknown"


def kickoff_date_str(kickoff: str | datetime | None) -> str:
    """UTC date (YYYY-MM-DD) from an ISO string / datetime. Empty if unknown."""
    if not kickoff:
        return ""
    if isinstance(kickoff, datetime):
        dt = kickoff
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%d")
    s = str(kickoff).strip()
    if not s:
        return ""
    try:
        s2 = s.replace("Z", "+00:00")
        dt = datetime.fromisoformat(s2)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%d")
    except Exception:
        m = re.match(r"(\d{4}-\d{2}-\d{2})", s)
        return m.group(1) if m else ""


def match_id(
    kickoff: str | datetime | None,
    competition: str | None,
    home: str | None,
    away: str | None,
) -> str:
    """Stable identity: date + competition_slug + home_slug + away_slug."""
    date = kickoff_date_str(kickoff)
    key = "|".join([date, competition_slug(competition), team_slug(home), team_slug(away)])
    return hashlib.sha1(key.encode("utf-8")).hexdigest()[:32]


def normalize_status(raw: str | None) -> str:
    """Map any upstream status string to our normalized lowercase set."""
    if not raw:
        return "scheduled"
    s = str(raw).strip().lower()
    if s in ("live", "in", "inprogress", "in_play", "1h", "2h", "ht", "firsthalf",
             "secondhalf", "et", "pen", "playing", "current"):
        return "live"
    if s in ("finished", "ft", "fulltime", "full_time", "full-time", "post",
             "ended", "afterpen", "afteret", "aet", "ap"):
        return "finished"
    if s in ("postponed", "pst", "postp"):
        return "postponed"
    if s in ("cancelled", "canceled", "canc", "abandoned", "abd"):
        return "cancelled"
    if s in ("suspended", "susp"):
        return "postponed"
    if s in ("scheduled", "notstarted", "ns", "pre", "timed", "tbd", "tba", ""):
        return "scheduled"
    # Contains hints
    if "live" in s or "progress" in s:
        return "live"
    if "finish" in s or s.startswith("ft"):
        return "finished"
    return "scheduled"
