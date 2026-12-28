"""Politeness primitives: real browser UA list, per-domain state, proxy rotation."""
from __future__ import annotations

import asyncio
import random
import time
from dataclasses import dataclass
from urllib.parse import urlparse

from config import settings

# A real browser UA list — domain-stable per process so one domain doesn't
# flicker browsers between requests (that looks more bot-like, not less).
BROWSER_UAS = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0",
]


@dataclass
class DomainState:
    semaphore: asyncio.Semaphore
    ua: str
    last_request_at: float = 0.0
    backoff_until: float = 0.0
    consecutive_429: int = 0


class DomainRegistry:
    """One DomainState per host: UA, concurrency cap (2), 429 backoff."""

    def __init__(self) -> None:
        self._states: dict[str, DomainState] = {}
        self._proxies: list[str] = list(settings.static_proxies)
        self._proxy_cursor = 0

    def _domain(self, url: str) -> DomainState:
        host = urlparse(url).netloc.lower()
        state = self._states.get(host)
        if state is None:
            state = DomainState(
                semaphore=asyncio.Semaphore(settings.max_concurrency_per_domain),
                ua=random.choice(BROWSER_UAS),
            )
            self._states[host] = state
        return state

    def state(self, url: str) -> DomainState:
        return self._domain(url)

    def backed_off(self, url: str) -> bool:
        return time.time() < self._domain(url).backoff_until

    def record_429(self, url: str) -> None:
        st = self._domain(url)
        st.consecutive_429 += 1
        delay = min(settings.rate_limit_backoff_max, 30 * (2 ** (st.consecutive_429 - 1)))
        st.backoff_until = time.time() + delay

    def record_ok(self, url: str) -> None:
        st = self._domain(url)
        st.consecutive_429 = 0
        st.backoff_until = 0.0

    def next_proxy(self) -> str | None:
        if not self._proxies:
            return None
        self._proxy_cursor = (self._proxy_cursor + 1) % len(self._proxies)
        return self._proxies[self._proxy_cursor]

    def set_proxies(self, proxies: list[str]) -> None:
        if proxies:
            self._proxies = proxies

    def proxy_count(self) -> int:
        return len(self._proxies)

    async def load_proxy_pool(self) -> None:
        """Pull the shared pool from Redis (published by Node's proxyPoolService)."""
        if not settings.redis_url:
            return
        try:
            import json

            import redis.asyncio as aioredis  # type: ignore

            r = aioredis.from_url(settings.redis_url, decode_responses=True)
            raw = await r.get(settings.proxy_pool_key)
            await r.aclose()
            if not raw:
                return
            entries = json.loads(raw)
            proxies = [e["ipPort"] for e in entries if isinstance(e, dict) and e.get("ipPort")]
            self.set_proxies(proxies)
        except Exception:  # pragma: no cover - redis optional
            pass


registry = DomainRegistry()
