/**
 * RealSSA Own Sports Stream Service
 * ==================================
 * Powers OUR OWN native video player for live sports.
 * Instead of sending users into heavy-ad embed sites, we resolve DIRECT
 * HLS (.m3u8) streams and play them in our own in-app player (hls.js).
 *
 * Fixtures come from:
 *   1. Streamed API mirrors (all sports, with stream-site match IDs)
 *   2. `matches` DB table (football-data.org via sportsBot — crests, scores)
 *   3. ESPN scoreboards (NBA/NFL/F1/Tennis/etc.)
 *
 * Direct playback sources come from IPTV sports channel playlists
 * (legit free broadcast feeds) matched to fixtures with team-name and
 * crest/logo matching.
 *
 * Everything is Redis-cached (stale-on-error) so we can face 600k users.
 */

const axios = require('axios');
const redisService = require('./redisService');

const MATCHES_CACHE_KEY = 'sports:feed:v4';
const IPTV_CACHE_KEY = 'sports:iptv:v1';
const SOURCES_CACHE_PREFIX = 'sports:sources:v4:';
const EXACT_SERVERS_CACHE_PREFIX = 'sports:exact:v1:';
const EVENT_STREAMS_CACHE_PREFIX = 'sports:event-streams:v1:';

const MATCHES_TTL = 120;        // fixtures refresh every 2 min
const MATCHES_STALE = 1800;     // serve stale up to 30 min on upstream failure
const IPTV_TTL = 3600 * 6;      // channel library refresh every 6 hours
const SOURCES_TTL = 300;        // per-match direct sources cache 5 min
const EXACT_SERVERS_TTL = 180;  // per-fixture embed mirrors cache 3 min

// How long a finished fixture is allowed to linger in the feed. The Results
// tab needs recent finals (and their Highlights button), but yesterday's games
// must not keep occupying the card grid: past this age they leave the site.
const FINISHED_KEEP_MS = 6 * 60 * 60 * 1000;   // 6h — finished games leave the site so today's kickoffs surface
const FINISHED_MAX = 5;                           // cap at 5 recent finals

// ── Exact per-fixture playback ──
// An IPTV channel airs whatever the broadcaster scheduled. The Streamed
// per-match stream list is bound to ONE game, which is the only honest answer
// to "this is the right channel" (see the beIN Haber → F1 / Premier Sports 2 →
// WTA complaints). The old code pointed at `streamed.st/embed/<matchId>`, a URL
// that 404s — so the "★ Exact Match" tab never played the fixture. The working
// contract is:
//   1. match object carries `sources: [{ source, id }]`  (e.g. admin / ppv-…)
//   2. GET streamed.st/api/stream/<source>/<matchId>
//        → [{ streamNo, language, hd, embedUrl }]
//   3. embedUrl (embed.st/embed/<source>/<id>/<n>) is the fixture-locked player
// Those mirrors also give us language/quality choices per fixture.
const EXACT_STREAM_SOURCES = [
  'admin', 'alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel',
];

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
};

// ── Streamed API mirrors (the sites behind our iframe servers) ──
const STREAMED_HOSTS = [
  'https://streamed.st',
  'https://api.streamed.st',
  'https://streamed.su',
];

// ── IPTV playlists → our own direct HLS library (no iframes, no ads) ──
//
// MEASURED, not guessed. The union of ALL iptv-org playlists yields only 375
// sports channels — and 4 files carry 374 of them:
//     categories/sports.m3u  → 278   (contains almost every world broadcaster)
//     regions/asia.m3u       → +49   (beIN Box Office, Al Jazeera, Asharq)
//     languages/spa.m3u      → +40   (LatAm feeds)
//     languages/por.m3u      → +7
// Everything else (apac/ara/tam/hin/us/it/fr/tr/br/uk) adds ≤1 channel each
// and, because the old code fetched all 20 AT ONCE, most of them were silently
// killed by a 15s timeout. Fewer files = fewer failure modes + more channels.
//
// Note on "Korea/Japan": MEASURED — streams/kr.m3u (73 channels) and
// streams/jp.m3u (7 channels) contain ZERO sports channels, and de.m3u has no
// ARD/ZDF/Sky either. Fetching them costs a download and adds nothing, so they
// are deliberately absent. Korean/Japanese *fixtures* reach the feed through
// ESPN (see ESPN_LEAGUES); their broadcasters are paywalled and not in any
// free playlist, so those ladders honestly fall back to the broadcaster tier.
// The country files that DO carry sports channels (cn, in, au, th, id) are
// listed below.
const IPTV_PLAYLISTS = [
  ['sports', 'https://iptv-org.github.io/iptv/categories/sports.m3u'],
  ['asia', 'https://iptv-org.github.io/iptv/regions/asia.m3u'],
  ['cn', 'https://iptv-org.github.io/iptv/countries/cn.m3u'],
  ['in', 'https://iptv-org.github.io/iptv/countries/in.m3u'],
  ['au', 'https://iptv-org.github.io/iptv/countries/au.m3u'],
  ['th', 'https://iptv-org.github.io/iptv/countries/th.m3u'],
  ['id', 'https://iptv-org.github.io/iptv/countries/id.m3u'],
  ['spa', 'https://iptv-org.github.io/iptv/languages/spa.m3u'],
  ['por', 'https://iptv-org.github.io/iptv/languages/por.m3u'],
  // Additional playlists for wider sports coverage
  ['uk', 'https://iptv-org.github.io/iptv/countries/uk.m3u'],
  ['fr', 'https://iptv-org.github.io/iptv/countries/fr.m3u'],
  ['de', 'https://iptv-org.github.io/iptv/countries/de.m3u'],
  ['it', 'https://iptv-org.github.io/iptv/countries/it.m3u'],
  ['es', 'https://iptv-org.github.io/iptv/countries/es.m3u'],
  ['tr', 'https://iptv-org.github.io/iptv/countries/tr.m3u'],
  ['br', 'https://iptv-org.github.io/iptv/countries/br.m3u'],
  ['za', 'https://iptv-org.github.io/iptv/countries/za.m3u'],
  ['ng', 'https://iptv-org.github.io/iptv/countries/ng.m3u'],
  ['ar', 'https://iptv-org.github.io/iptv/languages/ara.m3u'],
  ['fra', 'https://iptv-org.github.io/iptv/languages/fra.m3u'],
];

// Keep only likely live-sports broadcasters.
// Wider than before so Asian/MENA/LatAm sports broadcasters qualify
// (Star Sports, SSC, Alkass, Sportitalia, Max Sport, Digi Sport, Ziggo,
// DD Sports, CCTV-Golf, T Sports…).
const IPTV_CHANNEL_FILTER = /(sport|espn|fox sport|scc|supersport|bein|arena|sporttv|sport ?tv|sportitalia|star sports|willow|ten sports|gps|gtv sport|nta|elevensport|viaplay|setanta|premiere|dazn|tnt sports|sky sport|bt sport|viasport|match\b|match ?tv|union paya|supersport|kbsn|jtbc|mbc sport|sbs sport|spoticar|olympic|golf|dd sport|sony|eurosport|abema|movistar|nova sport|max sport|digi sport|prim[a-z]* ?sport|tivibu|ssc|alkass|dubai sport|abu dhabi sport|canal\+ ?sport|ziggo|fox ?sports|fox ?sport|t sports|band sports|dsports|directv sport|cctv-?5|cctv-?golf|sport ?television|sportv|j ?sports|sportklub|true ?sport|indosiar|tvri|sports18|jio ?sport|astro ?sport)/i;

// Per-playlist cap and global ceiling. Kept generous: the whole 375-channel
// space is tiny in memory, and resolution work is a cheap in-memory scan.
// MUST stay above 278 or the sports category gets truncated (it was 40!).
const IPTV_MAX_PER_PLAYLIST = 400;
const IPTV_LIBRARY_MAX = 2000;

// ── Dead-channel memory ──
// Some upstreams in the library are permanently gone (e.g. the Portuguese
// "Sport TV1/2/5" block on znty.dyndns.org, a dynamic-DNS host that now answers
// every request with a connection error). Because they are ordinary IPTV
// channels they still won the broadcaster tier for Portuguese/Swedish fixtures,
// so the FIRST source in the ladder was a guaranteed 502 and the player showed
// "connecting…" until the user manually picked source 2.
// Whenever the proxy reports an upstream failure we remember the URL, and the
// ladder builder sorts those channels last for the next ten minutes.
const DEAD_CHANNEL_TTL = 10 * 60 * 1000;
const _deadChannels = new Map();   // url → expiry ts

function markChannelDead(url) {
  if (!url) return;
  _deadChannels.set(String(url), Date.now() + DEAD_CHANNEL_TTL);
  if (_deadChannels.size > 500) {
    const now = Date.now();
    for (const [u, exp] of _deadChannels) if (exp < now) _deadChannels.delete(u);
  }
}

function isChannelDead(url) {
  const key = String(url || '');
  const exp = _deadChannels.get(key);
  if (!exp) return false;
  if (exp < Date.now()) { _deadChannels.delete(key); return false; }
  return true;
}


// ══════════════════════════════════════════════════════════════
//  Helpers
// ══════════════════════════════════════════════════════════════

