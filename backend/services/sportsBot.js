const fetch = require('node-fetch');

const API_BASE = 'https://api.football-data.org/v4';

// KEYLESS MODE (the spec): sportsBot still does notifications + standings, but
// it must NOT depend on the keyed API for the fixture feed anymore — the Python
// scraper worker's reconciler fills `matches`. Set SPORTSBOT_KEYLESS=false to
// restore the old football-data.org / API-SPORTS path (deleted after a week of
// clean consensus).
const KEYLESS_MODE = process.env.SPORTSBOT_KEYLESS !== 'false';

// Poll matches every 45 seconds during live matches, 2 minutes otherwise
const POLL_INTERVAL_LIVE = 45 * 1000;
const POLL_INTERVAL_IDLE = 2 * 60 * 1000;

// All competitions available on the football-data.org free tier
// ID => { slug, code, name, flag }
const COMPETITIONS = [
  { id: 2021, slug: 'epl',           code: 'PL',  name: 'Premier League',            flag: '🏴󠁧󠁢󠁥󠁮󠁧󠁿' },
  { id: 2016, slug: 'championship',  code: 'ELC', name: 'Championship',               flag: '🏴󠁧󠁢󠁥󠁮󠁧󠁿' },
  { id: 2014, slug: 'laliga',        code: 'PD',  name: 'La Liga',                    flag: '🇪🇸' },
  { id: 2002, slug: 'bundesliga',    code: 'BL1', name: 'Bundesliga',                 flag: '🇩🇪' },
  { id: 2019, slug: 'seriea',        code: 'SA',  name: 'Serie A',                    flag: '🇮🇹' },
  { id: 2015, slug: 'ligue1',        code: 'FL1', name: 'Ligue 1',                    flag: '🇫🇷' },
  { id: 2017, slug: 'primeiraliga',  code: 'PPL', name: 'Primeira Liga',              flag: '🇵🇹' },
  { id: 2003, slug: 'eredivisie',    code: 'DED', name: 'Eredivisie',                 flag: '🇳🇱' },
  { id: 2013, slug: 'brasileirao',   code: 'BSA', name: 'Campeonato Brasileiro',      flag: '🇧🇷' },
  { id: 2001, slug: 'ucl',           code: 'CL',  name: 'UEFA Champions League',      flag: '🌍' },
  { id: 2018, slug: 'euro',          code: 'EC',  name: 'European Championship',      flag: '🌍' },
  { id: 2000, slug: 'worldcup',      code: 'WC',  name: 'FIFA World Cup',             flag: '🌍' },
  { id: 2152, slug: 'libertadores',  code: 'CLI', name: 'Copa Libertadores',          flag: '🌎' },
];

// Legacy mapping for backwards compat (used in standings slug lookups)
const LEAGUE_MAPPING = Object.fromEntries(COMPETITIONS.map(c => [c.slug, c.code]));

let isPolling = false;

async function fetchWithToken(endpoint) {
  // KEYLESS MODE: skip the keyed API entirely — the worker feeds `matches`.
  if (KEYLESS_MODE) return null;
  const apiKey = process.env.FOOTBALL_DATA_API_KEY;
  if (!apiKey) {
    console.warn('[sportsBot] FOOTBALL_DATA_API_KEY is not set. Skipping fetch.');
    return null;
  }
  try {
    const res = await fetch(`${API_BASE}${endpoint}`, {
      headers: {
        'X-Auth-Token': apiKey
      }
    });
    if (!res.ok) {
      const errText = await res.text();
      console.warn(`[sportsBot] API error: ${res.status} for ${endpoint}. Details: ${errText}`);
      return null;
    }
    return await res.json();
  } catch (e) {
    console.error(`[sportsBot] Fetch failed for ${endpoint}:`, e.message);
    return null;
  }
}

/**
 * Normalizes the match status to simple terms
 */
