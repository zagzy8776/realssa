"""Configuration for the RealSSA sports scraper worker.

The worker is deliberately standalone: it talks to Postgres (writes only) and
to upstream keyless sources through a proxy pool. Nothing here is imported by
the Node backend.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field


@dataclass(frozen=True)
class Settings:
    database_url: str = os.getenv("DATABASE_URL", "")
    # The proxy pool is shared with the Node service via Redis (proxyPoolService
    # publishes `proxy:pool:v1` as a JSON array of {ipPort, latency}). We read it
    # so the worker egresses from a different IP pool than the API server.
    redis_url: str = os.getenv("REDIS_URL", "")
    proxy_pool_key: str = os.getenv("PROXY_POOL_KEY", "proxy:pool:v1")
    # If Redis is missing, these comma-separated `host:port` proxies are used
    # (or none, in which case the worker egresses directly).
    static_proxies: tuple[str, ...] = field(
        default_factory=lambda: tuple(
            p.strip() for p in os.getenv("SCRAPER_PROXIES", "").split(",") if p.strip()
        )
    )
    # How often the reconciler runs (seconds). The spec asks for every 60s.
    reconcile_interval: int = int(os.getenv("RECONCILE_INTERVAL", "60"))
    # How often a scrape sweep runs (seconds). Keep it gentle per source.
    scrape_interval: int = int(os.getenv("SCRAPE_INTERVAL", "120"))
    # Minimum cache TTL for an upstream fetch (spec: at least 60s).
    fetch_cache_ttl: int = int(os.getenv("FETCH_CACHE_TTL", "60"))
    # Concurrency cap per domain (spec: two).
    max_concurrency_per_domain: int = int(os.getenv("MAX_CONCURRENCY_PER_DOMAIN", "2"))
    # Delay jitter between requests (spec: 0.8–2.5s).
    jitter_min: float = float(os.getenv("JITTER_MIN", "0.8"))
    jitter_max: float = float(os.getenv("JITTER_MAX", "2.5"))
    # 429 backoff ceiling in seconds.
    rate_limit_backoff_max: int = int(os.getenv("RATE_LIMIT_BACKOFF_MAX", "900"))
    # Crest rehosting (R2 S3-compatible API).
    r2_endpoint: str = os.getenv("CLOUDFLARE_R2_ENDPOINT", "")
    r2_access_key: str = os.getenv("CLOUDFLARE_R2_ACCESS_KEY_ID", "")
    r2_secret_key: str = os.getenv("CLOUDFLARE_R2_SECRET_ACCESS_KEY", "")
    r2_bucket: str = os.getenv("CLOUDFLARE_R2_BUCKET", "realssa-media")
    # Public CDN base for crests, e.g. https://media.realssanews.com.ng
    crest_cdn_base: str = os.getenv("CREST_CDN_BASE", "https://realssanews.com.ng/crests")
    # Team-name fuzzy match threshold (trigram similarity). Below this, queue
    # the alias for manual review.
    team_match_threshold: float = float(os.getenv("TEAM_MATCH_THRESHOLD", "0.62"))
    # How many days forward/back the scrape sweep covers.
    day_window: int = int(os.getenv("SCRAPE_DAY_WINDOW", "1"))
    # Standings crawl cadence (seconds).
    standings_interval: int = int(os.getenv("STANDINGS_INTERVAL", "1800"))


settings = Settings()
