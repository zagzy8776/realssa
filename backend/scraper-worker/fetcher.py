"""Fetcher — cached, proxied, jittered HTTP built on the politeness registry."""
from __future__ import annotations

import asyncio
import json
import random
import time
from typing import Any

import httpx

from config import settings
from politeness import registry


class Fetcher:
    def __init__(self) -> None:
        self._client: httpx.AsyncClient | None = None
        self._cache: dict[str, tuple[float, Any]] = {}

    async def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                timeout=httpx.Timeout(20.0, connect=10.0),
                follow_redirects=True,
                http2=True,
            )
        return self._client

    async def close(self) -> None:
        if self._client and not self._client.is_closed:
            await self._client.aclose()

    async def fetch(
        self,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        cache_ttl: int | None = None,
        ttl: int | None = None,
        as_text: bool = True,
        method: str = "GET",
        json_body: Any = None,
    ) -> Any | None:
        """Fetch with cache + jitter + proxy + UA + per-domain cap.

        Returns text/bytes/None. `None` means the domain is backed off or the
        request failed (callers treat that as source-unavailable).
        """
        ttl = cache_ttl if cache_ttl is not None else (ttl if ttl is not None else settings.fetch_cache_ttl)
        now = time.time()
        cached = self._cache.get(url)
        if cached and now - cached[0] < ttl:
            return cached[1]

        state = registry.state(url)
        if now < state.backoff_until:
            return None

        async with state.semaphore:
            await asyncio.sleep(random.uniform(settings.jitter_min, settings.jitter_max))
            proxy = registry.next_proxy()
            client = await self._get_client()
            req_headers = {
                "User-Agent": state.ua,
                "Accept-Language": "en-US,en;q=0.9",
                "Accept": "application/json,text/html,*/*;q=0.8",
            }
            if headers:
                req_headers.update(headers)

            resp = None
            try:
                if method.upper() == "POST":
                    resp = await client.post(url, headers=req_headers, json=json_body, proxy=proxy)
                else:
                    resp = await client.request(method.upper(), url, headers=req_headers, proxy=proxy)
            except Exception:
                # One retry on the next proxy for transient transport failures.
                try:
                    resp = await client.request(
                        method.upper(), url, headers=req_headers, proxy=registry.next_proxy()
                    )
                except Exception:
                    return None

            if resp.status_code == 429:
                registry.record_429(url)
                return None
            if resp.status_code >= 400:
                return None

            registry.record_ok(url)
            result = resp.text if as_text else resp.content
            self._cache[url] = (time.time(), result)
            return result

    async def fetch_json(self, url: str, **kwargs: Any) -> Any | None:
        text = await self.fetch(url, **kwargs)
        if text is None:
            return None
        try:
            return json.loads(text)
        except Exception:
            return None

    def clear_cache(self) -> None:
        self._cache.clear()


fetcher = Fetcher()