function normalizeStatus(status) {
  if (['SCHEDULED', 'TIMED'].includes(status)) return 'scheduled';
  if (['IN_PLAY', 'PAUSED'].includes(status)) return 'live';
  if (['FINISHED', 'AWARDED'].includes(status)) return 'finished';
  if (['POSTPONED', 'CANCELLED', 'SUSPENDED'].includes(status)) return 'cancelled';
  return 'scheduled';
}

/**
 * Fetches today's matches and actively playing matches, saves to DB,
 * and fires notifications for goal changes on followed matches.
 */
async function pollMatches(pool, notificationService) {
  if (isPolling) return;
  isPolling = true;

  try {
    // Calculate date bounds — football-data.org free tier max is 10 days
    const today = new Date();
    const dateFrom = today.toISOString().split('T')[0];
    const future = new Date();
    future.setDate(today.getDate() + 9); // 9 days ahead = 10 day window inclusive
    const dateTo = future.toISOString().split('T')[0];

    // Fetch matches for today through +7 days
    console.log(`[sportsBot] Polling matches from ${dateFrom} to ${dateTo}...`);
    const data = await fetchWithToken(`/matches?dateFrom=${dateFrom}&dateTo=${dateTo}`);

    let matches = [];
    if (data && data.matches) {
      matches = [...data.matches];
    }

    // Always fetch World Cup matches directly — they are NOT in the general /matches endpoint on free tier
    await new Promise(resolve => setTimeout(resolve, 6000));
    const wcData = await fetchWithToken(`/competitions/WC/matches?dateFrom=${dateFrom}&dateTo=${dateTo}`);
    if (wcData && wcData.matches && wcData.matches.length > 0) {
      console.log(`[sportsBot] Fetched ${wcData.matches.length} World Cup matches.`);
      const seenIds = new Set(matches.map(m => m.id));
      for (const match of wcData.matches) {
        if (!seenIds.has(match.id)) matches.push(match);
      }
    }

    if (matches.length === 0) {
      if (KEYLESS_MODE) {
        // The worker's reconciler fills `matches`; derive notifications from it.
        await notifyFromReconciledMatches(pool, notificationService);
        console.log('[sportsBot] Keyless mode: notifications ran from reconciled matches.');
      } else {
        console.log('[sportsBot] No matches found for the current window.');
      }
      isPolling = false;
      return;
    }

    console.log(`[sportsBot] Processing ${matches.length} matches total.`);

    for (const match of matches) {
      const matchId = match.id.toString();
      const compName = match.competition.name;
      // Find competition metadata from our list
      const compMeta = COMPETITIONS.find(c => c.id === match.competition.id);
      const compEmblem = match.competition.emblem || null;
      const compFlag = compMeta?.flag || '';
      const displayCompName = compFlag ? `${compFlag} ${compName}` : compName;
      const homeTeam = match.homeTeam.name;
      const homeCrest = match.homeTeam.crest;
      const awayTeam = match.awayTeam.name;
      const awayCrest = match.awayTeam.crest;
      const status = normalizeStatus(match.status);
      // Score resolution: extraTime > regularTime > fullTime > halfTime > 0
      // football-data.org sets fullTime only after FT whistle; during live play use regularTime/halfTime
      const s = match.score;
      const homeScore = s.extraTime?.home ?? s.regularTime?.home ?? s.fullTime?.home ?? s.halfTime?.home ?? 0;
      const awayScore = s.extraTime?.away ?? s.regularTime?.away ?? s.fullTime?.away ?? s.halfTime?.away ?? 0;
      const kickoffAt = match.utcDate;

      const minute = status === 'live' ? 'Live' : (status === 'finished' ? 'FT' : '');

      // Get existing match state to detect goals
      const existingRes = await pool.query(`SELECT home_score, away_score, status FROM matches WHERE provider_match_id = $1`, [matchId]);

      let goalOccurred = false;
      let isKickoff = false;
      let notificationMessage = '';

      if (existingRes.rows.length > 0) {
        const existing = existingRes.rows[0];
        if (existing.status !== 'live' && status === 'live') {
          isKickoff = true;
        }
        if (status === 'live') {
          if (Number(existing.home_score) !== homeScore || Number(existing.away_score) !== awayScore) {
            goalOccurred = true;
            notificationMessage = `⚽ GOAL! ${homeTeam} ${homeScore} - ${awayScore} ${awayTeam}`;
          }
        }
      } else if (status === 'live') {
        isKickoff = true;
      }

      // Upsert into `matches` (primary sports hub table)
      await pool.query(`
        INSERT INTO matches (
          provider_match_id, competition_name, home_team_name, home_team_crest, 
          away_team_name, away_team_crest, status, minute, home_score, away_score, kickoff_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (provider_match_id) DO UPDATE SET
          competition_name = EXCLUDED.competition_name,
          status = EXCLUDED.status,
          minute = EXCLUDED.minute,
          home_score = EXCLUDED.home_score,
          away_score = EXCLUDED.away_score,
          home_team_crest = EXCLUDED.home_team_crest,
          away_team_crest = EXCLUDED.away_team_crest,
          updated_at = NOW()
      `, [matchId, displayCompName, homeTeam, homeCrest, awayTeam, awayCrest, status, minute, homeScore, awayScore, kickoffAt]);

      // Mirror into `live_matches`
      try {
        await pool.query(`
          INSERT INTO live_matches (
            match_id, competition, home_team, home_team_crest, away_team, away_team_crest,
            home_score, away_score, status, match_minute, kickoff_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, $10, NOW())
          ON CONFLICT (match_id) DO UPDATE SET
            competition     = EXCLUDED.competition,
            home_team       = EXCLUDED.home_team,
            home_team_crest = EXCLUDED.home_team_crest,
            away_team       = EXCLUDED.away_team,
            away_team_crest = EXCLUDED.away_team_crest,
            home_score      = EXCLUDED.home_score,
            away_score      = EXCLUDED.away_score,
            status          = EXCLUDED.status,
            kickoff_at      = EXCLUDED.kickoff_at,
            updated_at      = NOW()
            -- match_minute intentionally NOT updated: scraper owns it
        `, [matchId, compName, homeTeam, homeCrest, awayTeam, awayCrest, homeScore, awayScore, status, kickoffAt]);
      } catch (lmErr) {
        console.error('[sportsBot] live_matches mirror failed:', lmErr.message);
      }

      const SITE_URL = 'https://realssanews.com.ng';
      const sportsUrl = `${SITE_URL}/sports`;

      // Pre-match reminder: fire ~60 mins before kickoff (DB-backed dedup so restarts don't double-fire)
      if (notificationService && status === 'scheduled' && kickoffAt) {
        const minsToKickoff = (new Date(kickoffAt) - new Date()) / 60000;
        if (minsToKickoff > 0 && minsToKickoff <= 65) {
          const reminderKey = `reminder_${matchId}`;
          const alreadySent = await pool.query(
            `SELECT 1 FROM notified_articles WHERE story_hash = $1`, [reminderKey]
          );
          if (alreadySent.rows.length === 0) {
            await pool.query(
              `INSERT INTO notified_articles (story_hash, notified_at) VALUES ($1, NOW()) ON CONFLICT DO NOTHING`,
              [reminderKey]
            );
            const kickoffLocal = new Date(kickoffAt).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lagos' });
            console.log(`[sportsBot] Pre-match reminder: ${homeTeam} vs ${awayTeam} in ~${Math.round(minsToKickoff)} mins`);
            await notificationService.sendToTopic('sports', {
              title: `${compFlag} Kicks off at ${kickoffLocal} — ${compName}`,
              body: `${homeTeam} vs ${awayTeam} — Don't miss it!`,
              url: sportsUrl,
              category: 'sports'
            });
          }
        }
      }

      // Kickoff notification
      if (isKickoff && notificationService) {
        console.log(`[sportsBot] Kickoff detected: ${homeTeam} vs ${awayTeam}`);
        await notificationService.sendToTopic('sports', {
          title: `🟢 KICKOFF! ${homeTeam} vs ${awayTeam}`,
          body: `${displayCompName} is now live — follow the action!`,
          url: sportsUrl,
          category: 'sports',
          priority: 10
        });
      }

      // Goal notification
      if (goalOccurred && notificationService) {
        console.log(`[sportsBot] Goal detected: ${homeTeam} ${homeScore}-${awayScore} ${awayTeam}`);
        await notificationService.sendToTopic('sports', {
          title: `⚽ GOAL! ${homeTeam} ${homeScore} - ${awayScore} ${awayTeam}`,
          body: `${displayCompName}`,
          url: sportsUrl,
          category: 'sports',
          priority: 10
        });
      }

      // Full time notification
      if (existingRes.rows.length > 0 && existingRes.rows[0].status === 'live' && status === 'finished' && notificationService) {
        await notificationService.sendToTopic('sports', {
          title: `🏁 FT: ${homeTeam} ${homeScore} - ${awayScore} ${awayTeam}`,
          body: `${displayCompName} — Full Time`,
          url: sportsUrl,
          category: 'sports'
        });
      }
    }

    // Also fetch live matches from API-SPORTS to ensure high-fidelity team crests & live scores
    await fetchApiSportsMatches(pool);

    // Housekeeping: Clean up matches, live_matches, followed_matches, and live_streams older than 24 hours
    await pool.query(`
      DELETE FROM followed_matches 
      WHERE provider_match_id IN (
        SELECT provider_match_id FROM matches 
        WHERE kickoff_at < NOW() - INTERVAL '24 hours'
      )
    `).catch(e => console.warn('[sportsBot GC] followed_matches clean:', e.message));

    await pool.query(`
      DELETE FROM matches 
      WHERE kickoff_at < NOW() - INTERVAL '24 hours'
    `).catch(e => console.warn('[sportsBot GC] matches clean:', e.message));

    await pool.query(`
      DELETE FROM live_matches 
      WHERE kickoff_at < NOW() - INTERVAL '24 hours'
    `).catch(e => console.warn('[sportsBot GC] live_matches clean:', e.message));

    await pool.query(`
      DELETE FROM live_streams 
      WHERE created_at < NOW() - INTERVAL '24 hours'
    `).catch(e => console.warn('[sportsBot GC] live_streams clean:', e.message));
  } catch (err) {
    console.error('[sportsBot] Error during polling:', err.message);
  } finally {
    isPolling = false;
  }
}