function normalizeTeam(name) {
  if (!name) return '';
  return String(name)
    .toLowerCase()
    .normalize('NFD')                       // split accents from base letters
    .replace(/[\u0300-\u036f]/g, '')        // drop the accent marks
    .replace(/[ø]/g, 'o').replace(/[đ]/g, 'd').replace(/[ł]/g, 'l')
    .replace(/[æ]/g, 'ae').replace(/[þ]/g, 'th').replace(/[ß]/g, 'ss')
    .replace(/\./g, ' ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\b(fc|cf|sc|afc|ac|club|de|da|do|del|the|team|if|fk|bk|sk|cd|ud|sd|cp|ca|rc|rcd|athletic|atletico|sporting|boavista|estrela|od|boldklub|fodbold|allianca|alliansi|liga)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Alias map so abbreviations match long forms: "PSG"↔"Paris Saint-Germain",
// "Man City"↔"Manchester City", "Inter"↔"Inter Milan", etc.
// KEY = compact (space-free) normalized name; VALUE = canonical token set for that club.
const CLUB_ALIASES = {
  psg: ['paris', 'saint', 'germain'],
  paris: ['paris', 'saint', 'germain'],
  parissaintgermain: ['paris', 'saint', 'germain'],
  psgparis: ['paris', 'saint', 'germain'],
  parissg: ['paris', 'saint', 'germain'],
  mancity: ['manchester', 'city'],
  manchester: ['manchester'],
  manchestercity: ['manchester', 'city'],
  city: ['manchester', 'city'],
  manutd: ['manchester', 'united'],
  manunited: ['manchester', 'united'],
  manchesterunited: ['manchester', 'united'],
  united: ['manchester', 'united'],
  realmadrid: ['real', 'madrid'],
  madrid: ['real', 'madrid'],
  real: ['real', 'madrid'],
  barcelona: ['barcelona', 'barca'],
  barca: ['barcelona', 'barca'],
  bayern: ['bayern', 'munich'],
  bayernmunich: ['bayern', 'munich'],
  bayernmunchen: ['bayern', 'munich'],
  dortmund: ['bvb', 'borussia', 'dortmund'],
  bvb: ['bvb', 'borussia', 'dortmund'],
  juventus: ['juventus', 'juve'],
  juve: ['juventus', 'juve'],
  inter: ['inter', 'milan'],
  intermilan: ['inter', 'milan'],
  internazionale: ['inter', 'milan'],
  napoli: ['napoli'],
  chelsea: ['chelsea'],
  arsenal: ['arsenal'],
  liverpool: ['liverpool'],
};

// Canonical token set for a team name: alias-aware so "PSG" and
// "Paris Saint-Germain" collapse to the same tokens.
function teamTokens(name) {
  const norm = normalizeTeam(name);
  const compact = norm.replace(/\s+/g, '');
  if (CLUB_ALIASES[compact]) {
    // canonical set: all alias tokens + compact alias itself
    const set = new Set(CLUB_ALIASES[compact]);
    set.add(compact);
    return set;
  }
  const tokens = new Set(norm.split(' ').filter(t => t.length >= 2));
  tokens.add(compact);
  return tokens;
}

// Stable canonical key: if the name maps to an alias group, key on the group's
// sorted tokens only (so every spelling of a club yields the SAME key).
function clubKey(name) {
  const norm = normalizeTeam(name);
  const compact = norm.replace(/\s+/g, '');
  if (CLUB_ALIASES[compact]) return 'CLUB:' + [...CLUB_ALIASES[compact]].sort().join('|');
  return norm;
}

function tokenSet(name) {
  return new Set(normalizeTeam(name).split(' ').filter(t => t.length >= 3));
}

function teamScore(a, b) {
  const na = normalizeTeam(a), nb = normalizeTeam(b);
  if (!na || !nb) return 0;
  if (na === nb || na.includes(nb) || nb.includes(na)) return 10;
  // Same club under different spellings/aliases (PSG ≡ Paris Saint-Germain)
  if (clubKey(a) === clubKey(b)) return 10;
  const ta = teamTokens(a), tb = teamTokens(b);
  const shared = sharedCount(ta, tb);
  if (shared >= 2) return 7;
  if (shared === 1) return 4;
  return 0;
}

function sharedCount(ta, tb) {
  let shared = 0;
  for (const t of ta) if (tb.has(t) && t.length >= 3) shared++;
  return shared;
}

// How *confident* are we that this source is showing THIS fixture?
//
// Being honest about this matters: an exact "Liverpool FC TV" channel is the
// real thing; "beIN Sports 1" is the right broadcaster for the league but is
// showing whatever it happens to be airing; a generic ESPN feed is simply
// live sport. The UI surfaces this so nobody is told a random channel is
// "the match" when it is not.
//   match   → sources[0] is an actual team/crest channel for this fixture
//   channel → right broadcaster for the league, but not team-specific
//   generic → any live sports channel (never a dead end)
function liveConfidence(match, sources) {
  const top = (sources || []).find(s => s?.url);
  if (!top) {
    // No sources at all — still allow an embed/iframe fallback.
    return { level: 'none', exact: false, tier: null, label: top?.label || null };
  }
  const tier = top.sourceTier || null;
  const level = tier === 'event' || tier === 'team' ? 'match' : (tier === 'broadcaster' ? 'channel' : 'generic');
  return {
    level,
    exact: level === 'match',
    tier,
    label: top.label || null,
    score: top.matchScore ?? null,
  };
}

function parseTeams(event) {
  const delimiters = [' vs ', ' VS ', ' - ', ' @ '];
  for (const d of delimiters) {
    if (event.includes(d)) {
      const parts = event.split(d);
      if (parts.length >= 2 && parts[0].trim() && parts[1].trim()) {
        return { home: parts[0].trim(), away: parts[1].trim().replace(/\s*\(.*?\)\s*$/, '').trim() };
      }
    }
  }
  return { home: null, away: null };
}

function fmtTime(dateStr) {
  if (!dateStr) return '';
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch (_) { return ''; }
}

const LIVE_WINDOW_BEFORE_MS = 15 * 60 * 1000;    // show as live 15 min before kickoff
const LIVE_WINDOW_AFTER_MS = 3 * 60 * 60 * 1000; // assume in play for up to 3h after

// `kickoff` arrives as an ISO string (DB / ESPN) OR an epoch-ms number
// (the Streamed API sends `date` as ms since epoch).
function parseKickoffTs(kickoff) {
  if (kickoff == null) return NaN;
  if (typeof kickoff === 'number') return kickoff > 1e12 ? kickoff : kickoff * 1000;
  const t = Date.parse(String(kickoff));
  return isNaN(t) ? NaN : t;
}

// Is this fixture inside its live window?
//
// CRITICAL: the upstream Streamed API DOES NOT SEND a `live`/`isLive` field at
// all — items are only { id, title, category, date, poster, popular, sources }.
// The old code did `!!(item.live || item.isLive)`, which evaluated to `false`
// for literally every Streamed fixture. That is why "● Live Now" was always
// empty and every in-play match rendered as upcoming. Honour an explicit
// upstream flag when present; otherwise derive liveness from the kickoff clock.
function isFixtureLive(kickoff, explicitFlag) {
  if (explicitFlag === true) return true;
  const t = parseKickoffTs(kickoff);
  if (isNaN(t)) return false;
  const now = Date.now();
  if (now < t - LIVE_WINDOW_BEFORE_MS) return false;
  return now - t <= LIVE_WINDOW_AFTER_MS;
}


// Broadcaster matching reads league/sport/event. Streamed only gives a coarse
// `category` ("football"), which made every Premier League game look generic.
// Infer a real competition from the club names so Sky/TNT outrank a random feed.
const LEAGUE_BY_CLUB = [
  { league: 'Premier League', clubs: ['arsenal', 'chelsea', 'liverpool', 'everton', 'newcastle', 'aston villa', 'west ham', 'brighton', 'crystal palace', 'bournemouth', 'sunderland', 'wolves', 'fulham', 'brentford', 'nottingham', 'burnley', 'leeds', 'tottenham', 'manchester'] },
  { league: 'La Liga', clubs: ['barcelona', 'real madrid', 'atletico', 'sevilla', 'valencia', 'betis', 'villarreal', 'osasuna', 'girona', 'celta', 'mallorca', 'getafe', 'alaves', 'elche', 'levante', 'espanyol'] },
  { league: 'Serie A', clubs: ['juventus', 'napoli', 'roma', 'lazio', 'fiorentina', 'atalanta', 'bologna', 'torino', 'udinese', 'lecce', 'genoa', 'cagliari', 'verona', 'como', 'parma', 'sassuolo'] },
  { league: 'Bundesliga', clubs: ['bayern', 'dortmund', 'leipzig', 'leverkusen', 'frankfurt', 'stuttgart', 'wolfsburg', 'bremen', 'freiburg', 'mainz', 'augsburg', 'hoffenheim', 'union berlin', 'monchengladbach'] },
  { league: 'Ligue 1', clubs: ['psg', 'paris saint', 'marseille', 'lyon', 'monaco', 'lille', 'rennes', 'nice', 'lens', 'nantes', 'reims', 'strasbourg', 'toulouse', 'auxerre'] },
  { league: 'Eredivisie', clubs: ['ajax', 'psv', 'feyenoord', 'az alkmaar', 'twente', 'utrecht', 'zwolle', 'heerenveen', 'cambuur', 'go ahead', 'nec', 'sparta rotterdam', 'willem ii', 'groningen'] },
  { league: 'Allsvenskan', clubs: ['sirius', 'elfsborg', 'mjallby', 'vasteras', 'hammarby', 'malmo', 'aik', 'djurgarden', 'goteborg', 'halmstad', 'degerfors', 'brommapojkarna', 'mjallby aik', 'norrkoping', 'varberg', 'sundsvall'] },
  { league: 'Ekstraklasa', clubs: ['legia', 'lech', 'wisla', 'cracovia', 'jagiellonia', 'rakow', 'pogon'] },
  { league: 'Super Lig', clubs: ['galatasaray', 'fenerbahce', 'besiktas', 'trabzonspor', 'basaksehir'] },
  { league: 'Primeira Liga', clubs: ['benfica', 'porto', 'sporting lisbon', 'braga', 'vitoria', 'boavista'] },
  { league: 'Champions League', clubs: ['champions league'] },
];

// A league name that can only belong to football (association football).
// Used to strip a football league that a feed wrongly attached to another sport.
const FOOTBALL_LEAGUE_RE = /premier league|la liga|serie a|bundesliga|ligue 1|eredivisie|allsvenskan|ekstraklasa|super ?lig|primeira liga|champions league|europa league|conference league|copa|afc champions|j1 league|chinese super league|indian super league|thai league|liga 1|super league/i;

// "American Football" and "Football" both contain the word football, so a plain
// `/football/` test is not enough — check the codes/names that name another
// sport FIRST and treat "association football"/"soccer"/bare "football" as the
// only soccer values.
// This is what stops "Indianapolis Colts vs Tennessee Titans" from being
// labelled Serie A (the club list contains "napoli", a substring of
// "Indianapolis") and then routed to DAZN Darts.
function isNonFootballSport(sport) {
  const s = String(sport || '');
  if (!s) return false;
  if (/\b(nfl|nba|mlb|nhl|ufc|ncaa|atp|wta|f1)\b/i.test(s)) return true;
  if (/american ?football|basketball|baseball|ice ?hockey|hockey|tennis|golf|cricket|rugby|darts|snooker|boxing|\bmma\b|motorsport|motor-?sports|formula|racing|cycling|volleyball|handball|netball|badminton/i.test(s)) return true;
  return false;
}

// Whole-word match on the folded haystack. Plain `includes()` matched inside
// other words ("napoli" ⊂ "indianapolis", "nice" ⊂ "venice", "roma" ⊂ "romania"),
// and React/ESPN feed us full legal names, so both sides are word-bounded.
function containsWord(hay, needle) {
  const n = String(needle || '').trim();
  if (!n) return false;
  const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return new RegExp(`(^|\\s)${esc}($|\\s)`).test(hay);
}

function inferLeagueFromTeams(home, away, sport) {
  if (sport && isNonFootballSport(sport)) return '';
  // Fold accents too: "Mjällby" must match the 'mjallby' club list.
  const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const hay = fold(`${home || ''} ${away || ''}`);
  if (!hay.trim()) return '';
  for (const { league, clubs } of LEAGUE_BY_CLUB) {
    if (clubs.some(c => containsWord(hay, fold(c)))) return league;
  }
  return '';
}


function inferSportFromTitle(title = '', category = '') {
  const t = `${category} ${title}`.toLowerCase();
  if (/nba|basketball|knicks|lakers|celtics/.test(t)) return 'NBA Basketball';
  if (/\bnfl\b|patriots|cowboys/.test(t)) return 'NFL American Football';
  if (/\bmlb\b|baseball|yankees|dodgers/.test(t)) return 'MLB Baseball';
  if (/ufc|mma|boxing|bare knuckle|fight night|wwe|wrestling/.test(t)) return 'Combat Sports';
  if (/formula 1|\bf1\b|motogp|motorsport|grand prix/.test(t)) return 'Formula 1';
  if (/tennis|\batp\b|\bwta\b|wimbledon/.test(t)) return 'Tennis';
  if (/rugby|six nations/.test(t)) return 'Rugby';
  if (/cricket|ipl|t20|ashes/.test(t)) return 'Cricket';
  if (/hockey|\bnhl\b/.test(t)) return 'Ice Hockey';
  if (/golf|pga|masters/.test(t)) return 'Golf';
  if (/cycling|tour de|giro/.test(t)) return 'Cycling';
  if (/volleyball|handball|netball/.test(t)) return 'Other Sports';
  return 'Football';
}

// Parse an IPTV m3u playlist → [{ name, url, logo, group }]
//
// The display name is the text AFTER THE LAST comma of the #EXTINF line.
// Splitting on the first comma is wrong because several playlists embed a
// User-Agent/Referrer attribute that itself contains commas, e.g.
//   #EXTINF:-1 tvg-id="x" http-user-agent="Mozilla/5.0 (Windows NT 10.0;
//   Win64; x64) ... Chrome/149.0.0.0 Safari/537.36" group-title="Sports",Arena Sport 1
// Using the first comma produced a 90-char garbage "name" starting with
// ` like Gecko)...`, which then failed the sports filter — that is why the
// sports category parsed 109 of 277 and uk/kr/jp/za returned literally zero.
function parseExtinfName(line) {
  const idx = line.lastIndexOf(',');
  if (idx === -1) return '';
  return line.slice(idx + 1).trim();
}

// Playlists are large (up to ~3.3k entries). Fetching 16 of them at once
// starved a 15s timeout so MOST were silently dropped — the library ended up
// at 87 channels and the majors (Sky, Star Sports, SuperSport) were missing.
// Longer timeout + a concurrency gate fixes it.
const IPTV_FETCH_TIMEOUT = 45000;
const IPTV_FETCH_CONCURRENCY = 10;
const IPTV_MAX_BYTES = 12 * 1024 * 1024; // bail out on runaway files

async function parseIptvPlaylist(playlistUrl) {
  try {
    const resp = await axios.get(playlistUrl, {
      timeout: IPTV_FETCH_TIMEOUT,
      responseType: 'text',
      maxRedirects: 5,
      maxContentLength: IPTV_MAX_BYTES,
      transformResponse: [(d) => d],
      headers: { 'Accept-Encoding': 'identity', 'User-Agent': BROWSER_HEADERS['User-Agent'] },
    });
    const text = typeof resp.data === 'string' ? resp.data : String(resp.data);
    if (!text.includes('#EXTINF')) return [];
    const lines = text.split(/\r?\n/);
    const channels = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.startsWith('#EXTINF')) continue;
      // Find the first non-comment, non-blank line after the #EXTINF.
      let url = '';
      for (let j = i + 1; j < lines.length; j++) {
        const cand = (lines[j] || '').trim();
        if (!cand || cand.startsWith('#')) continue;
        url = cand;
        break;
      }
      if (!/^https?:\/\//i.test(url) || !url.includes('.m3u8')) continue;
      const name = parseExtinfName(line);
      if (!name) continue;
      if (IPTV_CHANNEL_FILTER.test(name)) {
        const logo = (line.match(/tvg-logo="([^"]*)"/) || [])[1] || '';
        const group = (line.match(/group-title="([^"]*)"/) || [])[1] || '';
        const clean = name.replace(/\s+/g, ' ').slice(0, 80);
        channels.push({ name: clean, url, logo, group });
      }
    }
    return channels;
  } catch (err) {
    console.warn(`[sportsStreams] IPTV playlist failed ${playlistUrl}: ${err.message}`);
    return [];
  }
}

// Run the playlist fetches in small batches so the network is not saturated.
async function fetchAllPlaylists() {
  const out = [];
  for (let i = 0; i < IPTV_PLAYLISTS.length; i += IPTV_FETCH_CONCURRENCY) {
    const batch = IPTV_PLAYLISTS.slice(i, i + IPTV_FETCH_CONCURRENCY);
    const settled = await Promise.allSettled(batch.map(([, url]) => parseIptvPlaylist(url)));
    settled.forEach((r, k) => {
      const tag = batch[k][0];
      const val = r.status === 'fulfilled' ? r.value : [];
      out.push({ tag, channels: val });
      if (r.status === 'rejected') console.warn(`[sportsStreams] ${tag} rejected: ${r.reason?.message}`);
    });
  }
  return out;
}

// Fetch + cache the IPTV channel library (our own direct-HLS catalogue).
//
// ROUND-ROBIN, not playlist-by-playlist: the old code drained playlist #1 to
// its cap before touching playlist #2, so the 481-entry sports category filled
// the whole library with Europe/MENA channels and the Asia/language playlists
// contributed nothing. Interleaving guarantees every region is represented.
// In-process memo so repeated calls inside one request / one test run do not
// re-download 4 playlists each time (Redis is the cross-process layer; this is
// the intra-process one, and it is what stops buildFeed + getGenericSports-
// Channels + getMatchSources from each triggering a full refetch).
let _iptvMemo = null;
let _iptvMemoAt = 0;
const IPTV_MEMO_TTL = 5 * 60 * 1000;

async function getIptvChannels() {
  if (_iptvMemo && Date.now() - _iptvMemoAt < IPTV_MEMO_TTL) return _iptvMemo;
  try {
    const cached = await redisService.getCached(IPTV_CACHE_KEY);
    if (Array.isArray(cached) && cached.length) { _iptvMemo = cached; _iptvMemoAt = Date.now(); return cached; }
  } catch (_) {}

  const perPlaylist = await fetchAllPlaylists();
  const seenUrls = new Set();
  const channels = [];
  const taken = perPlaylist.map(() => 0);

  // Priority-weighted fill. Pure round-robin starved the big list: the sports
  // category has 278 channels while por has 8, yet each got ONE slot per round
  // — so sports surrendered 3 of every 4 slots and the library fell to 197
  // with only 67 from the richest playlist. Here each playlist is drained by
  // its own priority, but we reserve room so later playlists still contribute.
  const order = [...perPlaylist.keys()];
  for (const p of order) {
    const list = perPlaylist[p].channels;
    for (const ch of list) {
      if (taken[p] >= IPTV_MAX_PER_PLAYLIST) break;
      if (channels.length >= IPTV_LIBRARY_MAX) break;
      if (!ch?.url || seenUrls.has(ch.url)) continue;
      seenUrls.add(ch.url);
      channels.push(ch);
      taken[p]++;
    }
    if (channels.length >= IPTV_LIBRARY_MAX) break;
  }

  if (channels.length) {
    _iptvMemo = channels;
    _iptvMemoAt = Date.now();
    redisService.setCached(IPTV_CACHE_KEY, channels, IPTV_TTL).catch(() => {});
    const perTag = perPlaylist
      .map((p, i) => `${p.tag}:${taken[i]}`)
      .filter(s => !s.endsWith(':0'))
      .join(' ');
    console.log(`[sportsStreams] IPTV library refreshed: ${channels.length} channels (${perTag})`);
    const dead = perPlaylist.filter(p => !p.channels.length).map(p => p.tag);
    if (dead.length) console.warn(`[sportsStreams] playlists with 0 channels: ${dead.join(', ')}`);
  }
  return channels;
}

// Find direct HLS sources for a fixture using the IPTV library
// A channel only counts as a direct team feed if it actually looks like a
// sports channel. Without this, a team token matched ANY channel: "Racing de
// Santander" happily matched "CNC Santander de Quilichao" — a Colombian RADIO
// station — and topped the ladder over beIN.
const IPTV_LOOKS_LIKE_SPORT = /(sport|tv|hd|deportes|futbol|football|calcio|gol|arena|plus|channel|network|\d)/i;

// Club-name boilerplate that identifies nothing on its own. A channel called
// "ESPN 2 (United States)" must not be read as "NorthEast United"'s own feed.
// Deliberately SHORT: real channel names are built from the distinctive part
// ("Leeds United" → "Leeds TV"), so only legal-form / geographic filler is here.
// Nicknames (United, City, Jets...) stay matchable because plenty of channels
// are named exactly that ("Jets TV").
// Legal-form filler plus nicknames that are ALSO country/region words — an
// "ESPN (United States)" channel must not read as "NorthEast United"'s feed.
// Distinctive club nouns (Leeds, Liverpool, Northeast, Newcastle) stay valid.
const GENERIC_CLUB_TOKEN = new Set([
  'club', 'national', 'olympique', 'atletico', 'deportivo', 'sports', 'sport',
  'academy', 'reserves', 'first', 'team', 'women', 'ladies', 'u21', 'u23',
  'united', 'city', 'states', 'kingdom', 'emirates', 'republic', 'west', 'east',
]);

// Find direct HLS sources for a fixture using the IPTV library
function findIptvSources(home, away, homeCrest, awayCrest, channels) {
  const sources = [];
  const seen = new Set();
  const hTokens = [...teamTokens(home)].filter(t => t.length >= 4);
  const aTokens = [...teamTokens(away)].filter(t => t.length >= 4);

  for (const ch of channels) {
    const cn = ch.name.toLowerCase();
    let score = 0;
    // 1) Crest/logo match — strongest signal: this channel IS one of the teams
    const logoHay = `${ch.logo || ''}`.toLowerCase();
    if (homeCrest && logoHay) {
      const hKey = (String(homeCrest).split('/').pop() || '').toLowerCase();
      if (hKey.length > 4 && logoHay.includes(hKey)) score = Math.max(score, 12);
    }
    if (awayCrest && logoHay) {
      const aKey = (String(awayCrest).split('/').pop() || '').toLowerCase();
      if (aKey.length > 4 && logoHay.includes(aKey)) score = Math.max(score, 12);
    }
    // 2) Team (or alias) token inside channel name (e.g. "PSG TV", "Liverpool FC TV").
    // Score by how much of the team name the channel actually contains, so a
    // channel named after the FULL club ("Racing Santander TV") beats one that
    // merely shares a token ("CNC Santander de Quilichao" — a radio station).
    if (score < 12 && IPTV_LOOKS_LIKE_SPORT.test(ch.name)) {
      const cover = (name) => {
        const norm = normalizeTeam(name);
        if (!norm) return 0;
        // Whole club name present in the channel name → strongest team signal.
        // "psg" is only 3 chars but is an exact club alias, so short names are
        // matched whole-word instead of by substring.
        if (cn.includes(norm) && (norm.length >= 6 || cn.split(/[^a-z0-9]+/).includes(norm))) return 9;
        const tokens = [...teamTokens(name)].filter(t => t.length >= 4);
        // `teamTokens` also emits the squashed form ("northeastunited"); it can
        // never appear in a channel name, so it must not count as evidence.
        const joined = norm.replace(/\s+/g, '');
        const words = tokens.filter(t => t !== joined);
        // Generic suffixes are not identifying. "NorthEast United FC" reduced to
        // the token "united" matched "ESPN 2 (United States)" (and "ESPN United
        // States"), which then masqueraded as an exact team channel and took
        // tier 1 of the ladder. Such a channel may only count when a MORE
        // specific partner token is present too, or when the whole club name is.
        const DISTINCTIVE = words.filter(t => !GENERIC_CLUB_TOKEN.has(t));
        if (!words.length) return 0;
        const hits = words.filter(t => cn.includes(t));
        if (!hits.length) return 0;
        // Two words from the club name (or the whole name, above) → confident.
        if (hits.length >= 2) return 8;
        // One word only. It must be distinctive — "united"/"city" alone is not a
        // club, it is far more likely a country label or a competitor's brand
        // ("ESPN 2 (United States)", "Sky Sports (United Kingdom)").
        const hit = hits[0];
        return DISTINCTIVE.includes(hit) ? 7 : 0;
      };
      score = Math.max(score, cover(home), cover(away));
    }
    if (score > 0 && !seen.has(ch.url)) {
      seen.add(ch.url);
      sources.push({ url: ch.url, quality: 'Auto', label: ch.name, matchScore: score });
    }
  }
  return sources.sort((x, y) => y.matchScore - x.matchScore).slice(0, 12);
}

// Full source ladder for a fixture:
//   tier 1 (9-12) exact team/crest channel
//   tier 2 (2-6)  broadcaster the league actually airs on
//   tier 3 (1)    generic sports channels — guarantees something plays
// Never returns an empty list (as long as we have any channels).
function buildSourceLadder(match, channels) {
  const out = [];
  const seen = new Set();
  const push = (arr) => {
    for (const s of arr) {
      if (!s?.url || seen.has(s.url)) continue;
      seen.add(s.url);
      out.push(s);
    }
  };
  // ── tier 1: exact team / crest channel ──
  push(findIptvSources(match?.home, match?.away, match?.homeCrest, match?.awayCrest, channels || [])
    .map(s => ({ ...s, sourceTier: 'team' })));
  // ── tier 2: broadcaster this league actually airs on ──
  push(pickBroadcasterSources(match || {}, channels || [])
    .map(s => ({ ...s, sourceTier: 'broadcaster', wrongDiscipline: s.wrongDiscipline === true })));
  // ── tier 3: generic sports channels — never a dead end ──
  push(genericChannelSources(channels || [])
    .map(s => ({ ...s, sourceTier: 'generic' })));
  // Channels the proxy has just failed on go to the end, so the player opens a
  // source that is likely to play instead of burning its first attempt on a
  // known-dead host. Stable: ties keep their tier order.
  // Same idea for wrong-discipline sources: a DAZN Combat channel that won the
  // broadcaster tier must sit behind EVERY generic sports channel, otherwise a
  // J-League card opens a combat feed. buildSourceLadder pushes tier-by-tier,
  // so this has to be sorted here, not inside pickBroadcasterSources.
  const bad = (s) => isChannelDead(s.url) || s.wrongDiscipline;
  const liveFirst = out.filter(s => !bad(s));
  const deadLast = out.filter(bad).map(s => ({ ...s, dead: isChannelDead(s.url) || s.dead }));
  return [...liveFirst, ...deadLast].slice(0, 14);
}

// Always-available generic live-sports channels (watch *a* live match now)
async function getGenericSportsChannels() {
  const channels = await getIptvChannels();
  return genericChannelSources(channels, 10);
}

// ══════════════════════════════════════════════════════════════
//  Smart channel picker — league/sport → broadcaster affinity
//  How the big aggregators do it: they know Newcastle is on Sky/beIN,
//  NBA is on ESPN, NFL on Sky/Fox. We do the same so a match always has
//  a *sensible* channel even when the exact team channel isn't in our
//  playlist — instead of a random channel list.
// ══════════════════════════════════════════════════════════════

// Broadcaster hints are matched against league/sport/event. A hint may also
// carry `exclude` — a channel that matches the brand but is the WRONG sport.
// Real case: "Sky Sports F1" and "Sky Sports NFL" are in the library and both
// contain "sky sport", so they topped every Premier League ladder even though
// neither shows football.
const BROADCASTER_HINTS = [
  // Football — by league
  { test: /premier league|efl|championship|fa cup|carabao/i, names: ['sky sport', 'tnt sport', 'supersport', 'premier sports', 'beIN'], exclude: /sky sports? (f1|nfl|racing|golf|cricket)/i },
  { test: /la liga|laliga|copa del rey/i,                     names: ['laliga', 'la liga', 'beIN', 'movistar', 'espn'] },
  { test: /serie a|coppa italia/i,                            names: ['serie a', 'dazn', 'sky sport', 'bein'], exclude: /sky sports? (f1|nfl|racing|golf|cricket)/i },
  { test: /bundesliga|dfb/i,                                  names: ['bundesliga', 'sky sport', 'dazn', 'sport'], exclude: /sky sports? (f1|nfl|racing|golf|cricket)/i },
  { test: /ligue 1|french/i,                                  names: ['ligue 1', 'beIN', 'dazn'] },
  { test: /champions league|europa league|uefa|conference league/i, names: ['tnt sport', 'cbs sport', 'beIN', 'supersport', 'sky sport'], exclude: /sky sports? (f1|nfl|racing|golf|cricket)/i },
  { test: /afcon|africa|nigeria|npfl/i,                       names: ['supersport', 'super sport', 'nff', 'nta', 'sport tv', 'gtv sport'] },
  { test: /\bmls\b|usa\.1/i,                                  names: ['espn', 'fox sport', 'mls'] },
  { test: /eredivisie|belgian|portugal|primeira|scottish|super ?lig/i, names: ['espn', 'sky sport', 'sport tv'] },
  { test: /eredivisie/i,                                 names: ['espn', 'ziggo', 'sport tv'] },
  // ── Asia / Oceania ──
  // Without these, J-League / CSL / ISL fixtures fell through to the generic
  // fallback list and were handed European feeds (Sky/ESPN US) instead of the
  // regional Asian broadcasters the IPTV library actually carries.
  { test: /j1 league|j-?league|japanese/i,                    names: ['j sports', 'abema', 'nhk', 'fuji tv', 'wowow', 'sky sport', 'dazn'], exclude: /sky sports? (f1|nfl|racing|golf|cricket)/i },
  { test: /chinese super league|\bcsl\b|chinese/i,            names: ['cctv-?5', 'cctv-?5\\+', 'migu', 'star sports', 'iqiyi', 'sport'] },
  { test: /indian super league|\bisl\b|indian/i,              names: ['star sports', 'sports18', 'sony', 'dd sport', 'jio', 'ten sports'] },
  { test: /thai league|thai/i,                                names: ['true sport', 'bugaboo', 'thairath', 't sport', 'sport'] },
  { test: /liga 1 indonesia|liga 1|indonesian/i,              names: ['indosiar', 'tvri sport', 'tvri', 'sport'] },
  { test: /malaysia super|malaysian/i,                        names: ['astro', 'rtm', 'sport'] },
  { test: /singapore premier/i,                               names: ['singtel', 'starhub', 'sport'] },
  { test: /a-?league|australian/i,                            names: ['fox sport', 'paramount', 'optus', 'ten sport', 'sbs', 'beIN'] },
  { test: /afc champions|afc|asian/i,                         names: ['star sports', 'beIN', 'sport', 'sony'] },
  { test: /allsvenskan|swedish|norwegian|eliteserien|danish|superligaen/i, names: ['viaplay', 'tv2 sport', 'sport tv', 'eurosport'] },
  { test: /ekstraklasa|polish/i,                         names: ['canal+ sport', 'polsat sport', 'eurosport'] },
  { test: /super ?lig|turkish/i,                         names: ['s sport', 'tivibu', 'beIN'] },
  { test: /primeira liga|portuguese|liga portugal/i,     names: ['sport tv', 'sporttv', 'benfica'] },
  // US sports
  { test: /\bnba\b|basketball|euroleague|\bncaa\b/i,           names: ['espn', 'tnt sport', 'sky sport', 'arena sport', 'sport tv'] },
  { test: /\bnfl\b|american football/i,                        names: ['sky sport', 'fox sport', 'espn', 'nfl network'] },
  { test: /\bmlb\b|baseball/i,                                 names: ['espn', 'fox sport', 'mlb'] },
  { test: /\bnhl\b|ice hockey/i,                               names: ['espn', 'sky sport'] },
  { test: /\bmls\b|\bnrl\b|rugby|six nations|super rugby/i,    names: ['sky sport', 'supersport', 'premier sports', 'fox sport'] },
  { test: /cricket|\bipl\b|\bt20\b|ashes|\bbbl\b|\bpsl\b/i,    names: ['star sports', 'sky sport', 'supersport', 'willow', 'ten sports', 'sport tv'] },
  { test: /formula 1|\bf1\b|motogp|nascar|motorsport|grand prix|superbike|wsbk/i, names: ['sky sport', 'espn', 'fox sport', 'tnt sport'] },
  { test: /ufc|mma|boxing|fight|wwe|wrestling|combat/i,        names: ['espn', 'tnt sport', 'sky sport', 'dazn', 'arena sport'] },
  { test: /tennis|\batp\b|\bwta\b|wimbledon|us open|roland/i,  names: ['sky sport', 'espn', 'tnt sport', 'eurosport', 'sport tv'] },
  { test: /golf|pga|masters|ryder/i,                           names: ['sky sport', 'golf', 'espn'] },
  { test: /cycling|tour de|giro|vuelta/i,                      names: ['eurosport', 'sky sport', 'tnt sport'] },
  { test: /darts|snooker|athletics|volleyball|handball|netball|badminton|table tennis/i, names: ['sky sport', 'eurosport', 'sport tv', 'supersport'] },
];

// Fallback broadcaster list when we can't infer the league at all.
// Anchored brands only: an unanchored /sport/ pattern let "ACI Sport TV" (an
// Italian sports channel with no relation to any Asian league) top the generic
// tier for every J-League / CSL / ISL fixture. Each alternative now has to BE
// the brand, not merely contain the word "sport" somewhere.
const GENERIC_SPORTS_CHANNEL_RE = /^(supersport|sky ?sport|espn|fox ?sport|bein|star ?sport|arena ?sport|sport ?tv|sportv|tnt ?sport|premier ?sport|setanta|eleven ?sport|viaplay|viasport|nta ?sport|gtv ?sport|ssc|dazn|eurosport|match ?!|sport ?1|movistar|cctv-?5|sony (sports|ten)|sports18|dd ?sport|j ?sport|true ?sport|indosiar|tvri ?sport|sportklub|dsport|sport ?television)/i;

// Rank our IPTV channels by broadcaster affinity for this fixture.
// Returns sources tagged matchScore 3-6 (below an exact team match of 9/12).
//
// ORDERING INVARIANT: the hint list order is authoritative — hint #1 must
// always beat hint #2. The old code added a `hint.length >= 6` bonus, which
// silently inverted that: for Serie A, 'dazn' (4th in the list, 4 chars) got
// +1 and leapfrogged 'bein', so a DAZN darts channel topped every Serie A
// ladder. Position is now the dominant term and name length only breaks ties.
function pickBroadcasterSources(match, channels) {
  const hay = `${match.league || ''} ${match.sport || ''} ${match.event || ''}`;
  // Is this fixture itself Asian/Oceania? If so, a channel marked "Asia" or
  // "India" is the RIGHT regional feed, not a second-rate variant, so the
  // regional demotion below must not apply to it.
  const fixtureRegion = /j-?league|j1 league|japanese|chinese|csl|\bisl\b|indian|thai|indonesia|malaysia|singapore|a-?league|australia|afc|asian|\bkor|korea/i.test(
    `${match.league || ''} ${match.sport || ''} ${match.country || ''}`) ? 'asia' : 'eu';
  const hints = [];
  for (const h of BROADCASTER_HINTS) {
    if (!h.test.test(hay)) continue;
    for (const n of h.names) {
      hints.push({ name: n.toLowerCase(), exclude: h.exclude ? new RegExp(h.exclude.source, 'i') : null });
    }
  }
  if (!hints.length) hints.push({ name: 'espn' }, { name: 'sky sport' }, { name: 'supersport' }, { name: 'bein' }, { name: 'tnt sport' });

  // Wrong-sport brands: a channel name that declares a DIFFERENT discipline must
  // never top a fixture of another one. "DAZN Combat" and "DAZN Darts x Pluto
  // TV" both contain "dazn", so they outranked beIN/Movistar for Bundesliga AND
  // Serie A AND the J-League — the player then opened a combat-sports loop for
  // a football match. Only the per-league `exclude` used to do this, and it
  // only ever covered Sky Sports.
  const fixtureSport = `${match.sport || ''} ${match.league || ''} ${match.event || ''}`;
  // Multi-brand hints ("sony", "sport") sweep in entertainment / regional
  // channels ("Sony Max", "TVRI Central Java"). Those are only admitted when
  // the FAMILY brand is present — "Sony Sports Ten 1" and "TVRI Sport" pass,
  // "Sony Entertainment Television" and "TVRI Bali" do not.
  const FAMILY_OK = {
    sony: /sony .*sport|sports(18| ?ten)/i,
    // A bare "sport" hint is the last resort for leagues with no known
    // broadcaster. Without a brand anchor it swept in "ACI Sport TV" (an
    // Italian sports channel) for every CSL / J-League fixture, so restrict it
    // to names that actually lead with a sports brand.
    sport: /^(sports?\d?|eurosport|sky sport|fox sport|bein|star sport|arena sport|sport ?tv|sportv|dsport|match|sportklub)/i,
    sports: /^(sports?\d?|eurosport|sky sport|fox sport|bein|star sport|arena sport|sport ?tv|sportv|dsport|match|sportklub)/i,
    // TVRI is a public broadcaster with ~40 regional channels ("TVRI Bali",
    // "TVRI Central Java"); only its sports channel belongs in a sports ladder.
    tvri: /tvri sport/i,
  };
  // Brand hints that are only a PREFIX of a family: "sky sport" must not match
  // "Sky Sports F1"/"Sky Sports NFL" for a football fixture. Combined with the
  // per-hint `exclude` below, those are dropped entirely rather than ranked.
  const SKY_WRONG_SPORT = /sky sports? (f1|nfl|racing|golf|cricket)/i;

  const scored = [];
  for (let hi = 0; hi < hints.length; hi++) {
    const hint = hints[hi].name;
    const exclude = hints[hi].exclude;
    // Hint names are plain substrings, EXCEPT patterns that visibly carry regex
    // intent ("cctv-?5\\+", "cctv-?5") — those are compiled so they match the
    // real channel names ("CCTV-5+") instead of failing as literals.
    const hintRe = /[\\()?+*|[\]]|\\$/.test(hint) ? new RegExp(hint, 'i') : null;
    // Strictly decreasing by hint position — the single source of truth.
    const base = Math.max(3, 6 - Math.floor(hi / 2));
    for (const ch of channels) {
      const name = ch.name.toLowerCase();
      const hit = hintRe ? hintRe.test(name) : name.includes(hint);
      if (!hit) continue;
      // Family filter for broad brands: reject "Sony Max", "TVRI Bali", etc.
      const family = FAMILY_OK[hint];
      if (family && !family.test(ch.name)) continue;
      // Sky Sports F1/NFL are a different discipline than "sky sport" implies
      // for football. When the league declares an exclude, honour it here so
      // they never occupy ladder slots at all.
      if (exclude && exclude.test(ch.name) && SKY_WRONG_SPORT.test(ch.name)) continue;
      // Prefer channels whose *leading* word is the broadcaster (e.g. "beIN Sports 1"
      // over "Adjarasport 1" which merely contains it) — avoids junk ranked at tier 6.
      const starts = hintRe ? (hintRe.test(ch.name.trimStart()) ? 1 : 0) : (name.trimStart().startsWith(hint) ? 1 : 0);
      // A regional variant ("ESPN 2 Latin America", "beIN Sports 1 Turk") is a
      // worse fit for a European fixture than the plain brand, and there are
      // dozens of them — they used to fill the whole ladder. Demote them, but
      // ONLY when the tag is for a different region than the fixture: for a
      // J-League or ISL game, "Asia"/"India" is the correct feed.
      const regionTag = / (latin america|latam|brasil|brazil|mexico|mexic|argentina|chile|colombia|peru|caribbean|sur|andina|deportes|en espanol|europa|asia|africa|turkey|turk|arabia|arabic|india|hindi|tamil|telugu|netherlands|nederland)\b/i.exec(ch.name);
      const ASIAN_TAG = /asia|india|hindi|tamil|telugu|arabia|arabic|turkey|turk|indonesia|thai/i;
      const regional = regionTag && !(fixtureRegion === 'asia' && ASIAN_TAG.test(regionTag[0])) ? 1 : 0;
      // Wrong-sport brand (Sky Sports F1 for a football match) drops a full rung
      // AND a bit more, so any correct-sport alternative at the next hint
      // position outranks it. Without the extra it merely tied with the next
      // rung and the wrong-sport channel still surfaced first.
      const wrongSport = exclude && exclude.test(ch.name) ? 1 : 0;
      // Declared-discipline mismatch is a hard penalty: a football fixture must
      // not open "DAZN Combat" just because "DAZN" is its league's broadcaster.
      const wrongDiscipline =
        (/ (f1|nfl|nba|mlb|nhl)\b/i.test(ch.name) && !/\b(f1|nfl|nba|mlb|nhl)\b/i.test(fixtureSport)) ||
        (/combat|\bdarts\b|snooker|boxing|\bmma\b|\bufc\b|wrestling/i.test(ch.name) && !/combat|darts|snooker|boxing|\bmma\b|\bufc\b|wrestling/i.test(fixtureSport)) ||
        (/netball|badminton|table tennis/i.test(ch.name) && !/netball|badminton|table tennis/i.test(fixtureSport)) ||
        (/\btennis\b|\bgolf\b/i.test(ch.name) && !/\btennis\b|\bgolf\b/i.test(fixtureSport)) ||
        // "DAZN Heldinnen" is DAZN's German WOMEN'S FOOTBALL channel — it is a
        // football channel, but not THE match. Keep it off the top rung.
        (/heldinnen|frauen|damen|women/i.test(ch.name) && !/women|frauen|damen/i.test(fixtureSport));
      // Short generic broadcasters ("AZ", "SSC") should not beat a specific
      // multi-word brand; only used as a last tie-break within a hint.
      const specific = hint.length >= 6 ? 1 : 0;
      scored.push({ ch, score: base + starts - regional * 0.5 - wrongSport * 2.5 - (wrongDiscipline ? 4 : 0), starts, specific, regional, wrongSport, wrongDiscipline, hi });
    }
  }
  // Discipline correctness outranks everything: a combat channel with a great
  // broadcaster score must never precede a plain sports channel for a football
  // fixture. Only then does raw score / hint position decide.
  scored.sort((a, b) =>
    a.wrongDiscipline - b.wrongDiscipline ||
    b.score - a.score || a.hi - b.hi || a.wrongSport - b.wrongSport ||
    a.regional - b.regional || b.specific - a.specific || b.starts - a.starts);

  const out = [];
  const seen = new Set();
  // Prefer wrong-discipline channels last: only fall back to them when the
  // ladder would otherwise be empty (better a combat feed than nothing).
  const usable = scored.filter(s => !s.wrongDiscipline);
  const fallback = scored.filter(s => s.wrongDiscipline);
  for (const s of [...usable, ...fallback]) {
    if (seen.has(s.ch.url)) continue;
    seen.add(s.ch.url);
    out.push({ url: s.ch.url, quality: 'Auto', label: s.ch.name, matchScore: s.score, wrongDiscipline: s.wrongDiscipline });
    if (out.length >= 10) break;
  }
  return out;
}

// Generic sports channels — used as the guaranteed last-resort tier so a
// fixture ALWAYS has something native to open (never a dead end).
function genericChannelSources(channels, limit = 6) {
  return channels
    .filter(ch => GENERIC_SPORTS_CHANNEL_RE.test(ch.name))
    .slice(0, limit)
    .map(ch => ({ url: ch.url, quality: 'Live', label: ch.name, matchScore: 1 }));
}

// A streamed row is a real FIXTURE only when it carries either explicit teams
// (`item.teams`) or a genuine kickoff. The `/api/matches/all` mirror packs in
// 24/7 CHANNEL entries ("Sky Sports Golf", "NHL Network", …) that have neither —
// those land in the feed as cards with empty home/away and no kickoff: garbage
// cards that push real fixtures out of the grid. Legitimate shows (WWE NXT with
// a future date) and real fixtures are kept; bogus 1969-era timestamps
// (date=-60000 / -3600000) are dropped too.
function isFixtureItem(item) {
  if (item.teams?.home?.name || item.teams?.away?.name) return true;
  const k = parseKickoffTs(item.date || item.time);
  return Number.isFinite(k) && k > 0;
}

// ── Source 1: Streamed API mirrors (all sports + embed match IDs) ──
async function fetchStreamedMatches() {
  for (const host of STREAMED_HOSTS) {
    // `/api/matches/all` is a SUPERSET: it carries today's later kickoffs and
    // tomorrow's fixtures with their per-match stream ids, which is exactly
    // what "the right exact match for the day" needs. `/api/matches/live` only
    // returns the two or three games in play right now, so using it first
    // (the old order) silently dropped every upcoming fixture — and with it
    // every exact source. `/all` is tried first; `live` remains as fallback.
    for (const path of ['/api/matches/all', '/api/matches/live']) {
      try {
        const resp = await axios.get(`${host}${path}`, { headers: BROWSER_HEADERS, timeout: 6000 });
        if (resp.status === 200 && Array.isArray(resp.data) && resp.data.length) {
          console.log(`[sportsStreams] Streamed mirror OK: ${host}${path} (${resp.data.length} matches)`);
          return resp.data.filter(isFixtureItem).map(item => {
            const title = item.title || item.name || '';
            const rawSport = item.category || item.sport || inferSportFromTitle(title);
            const sport = rawSport ? rawSport.charAt(0).toUpperCase() + rawSport.slice(1) : 'Sports';
            // Prefer the structured `teams` field when the mirror sends one;
            // fall back to parsing the title.
            const parsed = parseTeams(title);
            const home = (item.teams?.home?.name || parsed.home) || null;
            const away = (item.teams?.away?.name || parsed.away) || null;
            const kickoff = item.date || item.time || null;
            // Upstream has no `live` flag — derive from the clock.
            const isLive = isFixtureLive(kickoff, item.live ?? item.isLive);
            // /api/matches/all also lists YESTERDAY's games with no `finished`
            // flag — without the clock check they re-entered the feed as
            // "scheduled" and showed under Upcoming after the final whistle.
            const kickoffTs = parseKickoffTs(kickoff);
            const wellPast = !isNaN(kickoffTs) && Date.now() - kickoffTs > LIVE_WINDOW_AFTER_MS;
            const status = isLive ? 'live' : (item.finished || wellPast ? 'finished' : 'scheduled');
            return {
              id: String(item.id || ''),
              event: title,
              sport,
              league: item.category ? String(item.category) : '',
              home,
              away,
              kickoff,
              isLive,
              status,
              source: 'streamed',
              // Which provider namespace owns this fixture's streams. Needed to
              // ask /api/stream/<source>/<id> for the fixture-locked mirrors.
              // `sources[]` is the authoritative list — the match id is NOT a
              // stream id (see resolveExactServers).
              streamSources: (Array.isArray(item.sources) ? item.sources : [])
                .filter(s => s && s.id && s.source)
                .map(s => ({ source: String(s.source), id: String(s.id) })),
              streamSource: (Array.isArray(item.sources) ? item.sources.find(s => s && s.id)?.source : null) || null,
            };
          }).filter(m => m.event);
        }
      } catch (e) {
        console.warn(`[sportsStreams] Streamed mirror ${host}${path}: ${e.message}`);
      }
    }
  }
  return [];
}

// ── Exact fixture playback: Streamed's per-match stream mirrors ──
//
// CRITICAL: a match object's OWN id is not a stream id. The ids live in
// `sources`: [{ source: 'admin', id: 'ppv-getafe-vs-rayo-vallecano' },
//            { source: 'hotel', id: 'getafe-…-laliga-ea-sports-1792434900' }]
// Feeding the match id to /api/stream/<source>/<matchId> returns nothing —
// the second reason the "★ Exact Match" tab never played anything.
//
// Accepts that pair list (a bare id is treated as admin, kept for tests) and
// returns the fixture-locked players, HD first:
//   [{ url, label, source, language, hd, streamNo }]
// Empty array = no exact source exists for this fixture (nothing is invented —
// the caller must fall back to the broadcaster ladder and SAY SO).
//
// Redis-cached because every viewer of the same fixture asks for the same list
// and the upstream is a third party we must not hammer.
async function resolveExactServers(exactSources) {
  const pairs = (Array.isArray(exactSources) ? exactSources : [exactSources])
    .map(s => (typeof s === 'string' ? { source: 'admin', id: s } : s))
    .filter(s => s && s.id && s.source)
    .map(s => ({ source: String(s.source), id: String(s.id) }));
  if (!pairs.length) return [];

  const cacheKey = EXACT_SERVERS_CACHE_PREFIX + pairs.map(p => `${p.source}:${p.id}`).join(',');
  try {
    const cached = await redisService.getCached(cacheKey);
    if (Array.isArray(cached?.servers)) return cached.servers;
  } catch (_) {}

  // Declared pairs first, then the known source namespaces as a safety net
  // (their match payload occasionally ships a partial `sources` array).
  const order = [];
  const seenPairs = new Set();
  const pushPair = (p) => {
    if (!p?.source || !p?.id) return;
    const k = `${p.source}:${p.id}`;
    if (seenPairs.has(k)) return;
    seenPairs.add(k);
    order.push(p);
  };
  pairs.forEach(pushPair);
  EXACT_STREAM_SOURCES
    .filter(s => !pairs.some(p => p.source === s))
    .forEach(source => pushPair({ source, id: pairs[0].id }));

  const servers = [];
  const seenUrls = new Set();
  for (const { source, id } of order) {
    try {
      const resp = await axios.get(
        `https://streamed.st/api/stream/${encodeURIComponent(source)}/${encodeURIComponent(id)}`,
        {
          headers: { ...BROWSER_HEADERS, Referer: 'https://streamed.st/' },
          timeout: 6000,
          validateStatus: s => s === 200,
        }
      );
      const list = Array.isArray(resp.data) ? resp.data.filter(r => r && r.embedUrl) : [];
      for (const r of list) {
        const url = String(r.embedUrl || '');
        if (!url || seenUrls.has(url)) continue;
        seenUrls.add(url);
        const lang = r.language ? String(r.language) : '';
        const quality = r.hd ? 'HD' : 'SD';
        const n = r.streamNo != null ? `Mirror ${r.streamNo}` : `Mirror ${servers.length + 1}`;
        servers.push({
          url,
          // "English - Paramount+ · HD" tells the user exactly what they get.
          label: [lang || n, quality].filter(Boolean).join(' · '),
          source: r.source || source,
          language: lang || null,
          hd: !!r.hd,
          streamNo: r.streamNo ?? null,
        });
      }
    } catch (_) { /* wrong namespace for this fixture — try the next pair */ }
  }
  // HD first: it is the same fixture, so only quality can rank it.
  servers.sort((a, b) => Number(b.hd) - Number(a.hd));

  try { redisService.setCached(cacheKey, { servers }, EXACT_SERVERS_TTL).catch(() => {}); } catch (_) {}
  return servers;
}


async function fetchDbMatches(pool) {
  if (!pool) return [];
  try {
    // WIDENED WINDOW (the empty-Sports-page fix): the old query only looked at
    // live/scheduled or a 3h kickoff tail, so at 3am the page had nothing to
    // feature. The reconciled `matches` table is now filled by the Python
    // worker for today + tomorrow + yesterday, so read all of it:
    //   • live/scheduled any time soon
    //   • today's remaining fixtures
    //   • tomorrow's fixtures
    //   • yesterday's results
    // The page's ladder decides what to show first; this just supplies rows.
    const r = await pool.query(`
      SELECT provider_match_id, match_id, competition_name, home_team_name, home_team_crest,
             away_team_name, away_team_crest, status, minute, home_score, away_score, kickoff_at,
             source, consensus, live_detail, venue,
             COALESCE(home_team_crest_url, home_team_crest) AS crest_home,
             COALESCE(away_team_crest_url, away_team_crest) AS crest_away
      FROM matches
      WHERE status IN ('live', 'scheduled', 'postponed')
         OR kickoff_at BETWEEN NOW() - INTERVAL '30 hours' AND NOW() + INTERVAL '54 hours'
      ORDER BY (status = 'live') DESC, kickoff_at ASC
      LIMIT 240
    `);
    return r.rows.map(m => ({
      id: `db:${m.match_id || m.provider_match_id}`,
      event: `${m.home_team_name} vs ${m.away_team_name}`,
      sport: 'Football',
      league: m.competition_name || '',
      home: m.home_team_name || null,
      away: m.away_team_name || null,
      homeCrest: m.crest_home || m.home_team_crest || null,
      awayCrest: m.crest_away || m.away_team_crest || null,
      kickoff: m.kickoff_at || null,
      // The scraper can lag, leaving a genuinely in-play game as 'scheduled'.
      // Trust `live` — but only while the clock agrees. STALE-LIVE FIX: a row
      // frozen on 'live' long after the final whistle (scraper bot down or
      // behind) used to keep a LIVE card on the site for hours; an 11-hour-old
      // fixture flagged live now ages out through the same 3h kickoff window.
      // Rows with no kickoff to argue with keep the upstream flag. The clock
      // check must NOT override an explicit 'finished': a final whistle 30
      // min ago was being resurrected as LIVE (kickoff inside the 3h window)
      // and shown with a Watch button.
      isLive: m.status === 'live'
        ? (!m.kickoff_at || isFixtureLive(m.kickoff_at, false))
        : (m.status === 'scheduled' && isFixtureLive(m.kickoff_at, false)),
      status: m.status,
      score: (m.home_score != null || m.away_score != null)
        ? `${m.home_score ?? 0}-${m.away_score ?? 0}`
        : null,
      liveDetail: m.live_detail || null,
      venue: m.venue || null,
      consensus: m.consensus || null,
      // `source` is kept internally for merge/telemetry and stripped before
      // serializing (see stripUpstreamFields) — never leaked to the browser.
      source: 'db',
      _fingerprint: m.match_id || m.provider_match_id || null,
    }));
  } catch (e) {
    console.warn('[sportsStreams] DB fixture fetch failed:', e.message);
    return [];
  }
}


// ── Source 2b: RockyVideo API (137+ events, basketball/nfl/nhl/boxing/etc.) ──
//
// The replacement for the closed Streamed.st. JSON API at /api/events.php
// returns rich fixture data: title, sport, league, start_utc, embed_url, hd.
// Each event carries its own `embed_url` (the fixture-locked player) so the
// "★ Exact Match" tab plays THE game the user clicked — not a random channel.
//
// ROCKYVIDEO STREAM RESOLUTION:
// The embed_url (e.g. rockyvideo.st/fetch/rocky.php?hd=511) loads a page with
// an iframe pointing to luvas.click/rocky/clappr.php?stream=<streamName>.
// That page contains a Clappr player with a CONFIG object holding the REAL
// .m3u8 URLs (edge1/edge2/edge3.candyshop.st/live3/<streamName>/index.m3u8).
// We extract those directly so OUR hls.js player can play them — no iframe,
// no ads, just the raw stream.
async function fetchRockyVideoMatches() {
  try {
    const resp = await axios.get('https://rockyvideo.st/api/events.php?limit=200', {
      headers: BROWSER_HEADERS,
      timeout: 6000,
    });
    if (!resp.data?.success || !Array.isArray(resp.data.events)) return [];
    const events = resp.data.events.map(ev => {
      const title = ev.title || '';
      const parsed = parseTeams(title);
      // RockyVideo uses " - " as the team delimiter for some sports (NBA/NHL)
      // and " vs " for others (boxing, football). parseTeams handles both.
      const home = parsed.home || null;
      const away = parsed.away || null;
      const kickoff = ev.start_utc || null;
      const isLive = isFixtureLive(kickoff, false);
      // RockyVideo sends `always_live` for 24/7 channels (NFL RedZone etc.)
      // which are always "live" but are not fixtures.
      const isAlwaysLive = ev.always_live === true;
      // Derive status from the clock + end_utc.
      const startTs = ev.start_timestamp ? ev.start_timestamp * 1000 : NaN;
      const endTs = ev.end_utc ? Date.parse(ev.end_utc) : NaN;
      const wellPast = !isNaN(endTs) && Date.now() - endTs > LIVE_WINDOW_AFTER_MS;
      const status = isLive ? 'live' : (wellPast ? 'finished' : 'scheduled');
      // Map RockyVideo sport slugs to display names.
      // NOTE: RockyVideo uses TWO distinct football slugs — `football` (soccer /
      // association football) and `american-football` (NFL). The old map sent
      // BOTH to "NFL American Football", so a Premier League match (Coventry vs
      // Chelsea) wore an NFL label the user did not recognise. `football` is
      // soccer; only `american-football` is the NFL. For any slug we do not
      // know, inferSportFromTitle reads the TITLE to pick the right discipline
      // instead of guessing.
      const sportMap = {
        basketball: 'NBA Basketball',
        football: 'Football',
        'american-football': 'NFL American Football',
        hockey: 'Ice Hockey',
        baseball: 'MLB Baseball',
        fight: 'Combat Sports',
        motorsports: 'Motorsport',
        wrestling: 'Wrestling',
      };
      const sport = sportMap[ev.sport_slug]
        || inferSportFromTitle(title, ev.sport || ev.category || '')
        || (ev.sport ? ev.sport.charAt(0).toUpperCase() + ev.sport.slice(1) : 'Sports');
      return {
        id: `rocky:${ev.id}`,
        event: title,
        sport,
        league: ev.league || '',
        home,
        away,
        kickoff,
        isLive: isLive || isAlwaysLive,
        status,
        source: 'rockyvideo',
        // The fixture-locked embed URL — this is the "★ Exact Match" player.
        // Unlike Streamed (which needed a source/id pair lookup), RockyVideo
        // gives us the embed URL directly on the event.
        exactEmbedUrl: ev.embed_url || ev.url || null,
        eventEmbeds: (Array.isArray(ev.sources) ? ev.sources : [])
          .map(s => ({ url: s.embed_url || s.embed || s.url, label: s.source ? `RockyVideo ${s.source}` : 'RockyVideo', provider: 'rockyvideo' }))
          .filter(s => s.url),
        // The hd ID is used to build the luvas.click stream URL later.
        rockyHdId: ev.hd,
        // Streamed-compat: streamSources/streamSource for the existing merge code.
        streamSources: [{ source: 'rockyvideo', id: String(ev.id) }],
        streamSource: 'rockyvideo',
      };
    }).filter(m => m.event);
    console.log(`[sportsStreams] RockyVideo: ${events.length} events`);
    return events;
  } catch (e) {
    console.warn('[sportsStreams] RockyVideo fetch failed:', e.message);
    return [];
  }
}

// ── RockyVideo direct stream resolver ──
//
// Given a RockyVideo embed URL (rockyvideo.st/fetch/rocky.php?hd=511), resolve
// the REAL .m3u8 stream URL by following the iframe chain:
//   rockyvideo.st/fetch/rocky.php?hd=511
//     → iframe src="https://luvas.click/rocky/clappr.php?stream=streamedindianapacers"
//       → CONFIG.urls = ["https://edge2.candyshop.st/live3/.../index.m3u8?...", ...]
//
// Returns an array of DirectSource objects ready for OUR hls.js player.
async function resolveRockyVideoStream(embedUrl) {
  if (!embedUrl || typeof embedUrl !== 'string') return [];
  try {
    // Step 1: fetch the rocky.php page, find the luvas.click iframe.
    const pageResp = await axios.get(embedUrl, {
      headers: BROWSER_HEADERS,
      timeout: 6000,
    });
    const pageHtml = String(pageResp.data || '');
    const iframeMatch = pageHtml.match(/iframe\s+src=["']([^"']*luvas\.click[^"']*)["']/i);
    if (!iframeMatch) {
      console.warn('[sportsStreams] RockyVideo: no luvas.click iframe found in', embedUrl);
      return [];
    }
    const luvasUrl = iframeMatch[1];

    // Step 2: fetch the luvas.click page, extract CONFIG.urls from the Clappr player.
    const clapprResp = await axios.get(luvasUrl, {
      headers: { ...BROWSER_HEADERS, 'Referer': 'https://rockyvideo.st/' },
      timeout: 6000,
    });
    const clapprHtml = String(clapprResp.data || '');
    // The CONFIG object is inline: const CONFIG={"urls":[...],"channel":"...","expires":...}
    const configMatch = clapprHtml.match(/const\s+CONFIG\s*=\s*(\{[\s\S]*?\});?\s*<\/script>/);
    if (!configMatch) {
      console.warn('[sportsStreams] RockyVideo: no CONFIG object in', luvasUrl);
      return [];
    }
    let config;
    try {
      config = JSON.parse(configMatch[1]);
    } catch {
      // Sometimes the JSON has unescaped slashes or trailing commas — try a
      // looser extraction of just the urls array.
      const urlsMatch = configMatch[1].match(/"urls"\s*:\s*(\[[^\]]*\])/);
      if (urlsMatch) config = { urls: JSON.parse(urlsMatch[1]) };
      else return [];
    }
    const urls = Array.isArray(config.urls) ? config.urls : [];
    if (!urls.length) return [];

    // Step 3: build DirectSource array from the CONFIG.urls (edge1/edge2/edge3).
    // These are the REAL streams — no iframe, no ads, just .m3u8.
    const sources = urls.map((url, i) => ({
      url,
      quality: i === 0 ? 'Auto' : `Edge ${i + 1}`,
      label: `RockyVideo Direct ${i + 1}`,
      sourceTier: 'event',
      exact: true,  // fixture-locked — this IS the match
      matchScore: 10,
    }));
    console.log(`[sportsStreams] RockyVideo resolved: ${embedUrl} → ${sources.length} direct streams`);
    return sources;
  } catch (e) {
    console.warn(`[sportsStreams] RockyVideo resolve failed (${embedUrl}):`, e.message);
    return [];
  }
}

// ── Source 2c: StreamFree API (live streams with team logos) ──
//
// Another replacement for Streamed.st. JSON API at /api/v1/streams returns
// currently-live streams with team1/team2 objects (name + logo), category,
// league, iframe embed URL, and additional_sources with quality variants.
// Particularly strong for NBA/NFL with ESPN team logos.
async function fetchStrmFreeMatches() {
  try {
    const resp = await axios.get('https://strmfree.pk/api/v1/streams', {
      headers: BROWSER_HEADERS,
      timeout: 6000,
    });
    if (!resp.data?.streams || !Array.isArray(resp.data.streams)) return [];
    const matches = resp.data.streams.map(s => {
      const title = s.name || '';
      const home = s.team1?.name || null;
      const away = s.team2?.name || null;
      const homeCrest = s.team1?.logo || null;
      const awayCrest = s.team2?.logo || null;
      const kickoff = s.match_timestamp ? new Date(s.match_timestamp * 1000).toISOString() : null;
      const isLive = isFixtureLive(kickoff, true); // StreamFree only lists live streams
      // Map category to display sport name.
      const sportMap = {
        basketball: 'NBA Basketball',
        football: 'NFL American Football',
        hockey: 'Ice Hockey',
        baseball: 'MLB Baseball',
        soccer: 'Football',
        combat: 'Combat Sports',
        racing: 'Motorsport',
        tennis: 'Tennis',
        cricket: 'Cricket',
      };
      const sport = sportMap[s.category] || (s.category ? s.category.charAt(0).toUpperCase() + s.category.slice(1) : 'Sports');
      return {
        id: `strmfree:${s.stream_key || s.id}`,
        event: title,
        sport,
        league: s.league || '',
        home,
        away,
        homeCrest,
        awayCrest,
        kickoff,
        isLive: true, // StreamFree only lists currently-live streams
        status: 'live',
        source: 'strmfree',
        // The fixture-locked embed URL.
        exactEmbedUrl: s.iframe || null,
        eventEmbeds: [
          { url: s.iframe, label: 'StreamFree HD', provider: 'strmfree' },
          ...(Array.isArray(s.additional_sources) ? s.additional_sources.map((as, i) => ({
            url: as.iframe || as.embed_url || as.url,
            label: as.quality || `StreamFree mirror ${i + 1}`,
            provider: 'strmfree',
          })) : []),
        ].filter(e => e.url),
        // Additional sources (quality variants) — map to streamSources for compat.
        streamSources: [
          { source: 'strmfree', id: s.stream_key || s.id },
          ...(Array.isArray(s.additional_sources) ? s.additional_sources.map((as, i) => ({
            source: 'strmfree',
            id: `${s.stream_key || s.id}_${i}`,
          })) : []),
        ],
        streamSource: 'strmfree',
      };
    }).filter(m => m.event);
    console.log(`[sportsStreams] StreamFree: ${matches.length} live streams`);
    return matches;
  } catch (e) {
    console.warn('[sportsStreams] StreamFree fetch failed:', e.message);
    return [];
  }
}

// Persist the autonomous feed's verified event streams for the TV page and
// existing /api/streams/live consumers. Old rows are marked offline first so
// stale broadcaster/channel URLs cannot outlive a refresh.
async function saveLiveStreams(streams = [], pool = null) {
  const db = pool || (() => {
    try { return require('../pg'); } catch (_) { return null; }
  })();
  if (!db || !Array.isArray(streams)) return 0;
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS live_streams (
        id SERIAL PRIMARY KEY,
        match_id TEXT, match_title TEXT, home_team TEXT, away_team TEXT,
        stream_url TEXT NOT NULL, stream_type TEXT, quality TEXT, language TEXT,
        is_live BOOLEAN DEFAULT true, is_verified BOOLEAN DEFAULT false,
        url_hash TEXT UNIQUE, source TEXT, source_tier TEXT, access_token TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`UPDATE live_streams SET is_live = false WHERE is_live = true`);
    let saved = 0;
    for (const s of streams) {
      const sha = require('crypto').createHash('sha256').update(s.stream_url || s.id || '').digest('hex');
      await db.query(`
        INSERT INTO live_streams (match_id, match_title, home_team, away_team, stream_url,
          stream_type, quality, language, is_live, is_verified, url_hash, source, source_tier, access_token, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,true,$9,$10,$11,$12,NOW())
        ON CONFLICT (url_hash) DO UPDATE SET
          match_title = EXCLUDED.match_title, home_team = EXCLUDED.home_team, away_team = EXCLUDED.away_team,
          stream_url = EXCLUDED.stream_url, quality = EXCLUDED.quality, language = EXCLUDED.language,
          is_live = true, is_verified = true, source = EXCLUDED.source, source_tier = EXCLUDED.source_tier,
          access_token = EXCLUDED.access_token, updated_at = NOW()
      `, [s.match_id || s.id, s.match_title || s.title, s.home_team, s.away_team, s.stream_url,
        s.stream_type || 'hls', s.quality || 'Auto', s.language || 'English', sha,
        s.source || 'event', s.sourceTier || s.source_tier || 'event', s.access_token || null]);
      saved++;
    }
    return saved;
  } catch (e) {
    console.warn('[sportsStreams] saveLiveStreams failed:', e.message);
    return 0;
  }
}

