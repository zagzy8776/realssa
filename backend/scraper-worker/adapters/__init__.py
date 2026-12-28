"""Adapter registry — five independent keyless sources."""
from adapters.espn import EspnAdapter
from adapters.flashscore import FlashscoreAdapter
from adapters.fotmob import FotmobAdapter
from adapters.soccerway import SoccerwayAdapter
from adapters.sofascore import SofascoreAdapter


def all_adapters():
    """Ordered by usefulness (Sofascore and FotMob first — JSON, high signal)."""
    return [
        SofascoreAdapter(),
        FotmobAdapter(),
        EspnAdapter(),
        FlashscoreAdapter(),
        SoccerwayAdapter(),
    ]
