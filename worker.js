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

const CRON_CATEGORIES = [
  "nigerian-news",
  "ghana",
  "kenya",
  "south-africa",
  "uk",
  "usa",
  "world",
  "crypto",
  "culture",
  "entertainment",
  "sports",
  "business",
  "tech",
  "jobs",
  "lifestyle",
  "science",
  "algeria",
  "angola",
  "benin",
  "botswana",
  "burkina-faso",
  "burundi",
  "cabo-verde",
  "cameroon",
  "central-african-republic",
  "chad",
  "comoros",
  "democratic-republic-of-the-congo",
  "republic-of-the-congo",
  "djibouti",
  "egypt",
  "equatorial-guinea",
  "eritrea",
  "eswatini",
  "ethiopia",
  "gabon",
  "gambia",
  "guinea",
  "guinea-bissau",
  "ivory-coast",
  "lesotho",
  "liberia",
  "libya",
  "madagascar",
  "malawi",
  "mali",
  "mauritania",
  "mauritius",
  "morocco",
  "mozambique",
  "namibia",
  "niger",
  "nigeria",
  "rwanda",
  "sao-tome-and-principe",
  "senegal",
  "seychelles",
  "sierra-leone",
  "somalia",
  "south-sudan",
  "sudan",
  "tanzania",
  "togo",
  "tunisia",
  "uganda",
  "zambia",
  "zimbabwe",
  "afghanistan",
  "armenia",
  "azerbaijan",
  "bahrain",
  "bangladesh",
  "bhutan",
  "brunei",
  "cambodia",
  "china",
  "cyprus",
  "georgia",
  "india",
  "indonesia",
  "iran",
  "iraq",
  "israel",
  "japan",
  "jordan",
  "kazakhstan",
  "kuwait",
  "kyrgyzstan",
  "laos",
  "lebanon",
  "malaysia",
  "maldives",
  "mongolia",
  "myanmar",
  "nepal",
  "north-korea",
  "oman",
  "pakistan",
  "palestine",
  "philippines",
  "qatar",
  "saudi-arabia",
  "singapore",
  "south-korea",
  "sri-lanka",
  "syria",
  "taiwan",
  "tajikistan",
  "thailand",
  "timor-leste",
  "turkey",
  "turkmenistan",
  "uzbekistan",
  "vietnam",
  "yemen",
  "albania",
  "andorra",
  "austria",
  "belarus",
  "belgium",
  "bulgaria",
  "croatia",
  "czech-republic",
  "denmark",
  "estonia",
  "finland",
  "france",
  "germany",
  "greece",
  "hungary",
  "iceland",
  "ireland",
  "italy",
  "kosovo",
  "latvia",
  "liechtenstein",
  "lithuania",
  "luxembourg",
  "malta",
  "moldova",
  "monaco",
  "montenegro",
  "netherlands",
  "north-macedonia",
  "norway",
  "poland",
  "portugal",
  "romania",
  "russia",
  "san-marino",
  "serbia",
  "slovakia",
  "slovenia",
  "spain",
  "sweden",
  "switzerland",
  "ukraine",
  "vatican-city",
  "antigua-and-barbuda",
  "bahamas",
  "barbados",
  "belize",
  "canada",
  "costa-rica",
  "cuba",
  "dominica",
  "dominican-republic",
  "el-salvador",
  "grenada",
  "guatemala",
  "haiti",
  "honduras",
  "jamaica",
  "mexico",
  "nicaragua",
  "panama",
  "saint-kitts-and-nevis",
  "saint-lucia",
  "saint-vincent-and-the-grenadines",
  "trinidad-and-tobago",
  "argentina",
  "bolivia",
  "brazil",
  "chile",
  "colombia",
  "ecuador",
  "guyana",
  "paraguay",
  "peru",
  "suriname",
  "uruguay",
  "venezuela",
  "australia",
  "fiji",
  "kiribati",
  "marshall-islands",
  "micronesia",
  "nauru",
  "new-zealand",
  "palau",
  "papua-new-guinea",
  "samoa",
  "solomon-islands",
  "tonga",
  "tuvalu",
  "vanuatu",
  "cape-verde",
  "pan-asia",
  "uae",
  "pan-europe",
  "bosnia",
  "vatican",
  "pan-north-america",
  "pan-south-america"
];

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

    if (request.method === "GET") {
      if (
        url.pathname === "/api/articles" ||
        url.pathname === "/api/articles/featured" ||
        url.pathname === "/api/articles/most-read" ||
        url.pathname === "/api/articles/trending" ||
        url.pathname === "/api/stories/grouped" ||
        url.pathname === "/api/notifications"
      ) {
        return jsonResponse(200, []);
      }
      if (url.pathname === "/api/sports/matches") {
        return jsonResponse(200, { matches: [], count: 0, generatedAt: new Date().toISOString() });
      }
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

    const origins = [];
    if (env.API_ORIGIN) origins.push(String(env.API_ORIGIN).replace(/\/$/, ""));
    for (const o of API_ORIGINS) {
      if (!origins.includes(o)) origins.push(o);
    }

    const minute = Math.floor(controller.scheduledTime / 60000);
    const category = CRON_CATEGORIES[minute % CRON_CATEGORIES.length];

    ctx.waitUntil(
      (async () => {
        let lastError = null;
        for (const origin of origins) {
          const endpoint = new URL("/api/cron/ingest", origin);
          endpoint.searchParams.set("category", category);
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
              lastError = `RSS cron ${category} via ${origin} failed (${response.status}): ${body.slice(0, 300)}`;
              continue;
            }
            console.log(`RSS cron ${category} via ${origin}: ${body.slice(0, 500)}`);
            return;
          } catch (error) {
            lastError = `${origin}: ${error.message}`;
          }
        }
        console.error(lastError || "RSS cron failed on all origins");
      })()
    );
  },
};