// ── Event-level live stream resolver ─────────────────────────────────────────
// Aggregators map a fixture to provider event IDs, then ask each provider for
// THAT event's mirrors. IPTV channels remain a fallback, never the primary
// answer when an event-level source exists.
function eventSource(url, label, quality = 'Live') {
  return { url, label, quality, sourceTier: 'event', exact: true, matchScore: 20 };
}

async function resolveStrmFreeStream(embedUrl) {
  if (!embedUrl || !/strmfree\./i.test(embedUrl)) return [];
  const match = String(embedUrl).match(/\/embed\/([^/?#]+)\/([^/?#]+?)(540p|720p|1080p|2160p)(?:[?#]|$)/i);
  if (!match) return [];
  const [, category, streamKey, quality] = match;
  const origin = new URL(embedUrl).origin;
  const sources = [];
  try {
    const resp = await axios.get(`${origin}/api/v1/sources/${encodeURIComponent(streamKey)}`, {
      headers: { ...BROWSER_HEADERS, Referer: embedUrl }, timeout: 4500,
    });
    for (const item of Array.isArray(resp.data?.sources) ? resp.data.sources : []) {
      if (item.live === false) continue;
      const variant = String(item.url || item.variant || item.name || '').split('?')[0].split('/').pop();
      if (!/^(540p|720p|1080p|2160p)/i.test(variant)) continue;
      // The provider's player uses these same public origin/CDN paths.
      sources.push(eventSource(`${origin}/live-cdn/${streamKey}${variant}/index.m3u8`,
        `StreamFree ${variant}`, variant.match(/^(540p|720p|1080p|2160p)/i)?.[1] || quality));
    }
  } catch (_) { /* the embed's declared quality is still a usable candidate */ }
  sources.push(eventSource(`${origin}/live-cdn/${streamKey}${quality}/index.m3u8`, `StreamFree ${quality}`, quality));
  sources.push(eventSource(`${origin}/live/${streamKey}${quality}/index.m3u8`, `StreamFree origin ${quality}`, quality));
  // Keep category in the parser contract: some mirrors use sport-specific hosts.
  sources.category = category;
  return sources;
}

async function resolveEventStreams(match) {
  if (!match) return { directSources: [], eventEmbeds: [] };
  const cacheKey = EVENT_STREAMS_CACHE_PREFIX + String(match.id || `${match.home}:${match.away}`).replace(/\s+/g, '_');
  try {
    const cached = await redisService.getCached(cacheKey);
    if (cached && Array.isArray(cached.directSources) && Array.isArray(cached.eventEmbeds)) return cached;
  } catch (_) {}

  const eventEmbeds = [];
  const seenEmbeds = new Set();
  const addEmbed = (entry, fallbackProvider) => {
    const url = typeof entry === 'string' ? entry : entry?.url;
    if (!url || !/^https?:\/\//i.test(url) || seenEmbeds.has(url)) return;
    seenEmbeds.add(url);
    eventEmbeds.push({
      url,
      label: (typeof entry === 'object' && entry.label) || 'Event mirror',
      provider: (typeof entry === 'object' && entry.provider) || fallbackProvider || null,
    });
  };
  (match.eventEmbeds || []).forEach(e => addEmbed(e, match.source));
  addEmbed({ url: match.exactEmbedUrl, label: 'Event mirror' }, match.source);

  const rockyUrls = eventEmbeds.filter(e => e.provider === 'rockyvideo' || /rockyvideo\./i.test(e.url)).slice(0, 2);
  const freeUrls = eventEmbeds.filter(e => e.provider === 'strmfree' || /strmfree\./i.test(e.url)).slice(0, 3);
  const resolved = await Promise.allSettled([
    ...rockyUrls.map(e => resolveRockyVideoStream(e.url)),
    ...freeUrls.map(e => resolveStrmFreeStream(e.url)),
  ]);
  const directSources = [];
  const seen = new Set();
  for (const result of resolved) {
    if (result.status !== 'fulfilled') continue;
    for (const source of result.value) {
      if (!source?.url || seen.has(source.url)) continue;
      seen.add(source.url);
      directSources.push(source.sourceTier === 'event' ? source : eventSource(source.url, source.label, source.quality));
    }
  }
  const payload = { directSources, eventEmbeds };
  redisService.setCached(cacheKey, payload, 90).catch(() => {});
  return payload;
}

// ── Source 3: ESPN scoreboards (NBA/NFL/F1/Tennis/etc.) ──
//
// `league` is REQUIRED, not cosmetic: mergeMatches only infers a competition
// when this field is missing/generic, and inferLeagueFromTeams() does not know
// any Asian club — so without it every J-League / CSL / ISL fixture fell through
// to league '' and its broadcaster ladder collapsed to generic ESPN channels.
//
// The Asian block is the answer to "why do I never see Korean or Japanese
// games": ESPN does publish them (verified live), we simply never asked for
// them. K-League (kor.1) is genuinely absent from ESPN — the only Asia feed
// that carries it is not reachable from here — so Korean *club* football is
// limited to what the Streamed mirrors list.
const ESPN_LEAGUES = [
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard', sport: 'Premier League Football', league: 'Premier League' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.champions/scoreboard', sport: 'Champions League', league: 'Champions League' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/esp.1/scoreboard', sport: 'La Liga Football', league: 'La Liga' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/ita.1/scoreboard', sport: 'Serie A Football', league: 'Serie A' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/ger.1/scoreboard', sport: 'Bundesliga Football', league: 'Bundesliga' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/usa.1/scoreboard', sport: 'MLS Football', league: 'MLS' },
  // ── Asia / Oceania ──
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/jpn.1/scoreboard', sport: 'J-League Football', league: 'J1 League', country: 'Japan' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/chn.1/scoreboard', sport: 'Chinese Super League Football', league: 'Chinese Super League', country: 'China' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/ind.1/scoreboard', sport: 'Indian Super League Football', league: 'Indian Super League', country: 'India' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/tha.1/scoreboard', sport: 'Thai League Football', league: 'Thai League 1', country: 'Thailand' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/idn.1/scoreboard', sport: 'Liga 1 Football', league: 'Liga 1 Indonesia', country: 'Indonesia' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/mys.1/scoreboard', sport: 'Super League Football', league: 'Malaysia Super League', country: 'Malaysia' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/sgp.1/scoreboard', sport: 'Premier League Football', league: 'Singapore Premier League', country: 'Singapore' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/aus.1/scoreboard', sport: 'A-League Football', league: 'A-League', country: 'Australia' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/afc.champions/scoreboard', sport: 'AFC Champions League', league: 'AFC Champions League', country: 'Asia' },
  // ── US / global ──
  { url: 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard', sport: 'NBA Basketball' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard', sport: 'NFL American Football' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/scoreboard', sport: 'MLB Baseball' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/racing/f1/scoreboard', sport: 'Formula 1' },
  { url: 'https://site.api.espn.com/apis/site/v2/sports/tennis/scoreboard', sport: 'Tennis' },
];

async function fetchEspnMatches() {
  const events = [];
  await Promise.allSettled(
    ESPN_LEAGUES.map(async ({ url, sport, league, country }) => {
      try {
        const resp = await axios.get(url, { timeout: 6000 });
        (resp.data?.events || []).forEach(ev => {
          const comps = ev.competitions?.[0]?.competitors || ev.competitors || [];
          const findSide = (side, idx) => {
            const c = comps.find(x => x.homeAway === side) || comps[idx];
            return {
              name: c?.team?.displayName || c?.team?.shortDisplayName || c?.athlete?.shortDisplayName || '',
              logo: c?.team?.logo || c?.athlete?.headshot?.href || null,
              score: c?.score ?? null,
            };
          };
          const h = findSide('home', 0), a = findSide('away', 1);
          const name = h.name && a.name ? `${h.name} vs ${a.name}` : (ev.name || ev.shortName || '');
          if (!name) return;
          const statusCode = ev.competitions?.[0]?.status?.type?.state
            || ev.status?.type?.state || '';
          const isLive = statusCode === 'in';
          const detailClock = ev.competitions?.[0]?.status?.type?.shortDetail || '';
          events.push({
            id: `espn:${ev.id}`,
            event: name,
            // Fixture-site style metadata: the stadium/arena this game is
            // played at (ESPN competitions carry `venue.fullName`), shown on
            // cards and in the player's "kicks off at …" banner.
            venue: ev.competitions?.[0]?.venue?.fullName || null,
            sport,
            league: league || ev.competitions?.[0]?.league?.name || '',
            country: country || ev.competitions?.[0]?.league?.abbreviation || '',
            home: h.name || null,
            away: a.name || null,
            homeCrest: h.logo,
            awayCrest: a.logo,
            kickoff: ev.date || null,
            isLive,
            status: statusCode === 'post' ? 'finished' : (isLive ? 'live' : 'scheduled'),
            score: (h.score != null && a.score != null && statusCode !== 'pre') ? `${h.score}-${a.score}` : null,
            liveDetail: isLive ? detailClock : null,
            source: 'espn',
          });
        });
      } catch (_) { /* skip league */ }
    })
  );
  return events;
}

// ══════════════════════════════════════════════════════════════
//  Aggregator — merged fixture feed with direct-source enrichment
// ══════════════════════════════════════════════════════════════

// Two rows describe the SAME fixture when the club pair matches, regardless of
// which side each source lists first. ESPN and the Streamed mirror disagree on
// home/away for some games (ESPN "San Antonio Spurs vs Oklahoma City Thunder"
// vs Streamed "Oklahoma City Thunder vs. San Antonio Spurs" — identical
// kickoff). The old same-orientation-only test could not see that pair, so the
// SAME game was published twice in the feed.
//
// A reversed pair is only the same fixture when the kickoffs agree. The same two
// clubs also meet on different days (FC Cincinnati vs D.C. United on the 21st
// and D.C. United vs FC Cincinnati on the 24th are two separate legs), and
// collapsing those would drop a real fixture.
const SAME_FIXTURE_MAX_KICKOFF_GAP_MS = 6 * 60 * 60 * 1000;   // 6h

function kickoffGapMs(a, b) {
  const ta = parseKickoffTs(a);
  const tb = parseKickoffTs(b);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return Infinity;
  return Math.abs(ta - tb);
}

// Two rows can only be the same fixture if their kickoffs do not contradict
// each other. A missing kickoff on either side is NOT a contradiction (the
// DB row for a fixture can legitimately lack one) — it simply cannot be used
// to disprove the match.
function kickoffsCompatible(a, b) {
  const ta = parseKickoffTs(a);
  const tb = parseKickoffTs(b);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return true;
  return Math.abs(ta - tb) <= SAME_FIXTURE_MAX_KICKOFF_GAP_MS;
}

// Does `row` describe the same fixture as `m`?
//   - same orientation: both clubs must match (score >= threshold) and the
//     kickoffs must not contradict each other
//   - reversed orientation: clubs must match crosswise AND both kickoffs must
//     be known and within 6h — two legs of the same tie are never merged
// Returns { same, swapped }:
//   same    — row describes the same fixture as m (teams + kickoff agree)
//   swapped — true when teams matched in REVERSED order (m.home≈row.away,
//             m.away≈row.home). Callers MUST swap home/away data (crests,
//             scores) before copying them onto the other row.
function isSameFixture(m, row, threshold) {
  if (!m?.home || !m?.away || !row?.home || !row?.away) return { same: false, swapped: false };
  // Same orientation: m.home≈row.home AND m.away≈row.away
  if (teamScore(m.home, row.home) >= threshold && teamScore(m.away, row.away) >= threshold) {
    if (!kickoffsCompatible(m.kickoff, row.kickoff)) return { same: false, swapped: false };
    return { same: true, swapped: false };
  }
  // Reversed orientation: m.home≈row.away AND m.away≈row.home (teams in opposite order)
  if (teamScore(m.home, row.away) >= threshold && teamScore(m.away, row.home) >= threshold) {
    if (kickoffGapMs(m.kickoff, row.kickoff) > SAME_FIXTURE_MAX_KICKOFF_GAP_MS) return { same: false, swapped: false };
    return { same: true, swapped: true };
  }
  return { same: false, swapped: false };
}

function mergeEventEmbeds(target, providerMatch) {
  if (!target || !providerMatch) return;
  const all = [
    ...(Array.isArray(target.eventEmbeds) ? target.eventEmbeds : []),
    ...(target.exactEmbedUrl ? [{ url: target.exactEmbedUrl, label: 'Event mirror', provider: target.source }] : []),
    ...(Array.isArray(providerMatch.eventEmbeds) ? providerMatch.eventEmbeds : []),
    ...(providerMatch.exactEmbedUrl ? [{ url: providerMatch.exactEmbedUrl, label: 'Event mirror', provider: providerMatch.source }] : []),
  ];
  const seen = new Set();
  target.eventEmbeds = all.filter(e => {
    if (!e?.url || seen.has(e.url)) return false;
    seen.add(e.url);
    return true;
  });
  if (!target.exactEmbedUrl) target.exactEmbedUrl = providerMatch.exactEmbedUrl || null;
}

function mergeMatches(streamed, dbList, espnList, rockyVideo = [], strmFree = []) {
  const merged = [];
  // `used` maps an event string to the kickoffs already published for it.
  // A plain Set dropped legitimate repeats: the same pairing can be played
  // twice inside the feed window (a midweek round and the weekend round, or a
  // cup tie and the league game) and those are two different fixtures. The
  // kickoff is what tells them apart.
  const used = new Map();
  const alreadyPublished = (key, kickoff) =>
    (used.get(key) || []).some(k => kickoffsCompatible(k, kickoff));
  const markPublished = (key, kickoff) => {
    if (!used.has(key)) used.set(key, []);
    used.get(key).push(kickoff);
  };

  // DB first (rich: crests, scores) — primary football source
  for (const m of dbList) {
    merged.push({ ...m, streamId: null });
    markPublished(m.event.toLowerCase(), m.kickoff);
  }

  // Streamed: attach embed IDs to DB matches; add extra sports
  for (const s of streamed) {
    const key = s.event.toLowerCase();
    // Find an existing DB match that describes this fixture; note swap status.
    let existing = undefined;
    let swapped = false;
    for (const m of merged) {
      const result = isSameFixture(m, s, 7);
      if (result.same) { existing = m; swapped = result.swapped; break; }
    }
    if (existing) {
      mergeEventEmbeds(existing, s);
      existing.streamId = s.id;          // enables iframe fallback servers
      existing.streamSource = existing.streamSource || s.streamSource || null;
      if (!existing.streamSources?.length) existing.streamSources = s.streamSources || [];
      existing.sport = existing.sport || s.sport;
      // Note: crests are not overwritten here since Streamed's rich payload
      // already carries homeCrest/awayCrest in the correct orientation.
      if (!existing.exactEmbedUrl && s.exactEmbedUrl) existing.exactEmbedUrl = s.exactEmbedUrl;
      continue;
    }
    if (alreadyPublished(key, s.kickoff)) continue;
    merged.push({ ...s, streamId: s.id });
    markPublished(key, s.kickoff);
  }

  // RockyVideo + StreamFree: replacement sources for the closed Streamed.st.
  // These carry their own fixture-locked `exactEmbedUrl` (the embed URL comes
  // directly on the event/stream object), so the "★ Exact Match" tab plays
  // THE fixture the user clicked. Coalesce against existing entries the same
  // way Streamed does — attach the embed URL + crests to a DB/Streamed match,
  // or add as a new fixture if nothing matches.
  for (const alt of [...(rockyVideo || []), ...(strmFree || [])]) {
    const key = alt.event.toLowerCase();
    // Find an existing match that describes this fixture; note whether teams matched
    // in reversed order (swapped=true means alt's home/away matched m's away/home).
    let existing = undefined;
    let swapped = false;
    for (const m of merged) {
      const result = isSameFixture(m, alt, 7);
      if (result.same) { existing = m; swapped = result.swapped; break; }
    }
    if (existing) {
      mergeEventEmbeds(existing, alt);
      // Attach the fixture-locked embed + team logos to an existing match.
      // When swapped=true, alt's home team matched existing's away team — so
      // alt.homeCrest actually belongs to existing's AWAY slot. Swap before
      // assigning (fixes "Chelsea showing opponent's logo" bug).
      if (!existing.exactEmbedUrl && alt.exactEmbedUrl) existing.exactEmbedUrl = alt.exactEmbedUrl;
      if (swapped) {
        // alt's home crest belongs to existing's away team (and vice versa)
        if (!existing.awayCrest && alt.homeCrest) existing.awayCrest = alt.homeCrest;
        if (!existing.homeCrest && alt.awayCrest) existing.homeCrest = alt.awayCrest;
      } else {
        if (!existing.homeCrest && alt.homeCrest) existing.homeCrest = alt.homeCrest;
        if (!existing.awayCrest && alt.awayCrest) existing.awayCrest = alt.awayCrest;
      }
      if (!existing.streamSources?.length && alt.streamSources?.length) existing.streamSources = alt.streamSources;
      existing.sport = existing.sport || alt.sport;
      continue;
    }
    if (alreadyPublished(key, alt.kickoff)) continue;
    merged.push({ ...alt, streamId: alt.id });
    markPublished(key, alt.kickoff);
  }

  // ESPN: fill gaps (US sports) + attach logos to matches missing them
  for (const e of espnList) {
    // Find existing match; detect reversed team order (swapped=true).
    let existing = undefined;
    let swapped = false;
    for (const m of merged) {
      const result = isSameFixture(m, e, 8);
      if (result.same) { existing = m; swapped = result.swapped; break; }
    }
    if (existing) {
      // When swapped=true, e's home crest belongs to existing's away team.
      if (swapped) {
        if (!existing.awayCrest && e.homeCrest) existing.awayCrest = e.homeCrest;
        if (!existing.homeCrest && e.awayCrest) existing.homeCrest = e.awayCrest;
      } else {
        if (!existing.homeCrest) existing.homeCrest = e.homeCrest;
        if (!existing.awayCrest) existing.awayCrest = e.awayCrest;
      }
      if (!existing.liveDetail) existing.liveDetail = e.liveDetail;
      if (!existing.venue) existing.venue = e.venue;
      // NOTE: ESPN's `id` is an ESPN event id (espn:401882842), never a Streamed
      // match id. It must NOT be written into `streamId` — the exact-match embed
      // URL is built from that field, so an ESPN id there produces a 404.
      continue;
    }
    const key = e.event.toLowerCase();
    if (alreadyPublished(key, e.kickoff)) continue;
    merged.push({ ...e, streamId: null });
    markPublished(key, e.kickoff);
  }

  // Broadcaster matching reads league/sport/event. Streamed only supplies a
  // coarse `category` ("football"/"darts"), so a real competition has to be
  // inferred from the club names or Sky/TNT/beIN never rank.
  const GENERIC_CATEGORIES = /^(football|soccer|basketball|basket|american ?football|baseball|ice ?hockey|hockey|tennis|golf|cricket|rugby|darts|snooker|boxing|mma|ufc|motorsport|motor-?sports|racing|f1|formula ?1|cycling|volleyball|handball|other|sports?)$/i;
  for (const m of merged) {
    // Sport first: a non-football fixture must not inherit a football league.
    if (!m.sport) m.sport = inferSportFromTitle(m.event, m.league);
    const leagueStr = String(m.league || '').trim();
    // PRECEDENCE: an upstream competition name always wins. "AS Roma vs Slovan
    // Bratislava" is a Champions League tie and ESPN says so; the club list
    // guessing "Serie A" from "roma" is strictly worse information.
    // EXCEPTION: a football league on a non-football fixture is always wrong,
    // whichever feed supplied it — an NFL game tagged "Serie A" must be dropped
    // or its broadcaster ladder opens a European football channel.
    const footballLeagueOnOtherSport = leagueStr
      && isNonFootballSport(m.sport)
      && FOOTBALL_LEAGUE_RE.test(leagueStr);
    if (!leagueStr || footballLeagueOnOtherSport) {
      m.league = footballLeagueOnOtherSport ? '' : (inferLeagueFromTeams(m.home, m.away, m.sport) || '');
    } else if (GENERIC_CATEGORIES.test(leagueStr)) {
      // Only a coarse category ("football") may be upgraded.
      const guess = inferLeagueFromTeams(m.home, m.away, m.sport);
      m.league = guess || '';
    }
    // US-league crest fallback: stream feeds rarely carry logos and the ESPN
    // coalesce above only sees today's scoreboard, so synthesize the
    // deterministic ESPN CDN logo for anything still crest-less. Runs AFTER
    // the league/sport correction above so usLeagueKey() sees the final tags.
    enrichUsLeagueCrests(m);
    if (m.isLive) m.status = 'live';
    else if (m.status !== 'cancelled' && m.status !== 'postponed') {
      // STALE-STATUS FIX: the matches DB only flips a fixture to `finished`
      // when the sports bot next runs, so a game that ended hours ago stayed
      // `scheduled` forever and kept a "Direct stream available" card on the
      // site. The clock cannot go stale — when it outlives the live window,
      // the fixture is over no matter what the upstream row says.
      const t = parseKickoffTs(m.kickoff);
      if (!isNaN(t) && Date.now() - t > LIVE_WINDOW_AFTER_MS) m.status = 'finished';
    }
  }

  // Live first, then upcoming, then finished (newest final whistle first)
  const rank = m => (m.isLive ? 0 : m.status === 'finished' ? 2 : 1);
  merged.sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r) return r;
    const ta = new Date(a.kickoff || 0).getTime() || 0;
    const tb = new Date(b.kickoff || 0).getTime() || 0;
    return rank(a) === 2 ? tb - ta : ta - tb;
  });
  return merged;
}

