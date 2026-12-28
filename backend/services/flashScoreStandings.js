'use strict';

/**
 * FlashScore.mobi Standings Crawler — the key-free Google-table source.
 * =====================================================================
 * WHY THIS EXISTS
 *   football-data.org's standings endpoint needs an API key, and when that
 *   key is absent (or the competition is off-season) the league table goes
 *   empty. FlashScore.mobi answers with NO key, NO bot-block, in <1s, and
 *   serves a clean `table.standings` — exactly the Google-style table.
 *
 * WHAT IT SCRAPES
 *   https://www.flashscore.mobi/  →  /standings/<seasonId>/<leagueId>/
 *   The standings page is server-rendered HTML: `table.standings` with
 *   columns  # | Team | MP | W | D | L | G (GF:GA) | Pts.  We parse that
 *   into the SAME row shape the frontend StandingRow interface expects:
 *   { position, team, teamCrest, played, won, drawn, lost, gf, ga, gd, points }.
 *
 *   Form (last-5 W/D/L) is NOT on this page — the backend's standings
 *   endpoint already derives it from our own `live_matches` table, so this
 *   crawler only supplies the table itself. Form stays best-effort.
 *
 * HOW IT FITS
 *   runFlashScoreStandings(pool) upserts each competition's table into
 *   `league_tables (league_slug, standings, scraped_at)` — the same table
 *   the /api/sports/standings/:league endpoint reads. It is the FALLBACK
 *   source: football-data.org (keyed) stays primary; this fills the gap
 *   when the key is missing or a league has no football-data slug.
 *
 * STYLE NOTE (the "many styles" law)
 *   This is Style-1 (HTML table scrape via cheerio), the same style as
 *   Soccerway in liveScraper.js. Redundancy across styles: if Soccerway's
 *   page changes, FlashScore still answers — and vice versa.
 */

const axios = require('axios');
const cheerio = require('cheerio');

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.5',
  'Cache-Control': 'no-cache',
};

const FLASHSCORE_BASE = 'https://www.flashscore.mobi';

// League slug (our internal key) → FlashScore standings match.
// FlashScore standings URLs are /standings/<seasonHash>/<leagueHash>/. The
// homepage exposes the CURRENT season's links per league; we discover them by
// scraping the homepage rather than hard-coding hashes that rotate each
// season.
const LEAGUE_HINTS = [
  { slug: 'epl',        name: 'Premier League',  match: /premier league/i },
  { slug: 'laliga',     name: 'La Liga',          match: /la liga|laliga/i },
  { slug: 'bundesliga', name: 'Bundesliga',        match: /bundesliga/i },
  { slug: 'seriea',      name: 'Serie A',          match: /serie a/i },
  { slug: 'ligue1',     name: 'Ligue 1',           match: /ligue 1/i },
  { slug: 'champions',  name: 'Champions League',  match: /champions league/i },
  { slug: 'eredivisie', name: 'Eredivisie',        match: /eredivisie/i },
  { slug: 'primeira',   name: 'Primeira Liga',     match: /primeira liga/i },
  { slug: 'superlig',   name: 'Süper Lig',         match: /s[üu]per lig/i },
  { slug: 'scottish',   name: 'Scottish Premiership', match: /scottish/i },
];

async function fetchHtml(url) {
  try {
    const res = await axios.get(url, { headers: HEADERS, timeout: 12000, responseType: 'text', maxContentLength: 6 * 1024 * 1024, transformResponse: [d => d] });
    return res.data;
  } catch (e) {
    console.warn(`[flashScoreStandings] Fetch failed (${url}): ${e.message}`);
    return null;
  }
}

/**
 * Parse a FlashScore `table.standings` into the shared StandingRow shape.
 * Columns: # | Team | MP | W | D | L | G (GF:GA) | Pts
 */
function parseFlashScoreStandings(html) {
  const $ = cheerio.load(html);
  const rows = [];
  $('table.standings').first().find('tr').each((_, row) => {
    const $row = $(row);
    const cells = $row.find('td');
    if (cells.length < 8) return; // skip header / group rows
    const texts = cells.map((_, td) => $(td).text().trim()).get();

    // Position — strip the trailing "." ("1." → 1).
    const posMatch = texts[0].match(/(\d+)/);
    const position = posMatch ? parseInt(posMatch[1]) : rows.length + 1;

    // Team name lives in the `td.left` cell.
    const team = ($row.find('td.left').first().text().trim()) || texts[1];
    if (!team) return;

    const played = parseInt(texts[2]) || 0;
    const won    = parseInt(texts[3]) || 0;
    const drawn  = parseInt(texts[4]) || 0;
    const lost   = parseInt(texts[5]) || 0;

    // Goals cell is "GF:GA" (e.g. "28:14").
    const goalPart = texts[6] || '';
    const gm = goalPart.match(/(\d+)\s*[:\-\u2013]\s*(\d+)/);
    const gf = gm ? parseInt(gm[1]) : 0;
    const ga = gm ? parseInt(gm[2]) : 0;

    const points = parseInt(texts[7]) || 0;

    rows.push({ position, team, teamCrest: null, played, won, drawn, lost, gf, ga, gd: gf - ga, points });
  });
  return rows;
}

