"""Pure-logic tests (no DB, no network): normalization + consensus.

Run: python -m unittest discover -s tests -v   (from scraper-worker/)
"""
from __future__ import annotations

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from consensus import consensus_level, resolve_group  # noqa: E402
from fuzzy import trigram_similarity  # noqa: E402
from normalize import match_id, normalize_status, team_slug  # noqa: E402


class NormalizeTests(unittest.TestCase):
    def test_team_slug_drops_club_noise(self):
        self.assertEqual(team_slug("Manchester United FC"), "manchester-united")
        self.assertEqual(team_slug("Manchester City"), "manchester-city")
        self.assertEqual(team_slug("Bayern München"), "bayern-munchen")

    def test_match_id_is_stable_across_sources(self):
        a = match_id("2026-01-01T15:00:00Z", "Premier League", "Arsenal", "Chelsea")
        b = match_id("2026-01-01T15:00:00+00:00", "Premier League", "Arsenal", "Chelsea")
        c = match_id("2026-01-01", "Premier League", "Arsenal FC", "Chelsea")
        self.assertEqual(a, b)
        self.assertEqual(a, c)  # date + slugs agree despite the FC noise

    def test_status_normalization(self):
        for raw in ("inprogress", "1H", "live", "HT"):
            self.assertEqual(normalize_status(raw), "live")
        for raw in ("finished", "FT", "post", "ended"):
            self.assertEqual(normalize_status(raw), "finished")
        self.assertEqual(normalize_status("notstarted"), "scheduled")
        self.assertEqual(normalize_status("postponed"), "postponed")


class ConsensusTests(unittest.TestCase):
    def obs(self, source, hs, as_, status="live"):
        return {"source": source, "match_id": "m1", "home_score": hs, "away_score": as_,
                "status": status, "home_team": "Arsenal", "away_team": "Chelsea",
                "competition": "Premier League", "kickoff_at": "2026-01-01T15:00:00Z"}

    def test_three_agreeing_is_confirmed(self):
        group = [self.obs("sofascore", 3, 1), self.obs("fotmob", 3, 1),
                 self.obs("espn", 3, 1), self.obs("flashscore", 2, 1)]
        row = resolve_group(group, {})
        self.assertEqual(row["consensus"], "confirmed")
        self.assertEqual((row["home_score"], row["away_score"]), (3, 1))
        # The disagreeing source is preserved in notes.
        self.assertEqual(len(row["notes"]["disagreements"]), 1)
        self.assertEqual(row["notes"]["disagreements"][0]["source"], "flashscore")

    def test_two_agreeing_is_probable(self):
        group = [self.obs("sofascore", 1, 0), self.obs("fotmob", 1, 0)]
        self.assertEqual(resolve_group(group, {})["consensus"], "probable")

    def test_single_source(self):
        self.assertEqual(consensus_level(1), "single-source")
        row = resolve_group([self.obs("espn", 0, 2)], {})
        self.assertEqual(row["consensus"], "single-source")

    def test_trust_decides_conflict(self):
        # 2-1 vs 3-1 tie (one each): highest-trust source (sofascore) wins.
        group = [self.obs("sofascore", 2, 1), self.obs("soccerway", 3, 1)]
        row = resolve_group(group, {})
        self.assertEqual(row["source"], "sofascore")
        self.assertEqual((row["home_score"], row["away_score"]), (2, 1))


class FuzzyTests(unittest.TestCase):
    def test_trigram_close_names_match_high(self):
        self.assertGreater(trigram_similarity("manchester united", "manchester utd"), 0.5)
        self.assertLess(trigram_similarity("manchester united", "totally different"), 0.3)


if __name__ == "__main__":
    unittest.main()
