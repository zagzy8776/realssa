/**
 * Cloudflare Worker: static SPA + API proxy.
 *
 * Primary API is Northflank. Custom domain is a fallback only.
 * A failed upstream must not surface Cloudflare's opaque 400 HTML page
 * to the browser — return clear JSON so the UI can recover.
 */
const API_ORIGINS = [
  "https://p01--realssa--nyh9rdsyb7yb.code.run",
  "https://api.realssanews.com.ng",
];

// The full ingestion engine schedules every core category plus a rotating
// set of country feeds. Run it as one coordinated cycle, not one tiny legacy
// category per minute.
const INGESTION_INTERVAL_MINUTES = 15;

const DYNAMIC_PATHS = [
  "/sitemap.xml",
  "/news-sitemap.xml",
  "/pages-sitemap.xml",
  "/locations-sitemap.xml",
  "/areas-sitemap.xml",
  "/cinema-sitemap.xml",
];

const UPSTREAM_TIMEOUT_MS = 12000;

function isBackendPath(pathname) {
  return (
    pathname.startsWith("/api/") ||
    pathname === "/rss.xml" ||
    pathname.startsWith("/rss/") ||
    DYNAMIC_PATHS.includes(pathname)
  );
}

async function proxyToOrigin(origin, request, url) {
  const target = new URL(url.pathname + url.search, origin);
  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.set("x-forwarded-host", url.host);
  headers.set("x-forwarded-proto", url.protocol.replace(":", ""));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    return await fetch(
      new Request(target.toString(), {
        method: request.method,
        headers,
        body: request.method !== "GET" && request.method !== "HEAD" ? request.body : undefined,
        redirect: "follow",
        signal: controller.signal,
      })
    );
  } finally {
    clearTimeout(timer);
  }
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (!isBackendPath(url.pathname)) {
      return env.ASSETS.fetch(request);
    }

    const origins = [];
    if (env && env.API_ORIGIN) origins.push(String(env.API_ORIGIN).replace(/\/$/, ""));
    for (const o of API_ORIGINS) {
      if (!origins.includes(o)) origins.push(o);
    }

    let lastError = null;
    for (const origin of origins) {
      try {
        const upstream = await proxyToOrigin(origin, request, url);
        const ct = upstream.headers.get("content-type") || "";
        const retryableStatus = [502, 503, 504, 521, 522, 523, 524].includes(upstream.status);
        const looksLikeCfHtml = upstream.status === 400 && ct.includes("text/html");

        if (retryableStatus || looksLikeCfHtml) {
          lastError = `upstream ${origin} returned ${upstream.status}`;
          continue;
        }

        const headers = new Headers(upstream.headers);
        headers.set("Cache-Control", "no-store");
        headers.set("x-realssa-upstream", origin);
        return new Response(upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers,
        });
      } catch (err) {
        lastError = `${origin}: ${err && err.message ? err.message : String(err)}`;
      }
    }

    if (url.pathname === "/api/health") {
      return jsonResponse(200, {
        status: "degraded",
        database: "unknown",
        upstream: "unreachable",
        error: lastError,
        timestamp: new Date().toISOString(),
      });
    }

    return jsonResponse(503, {
      error: "Backend temporarily unavailable",
      retryable: true,
      detail: lastError,
    });
  },

  async scheduled(controller, env, ctx) {
    if (!env.CRON_SECRET) {
      console.error("RSS cron skipped: configure the CRON_SECRET Worker secret.");
      return;
    }

    const minute = new Date(controller.scheduledTime).getUTCMinutes();
    if (minute % INGESTION_INTERVAL_MINUTES !== 0) return;

    const origins = [];
    if (env.API_ORIGIN) origins.push(String(env.API_ORIGIN).replace(/\/$/, ""));
    for (const origin of API_ORIGINS) {
      if (!origins.includes(origin)) origins.push(origin);
    }

    ctx.waitUntil((async () => {
      let lastError = null;
      for (const origin of origins) {
        const endpoint = new URL("/api/cron/ingest", origin);
        try {
          const response = await fetch(endpoint.toString(), {
            method: "POST",
            headers: {
              Authorization: `Bearer ${env.CRON_SECRET}`,
              Accept: "application/json",
            },
          });
          const body = await response.text();
          if (!response.ok) {
            lastError = `Full RSS ingestion via ${origin} failed (${response.status}): ${body.slice(0, 500)}`;
            continue;
          }
          console.log(`Full global RSS ingestion cycle via ${origin}: ${body.slice(0, 1000)}`);
          return;
        } catch (error) {
          lastError = `${origin}: ${error.message}`;
        }
      }
      console.error(lastError || "Full RSS ingestion failed on all origins");
    })());
  }
};
