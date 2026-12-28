"""Worker entry point.

Three loops (all async, each in its own task so one dead source never blocks):
  • scrape   — every SCRAPE_INTERVAL seconds, pull each adapter's day(s)
  • reconcil — every RECONCILE_INTERVAL (60s), resolve observations → matches
  • stand    — every STANDINGS_INTERVAL, FlashScore standings → league_tables

A tiny aiohttp-free HTTP health endpoint is exposed with the stdlib so Fly's
health check can probe the machine without another dependency.
"""
from __future__ import annotations

import asyncio
import json
import time
from datetime import datetime, timedelta, timezone

from adapters import all_adapters
from config import settings
from crests import migrate_from_observations
from db import close_pool, ensure_schema
from fetcher import fetcher
from observations import bump_observation_count, record_source_failure, upsert_observations
from politeness import registry
from reconciler import expire_stale_live, reconcile
from standings import run_standings

_STATS = {"last_scrape": None, "last_reconcile": None, "last_standings": None, "observations": 0}


async def scrape_once() -> int:
    today = datetime.now(timezone.utc)
    start = today - timedelta(days=settings.day_window)
    end = today + timedelta(days=settings.day_window)
    total = 0
    for adapter in all_adapters():
        try:
            obs = await adapter.fetch_range(start, end)
        except Exception as e:  # pragma: no cover
            await record_source_failure(adapter.source, str(e))
            continue
        if not obs:
            continue
        n = await upsert_observations(obs)
        total += n
        for _ in range(max(1, n)):
            await bump_observation_count(adapter.source)
        print(f"[scrape] {adapter.source}: {n} observations")
    _STATS["last_scrape"] = datetime.now(timezone.utc).isoformat()
    _STATS["observations"] += total
    return total


async def scrape_loop() -> None:
    while True:
        try:
            await scrape_once()
        except Exception as e:  # pragma: no cover
            print(f"[scrape] loop error: {e}")
        await asyncio.sleep(settings.scrape_interval)


async def reconcile_loop() -> None:
    while True:
        try:
            n = await reconcile()
            await expire_stale_live()
            _STATS["last_reconcile"] = datetime.now(timezone.utc).isoformat()
            if n:
                print(f"[reconcile] {n} canonical fixtures")
        except Exception as e:  # pragma: no cover
            print(f"[reconcile] loop error: {e}")
        await asyncio.sleep(settings.reconcile_interval)


async def standings_loop() -> None:
    while True:
        try:
            res = await run_standings()
            _STATS["last_standings"] = datetime.now(timezone.utc).isoformat()
            print(f"[standings] {res}")
        except Exception as e:  # pragma: no cover
            print(f"[standings] loop error: {e}")
        await asyncio.sleep(settings.standings_interval)


async def crest_loop() -> None:
    while True:
        try:
            n = await migrate_from_observations()
            if n:
                print(f"[crests] migrated {n} crests to R2")
        except Exception as e:  # pragma: no cover
            print(f"[crests] loop error: {e}")
        await asyncio.sleep(300)


async def _health_server(port: int = 8080) -> None:
    """Minimal stdlib health endpoint: /health -> JSON status."""
    server = await asyncio.start_server(_handle_health, "0.0.0.0", port)
    async with server:
        await server.serve_forever()


async def _handle_health(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        await reader.read(512)
        body = json.dumps({
            "ok": True,
            "proxies": registry.proxy_count(),
            **_STATS,
        }).encode()
        writer.write(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
            + f"Content-Length: {len(body)}\r\n".encode()
            + b"Connection: close\r\n\r\n" + body
        )
        await writer.drain()
    except Exception:
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def main() -> None:
    print("[worker] starting RealSSA sports scraper worker")
    await ensure_schema()
    await registry.load_proxy_pool()
    print(f"[worker] proxies loaded: {registry.proxy_count()}")

    health_port = int(__import__("os").getenv("HEALTH_PORT", "8080"))
    tasks = [
        asyncio.create_task(scrape_loop()),
        asyncio.create_task(reconcile_loop()),
        asyncio.create_task(standings_loop()),
        asyncio.create_task(crest_loop()),
        asyncio.create_task(_health_server(health_port)),
    ]
    try:
        await asyncio.gather(*tasks)
    finally:
        await fetcher.close()
        await close_pool()


if __name__ == "__main__":
    asyncio.run(main())
