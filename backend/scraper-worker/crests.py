"""Crest migration — download upstream logos once, store in R2 under a
content-hashed filename, serve from our CDN. Nothing hotlinks upstream.

Uses the S3-compatible API with boto3 (or a minimal SigV4 via httpx if boto3
is absent). We keep it simple: a small httpx PUT signed with AWS SigV4.
"""
from __future__ import annotations

import hashlib
import hmac
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlparse

import httpx

from config import settings
from teams import set_team_crest, team_crest


def content_hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:16]


def crest_key(source_slug: str, data: bytes, ext: str = "png") -> str:
    """Cache-busting filename: crests/<team-slug>-<hash>.<ext>."""
    return f"crests/{source_slug}-{content_hash(data)}.{ext}"


def _guess_ext(content_type: str | None) -> str:
    ct = (content_type or "").lower()
    if "svg" in ct:
        return "svg"
    if "webp" in ct:
        return "webp"
    if "jpeg" in ct or "jpg" in ct:
        return "jpg"
    return "png"


async def _upload_to_r2(key: str, data: bytes, content_type: str) -> str | None:
    """PUT the object to R2 via its S3 endpoint. Returns the public CDN URL."""
    if not (settings.r2_endpoint and settings.r2_access_key and settings.r2_secret_key):
        return None
    endpoint = settings.r2_endpoint.rstrip("/")
    parsed = urlparse(endpoint)
    host = parsed.netloc
    url = f"{endpoint}/{settings.r2_bucket}/{key}"

    now = datetime.now(timezone.utc)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = now.strftime("%Y%m%d")
    region = "auto"
    service = "s3"

    payload_hash = hashlib.sha256(data).hexdigest()
    canonical_uri = f"/{settings.r2_bucket}/{key}"
    canonical_headers = (
        f"content-type:{content_type}\n"
        f"host:{host}\n"
        f"x-amz-content-sha256:{payload_hash}\n"
        f"x-amz-date:{amz_date}\n"
    )
    signed_headers = "content-type;host;x-amz-content-sha256;x-amz-date"
    canonical_request = (
        f"PUT\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    )
    scope = f"{date_stamp}/{region}/{service}/aws4_request"
    string_to_sign = (
        f"AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n"
        + hashlib.sha256(canonical_request.encode()).hexdigest()
    )

    def _sign(key: bytes, msg: str) -> bytes:
        return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()

    k_date = _sign(("AWS4" + settings.r2_secret_key).encode("utf-8"), date_stamp)
    k_region = _sign(k_date, region)
    k_service = _sign(k_region, service)
    k_signing = _sign(k_service, "aws4_request")
    signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

    authorization = (
        f"AWS4-HMAC-SHA256 Credential={settings.r2_access_key}/{scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )

    headers = {
        "Content-Type": content_type,
        "Host": host,
        "x-amz-content-sha256": payload_hash,
        "x-amz-date": amz_date,
        "Authorization": authorization,
    }
    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.put(url, content=data, headers=headers)
        if resp.status_code in (200, 201, 204):
            return f"{settings.crest_cdn_base.rstrip('/')}/{key}"
    except Exception as e:  # pragma: no cover
        print(f"[crests] R2 upload failed {key}: {e}")
    return None


async def migrate_crest(team_slug: str, upstream_url: str) -> str | None:
    """Download an upstream crest once, rehost to R2, return the CDN URL."""
    if not upstream_url:
        return await team_crest(team_slug)
    existing = await team_crest(team_slug)
    if existing and settings.crest_cdn_base in existing:
        return existing

    try:
        async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
            resp = await client.get(upstream_url, headers={
                "User-Agent": "Mozilla/5.0 (compatible; RealSSACrestBot/1.0)",
                "Accept": "image/*,*/*;q=0.8",
            })
        if resp.status_code != 200 or not resp.content:
            return None
        data = resp.content
        ext = _guess_ext(resp.headers.get("content-type"))
        key = crest_key(team_slug, data, ext)
        cdn_url = await _upload_to_r2(key, data, resp.headers.get("content-type") or "image/png")
        if cdn_url:
            await set_team_crest(team_slug, cdn_url)
            return cdn_url
    except Exception as e:  # pragma: no cover
        print(f"[crests] download failed {team_slug}: {e}")
    return None


async def migrate_from_observations(limit: int = 200) -> int:
    """Sweep fresh observations for upstream crest URLs and migrate them."""
    from db import conn

    count = 0
    async with conn() as c:
        if c is None:
            return 0
        cur = await c.execute(
            """
            SELECT match_id, home_team, away_team, raw FROM match_observations
            WHERE observed_at > NOW() - INTERVAL '2 hours'
            ORDER BY observed_at DESC LIMIT %s
            """,
            (limit,),
        )
        rows = await cur.fetchall()
    for r in rows:
        # Adapters pack upstream crest URLs into `raw` when available.
        raw = r.get("raw") or {}
        if isinstance(raw, str):
            import json

            try:
                raw = json.loads(raw)
            except Exception:
                raw = {}
        for team_name, key in ((r.get("home_team"), "home_crest"), (r.get("away_team"), "away_crest")):
            url = raw.get(key) if isinstance(raw, dict) else None
            if url and team_name:
                from normalize import team_slug as _slug

                got = await migrate_crest(_slug(team_name), url)
                if got:
                    count += 1
    return count