/**
 * Keyless notification source: read the reconciled `matches` table (filled by
 * the Python worker) and fire kickoff / goal / full-time notifications. No
 * keyed API needed. Goal dedup keys on the previous observed score so a
 * restart does not double-fire.
 */
async function notifyFromReconciledMatches(pool, notificationService) {
  if (!pool) return;
  try {
    const res = await pool.query(`
      SELECT match_id, provider_match_id, competition_name, home_team_name, away_team_name,
             home_score, away_score, status, kickoff_at, updated_at
      FROM matches
      WHERE status IN ('live', 'scheduled')
         OR (status = 'finished' AND updated_at > NOW() - INTERVAL '30 minutes')
    `);
    const SITE_URL = 'https://realssanews.com.ng';
    const sportsUrl = `${SITE_URL}/sports`;
    for (const m of res.rows) {
      const id = m.match_id || m.provider_match_id;
      if (!id) continue;
      const home = m.home_team_name || 'Home';
      const away = m.away_team_name || 'Away';
      const comp = m.competition_name || 'Football';
      const hs = m.home_score ?? 0;
      const as_ = m.away_score ?? 0;

      // Load the last notified state (if any).
      const prevRes = await pool.query(
        `SELECT status, last_notified_score FROM matches WHERE provider_match_id = $1`,
        [m.provider_match_id]
      );
      const prev = prevRes.rows[0] || {};
      const prevScore = prev.last_notified_score || null;
      const newScore = `${hs}-${as_}`;

      if (notificationService && m.status === 'live') {
        if (prev.status !== 'live') {
          await notificationService.sendToTopic('sports', {
            title: `🟢 KICKOFF! ${home} vs ${away}`,
            body: `${comp} is now live — follow the action!`,
            url: sportsUrl, category: 'sports', priority: 10,
          }).catch(() => {});
        }
        if (prevScore && prevScore !== newScore) {
          await notificationService.sendToTopic('sports', {
            title: `⚽ GOAL! ${home} ${hs} - ${as_} ${away}`,
            body: comp, url: sportsUrl, category: 'sports', priority: 10,
          }).catch(() => {});
        }
        if (!prevScore) {
          await pool.query(
            `UPDATE matches SET last_notified_score = $1 WHERE provider_match_id = $2`,
            [newScore, m.provider_match_id]
          ).catch(() => {});
        }
      }
      if (notificationService && prev.status === 'live' && m.status === 'finished') {
        await notificationService.sendToTopic('sports', {
          title: `🏁 FT: ${home} ${hs} - ${as_} ${away}`,
          body: `${comp} — Full Time`, url: sportsUrl, category: 'sports',
        }).catch(() => {});
      }
    }
  } catch (e) {
    console.warn('[sportsBot] reconciled notifications failed:', e.message);
  }
}

