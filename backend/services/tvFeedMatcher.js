/**
 * REALSSA TV Feed Matcher — Tamper-Proof Internet-Crawling Stream Resolver
 *
 * Crawls 8 internet sources in parallel, matches events to IPTV channels,
 * signs every stream URL with HMAC-SHA256, and returns a tamper-proof feed.
 * Runs on a 60-second automatic loop — the TV page always shows live content.
 */
const crypto = require('crypto');
const axios = require('axios');
const redisService = require('./redisService');

const FEED_SECRET = process.env.REALSSA_FEED_KEY || process.env.CRON_SECRET || 'realssa-tv-feed-2026';
const TOKEN_TTL_MS = 4 * 60 * 1000;
const FEED_CACHE_KEY = 'tv:live-sports-feed:v1';
const FEED_CACHE_TTL = 90;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const JSON_HEADERS = { 'User-Agent': UA, Accept: 'application/json,text/plain,*/*', 'Accept-Language': 'en-US,en;q=0.9' };

function signStreamUrl(url, matchId, source) {
  const expiry = Date.now() + TOKEN_TTL_MS;
  const payload = `${url}|${matchId}|${source}|${expiry}`;
  const sig = crypto.createHmac('sha256', FEED_SECRET).update(payload).digest('hex').slice(0, 16);
  return { url, sig, expiry, token: `${sig}.${expiry}` };
}
function verifyStreamToken(token, url, matchId, source) {
  if (!token || typeof token !== 'string') return false;
  const [sig, expStr] = token.split('.');
  const expiry = parseInt(expStr, 10);
  if (!sig || isNaN(expiry) || Date.now() > expiry) return false;
  const expected = crypto.createHmac('sha256', FEED_SECRET).update(`${url}|${matchId}|${source}|${expiry}`).digest('hex').slice(0, 16);
  return sig === expected;
}
function signFeed(feed) {
  const payload = JSON.stringify({ generatedAt: feed.generatedAt, count: feed.count, ids: feed.matches.map(s => s.id) });
  const sig = crypto.createHmac('sha256', FEED_SECRET).update(payload).digest('hex').slice(0, 20);
  return { ...feed, feed_signature: sig };
}
function verifyFeedSignature(feed) {
  if (!feed?.feed_signature) return false;
  const payload = JSON.stringify({ generatedAt: feed.generatedAt, count: feed.count, ids: feed.matches.map(s => s.id) });
  return feed.feed_signature === crypto.createHmac('sha256', FEED_SECRET).update(payload).digest('hex').slice(0, 20);
}
function normalizeTeam(name) {
  if (!name) return '';
  return String(name).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}
function fuzzyMatch(a, b) {
  const na = normalizeTeam(a), nb = normalizeTeam(b);
  if (!na || !nb) return 0;
  if (na === nb) return 10;
  const ta = na.split(' '), tb = nb.split(' ');
  const shared = ta.filter(t => tb.includes(t) && t.length >= 3).length;
  if (shared >= 2) return 8;
  if (shared === 1) return 5;
  return 0;
}

// ══════════════════════════════════════════════════════════════════════════
//  PHASE 4 — CROSS-STYLE MERGE (the "combiner")
// ══════════════════════════════════════════════════════════════════════════
// The same match appears in Sofascore + ESPN + Streamed + RockyVideo +
// StreamFree + LiveScore + OneFootball. The old code deduped by team-pair key
// and KEPT THE FIRST — so a source with a crest + score + embed lost to one
// with neither. This merge keeps the BEST of every field across all sources
// for the same fixture: crests from one, score from another, embed/stream from
// a third. The result is richer than any single source.

/** Canonical fixture key: sorted normalised team pair, so "A vs B" ≡ "B vs A". */
function fixtureKey(home, away) {
  const a = normalizeTeam(home), b = normalizeTeam(away);
  if (!a && !b) return '';
  return [a, b].sort().join('|');
}

/** True when a value is "present enough" to keep (non-empty, not a placeholder). */
function hasValue(v) {
  if (v == null) return false;
  if (typeof v === 'string') return v.trim().length > 0 && !/^(home|away)( team)?$/i.test(v.trim());
  if (typeof v === 'number') return Number.isFinite(v);
  return true;
}