// ══════════════════════════════════════════════════════════════════
//  US-league crest fallback (ESPN CDN logos)
// ══════════════════════════════════════════════════════════════════
//
// WHY: the RockyVideo/StreamFree stream feeds that supply most NBA/NHL/NFL
// fixtures carry NO team logos — only team names. The ESPN coalesce in
// mergeMatches was supposed to attach crests, but it only sees ESPN's
// current-day scoreboard, so every fixture beyond ~1 day out stayed
// crest-less and the cards fell back to a generic trophy icon. Logo URLs
// on the ESPN CDN are deterministic —
// https://a.espncdn.com/i/teamlogos/<league>/500/<abbr>.png — so we can
// synthesize them from the team name with a verified abbreviation map.
//
// Safety: keys are normalizeTeam() output (lowercase, filler words
// stripped), values are ESPN's own team abbreviations. Every URL was
// probe-verified (HTTP 200 + real PNG bytes) against the CDN before
// shipping. Unknown teams stay crest-less — UI fallback icon applies.
const ESPN_CREST_BASE = 'https://a.espncdn.com/i/teamlogos';
const US_LEAGUE_CRESTS = {
  nba: {
    path: 'nba',
    teams: {
      'atlanta hawks': 'atl', 'boston celtics': 'bos', 'brooklyn nets': 'bkn',
      'charlotte hornets': 'cha', 'chicago bulls': 'chi', 'cleveland cavaliers': 'cle',
      'dallas mavericks': 'dal', 'denver nuggets': 'den', 'detroit pistons': 'det',
      'golden state warriors': 'gs', 'houston rockets': 'hou', 'indiana pacers': 'ind',
      'la clippers': 'lac', 'los angeles clippers': 'lac', 'los angeles lakers': 'lal',
      'memphis grizzlies': 'mem', 'miami heat': 'mia', 'milwaukee bucks': 'mil',
      'minnesota timberwolves': 'min', 'new orleans pelicans': 'no', 'new york knicks': 'ny',
      'oklahoma city thunder': 'okc', 'orlando magic': 'orl', 'philadelphia 76ers': 'phi',
      'phoenix suns': 'phx', 'portland trail blazers': 'por', 'sacramento kings': 'sac',
      'san antonio spurs': 'sa', 'toronto raptors': 'tor', 'utah jazz': 'utah',
      'washington wizards': 'wsh',
    },
  },
  nhl: {
    path: 'nhl',
    teams: {
      'anaheim ducks': 'ana', 'boston bruins': 'bos', 'buffalo sabres': 'buf',
      'calgary flames': 'cgy', 'carolina hurricanes': 'car', 'chicago blackhawks': 'chi',
      'colorado avalanche': 'col', 'columbus blue jackets': 'cbj', 'dallas stars': 'dal',
      'detroit red wings': 'det', 'edmonton oilers': 'edm', 'florida panthers': 'fla',
      'los angeles kings': 'la', 'minnesota wild': 'min', 'montreal canadiens': 'mtl',
      'nashville predators': 'nsh', 'new jersey devils': 'nj', 'new york islanders': 'nyi',
      'new york rangers': 'nyr', 'ottawa senators': 'ott', 'philadelphia flyers': 'phi',
      'pittsburgh penguins': 'pit', 'san jose sharks': 'sj', 'seattle kraken': 'sea',
      'st louis blues': 'stl', 'tampa bay lightning': 'tb', 'toronto maple leafs': 'tor',
      'utah mammoth': 'utah', 'vancouver canucks': 'van', 'vegas golden knights': 'vgk',
      'washington capitals': 'wsh', 'winnipeg jets': 'wpg',
    },
  },
  nfl: {
    path: 'nfl',
    teams: {
      'arizona cardinals': 'ari', 'atlanta falcons': 'atl', 'baltimore ravens': 'bal',
      'buffalo bills': 'buf', 'carolina panthers': 'car', 'chicago bears': 'chi',
      'cincinnati bengals': 'cin', 'cleveland browns': 'cle', 'dallas cowboys': 'dal',
      'denver broncos': 'den', 'detroit lions': 'det', 'green bay packers': 'gb',
      'houston texans': 'hou', 'indianapolis colts': 'ind', 'jacksonville jaguars': 'jax',
      'kansas city chiefs': 'kc', 'las vegas raiders': 'lv', 'los angeles chargers': 'lac',
      'los angeles rams': 'lar', 'miami dolphins': 'mia', 'minnesota vikings': 'min',
      'new england patriots': 'ne', 'new orleans saints': 'no', 'new york giants': 'nyg',
      'new york jets': 'nyj', 'philadelphia eagles': 'phi', 'pittsburgh steelers': 'pit',
      'san francisco 49ers': 'sf', 'seattle seahawks': 'sea', 'tampa bay buccaneers': 'tb',
      'tennessee titans': 'ten', 'washington commanders': 'wsh',
    },
  },
};

