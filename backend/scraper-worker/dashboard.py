"""Accuracy dashboard — per source: observations, consensus wins/losses,
last success. Flags anything under 70% for a day.

Run: python dashboard.py
"""
from __future__ import annotations

import asyncio

from db import conn, close_pool


async def show() -> None:
    async with conn() as c:
        if c is None:
            print("No DATABASE_URL set.")
            return
        cur = await c.execute(
            """
            SELECT source, observations, consensus_wins, consensus_losses,
                   CASE WHEN (consensus_wins + consensus_losses) > 0
                        THEN ROUND(100.0 * consensus_wins / (consensus_wins + consensus_losses), 1)
                        ELSE NULL END AS accuracy_pct,
                   weight, flagged, last_success, last_error
            FROM source_accuracy
            ORDER BY accuracy_pct DESC NULLS LAST
            """
        )
        rows = await cur.fetchall()
    print(f"{'source':12} {'obs':>8} {'wins':>7} {'loss':>6} {'acc%':>7} {'w':>5} {'flag':>5}  last_success")
    for r in rows:
        print(
            f"{r['source']:12} {r['observations'] or 0:>8} {r['consensus_wins'] or 0:>7} "
            f"{r['consensus_losses'] or 0:>6} {str(r['accuracy_pct'] or '—'):>7} "
            f"{r['weight']:>5.2f} {'FLAG' if r['flagged'] else '':>5}  {r['last_success']}"
        )
        if r.get("last_error"):
            print(f"{'':12} last_error: {r['last_error']}")


async def main() -> None:
    await show()
    await close_pool()


if __name__ == "__main__":
    asyncio.run(main())
