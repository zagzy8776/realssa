"""Consensus logic — pure functions, unit-testable without a database.

Rules (from the spec):
  • majority: 3+ agreeing => `confirmed`, 2 => `probable`, 1 => `single-source`
  • on conflict: take the highest-trust source's value, but KEEP the
    disagreement (a stuck 2-1 against three 3-1s is a broken parser)
"""
from __future__ import annotations

from collections import Counter
from typing import Any

from normalize import competition_slug, team_slug

# Trust order used only as a tiebreaker when weights are equal.
TRUST = {"sofascore": 0.95, "fotmob": 0.9, "espn": 0.85, "flashscore": 0.8, "soccerway": 0.7}


def _signature(obs: dict[str, Any]) -> tuple:
    return (obs.get("home_score"), obs.get("away_score"), obs.get("status"))


def consensus_level(n_agree: int) -> str:
    if n_agree >= 3:
        return "confirmed"
    if n_agree == 2:
        return "probable"
    return "single-source"


def _trust(o: dict[str, Any], weights: dict[str, float]) -> float:
    w = weights.get(o["source"], 1.0)
    return w * 0.9 + TRUST.get(o["source"], 0.6) * 0.1


def resolve_group(observations: list[dict[str, Any]], weights: dict[str, float]) -> dict[str, Any]:
    """Resolve one match_id's observations into a canonical row."""
    sigs = Counter(_signature(o) for o in observations)
    top_sig, top_count = sigs.most_common(1)[0]
    agree = [o for o in observations if _signature(o) == top_sig]
    disagree = [o for o in observations if _signature(o) != top_sig]
    level = consensus_level(top_count)

    pool = agree if agree else observations
    winner = max(pool, key=lambda o: _trust(o, weights))

    kickoff = winner.get("kickoff_at") or next(
        (o.get("kickoff_at") for o in observations if o.get("kickoff_at")), None
    )
    comp = winner.get("competition") or next(
        (o.get("competition") for o in observations if o.get("competition")), "Football"
    )
    home_team = winner.get("home_team") or next(
        (o.get("home_team") for o in observations if o.get("home_team")), ""
    )
    away_team = winner.get("away_team") or next(
        (o.get("away_team") for o in observations if o.get("away_team")), ""
    )

    notes = {
        "level": level,
        "agreeing": top_count,
        "winner_source": winner.get("source"),
        "winner_signature": list(top_sig),
        "disagreements": [
            {
                "source": o.get("source"),
                "score": f"{o.get('home_score')}-{o.get('away_score')}",
                "status": o.get("status"),
            }
            for o in disagree
        ],
    }

    return {
        "match_id": winner.get("match_id"),
        "competition": comp,
        "competition_slug": competition_slug(comp),
        "home_team": home_team,
        "away_team": away_team,
        "home_team_slug": team_slug(home_team),
        "away_team_slug": team_slug(away_team),
        "home_score": winner.get("home_score"),
        "away_score": winner.get("away_score"),
        "status": winner.get("status") or "scheduled",
        "minute": winner.get("minute"),
        "kickoff_at": kickoff,
        "consensus": level,
        "observation_count": len(observations),
        "source": winner.get("source"),
        "notes": notes,
        "winners": [o["source"] for o in agree],
        "losers": [o["source"] for o in disagree],
    }