/**
 * Fetches standings for active competitions with a staggered delay to respect API rate limits
 */
async function fetchAndCacheStandings(pool) {
  // KEYLESS MODE: standings are crawled by the Python worker into league_tables;
  // the keyed football-data.org standings path is a no-op here.
  if (KEYLESS_MODE) {
    console.log('[sportsBot] Keyless mode: standings handled by the scraper worker.');
    return;
  }
  console.log('[sportsBot] Starting staggered standings update for all competitions...');

  // Competitions that support standings (knockout-only comps like WC/EURO/UCL have group stages)
  const standingsComps = COMPETITIONS;

  for (const comp of standingsComps) {
    try {
      const data = await fetchWithToken(`/competitions/${comp.code}/standings`);
      if (!data || !data.standings) {
        console.log(`[sportsBot] No standings data available for ${comp.name} (may be off-season).`);
        // Delay before next request
        await new Promise(resolve => setTimeout(resolve, 12000));
        continue;
      }

      let normalized = [];
      const isGroupStage = ['WC', 'EC', 'CL', 'CLI'].includes(comp.code);

      if (isGroupStage) {
        // Flatten group standings for tournament competitions
        data.standings.forEach(groupStanding => {
          if (groupStanding.table) {
            const groupLabel = groupStanding.group
              ? groupStanding.group.replace(/_/g, ' ')
              : (groupStanding.stage || 'Group');
            groupStanding.table.forEach(row => {
              normalized.push({
                position: row.position,
                team: row.team.name,
                teamCrest: row.team.crest,
                group: groupLabel,
                played: row.playedGames,
                won: row.won,
                drawn: row.draw,
                lost: row.lost,
                gf: row.goalsFor,
                ga: row.goalsAgainst,
                gd: row.goalDifference,
                points: row.points
              });
            });
          }
        });
      } else if (data.standings[0] && data.standings[0].table) {
        // Standard league table
        const table = data.standings[0].table;
        normalized = table.map(row => ({
          position: row.position,
          team: row.team.name,
          teamCrest: row.team.crest,
          played: row.playedGames,
          won: row.won,
          drawn: row.draw,
          lost: row.lost,
          gf: row.goalsFor,
          ga: row.goalsAgainst,
          gd: row.goalDifference,
          points: row.points
        }));
      }

      if (normalized.length > 0) {
        await pool.query(`
          INSERT INTO league_tables (league_slug, standings, scraped_at)
          VALUES ($1, $2, NOW())
          ON CONFLICT (league_slug, season) DO UPDATE
            SET standings = EXCLUDED.standings, scraped_at = NOW()
        `, [comp.slug, JSON.stringify(normalized)]);
        console.log(`[sportsBot] ✅ Standings cached for: ${comp.flag || ''} ${comp.name}`);
      }
    } catch (e) {
      console.error(`[sportsBot] Error updating standings for ${comp.name}:`, e.message);
    }
    // 12s delay between requests (5 req/min free tier = max 12s apart)
    await new Promise(resolve => setTimeout(resolve, 12000));
  }
  console.log('[sportsBot] ✅ All standings updates complete.');
}