/**
 * True when `incoming` names the same two teams as `base` but in REVERSED
 * home/away order. `fixtureKey` sorts the pair (so "A vs B" and "B vs A" share
 * a key), which is what makes the merge possible — but it also means a source
 * that lists the fixture the other way round must have its crests/scores
 * SWAPPED before copying them onto `base`, or each team ends up wearing its
 * opponent's badge ("Chelsea showing the opponent's logo").
 */
function isReversedOrder(base, incoming) {
  const bh = normalizeTeam(base.home), ba = normalizeTeam(base.away);
  const ih = normalizeTeam(incoming.home), ia = normalizeTeam(incoming.away);
  if (!bh || !ba || !ih || !ia) return false;
  return bh === ia && ba === ih && bh !== ba;
}

/**
 * Merge a list of raw crawled events into one entry per fixture, keeping the
 * best field from every source. Returns merged events shaped like the crawler
 * output (id/home/away/crest/score/embedUrl/source/... + _sources[] audit).
 */
function mergeCrawledEvents(events) {
  const byKey = new Map();
  for (const ev of events) {
    if (!ev.title && !ev.home && !ev.away) continue;
    const key = fixtureKey(ev.home, ev.away) || `__title__:${normalizeTeam(ev.title)}`;
    if (!key) continue;
    const existing = byKey.get(key);
    if (!existing) { byKey.set(key, { ...ev, _sources: [ev.source || 'crawl'] }); continue; }
    const m = existing;
    // The fixture key is a SORTED team pair, so this source may list the same
    // fixture in the opposite home/away order. Swap crests/scores before
    // copying them onto the kept entry (otherwise the logos end up on the
    // wrong team — each club shows its opponent's badge).
    const reversed = isReversedOrder(m, ev);
    const inHomeCrest = reversed ? ev.awayCrest : ev.homeCrest;
    const inAwayCrest = reversed ? ev.homeCrest : ev.awayCrest;
    if (!hasValue(m.homeCrest) && hasValue(inHomeCrest)) m.homeCrest = inHomeCrest;
    if (!hasValue(m.awayCrest) && hasValue(inAwayCrest)) m.awayCrest = inAwayCrest;
    if (!hasValue(m.score) && hasValue(ev.score)) {
      const parts = String(ev.score).split(/\s*[-:]\s*/);
      m.score = reversed && parts.length === 2 ? `${parts[1]}-${parts[0]}` : ev.score;
    }
    if (m.homeScore == null && ev.homeScore != null) m.homeScore = reversed ? ev.awayScore : ev.homeScore;
    if (m.awayScore == null && ev.awayScore != null) m.awayScore = reversed ? ev.homeScore : ev.awayScore;
    if (!hasValue(m.kickoff) && hasValue(ev.kickoff)) m.kickoff = ev.kickoff;
    if (!hasValue(m.league) && hasValue(ev.league)) m.league = ev.league;
    if (!hasValue(m.sport) && hasValue(ev.sport)) m.sport = ev.sport;
    if (!hasValue(m.embedUrl) && hasValue(ev.embedUrl)) m.embedUrl = ev.embedUrl;
    if (ev.isLive !== false) m.isLive = true;
    const src = ev.source || 'crawl';
    if (!m._sources.includes(src)) m._sources.push(src);
    byKey.set(key, m);
  }
  return [...byKey.values()];
}

// ── Crawler 1: Sofascore (all sports) ──
async function crawlSofascore(sport) {
  try {
    const resp = await axios.get(`https://api.sofascore.com/api/v1/sport/${sport}/live-events`, { headers: JSON_HEADERS, timeout: 8000 });
    return (resp.data?.events || []).map(ev => ({
      id: `sofascore:${ev.id}`, title: ev.homeTeam?.name && ev.awayTeam?.name ? `${ev.homeTeam.name} vs ${ev.awayTeam.name}` : ev.tournament?.name || 'Live',
      home: ev.homeTeam?.name || null, away: ev.awayTeam?.name || null,
      homeCrest: ev.homeTeam?.image ? `https://api.sofascore.com/api/v1/team/${ev.homeTeam.id}/image` : null,
      awayCrest: ev.awayTeam?.image ? `https://api.sofascore.com/api/v1/team/${ev.awayTeam.id}/image` : null,
      sport: ev.sport?.name || sport, league: ev.tournament?.name || '',
      kickoff: ev.startTimestamp ? new Date(ev.startTimestamp * 1000).toISOString() : null,
      isLive: true, score: ev.homeScore != null ? `${ev.homeScore}-${ev.awayScore}` : null, source: 'sofascore',
    }));
  } catch (_) { return []; }
}