// Which US league does a match belong to? League field first, then the
// sport string — the stream feeds tag these reliably ("NBA"/"NHL"/"NFL" in
// league, "NBA Basketball"/"Ice Hockey"/"NFL American Football" in sport),
// and the league is already corrected by the tail loop in mergeMatches.
function usLeagueKey(match) {
  const league = String(match.league || '').toLowerCase();
  if (/\bnba\b|national basketball/.test(league)) return 'nba';
  if (/\bnhl\b|national hockey/.test(league)) return 'nhl';
  if (/\bnfl\b|national football/.test(league)) return 'nfl';
  const sport = String(match.sport || '').toLowerCase();
  if (/basketball/.test(sport)) return 'nba';
  if (/ice ?hockey/.test(sport)) return 'nhl';
  if (/nfl|american ?football/.test(sport)) return 'nfl';
  return null;
}

function espnCrestUrl(leagueKey, teamName) {
  if (!leagueKey || !teamName) return null;
  const abbr = US_LEAGUE_CRESTS[leagueKey]?.teams?.[normalizeTeam(teamName)];
  if (!abbr) return null;
  return `${ESPN_CREST_BASE}/${US_LEAGUE_CRESTS[leagueKey].path}/500/${abbr}.png`;
}

// Fill any missing home/away crest from the ESPN CDN map. Unknown teams are
// left untouched (null) so the UI fallback icon still applies.
function enrichUsLeagueCrests(match) {
  if (!match || (match.homeCrest && match.awayCrest)) return match;
  const leagueKey = usLeagueKey(match);
  if (!leagueKey) return match;
  if (!match.homeCrest) match.homeCrest = espnCrestUrl(leagueKey, match.home);
  if (!match.awayCrest) match.awayCrest = espnCrestUrl(leagueKey, match.away);
  return match;
}

