const API_ORIGIN = "https://api.realssanews.com.ng";
const CRON_CATEGORIES = ["nigerian-news","ghana","kenya","south-africa","uk","usa","world","crypto","culture","entertainment","sports","business","tech","jobs","lifestyle","science"];
const DYNAMIC_PATHS = ["/sitemap.xml","/news-sitemap.xml","/pages-sitemap.xml","/locations-sitemap.xml","/areas-sitemap.xml","/cinema-sitemap.xml"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isBackend = url.pathname.startsWith("/api/") || url.pathname === "/rss.xml" ||
      url.pathname.startsWith("/rss/") || DYNAMIC_PATHS.includes(url.pathname);
    if (isBackend) {
      const target = new URL(url.pathname + url.search, API_ORIGIN);
      const upstream = await fetch(new Request(target, request));
      const headers = new Headers(upstream.headers);
      headers.set("Cache-Control", "no-store");
      return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx) {
    if (!env.CRON_SECRET) {
      console.error("RSS cron skipped: configure the CRON_SECRET Worker secret.");
      return;
    }
    const minute = Math.floor(controller.scheduledTime / 60000);
    const category = CRON_CATEGORIES[minute % CRON_CATEGORIES.length];
    const endpoint = new URL("/api/cron/ingest", API_ORIGIN);
    endpoint.searchParams.set("category", category);
    ctx.waitUntil(fetch(endpoint, {
      method: "POST",
      headers: { "Authorization": `Bearer ${env.CRON_SECRET}`, "Accept": "application/json" }
    }).then(async response => {
      const body = await response.text();
      if (!response.ok) throw new Error(`RSS cron ${category} failed (${response.status}): ${body.slice(0, 500)}`);
      console.log(`RSS cron ${category}: ${body.slice(0, 1000)}`);
    }).catch(error => console.error(error.message)));
  }
};