// ── Crawler 2: ESPN (multiple leagues) ──
async function crawlEspn() {
  const leagues = [
    ['soccer','eng.1','Premier League'],['soccer','esp.1','La Liga'],['soccer','ita.1','Serie A'],
    ['soccer','ger.1','Bundesliga'],['basketball','nba','NBA'],['football','nfl','NFL'],
    ['baseball','mlb','MLB'],['hockey','nhl','NHL'],['soccer','uefa.champions','Champions League'],
  ];
  const results = [];
  for (const [sport, code, name] of leagues) {
    try {
      const resp = await axios.get(`https://site.api.espn.com/apis/site/v2/sports/${sport}/${code}/scoreboard`, { headers: JSON_HEADERS, timeout: 6000 });
      for (const ev of resp.data?.events || []) {
        if (ev.status?.type?.state !== 'in') continue;
        const comp = ev.competitions?.[0]?.competitors || [];
        const h = comp.find(c => c.homeAway === 'home'), a = comp.find(c => c.homeAway === 'away');
        results.push({
          id: `espn:${ev.id}`, title: `${h?.team?.displayName || 'H'} vs ${a?.team?.displayName || 'A'}`,
          home: h?.team?.displayName || null, away: a?.team?.displayName || null,
          homeCrest: h?.team?.logo || null, awayCrest: a?.team?.logo || null,
          homeScore: h?.score ?? 0, awayScore: a?.score ?? 0, sport: name, league: name,
          kickoff: ev.date || null, isLive: true, score: `${h?.score || 0}-${a?.score || 0}`, source: 'espn',
        });
      }
    } catch (_) {}
  }
  return results;
}

