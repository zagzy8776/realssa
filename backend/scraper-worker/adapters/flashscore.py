"""Flashscore.mobi adapter — HTML (selectolax).

Most complete coverage of the lot, already half-integrated in Node. Most
hostile to scrape; this worker's proxy rotation + UA list + 429 backoff is what
keeps it alive.

flashscore.mobi serves date pages: /?d=YYYY-MM-DD (homepage = today) with a
`#score-data` container: <h4> league headings, then `<span class="...">HH:MM</span>`
or live minute, followed by a text node "Home - Away" and an `<a>` with the
score/status class (`live` / `fin`).
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from selectolax.parser import HTMLParser

from adapters.base import Adapter
from fetcher import fetcher
from normalize import normalize_status

BASE = "https://www.flashscore.mobi/"


class FlashscoreAdapter(Adapter):
    source = "flashscore"

    async def fetch_day(self, day: datetime) -> list[dict[str, Any]]:
        date = day.astimezone(timezone.utc).strftime("%Y-%m-%d")
        url = f"{BASE}?d={date}"
        html = await fetcher.fetch(url, cache_ttl=90)
        if not html:
            return []
        return self.parse(html, date)

    def parse(self, html: str, date_str: str) -> list[dict[str, Any]]:
        tree = HTMLParser(html)
        container = tree.css_first("#score-data")
        if not container:
            return []
        out: list[dict[str, Any]] = []
        current_league = ""

        for node in container.iter():
            tag = node.tag
            if tag == "h4":
                current_league = _text(node).replace("Standings", "").strip() or current_league
                continue
            if tag != "span":
                continue
            text = _text(node)
            # A time or live minute marker ("72'", "HT") sits on the span.
            status_hint = text.strip()
            # The following sibling text node carries "Home - Away".
            sib = node.next_sibling
            teams_text = ""
            anchor = None
            guard = 0
            while sib is not None and guard < 6:
                if sib.tag_name == "#text":
                    s = (sib.text() or "").strip()
                    if " - " in s:
                        teams_text = s
                        break
                elif sib.tag_name == "a" and anchor is None:
                    anchor = sib
                sib = sib.next_sibling
                guard += 1

            if " - " not in teams_text:
                continue
            home, _, away = teams_text.partition(" - ")
            home, away = home.strip(), away.strip()
            if not home or not away:
                continue

            href = anchor.attributes.get("href", "") if anchor is not None else ""
            score_text = _text(anchor) if anchor is not None else ""
            anchor_cls = (anchor.attributes.get("class", "") if anchor is not None else "").lower()

            status = "scheduled"
            minute = None
            if "live" in anchor_cls or status_hint.endswith("'") or status_hint.upper() == "HT":
                status = "live"
                import re

                m = re.search(r"(\d+)'", status_hint)
                if m:
                    minute = int(m.group(1))
                elif status_hint.upper() == "HT":
                    minute = 45
            elif "fin" in anchor_cls:
                status = "finished"

            hs = as_ = None
            import re

            sm = re.search(r"(\d+)\s*[-:]\s*(\d+)", score_text)
            if sm:
                hs, as_ = int(sm.group(1)), int(sm.group(2))

            kickoff = f"{date_str}T{status_hint}" if re.match(r"^\d{1,2}:\d{2}$", status_hint) else None
            if kickoff:
                kickoff = _local_time_to_iso(date_str, status_hint)

            if status == "scheduled":
                hs = as_ = None

            out.append(self.build_obs(
                home_team=home,
                away_team=away,
                competition=current_league or "Football",
                kickoff_at=kickoff,
                home_score=hs,
                away_score=as_,
                status=normalize_status(status),
                minute=minute,
                raw={"href": href, "cls": anchor_cls},
            ))
        return out


def _text(node) -> str:
    try:
        return (node.text() or "").strip()
    except Exception:
        return ""


def _local_time_to_iso(date_str: str, hhmm: str) -> str:
    # flashscore.mobi renders local (Europe/London-ish) times; treat as UTC
    # for identity purposes — the date+teams still form a stable match_id.
    try:
        hh, mm = [int(x) for x in hhmm.split(":")]
        return f"{date_str}T{hh:02d}:{mm:02d}:00Z"
    except Exception:
        return f"{date_str}T00:00:00Z"