/**
 * Discover this season's standings links from the FlashScore homepage.
 * Returns [{ slug, name, url }] for every league we recognise.
 */
async function discoverStandingsLinks() {
  const html = await fetchHtml(FLASHSCORE_BASE + '/');
  if (!html) return [];
  const $ = cheerio.load(html);
  const found = [];
  const seen = new Set();

  // Every standings link on the homepage carries the league name in its
  // surrounding text or a sibling heading. We match the link text/parent text
  // against our league hints.
  $('a[href*="/standings/"]').each((_, a) => {
    const $a = $(a);
    const href = $a.attr('href') || '';
    if (!href || seen.has(href)) return;
    // The league name is usually in the link text or a nearby element.
    const context = ($a.text().trim() + ' ' + $a.parent().text().trim() + ' ' + $a.closest('[class]').text().trim()).slice(0, 120);
    for (const hint of LEAGUE_HINTS) {
      if (hint.match.test(context) || hint.match.test(href)) {
        if (seen.has(href)) continue;
        seen.add(href);
        found.push({ slug: hint.slug, name: hint.name, url: FLASHSCORE_BASE + href });
        break;
      }
    }
  });
  return found;
}

/**
 * Crawl FlashScore standings for every recognised league and upsert into
 * `league_tables`. Returns { crawled, upserted, byLeague }.
 *
 * `pool` is the primary Postgres pool (config/multiDb). When absent (e.g. a
 * key-less dev box), the parse still runs and returns the rows so the caller
 * can use them directly.
 */
async function runFlashScoreStandings(pool) {
  // Repointed to the Python scraper worker: standings.py crawls FlashScore.mobi
  // through the SAME proxy pool and dead-source memory as the fixture adapters,
  // and writes the identical league_tables shape. When the worker is authoritative
  // (default), Node's inline crawl is skipped so we never double-hit FlashScore.
  if (process.env.STANDINGS_WORKER_OWNS !== 'false') {
    console.log('[flashScoreStandings] Repointed to scraper worker (standings.py) — skipping inline crawl.');
    return { crawled: 0, upserted: 0, byLeague: {}, delegated: true };
  }
  const links = await discoverStandingsLinks();
  console.log(`[flashScoreStandings] Discovered ${links.length} league standings pages`);

  const byLeague = {};
  let upserted = 0;

  for (const link of links) {
    const html = await fetchHtml(link.url);
    if (!html) continue;
    const rows = parseFlashScoreStandings(html);
    if (!rows.length) { console.warn(`[flashScoreStandings] ${link.name}: 0 rows parsed`); continue; }
    byLeague[link.slug] = rows.length;

    if (pool) {
      try {
        // Match the EXISTING constraint used by sportsBot + liveScraper:
        // ON CONFLICT (league_slug, season). The `season` column has a DB
        // default (current season), so we omit it from the INSERT — same as
        // liveScraper does. The conflict target must name BOTH columns or
        // Postgres rejects it when the unique index is (league_slug, season).
        await pool.query(
          `INSERT INTO league_tables (league_slug, standings, scraped_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (league_slug, season) DO UPDATE
             SET standings = EXCLUDED.standings, scraped_at = NOW()`,
          [link.slug, JSON.stringify(rows)]
        );
        upserted++;
        console.log(`[flashScoreStandings] ✅ ${link.name}: ${rows.length} teams`);
      } catch (e) {
        // If the (league_slug, season) constraint is absent on some schema,
        // fall back to a plain league_slug upsert so we never lose the row.
        try {
          await pool.query(
            `INSERT INTO league_tables (league_slug, standings, scraped_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT (league_slug) DO UPDATE
               SET standings = EXCLUDED.standings, scraped_at = NOW()`,
            [link.slug, JSON.stringify(rows)]
          );
          upserted++;
        } catch (e2) {
          console.warn(`[flashScoreStandings] upsert failed (${link.slug}): ${e2.message}`);
        }
      }
    }
    // Polite throttle between league pages.
    await new Promise(r => setTimeout(r, 1200));
  }

  console.log(`[flashScoreStandings] Done — ${upserted} leagues upserted`);
  return { crawled: links.length, upserted, byLeague };
}

module.exports = { runFlashScoreStandings, parseFlashScoreStandings, discoverStandingsLinks, LEAGUE_HINTS };