/**
 * Initializes the bot
 */
function initSportsBot(pool, notificationService) {
  console.log('[sportsBot] Initializing Sports Livescore Bot...');

  // Initial match polling run
  pollMatches(pool, notificationService);

  // Adaptive polling: fast during live matches, slower when idle
  const schedulePoll = async () => {
    await pollMatches(pool, notificationService);
    // Check if any matches are currently live
    try {
      const liveCheck = await pool.query(`SELECT COUNT(*) AS c FROM matches WHERE status = 'live'`);
      const hasLive = parseInt(liveCheck.rows[0].c) > 0;
      setTimeout(schedulePoll, hasLive ? POLL_INTERVAL_LIVE : POLL_INTERVAL_IDLE);
    } catch (e) {
      setTimeout(schedulePoll, POLL_INTERVAL_IDLE);
    }
  };
  setTimeout(schedulePoll, POLL_INTERVAL_LIVE);

  // Fetch standings immediately on startup, and refresh every 12 hours
  fetchAndCacheStandings(pool);
  setInterval(() => {
    fetchAndCacheStandings(pool);
  }, 12 * 60 * 60 * 1000);
}

async function fetchApiSportsMatches(poolInstance) {
  if (KEYLESS_MODE) return; // worker's reconciler owns the feed now
  const apiKey = process.env.API_SPORTS_KEY || '63d52762b17e113314e8fd12e69134c1';
  const db = poolInstance;
  if (!apiKey || !db) return;

  try {
    const res = await fetch('https://v3.football.api-sports.io/fixtures?live=all', {
      headers: {
        'x-apisports-key': apiKey
      }
    });
    if (!res.ok) return;
    const json = await res.json();
    const fixtures = json.response || [];

    for (const item of fixtures) {
      const fix = item.fixture || {};
      const league = item.league || {};
      const teams = item.teams || {};
      const goals = item.goals || {};

      const matchId = `api-${fix.id}`;
      const compName = league.name ? `⚽ ${league.name}` : 'Football';
      const homeTeam = teams.home?.name || 'Home';
      const homeCrest = teams.home?.logo || null;
      const awayTeam = teams.away?.name || 'Away';
      const awayCrest = teams.away?.logo || null;
      const homeScore = goals.home ?? 0;
      const awayScore = goals.away ?? 0;
      const minute = fix.status?.elapsed ? `${fix.status.elapsed}'` : (fix.status?.short || 'LIVE');
      const status = 'live';
      const kickoffAt = fix.date || new Date().toISOString();

      await db.query(`
        INSERT INTO live_matches (
          match_id, competition, home_team, home_team_crest, away_team, away_team_crest,
          home_score, away_score, status, match_minute, kickoff_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
        ON CONFLICT (match_id) DO UPDATE SET
          competition     = EXCLUDED.competition,
          home_team       = EXCLUDED.home_team,
          home_team_crest = EXCLUDED.home_team_crest,
          away_team       = EXCLUDED.away_team,
          away_team_crest = EXCLUDED.away_team_crest,
          home_score      = EXCLUDED.home_score,
          away_score      = EXCLUDED.away_score,
          status          = EXCLUDED.status,
          match_minute    = EXCLUDED.match_minute,
          kickoff_at      = EXCLUDED.kickoff_at,
          updated_at      = NOW()
      `, [matchId, compName, homeTeam, homeCrest, awayTeam, awayCrest, homeScore, awayScore, status, minute, kickoffAt]);
    }
  } catch (e) {
    console.error('[sportsBot] API-SPORTS live match fetch failed:', e.message);
  }
}

module.exports = { initSportsBot, pollMatches, fetchAndCacheStandings, fetchApiSportsMatches };
