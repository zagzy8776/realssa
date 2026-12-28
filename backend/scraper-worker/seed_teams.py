"""Apply the team/alias seeds. Run once: python seed_teams.py"""
from __future__ import annotations

import asyncio
import pathlib

from db import conn, close_pool, ensure_schema

SEED_DIR = pathlib.Path(__file__).parent / "seeds"


async def main() -> None:
    await ensure_schema()
    async with conn() as c:
        if c is None:
            print("No DATABASE_URL set.")
            return
        for path in sorted(SEED_DIR.glob("*.sql")):
            sql = path.read_text(encoding="utf-8")
            await c.execute(sql)
            print(f"[seed] applied {path.name}")
    await close_pool()


if __name__ == "__main__":
    asyncio.run(main())