async function buildFeed(pool) {
  // Streamed.st is CLOSED — fetchRockyVideoMatches + fetchStrmFreeMatches are
  // the replacements. All five sources run in parallel so a dead one never
  // blanks the page; mergeMatches coalesces them with DB + ESPN.
  const [streamed, dbList, espnList, rockyVideo, strmFree] = await Promise.all([
    fetchStreamedMatches(),
    fetchDbMatches(pool),
    fetchEspnMatches(),
    fetchRockyVideoMatches(),
    fetchStrmFreeMatches(),
  ]);

  let matches = mergeMatches(streamed, dbList, espnList, rockyVideo, strmFree);

  // ── Day hygiene: ended fixtures leave so the new ones can come in ──
  // The feed is a "what can I watch now" surface, not an archive. Keep recent
  // finals (the Results tab + Highlights depend on them) but drop anything
  // older than FINISHED_KEEP_MS and cap how many finals can occupy the grid,
  // otherwise yesterday's card list buries today's kickoffs — the "18 Oct
  // matches still on the site on 19 Oct" complaint.
  {
    const ts = (m) => {
      const t = parseKickoffTs(m.kickoff);
      return isNaN(t) ? 0 : t;
    };
    const cutoff = Date.now() - FINISHED_KEEP_MS;
    matches = matches.filter(m => {
      if (m.isLive) return true;
      if (m.status !== 'finished') return true;
      const t = ts(m);
      return t === 0 || t >= cutoff;      // undated finals are kept, they are rare
    });
    const finals = matches
      .filter(m => !m.isLive && m.status === 'finished')
      .sort((a, b) => ts(b) - ts(a))
      .slice(FINISHED_MAX);
    if (finals.length < matches.filter(m => !m.isLive && m.status === 'finished').length) {
      const keep = new Set(finals);
      matches = matches.filter(m => m.isLive || m.status !== 'finished' || keep.has(m));
    }
  }

  // ── Enrich EVERY fixture with our own direct HLS sources ──
  // Upcoming matches included: the ladder is cheap in-memory work over the
  // cached channel library, and it means a card is never a dead end.
  const now = Date.now();
  const withSources = matches.filter(m => {
    if (m.isLive) return true;
    // Finished games must NOT walk the live ladder — a "stream" for a match
    // that ended 2h ago is a dead channel and a broken promise. They get the
    // Highlights feature instead.
    if (m.status === 'finished') return false;
    if (!m.kickoff) return false;
    const t = new Date(m.kickoff).getTime();
    return !isNaN(t) && t > now - 3 * 60 * 60 * 1000;   // live + all upcoming
  }).slice(0, 60);

  const channels = await getIptvChannels();

  if (withSources.length && channels.length) {
    for (const m of withSources) {
      const ladder = buildSourceLadder(m, channels);
      if (ladder.length) {
        m.directSources = ladder;
        m.liveConfidence = liveConfidence(m, ladder);
      }
    }
  }

  // Exact per-match embed (Streamed / RockyVideo / StreamFree). An IPTV
  // ladder entry is CHANNEL level — even a perfect Sky hit airs whatever Sky
  // chose today. The per-match embed is the ONE source guaranteed to be this
  // fixture, so the player surfaces it as the "★ Exact Match" tab.
  //
  // IMPORTANT: this runs OUTSIDE the IPTV block on purpose. When the playlist
  // download fails there is no ladder at all, and the fixture-locked player —
  // the only source that is guaranteed to be THIS game — must not disappear
  // with it. Same for matches outside the ladder window (e.g. a fixture that
  // already kicked off more than 3h ago): the embed is still the right answer.
  for (const m of matches) {
    // RockyVideo + StreamFree already carry a pre-built exactEmbedUrl (the
    // embed URL comes directly on the event/stream object). Keep it.
    // For Streamed fixtures, build the embed URL from the streamSources pair:
    // `streamed.st/embed/<matchId>` 404s — the fixture-locked player lives at
    // embed.st/embed/<source>/<streamId>/<mirror>.
    if (!m.exactEmbedUrl) {
      const first = m.streamSources?.[0];
      m.exactEmbedUrl = first
        ? `https://embed.st/embed/${first.source}/${first.id}/1`
        : null;
    }
    // The raw source/id pairs travel with the feed so the client can build
    // the embed URL itself even if the backend is unreachable.
    m.exactSources = Array.isArray(m.streamSources) ? m.streamSources : [];
  }

  // Guarantee: anything still without a native source gets generic channels,
  // so nobody is ever pushed off-site just to find a stream.
  const generic = channels.length
    ? genericChannelSources(channels, 8).map(s => ({ ...s, sourceTier: 'generic' }))
    : [];
  if (generic.length) {
    for (const m of matches) {
      // Finished games never get the generic live-channel ladder — that is
      // what made finished cards claim "● Direct stream available".
      if (m.isLive || m.directSources?.length || m.status === 'finished') continue;
      m.directSources = generic;
      m.sourceTier = 'generic';
      m.liveConfidence = { level: 'generic', exact: false, tier: 'generic', label: generic[0]?.label || null, score: null };
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    count: matches.length,
    liveCount: matches.filter(m => m.isLive).length,
    matches,
  };
}

// ══════════════════════════════════════════════════════════════
//  Obscurity layer — never leak where the data comes from
// ══════════════════════════════════════════════════════════════
// Frontend ONLY ever calls /api/sports/matches on our own domain. Two things
// would betray the upstream origin:
//   1. an upstream crest URL (Sofascore / Flashscore / ESPN CDN) on a card
//   2. a `source` field naming an upstream ("sofascore", "espn", …)
// We strip the source field (kept in match_observations + merged internals for
// our eyes) and rewrite any non-self-hosted crest to OUR image route.
const SELF_HOST_SOURCES = [
  'realssanews.com.ng',
  'r2.cloudflarestorage.com',
];
const SAFE_CREST_RE = /^https?:\/\/([a-z0-9.-]*realssanews\.com\.ng|[a-z0-9.-]*r2\.cloudflarestorage\.com)\//i;

function isSafeCrestUrl(url) {
  if (!url || typeof url !== 'string') return false;
  // Our own crest image route is always safe.
  if (url.startsWith('/api/sports/crest') || url.startsWith('/crests/')) return true;
  if (SAFE_CREST_RE.test(url)) return true;
  // data: URIs are inline, no upstream host.
  if (/^data:/i.test(url)) return true;
  // Relative same-origin path.
  if (url.startsWith('/')) return true;
  return false;
}

function proxiedCrestUrl(url) {
  if (!url || typeof url !== 'string') return url || null;
  if (isSafeCrestUrl(url)) return url;
  // Route through our own image proxy so no upstream host reaches the browser.
  return `/api/sports/crest?u=${encodeURIComponent(url)}`;
}

function stripUpstreamMatch(m) {
  if (!m || typeof m !== 'object') return m;
  const out = { ...m };
  // Provenance fields never reach the browser.
  delete out.source;
  delete out.streamSource;
  delete out.streamSources;
  delete out.exactSources;
  delete out.streamId;
  delete out._fingerprint;
  // Our source label — same rule as the article source label.
  out.sourceLabel = 'RealSSA';
  // Crests: rewrite any upstream host to our own image route.
  out.homeCrest = proxiedCrestUrl(out.homeCrest);
  out.awayCrest = proxiedCrestUrl(out.awayCrest);
  // Embedded event URLs (rockyvideo/strmfree/embed.st) are our own player
  // entry points and were already same-origin/relayed; leave them.
  return out;
}

function stripUpstreamFeed(feed) {
  if (!feed || !Array.isArray(feed.matches)) return feed;
  return { ...feed, matches: feed.matches.map(stripUpstreamMatch) };
}

async function getMatches(pool, opts = {}) {
  const staleOk = opts.staleOk !== false;
  try {
    const cached = await redisService.getCached(MATCHES_CACHE_KEY);
    // Full TTL window: fresh
    if (cached?.matches?.length && cached?._freshUntil && Date.now() < cached._freshUntil) {
      return stripUpstreamFeed(cached);
    }
    // Between fresh window and stale window: serve stale, refresh in background
    if (cached?.matches?.length && staleOk && Date.now() < cached._staleUntil) {
      buildFeed(pool)
        .then(fresh => redisService.setCached(MATCHES_CACHE_KEY,
          { ...fresh, _freshUntil: Date.now() + MATCHES_TTL * 1000, _staleUntil: Date.now() + MATCHES_STALE * 1000 },
          MATCHES_STALE + 60))
        .catch(() => {});
      return stripUpstreamFeed(cached);
    }
  } catch (_) {}

  const feed = await buildFeed(pool);
  const withMeta = {
    ...feed,
    _freshUntil: Date.now() + MATCHES_TTL * 1000,
    _staleUntil: Date.now() + MATCHES_STALE * 1000,
  };
  if (feed.matches?.length) {
    redisService.setCached(MATCHES_CACHE_KEY, withMeta, MATCHES_STALE + 60).catch(() => {});
  }
  return stripUpstreamFeed(withMeta);
}


// On-demand direct sources for a single fixture (category browsing / ESPN matches)
function sourcesCacheKey(home, away) {
  const pair = `${normalizeTeam(home)}__${normalizeTeam(away)}`;
  return SOURCES_CACHE_PREFIX + pair.replace(/\s+/g, '_');
}


// ── Liveness probe ───────────────────────────────────────────────────────────
//
// Why this exists: the ladder is a guess. Roughly a third of the community IPTV
// hosts in it are dead at any given moment (measured: primetv.cc.cd and the
// AMGI/Premier Sports host both fail DNS right now while Arena Sport and the
// Turkish beIN mirrors answer in ~450ms). The player used to discover this the
// slow way -- a watchdog per source -- so a user watched "Connecting…" churn
// through the whole list before reaching the iframe servers.
//
// Checking the manifest server-side costs ~450ms per source in PARALLEL and
// lets us hand the player only streams that are verifiably up, which is what
// the iframe-based competitors effectively do.
const PROBE_TIMEOUT_MS = 5000;
const PROBE_MAX_SOURCES = 12;

async function probeSource(source) {
  const url = source?.url;
  if (!url || !/^https?:\/\//i.test(url)) return { source, ok: false, ms: 0 };
  const t0 = Date.now();
  try {
    // GET, not HEAD: a number of these CDNs answer HEAD with 404/403 but serve
    // the manifest fine. We only need the first bytes to prove it is HLS.
    const res = await axios.get(url, {
      timeout: PROBE_TIMEOUT_MS,
      maxRedirects: 3,
      responseType: 'stream',
      headers: { Origin: 'https://realssanews.com.ng/', Referer: 'https://realssanews.com.ng/', 'User-Agent': 'Mozilla/5.0' },
    });
    const ct = String(res.headers['content-type'] || '').toLowerCase();
    const head = await new Promise(resolve => {
      let buf = '';
      res.data.on('data', chunk => {
        buf += chunk.toString('utf8').slice(0, 512);
        // Enough bytes to see the #EXTM3U magic -- stop reading immediately so
        // we do not pull a whole live playlist down the socket.
        if (buf.includes('#EXTM3U') || buf.length > 400) { try { res.data.destroy(); } catch (_) {} resolve(buf); }
      });
      res.data.on('end', () => resolve(buf));
      res.data.on('error', () => resolve(buf));
    });
    const ms = Date.now() - t0;
    const looksHls = head.includes('#EXTM3U') || /mpegurl/i.test(ct);
    const ok = res.status >= 200 && res.status < 300 && looksHls;
    if (!ok) markChannelDead(url);
    return { source, ok, ms };
  } catch (_) {
    markChannelDead(url);
    return { source, ok: false, ms: Date.now() - t0 };
  }
}

// Order a ladder by verified liveness, WITHOUT destroying relevance.
//
// Tier must outrank speed: if we sorted purely by response time, a live-but-
// useless channel (Arena Sport for an ISL fixture) would jump ahead of the
// broadcaster that actually shows the match, and the user would watch the wrong
// game. So we probe everything, then re-sort WITHIN each tier.
//
// Fail-open: if the probe cannot answer for ANY source (our own network is the
// problem), return the original ladder untouched rather than an empty list.
async function probeLadder(ladder) {
  if (!Array.isArray(ladder) || ladder.length === 0) return ladder;
  const head = ladder.slice(0, PROBE_MAX_SOURCES);
  const tail = ladder.slice(PROBE_MAX_SOURCES);
  const results = await Promise.all(head.map(probeSource));
  const alive = results.filter(r => r.ok);
  if (!alive.length) return ladder;                       // fail-open
  const dead = results.filter(r => !r.ok);

  // Rank so that (a) verified-alive beats unverified beats probed-dead, and
  // (b) inside each group the original ladder order is preserved, since that
  // order encodes relevance (team channel → league broadcaster → generic).
  const rank = new Map();
  alive.forEach(r => rank.set(r.source, 0));
  tail.forEach(s => { if (!rank.has(s)) rank.set(s, 1); });
  dead.forEach(r => rank.set(r.source, 2));

  const indexed = ladder.map((s, i) => ({ s, i }));
  indexed.sort((a, b) => {
    const ra = rank.has(a.s) ? rank.get(a.s) : 1;
    const rb = rank.has(b.s) ? rank.get(b.s) : 1;
    if (ra !== rb) return ra - rb;
    return a.i - b.i;                                     // stable: keep relevance order
  });
  return indexed.map(x => x.s);
}

// ── Exact-match context for one fixture ────────────────────────────────────
//
// "I clicked Man City vs Arsenal — why am I watching Brighton vs Everton?"
// Because the IPTV ladder is CHANNEL level: even a perfect broadcaster hit is
// showing whatever that broadcaster chose to air. resolveFeedContext closes
// the gap by finding, in the merged feed:
//   1. `exactStreamId`  → the Streamed per-match embed for THIS fixture (the
//      one source that is guaranteed to be this game, not channel roulette);
//   2. `venue`          → stadium/arena for the fixture card / player banner;
//   3. `matchLive`      → has this fixture actually kicked off;
//   4. `othersLive`     → fixtures live RIGHT NOW, so when the clicked match
//      has not started (or is not airing anywhere), the player can honestly
//      say "not live yet — here is what IS live" with one-tap switching,
//      instead of silently opening a random channel.
function resolveFeedContext(list, home, away, kickoff) {
  const out = {
    self: null, exactStreamId: null, exactStreamSource: null, exactSources: [],
    venue: null, matchLive: null, matchStatus: null, othersLive: [],
  };
  try {
    if (!Array.isArray(list)) return out;
    const self = (home && away)
      ? list.find(m => m.home && m.away && teamScore(m.home, home) >= 7 && teamScore(m.away, away) >= 7)
      : null;
    if (self) {
      out.self = self;
      out.exactStreamId = self.streamId || null;
      out.exactStreamSource = self.streamSource || null;
      out.exactSources = Array.isArray(self.streamSources) && self.streamSources.length
        ? self.streamSources
        : (self.streamSource ? [{ source: self.streamSource, id: self.streamId }] : []);
      out.eventEmbeds = Array.isArray(self.eventEmbeds) ? self.eventEmbeds : [];
      out.venue = self.venue || null;
      out.matchLive = !!self.isLive;
      // Distinguish "ended" from "not started yet" — the player says very
      // different things in each case, and a finished match must not keep
      // offering a live feed.
      out.matchStatus = self.status || (self.isLive ? 'live' : 'scheduled');
      // A feed entry flagged live must still be inside its live window — the
      // Streamed mirror has no live flag of its own (see isFixtureLive).
      if (out.matchLive && !isFixtureLive(self.kickoff, true)) out.matchLive = false;
    }
    if (out.matchLive === null) {
      // No feed entry for this fixture — fall back to the kickoff clock.
      const t = parseKickoffTs(kickoff);
      out.matchLive = isNaN(t) ? null : isFixtureLive(t, false);
    }
    const selfKey = self ? `${normalizeTeam(self.home)}|${normalizeTeam(self.away)}` : null;
    out.othersLive = list
      .filter(m => m.isLive && m.status !== 'finished' && m.home && m.away)
      .filter(m => !selfKey || `${normalizeTeam(m.home)}|${normalizeTeam(m.away)}` !== selfKey)
      .slice(0, 8)
      .map(m => ({
        event: m.event || `${m.home} vs ${m.away}`,
        home: m.home,
        away: m.away,
        homeCrest: m.homeCrest || null,
        awayCrest: m.awayCrest || null,
        league: m.league || '',
        sport: m.sport || '',
        kickoff: m.kickoff ?? null,
        venue: m.venue || null,
        score: m.score || null,
        liveDetail: m.liveDetail || null,
        streamId: m.streamId || null,
        // The fixture-locked embed for THIS match, so switching to a sibling
        // fixture also lands on the right game instead of a generic channel.
        exactEmbedUrl: m.exactEmbedUrl || null,
        directSources: Array.isArray(m.directSources) ? m.directSources.slice(0, 4) : [],
        liveConfidence: m.liveConfidence || null,
      }));
    return out;
  } catch (_) {
    return out;
  }
}

async function getMatchSources({ home, away, homeCrest, awayCrest, sport, league, event, kickoff, pool }) {
  const channels = await getIptvChannels();
  const shaped = (list) => ({
    directSources: list,
    liveConfidence: liveConfidence({ home, away }, list),
  });
  const EMPTY_CTX = {
    exactStreamId: null, exactStreamSource: null, exactEmbedUrl: null, exactServers: [],
    exactSources: [],
    venue: null, matchLive: null, matchStatus: null, othersLive: [],
  };
  if (!home || !away) {
    return {
      ...shaped(genericChannelSources(channels, 10).map(s => ({ ...s, sourceTier: 'generic' }))),
      ...EMPTY_CTX,
    };
  }
  const key = sourcesCacheKey(home, away);
  try {
    const cached = await redisService.getCached(key);
    // Older cache entries (no exactServers field) must be rebuilt: the exact
    // tab is the whole point of this payload.
    if (cached?.directSources?.length && Array.isArray(cached.exactServers)) return cached;
  } catch (_) {}

  const ladder = buildSourceLadder({ home, away, homeCrest, awayCrest, sport, league, event, kickoff }, channels);
  const fallback = ladder.length
    ? ladder
    : genericChannelSources(channels, 10).map(s => ({ ...s, sourceTier: 'generic' }));

  // Exact-match context (per-match embed + what else is live right now) from
  // the merged feed. Own try/catch: a feed failure must never cost the user
  // their sources. `pool` may be absent (Vercel routes without DB access) —
  // getMatches(null) still merges Streamed + ESPN.
  let ctx = {
    self: null, exactStreamId: null, exactStreamSource: null, exactSources: [],
    venue: null, matchLive: null, matchStatus: null, othersLive: [],
  };
  try {
    const feed = await getMatches(pool || null, { staleOk: true });
    ctx = resolveFeedContext(feed?.matches || [], home, away, kickoff);
  } catch (_) {}

  // Resolve the event-specific mirrors in parallel with the Streamed lookup.
  // These are actual streams for the clicked fixture, not channel guesses.
  // Probe the IPTV fallback in parallel with event extraction. Event sources
  // stay first when available, while still preserving the existing probe
  // contract for channel-only fixtures.
  const probeFallback = probeLadder(fallback);
  const [eventStreams, streamedServers, probedFallback] = await Promise.all([
    resolveEventStreams({
      id: ctx.self?.id || `${home}:${away}`,
      home, away, source: ctx.self?.source,
      exactEmbedUrl: ctx.self?.exactEmbedUrl,
      eventEmbeds: ctx.eventEmbeds,
    }).catch(() => ({ directSources: [], eventEmbeds: [] })),
    resolveExactServers(ctx.exactSources).catch(() => []),
    probeFallback.catch(() => fallback),
  ]);
  let exactServers = [
    ...eventStreams.eventEmbeds,
    ...streamedServers,
  ].filter((server, index, all) => all.findIndex(s => s.url === server.url) === index);
  const directSources = [
    ...eventStreams.directSources,
    ...probedFallback.filter(source => !eventStreams.directSources.some(event => event.url === source.url)),
  ];

  // ── FRESH SIGNED HLS (the "smartness" layer) ──
  // eventStreams resolved strmfree/rocky embeds to direct HLS, but strmfree
  // tokens can be stale by click time. Re-resolve the strmfree / rocky embeds
  // NOW (request time) and prepend the fresh manifests so the player starts on
  // a live token rather than a 403. Best-effort: failure keeps the ladder.
  try {
    const embeds = [];
    for (const s of exactServers) if (s?.url) embeds.push(s.url);
    if (ctx.self?.exactEmbedUrl) embeds.push(ctx.self.exactEmbedUrl);
    for (const e of (ctx.eventEmbeds || [])) if (e?.url) embeds.push(e.url);
    const freshHls = [];
    const strmfreeResolver = require('./strmfreeResolver');
    await Promise.all(embeds.map(async (u) => {
      try {
        if (/strmfree\./i.test(u)) {
          const hit = await strmfreeResolver.resolveStrmfreeStream(u);
          if (hit?.url) freshHls.push(eventSource(hit.url, 'StreamFree (fresh)', '1080p'));
        } else if (/rockyvideo\.|luvas\.click/i.test(u)) {
          const arr = await resolveRockyVideoStream(u);
          for (const s of arr || []) freshHls.push(s);
        }
      } catch (_) {}
    }));
    if (freshHls.length) {
      const seen = new Set();
      for (let i = directSources.length - 1; i >= 0; i--) {
        // drop an older duplicate of a fresh manifest
        if (freshHls.some(f => f.url === directSources[i].url)) directSources.splice(i, 1);
      }
      directSources.unshift(...freshHls.filter(s => s?.url && !seen.has(s.url) && seen.add(s.url)));
    }
  } catch (_) { /* keep the ladder as-is */ }


  // The mirror list can be empty (upstream hiccup, unusual namespace) while the
  // fixture itself is still known. In that case we still hand the client the
  // source/id pair so it can build embed.st/embed/<source>/<id>/1 itself —
  // a working exact tab beats a dead-end ladder.
  const exactPair = (Array.isArray(ctx.exactSources) ? ctx.exactSources : [])
    .find(p => p && p.source && p.id);
  const derivedEmbedUrl = exactPair
    ? `https://embed.st/embed/${exactPair.source}/${exactPair.id}/1`
    : null;

  const result = {
    ...shaped(directSources),
    exactStreamId: ctx.exactStreamId,
    exactStreamSource: ctx.exactStreamSource,
    exactSources: ctx.exactSources,
    exactServers,
    exactEmbedUrl: exactServers[0]?.url || ctx.self?.exactEmbedUrl || derivedEmbedUrl,
    venue: ctx.venue,
    matchLive: ctx.matchLive,
    matchStatus: ctx.matchStatus,
    othersLive: ctx.othersLive,
  };
  redisService.setCached(key, result, SOURCES_TTL).catch(() => {});
  return result;
}


// ── Instant-feed aggregator: the "ESPN+" pattern ─────────────────────────────
//
// How the pros do it:
//   1. When a match is clicked, check ALL sources in PARALLEL — no sequential
//      waiting, no tier-by-tier probing.
//   2. Any working stream (HLS, direct embed, iframe, Twitch, YouTube live,
//      community IPTV, RockyVideo, StreamFree, embed.st) gets returned
//      immediately as a candidate.
//   3. The player opens the BEST candidate FIRST, then silently probes the rest
//      in the background and reorders the ladder.
//   4. If the first candidate is a broadcaster channel (not fixture-locked),
//      the player STILL shows it — the user clicked "watch", they get a stream.
//      A separate "exact match" tab is available for those who want it.
//
// This function returns ALL possible streams for a match from every known source,
// ranked by confidence that the stream actually shows THIS fixture.
//
// It also handles matches that have NO fixture data at all — just a league/sport
// click (e.g. "Premier League", "NBA") — by returning generic live channels.
//
// `match` can be:
//   - A full match object from the feed (with home, away, league, sport, etc.)
//   - A category/league slug string (e.g. "premier-league", "nba")
//   - null (returns generic live sports channels)
async function getInstantFeedSources(matchOrCategory) {
  const channels = await getIptvChannels();

  // Normalize input
  let match = null;
  let category = null;
  if (typeof matchOrCategory === 'string') {
    category = matchOrCategory.trim().toLowerCase();
  } else if (matchOrCategory) {
    match = matchOrCategory;
  }

  // If a full match object, build the standard ladder
  if (match) {
    const ladder = buildSourceLadder(match, channels);
    const confidence = liveConfidence(match, ladder);

    // Add fixture-locked sources (exact embeds from Streamed/RockyVideo)
    const exactServers = match.exactEmbedUrl
      ? [{
          url: match.exactEmbedUrl,
          label: match.exactEmbedUrl.includes('embed.st')
            ? '★ Exact Match (embed.st)'
            : '★ Exact Match',
          sourceTier: 'team',
          exact: true,
        }]
      : [];

    // Add RockyVideo direct HLS if available
    const rockyDirect = [];
    if (match.rockyHdId && match.exactEmbedUrl) {
      // Already resolved by the feed; skip here to avoid double work.
    }

    // Merge into one ranked list
    const allSources = [...ladder, ...rockyDirect];
    const seen = new Set();
    const deduped = allSources.filter(s => {
      if (s?.url && !seen.has(s.url)) { seen.add(s.url); return true; }
      return false;
    });

    return {
      directSources: deduped,
      liveConfidence: {
        level: confidence.level,
        exact: confidence.exact,
        tier: confidence.tier,
        label: confidence.label,
      },
      exactServers: match.exactServers || [],
      exactEmbedUrl: match.exactEmbedUrl || null,
      streamId: match.streamId || null,
      exactSources: match.streamSources || [],
    };
  }

  // If a category/league slug, return generic live channels
  if (category) {
    const generic = genericChannelSources(channels, 10)
      .map(s => ({ ...s, sourceTier: 'generic' }));
    return {
      directSources: generic,
      liveConfidence: { level: 'generic', exact: false, tier: 'generic', label: null },
      exactServers: [],
      exactEmbedUrl: null,
      streamId: null,
      exactSources: [],
    };
  }

  // Fallback: generic live sports channels
  const fallback = genericChannelSources(channels, 10)
    .map(s => ({ ...s, sourceTier: 'generic' }));
  return {
    directSources: fallback,
    liveConfidence: { level: 'generic', exact: false, tier: 'generic', label: null },
    exactServers: [],
    exactEmbedUrl: null,
    streamId: null,
    exactSources: [],
  };
}

// ── Bulk instant feed: for the /api/sports/matches endpoint ───────────────────
//
// Every match in the feed gets an `instantSources` field populated from
// `getInstantFeedSources(match)`. This is the "click and play immediately"
// data that aggregators like ESPN+ use — no second API call needed, no
// fixture-locked waiting.
async function enrichMatchFeed(feed, pool) {
  if (!feed?.matches) return feed;
  const channels = await getIptvChannels();

  for (const m of feed.matches) {
    // Only matches that are live or upcoming get instant sources
    if (!m.isLive && m.status === 'finished') continue;

    // Build the instant feed for this match
    const sources = await getInstantFeedSources(m);
    m.instantSources = sources;
    m.directSources = sources.directSources;
    m.liveConfidence = sources.liveConfidence;
  }

  return feed;
}

module.exports = { getMatches, getMatchSources, markChannelDead, getInstantFeedSources, enrichMatchFeed, getIptvChannels, _test: {
  normalizeTeam, tokenSet, teamScore, teamTokens, parseM3u: parseIptvPlaylist, dedupeChannels: null,
  fetchStreamedMatches, fetchEspnMatches, fetchDbMatches, mergeMatches, buildFeed,
  fetchRockyVideoMatches, fetchStrmFreeMatches, resolveRockyVideoStream, resolveStrmFreeStream, resolveEventStreams, mergeEventEmbeds, saveLiveStreams,
  getIptvChannels, getGenericSportsChannels, findIptvSources, sourcesCacheKey,
  buildSourceLadder, pickBroadcasterSources, genericChannelSources, resolveFeedContext,
  extract: { IPTV_CHANNEL_FILTER, IPTV_MAX_PER_PLAYLIST, IPTV_LIBRARY_MAX, BROADCASTER_HINTS, IPTV_PLAYLIST_COUNT: IPTV_PLAYLISTS.length, IPTV_PLAYLISTS, ESPN_LEAGUES, LEAGUE_BY_CLUB },
  isFixtureLive, parseKickoffTs, liveConfidence, inferLeagueFromTeams, resolveExactServers,
  usLeagueKey, espnCrestUrl, enrichUsLeagueCrests, US_LEAGUE_CRESTS,
  markChannelDead, isChannelDead,
  probeSource, probeLadder,
  stripUpstreamMatch, stripUpstreamFeed, proxiedCrestUrl, isSafeCrestUrl,
  resetIptvMemo: () => { _iptvMemo = null; _iptvMemoAt = 0; },
  resetDeadChannels: () => { _deadChannels.clear(); },
} };