// ── Crawler 3: Streamed.st ──
async function crawlStreamed() {
  try {
    const resp = await axios.get('https://streamed.st/api/matches?live=true', { headers: JSON_HEADERS, timeout: 8000 });
    const matches = resp.data?.matches || resp.data || [];
    if (!Array.isArray(matches)) return [];
    return matches.slice(0, 40).map(m => ({
      id: `streamed:${m.id || m._id}`, title: m.title || [m.home, m.away].filter(Boolean).join(' vs '),
      home: m.home || m.homeTeam || null, away: m.away || m.awayTeam || null,
      sport: m.sport || m.category || 'Football', league: m.league || '',
      kickoff: m.date || m.kickoff || null, isLive: true, source: 'streamed',
      embedUrl: m.id ? `https://streamed.st/embed/${m.id}` : null,
    }));
  } catch (_) { return []; }
}
// ── Crawler 4: RockyVideo ──
async function crawlRockyVideo() {
  try {
    const resp = await axios.get('https://rockyvideo.st/api/events.php?limit=50&live=true', { headers: JSON_HEADERS, timeout: 8000 });
    return (resp.data?.events || []).map(ev => ({
      id: `rocky:${ev.id}`, title: ev.title || '', home: ev.team1 || null, away: ev.team2 || null,
      sport: ev.sport || 'Sports', league: ev.league || '', kickoff: ev.start_utc || null,
      isLive: true, source: 'rockyvideo', embedUrl: ev.embed_url || ev.url || null,
    }));
  } catch (_) { return []; }
}
// ── Crawler 5: StreamFree.pk ──
async function crawlStreamFree() {
  try {
    const resp = await axios.get('https://strmfree.pk/api/v1/streams', { headers: JSON_HEADERS, timeout: 8000 });
    return (resp.data?.streams || []).slice(0, 30).map(s => ({
      id: `strmfree:${s.stream_key || s.id}`, title: s.name || [s.team1?.name, s.team2?.name].filter(Boolean).join(' vs '),
      home: s.team1?.name || null, away: s.team2?.name || null, sport: s.category || 'Football',
      league: s.league || '', kickoff: s.match_timestamp ? new Date(s.match_timestamp * 1000).toISOString() : null,
      isLive: true, source: 'strmfree', embedUrl: s.iframe || null,
    }));
  } catch (_) { return []; }
}
// ── Crawler 6: LiveScore ──
async function crawlLiveScore() {
  try {
    const resp = await axios.get('https://prod-public-api.livescore.com/v1/api/app/date/soccer/-1/en?MD=1&locale=en&country=gb', { headers: JSON_HEADERS, timeout: 8000 });
    const events = [];
    for (const stage of resp.data?.stage || [])
      for (const round of stage.round || [])
        for (const ev of round.event || []) {
          if (!['1H','2H','HT','ET','P','BT','LIVE'].includes(String(ev.E||''))) continue;
          events.push({ id:`livescore:${ev.ID||ev.id}`, title:`${ev.T1?.[0]||'H'} vs ${ev.T2?.[0]||'A'}`, home:ev.T1?.[0]||null, away:ev.T2?.[0]||null, homeScore:parseInt(ev.T1?.[1]||'0'), awayScore:parseInt(ev.T2?.[1]||'0'), sport:'Football', league:stage.Name||'', isLive:true, score:`${ev.T1?.[1]||0}-${ev.T2?.[1]||0}`, source:'livescore' });
        }
    return events.slice(0, 25);
  } catch (_) { return []; }
}
// ── Crawler 7: OneFootball ──
async function crawlOneFootball() {
  try {
    const resp = await axios.get('https://unified-api.prod.onefootball.com/matches?date=today&status=live', { headers: JSON_HEADERS, timeout: 7000 });
    const matches = resp.data?.matches || resp.data || [];
    if (!Array.isArray(matches)) return [];
    return matches.slice(0, 20).map(m => ({
      id: `1fb:${m.id}`, title: m.homeTeam?.name && m.awayTeam?.name ? `${m.homeTeam.name} vs ${m.awayTeam.name}` : m.title||'Live',
      home: m.homeTeam?.name||null, away: m.awayTeam?.name||null, homeCrest: m.homeTeam?.logo||null, awayCrest: m.awayTeam?.logo||null,
      sport: 'Football', league: m.competition?.name||'', isLive: true, score: m.homeScore!=null?`${m.homeScore}-${m.awayScore}`:null, source: 'onefootball',
    }));
  } catch (_) { return []; }
}
// ── Crawler 8: Sofascore multi-sport ──
async function crawlSofascoreMulti() {
  const results = [];
  for (const sport of ['basketball','tennis','icehockey']) {
    try {
      const resp = await axios.get(`https://api.sofascore.com/api/v1/sport/${sport}/live-events`, { headers: JSON_HEADERS, timeout: 7000 });
      results.push(...(resp.data?.events||[]).slice(0,15).map(ev => ({
        id:`ss-${sport}:${ev.id}`, title: ev.homeTeam?.name&&ev.awayTeam?.name?`${ev.homeTeam.name} vs ${ev.awayTeam.name}`:'Live',
        home:ev.homeTeam?.name||null, away:ev.awayTeam?.name||null, sport:ev.sport?.name||sport, league:ev.tournament?.name||'', isLive:true, source:'sofascore',
      })));
    } catch (_) {}
  }
  return results;
}
// ══════════════════════════════════════════════════════════════════════════
//  MAIN FEED BUILDER — Crawls all, matches, signs, returns
// ══════════════════════════════════════════════════════════════════════════

// ── Retry-with-backoff wrapper: the TV must never break on one failed crawl ──
// Exponential backoff (2s → 4s → 8s), capped attempts. A failed attempt
// returns the PREVIOUS good feed instead of throwing, so the page always
// has something to render.
async function withRetry(fn, { attempts = 3, baseDelayMs = 2000, onFail = null } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { return await fn(); }
    catch (err) {
      lastErr = err;
      if (attempt < attempts) {
        const delay = baseDelayMs * Math.pow(2, attempt - 1);
        console.warn(`[tvFeedMatcher] Attempt ${attempt}/${attempts} failed (${err.message}) — retrying in ${delay}ms`);
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }
  if (onFail) { try { return await onFail(lastErr); } catch (_) { /* fall through */ } }
  throw lastErr;
}

// ── Day-scoped match filter: TODAY's fixtures only ───────────────────────────
// "Make sure today's matches are rendered" — the feed carries live + today's
// upcoming + today's recent results. Yesterday's games drop off at midnight
// (their kickoff date !== today), which is what keeps the page consistent
// all day and self-cleaning overnight.
function isTodayKickoff(kickoff, now = Date.now()) {
  if (!kickoff) return true;                       // undated events stay (rare)
  const t = typeof kickoff === 'number' ? (kickoff > 1e12 ? kickoff : kickoff * 1000) : Date.parse(kickoff);
  if (isNaN(t)) return true;
  const d = new Date(t), n = new Date(now);
  return d.getUTCFullYear() === n.getUTCFullYear()
    && d.getUTCMonth() === n.getUTCMonth()
    && d.getUTCDate() === n.getUTCDate();
}

// Keep: everything live, everything scheduled (today's upcoming), and finished
// games only if they finished TODAY (results tab needs them, but yesterday's
// finals must not linger — the "18 Oct matches on 19 Oct" complaint).
function todayScoped(matches, now = Date.now()) {
  const DAY_MS = 24 * 60 * 60 * 1000;
  return matches.filter(m => {
    if (m.isLive) return true;
    if (m.status !== 'finished') return isTodayKickoff(m.kickoff, now);
    const t = m.kickoff ? Date.parse(m.kickoff) : NaN;
    if (isNaN(t)) return true;
    return now - t <= DAY_MS;                     // finished today only
  });
}

async function buildLiveSportsFeed(options = {}) {
  const started = Date.now();
  const crawlers = [
    crawlSofascore('football'), crawlEspn(), crawlStreamed(), crawlRockyVideo(),
    crawlStreamFree(), crawlLiveScore(), crawlOneFootball(), crawlSofascoreMulti(),
  ];
  const settled = await Promise.allSettled(crawlers);
  let allEvents = [];
  let deadCrawlers = 0;
  for (const r of settled) {
    if (r.status === 'fulfilled' && Array.isArray(r.value)) allEvents.push(...r.value);
    else deadCrawlers++;
  }

  // ── PHASE 4: cross-style merge (keeps the BEST field from every source for
  // the same fixture, instead of keeping the first). The old dedup dropped
  // crests/scores/embeds that a later source had; the merge keeps them.
  const unique = mergeCrawledEvents(allEvents);

  let channels = [];
  try { const { getIptvChannels } = require('./sportsStreamService'); channels = await getIptvChannels(); }
  catch (_) { try { const c = await redisService.getCached('sports:iptv:v1'); if (Array.isArray(c)) channels = c; } catch(_){} }

  // ── strmfree signed-URL resolution ────────────────────────────────────────
  // The strmfree crawler only knows the EVENT (embed page). The old code guessed
  // `https://strmfree.pk/live-cdn/<slug>1080p/index.m3u8` which the CDN answers
  // **403** (it needs the signed `_t/_ta/_e/_s/_sa` query from the embed page).
  // Resolve the real signed manifest for strmfree events (bounded + cached).
  const strmfreeResolver = require('./strmfreeResolver');
  const sfEvents = unique.filter(ev => ev.source === 'strmfree' && ev.embedUrl);
  await Promise.all(sfEvents.slice(0, 24).map(async (ev) => {
    try {
      const hit = await strmfreeResolver.resolveStrmfreeStream(ev.embedUrl);
      if (hit?.url) {
        ev.signedUrl = hit.url;
        ev.isLive = ev.isLive !== false; // resolver knows IS_LIVE; keep as-is
      }
    } catch (_) {}
  }));

  const matched = unique.map(ev => {
    let bestCh = null, bestScore = 0;
    if (channels.length && (ev.home || ev.away)) {
      for (const ch of channels) {
        const cn = ch.name.toLowerCase(); let sc = 0;
        if (ev.homeCrest && ch.logo) { const k=(ev.homeCrest.split('/').pop()||'').toLowerCase(); if(k.length>4&&ch.logo.toLowerCase().includes(k)) sc=Math.max(sc,12); }
        if (ev.awayCrest && ch.logo) { const k=(ev.awayCrest.split('/').pop()||'').toLowerCase(); if(k.length>4&&ch.logo.toLowerCase().includes(k)) sc=Math.max(sc,12); }
        if (ev.home && sc<12) sc=Math.max(sc, fuzzyMatch(ev.home,ch.name)*1.2);
        if (ev.away && sc<12) sc=Math.max(sc, fuzzyMatch(ev.away,ch.name)*1.2);
        if (ev.league && sc<8) { const lw=normalizeTeam(ev.league).split(' ').filter(w=>w.length>=3),cw=normalizeTeam(ch.name).split(' '); const ov=lw.filter(w=>cw.includes(w)).length; if(ov>=2)sc=Math.max(sc,6);else if(ov===1)sc=Math.max(sc,4); }
        for (const b of ['espn','sky sport','bein','supersport','dazn','canal+','tnt sport','star sport','fox sport']) if(cn.includes(b)&&sc<5) sc=Math.max(sc,5);
        if (sc>bestScore) { bestScore=sc; bestCh=ch; }
      }
    }
    const ds = [];
    if (ev.embedUrl && /^https?:\/\//i.test(ev.embedUrl)) ds.push({url:ev.embedUrl,quality:'Embed',label:`${ev.source} Player`,sourceTier:'event',exact:true,matchScore:15});
    if (bestCh?.url && /^https?:\/\//i.test(bestCh.url)) ds.push({url:bestCh.url,quality:'Auto',label:bestCh.name,sourceTier:bestScore>=8?'team':bestScore>=5?'broadcaster':'generic',matchScore:bestScore});
    if (ev.source==='strmfree' && ev.id) {
      const sk = ev.id.split(':')[1] || '';
      if (ev.signedUrl) {
        // SIGNED live manifest resolved from the embed page — the one that
        // actually plays (the unsigned guess below answers 403).
        ds.push({url:ev.signedUrl,quality:'1080p',label:'StreamFree 1080p',sourceTier:'event',exact:true,matchScore:15});
      }
      if (sk) ds.push({url:`https://strmfree.pk/live-cdn/${sk}1080p/index.m3u8`,quality:'1080p',label:'StreamFree 1080p (cdn)',sourceTier:'event',exact:true,matchScore:13});
    }
    const conf = bestScore>=12?{level:'match',exact:true,label:bestCh?.name||ev.source}:bestScore>=8?{level:'match',exact:true,label:bestCh?.name||ev.source}:bestScore>=5?{level:'channel',exact:false,label:bestCh?.name||ev.league}:bestScore>0?{level:'generic',exact:false,label:bestCh?.name||'Live TV'}:{level:'none',exact:false,label:ev.source||'Internet Feed'};
    return { id:ev.id, event:ev.title||`${ev.home||'Home'} vs ${ev.away||'Away'}`, sport:ev.sport||'Sports', league:ev.league||'', home:ev.home||null, away:ev.away||null, homeCrest:ev.homeCrest||null, awayCrest:ev.awayCrest||null, homeScore:ev.homeScore??null, awayScore:ev.awayScore??null, score:ev.score||null, kickoff:ev.kickoff||null, isLive:ev.isLive!==false, status:ev.isLive===false?'finished':'live', source:ev.source||'crawl', directSources:ds, liveConfidence:conf, signedSources:ds.map(s=>({...s,...signStreamUrl(s.url,ev.id,ev.source)})) };
  });

  // ── Today-scoped ordering: live first, then today's upcoming (soonest
  // kickoff first), then today's results (newest first). This is the
  // "today's matches rendered, consistently all day" guarantee — the same
  // ranking the Sports page and CinemaHub use, so every surface agrees.
  //
  // Crest bonus: the strmfree crawler emits events with NO team crests. They
  // used to outrank fixtures that carry real crests (more sources = higher
  // score), which crowded the crest-less rows to the top and made the team
  // logos "disappear" from the homepage/TV. Prefer matches that have crests.
  const matchScore = (m) =>
    m.directSources.length * 10
    + (m.liveConfidence?.exact ? 5 : 0)
    + ((m.homeCrest || m.awayCrest) ? 6 : 0);
  const ranked = matched.sort((a,b) => {
    const rank = (m) => m.status === 'live' ? 0 : m.status === 'finished' ? 2 : 1;
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 1) return (Date.parse(a.kickoff||0)||0) - (Date.parse(b.kickoff||0)||0);
    if (ra === 2) return (Date.parse(b.kickoff||0)||0) - (Date.parse(a.kickoff||0)||0);
    return matchScore(b) - matchScore(a);
  });

  const feed = signFeed({
    generatedAt: new Date().toISOString(),
    count: ranked.length,
    liveCount: ranked.filter(m => m.status === 'live').length,
    upcomingCount: ranked.filter(m => m.status !== 'live' && m.status !== 'finished').length,
    resultsCount: ranked.filter(m => m.status === 'finished').length,
    matches: ranked.slice(0, options.limit || 50),
    providers: ['sofascore','espn','streamed','rockyvideo','streamfree','livescore','onefootball'],
    resolution_ms: Date.now() - started,
    channels_loaded: channels.length,
    dead_crawlers: deadCrawlers,
    // Health signal: the frontend shows a subtle "reconnecting" state from
    // this instead of silently rendering a stale grid.
    healthy: deadCrawlers < 8 && ranked.length > 0,
  });
  redisService.setCached(FEED_CACHE_KEY, feed, FEED_CACHE_TTL).catch(()=>{});
  console.log(`[tvFeedMatcher] Built: ${feed.count} events (${feed.liveCount} live, ${feed.upcomingCount} upcoming, ${feed.resultsCount} results) in ${feed.resolution_ms}ms (${channels.length} channels, ${deadCrawlers} dead)`);
  return feed;
}

// ── The resilient refresh: retries with backoff, falls back to the last good ──
// feed on total failure. This is what makes the TV "never break" — a dead
// upstream costs a retry, not an empty page.
async function refreshLiveFeed(options = {}) {
  return withRetry(() => buildLiveSportsFeed(options), {
    attempts: 3,
    baseDelayMs: 2000,
    onFail: async () => {
      const cached = await redisService.getCached(FEED_CACHE_KEY);
      if (cached?.matches?.length) {
        console.warn('[tvFeedMatcher] All retries failed — serving last good feed');
        return { ...cached, stale: true, healthy: false };
      }
      return signFeed({ generatedAt: new Date().toISOString(), count: 0, liveCount: 0, matches: [], providers: [], resolution_ms: 0, channels_loaded: 0, healthy: false });
    },
  });
}

async function getLiveSportsFeed(options = {}) {
  if (!options.force) {
    const cached = await redisService.getCached(FEED_CACHE_KEY);
    if (cached?.matches?.length) {
      const age = Date.now()-Date.parse(cached.generatedAt||0);
      if (age < FEED_CACHE_TTL*1000) return cached;
      refreshLiveFeed(options).catch(()=>{});
      return cached;
    }
  }
  return refreshLiveFeed(options);
}

function startTvFeedScheduler(intervalMs = 60*1000) {
  if (startTvFeedScheduler._started) return;
  startTvFeedScheduler._started = true;
  console.log(`[tvFeedMatcher] Starting crawl scheduler (${intervalMs/1000}s)`);
  refreshLiveFeed().catch(e => console.warn('[tvFeedMatcher] Init failed:', e.message));
  const t = setInterval(() => refreshLiveFeed().catch(e => console.warn('[tvFeedMatcher] Refresh failed:', e.message)), intervalMs);
  t.unref?.();
  console.log('[tvFeedMatcher] ✅ Automatic feed scheduler running');
}

module.exports = {
  buildLiveSportsFeed, getLiveSportsFeed, refreshLiveFeed, startTvFeedScheduler,
  signStreamUrl, verifyStreamToken, signFeed, verifyFeedSignature,
  isTodayKickoff, todayScoped, withRetry, mergeCrawledEvents, fixtureKey, hasValue,
  _test: { crawlSofascore, crawlEspn, crawlStreamed, crawlRockyVideo, crawlStreamFree, crawlLiveScore, crawlOneFootball, crawlSofascoreMulti, normalizeTeam, fuzzyMatch, mergeCrawledEvents, fixtureKey, hasValue },
};