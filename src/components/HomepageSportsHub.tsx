import { useEffect, useState, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Trophy, Cloud, Sun, CloudRain, Wind, Droplets,
  Clock, RefreshCw, ChevronRight,
} from 'lucide-react';
import { apiUrl } from '@/lib/api-base';
import { useWeather } from '@/hooks/useWeather';
import { normalizeFeedMatches, type FeedMatch } from '@/lib/sportsMatchNormalize';
import MatchRow from '@/components/MatchRow';

// ── Homepage rail handoff ──
// The homepage cards are <Link>s to /cinema?match=<id> carrying the fixture
// as router state. MatchRow is a button, so we route through useNavigate with
// the identical handoff payload CinemaHub's deep-link effect expects.
function useMatchHandoff() {
  const navigate = useNavigate();
  return (match: FeedMatch) => navigate(`/tv?matchId=${encodeURIComponent(match.id)}`, {
    state: { tvMatch: {
      id: match.id, event: match.event, home: match.home, away: match.away,
      homeCrest: match.homeCrest, awayCrest: match.awayCrest, league: match.league,
      sport: match.sport, kickoff: match.kickoff, exactEmbedUrl: match.exactEmbedUrl,
      directSources: match.directSources, isLive: match.isLive,
    } },
  });
}

const SPORTS_CACHE_KEY = 'realssa_home_sports_v1';

const FALLBACK_MATCHES: FeedMatch[] = [{
  id: 'sports-centre',
  event: 'Sports Centre',
  home: 'Live fixtures',
  away: 'Updated automatically',
  homeCrest: null,
  awayCrest: null,
  league: 'RealSSA Sports',
  sport: 'Football',
  kickoff: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  status: 'scheduled',
  isLive: false,
  score: null,
  liveDetail: null,
  time: 'See fixtures',
  directSources: [],
  exactEmbedUrl: null,
}];

function readSportsCache(): FeedMatch[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(SPORTS_CACHE_KEY) || 'null');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeSportsCache(matches: FeedMatch[]) {
  if (!matches.length) return;
  try { localStorage.setItem(SPORTS_CACHE_KEY, JSON.stringify(matches)); } catch { /* storage is optional */ }
}

/**
 * HomepageSportsHub — Google-style sports + weather section for the homepage.
 * Secretly aggregates from RockyVideo, StreamFree, ESPN, TheSportsDB, and
 * our IPTV library, then presents everything as OUR data.
 */

// ── Weather Card ──
function WeatherCard({ weather, loading }: { weather: ReturnType<typeof useWeather>['weather']; loading: boolean }) {
  if (loading || !weather) {
    return (
      <div className="flex min-h-[92px] flex-col items-center justify-center rounded-2xl border border-white/10 bg-white/[0.04] p-3">
        <Cloud className="h-6 w-6 animate-pulse text-white/30" />
        <span className="mt-1 text-[10px] text-white/40">Weather unavailable</span>
      </div>
    );
  }
  const cond = weather.condition.toLowerCase();
  const isRainy = cond.includes('rain') || cond.includes('shower') || cond.includes('drizzle') || cond.includes('thunder');
  const isCloudy = cond.includes('cloud') || cond.includes('overcast') || cond.includes('mist') || cond.includes('fog');
  const isNight = new Date().getHours() >= 19 || new Date().getHours() < 6;
  const isSunny = !isRainy && !isCloudy && !isNight;
  let Icon = Sun, iconColor = 'text-amber-400', bg = 'from-amber-500/15 via-orange-500/10 to-transparent';
  if (isRainy) { Icon = CloudRain; iconColor = 'text-sky-400'; bg = 'from-sky-600/20 via-blue-700/10 to-transparent'; }
  else if (cond.includes('thunder') || cond.includes('storm')) { Icon = CloudRain; iconColor = 'text-yellow-400'; bg = 'from-purple-700/20 via-indigo-800/10 to-transparent'; }
  else if (isCloudy) { Icon = Cloud; iconColor = 'text-slate-400'; bg = 'from-slate-600/15 via-slate-700/10 to-transparent'; }
  else if (isNight) { Icon = Cloud; iconColor = 'text-indigo-300'; bg = 'from-indigo-900/25 via-purple-900/15 to-transparent'; }
  return (
    <div className={`relative flex h-full min-h-[140px] flex-col justify-between overflow-hidden rounded-2xl border border-white/10 bg-gradient-to-br ${bg} p-4 shadow-xl backdrop-blur-sm`}>
      {isSunny && <div className="pointer-events-none absolute -right-8 -top-8 h-24 w-24 rounded-full bg-amber-400/20 blur-3xl" />}
      <div className="relative flex items-start justify-between">
        <div>
          <span className="text-[10px] font-bold uppercase tracking-wider text-white/50">Local Weather</span>
          <p className="mt-0.5 text-sm font-semibold text-white/90">{weather.location}</p>
        </div>
        <Icon className={`h-9 w-9 ${iconColor}`} />
      </div>
      <div className="relative mt-3">
        <span className="text-4xl font-black tracking-tight text-white">{weather.temp}</span>
        <span className="ml-2 text-xs font-semibold uppercase tracking-wider text-white/60">{weather.condition}</span>
      </div>
      <div className="relative mt-4 flex items-center gap-4 border-t border-white/10 pt-3 text-[10px] text-white/50">
        <span className="flex items-center gap-1"><Droplets className="h-3 w-3 text-sky-400" /> {weather.humidity}</span>
        <span className="flex items-center gap-1"><Wind className="h-3 w-3 text-teal-400" /> {weather.windSpeed}</span>
      </div>
    </div>
  );
}

// ── League Table Card ──
interface StandingRow {
  position: number; team: string; teamCrest?: string | null; played: number; won: number;
  drawn: number; lost: number; gf: number; ga: number; gd: number; points: number;
  /** Last-5 form derived from finished matches: 'W' | 'D' | 'L' per game, oldest first. */
  form?: ('W' | 'D' | 'L')[];
}

const LEAGUES = [
  { id: 'epl', name: 'Premier League', flag: '🏴' },
  { id: 'laliga', name: 'La Liga', flag: '🇪🇸' },
  { id: 'bundesliga', name: 'Bundesliga', flag: '🇩🇪' },
  { id: 'seriea', name: 'Serie A', flag: '🇮🇹' },
  { id: 'npfl', name: 'NPFL', flag: '🇳🇬' },
  { id: 'caf-cl', name: 'CAF Champions', flag: '🏆' },
];

function LeagueTableCard() {
  const [slug, setSlug] = useState(LEAGUES[0].id);
  const [rows, setRows] = useState<StandingRow[]>([]);
  const [scrapedAt, setScrapedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetch(apiUrl(`/api/sports/standings/${slug}`), {
      headers: { Accept: 'application/json' }, cache: 'no-store',
    })
      .then(r => r.json())
      .then(data => {
        if (cancelled) return;
        setRows(Array.isArray(data?.standings) ? data.standings : []);
        setScrapedAt(data?.scraped_at || null);
      })
      .catch(() => {
        if (!cancelled) setRows([]); })
      .finally(() => { if (!cancelled) { setLoading(false); setHasLoaded(true); } });
    return () => { cancelled = true; };
  }, [slug]);

  if (hasLoaded && !loading && rows.length === 0) return null;

  return (
    <div className="overflow-hidden rounded-2xl border border-white/10 bg-[#111827]">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-white/[0.07] px-4 py-3">
        <Trophy className="mr-1 h-4 w-4 text-amber-400" />
        {LEAGUES.map(l => (
          <button key={l.id} type="button" onClick={() => setSlug(l.id)}
            className={`rounded-full px-2.5 py-1 text-[11px] font-bold transition ${l.id === slug ? 'bg-amber-400 text-slate-950' : 'bg-white/[0.06] text-slate-300 hover:bg-white/10'}`}>
            {l.flag} {l.name}
          </button>
        ))}
      </div>
      {loading ? (
        <div className="space-y-2 p-4">
          {[1, 2, 3, 4, 5].map(i => <div key={i} className="h-6 animate-pulse rounded bg-white/[0.04]" />)}
        </div>
      ) : rows.length === 0 ? (
        null
      ) : (
        <>
          <div className="max-h-[420px] overflow-y-auto scrollbar-hide">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[10px] uppercase tracking-wider text-slate-500">
                  <th className="px-4 py-2 text-left font-semibold">#</th>
                  <th className="px-2 py-2 text-left font-semibold">Team</th>
                  <th className="px-2 py-2 text-center font-semibold">P</th>
                  <th className="px-2 py-2 text-center font-semibold">W</th>
                  <th className="px-2 py-2 text-center font-semibold">D</th>
                  <th className="px-2 py-2 text-center font-semibold">L</th>
                  <th className="px-2 py-2 text-center font-semibold">GD</th>
                  <th className="px-2 py-2 text-center font-bold text-slate-300">Pts</th>
                  <th className="px-3 py-2 text-center font-semibold">Last 5</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(row => (
                  <tr key={`${row.position}-${row.team}`} className="border-t border-white/[0.05] transition-colors hover:bg-white/[0.03]">
                    <td className="px-4 py-2">
                      <span className={`inline-flex h-5 min-w-5 items-center justify-center rounded px-1 text-[10px] font-extrabold ${row.position <= 4 ? 'bg-emerald-500/20 text-emerald-400' : row.position <= 6 ? 'bg-blue-500/20 text-blue-400' : 'text-slate-500'}`}>{row.position}</span>
                    </td>
                    <td className="px-2 py-2">
                      <div className="flex min-w-0 items-center gap-2">
                        {row.teamCrest ? (
                          <img src={row.teamCrest} alt="" loading="lazy" className="h-5 w-5 shrink-0 object-contain" onError={e => { e.currentTarget.style.display = 'none'; }} />
                        ) : (
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/[0.08] text-[9px] font-black text-slate-400">{(row.team || '?').charAt(0).toUpperCase()}</span>
                        )}
                        <span className="truncate font-semibold text-white">{row.team}</span>
                      </div>
                    </td>
                    <td className="px-2 py-2 text-center tabular-nums text-slate-400">{row.played}</td>
                    <td className="px-2 py-2 text-center tabular-nums text-emerald-400">{row.won}</td>
                    <td className="px-2 py-2 text-center tabular-nums text-slate-400">{row.drawn}</td>
                    <td className="px-2 py-2 text-center tabular-nums text-red-400">{row.lost}</td>
                    <td className="px-2 py-2 text-center tabular-nums text-slate-400">{row.gd > 0 ? `+${row.gd}` : row.gd}</td>
                    <td className="px-2 py-2 text-center font-extrabold tabular-nums text-white">{row.points}</td>
                    <td className="px-3 py-2">
                      {row.form && row.form.length > 0 ? (
                        <div className="flex items-center justify-center gap-1">
                          {row.form.map((result, i) => (
                            <span
                              key={i}
                              title={result === 'W' ? 'Win' : result === 'D' ? 'Draw' : 'Loss'}
                              className={`inline-flex h-4 w-4 items-center justify-center rounded-full text-[8px] font-black text-white ${result === 'W' ? 'bg-emerald-500' : result === 'D' ? 'bg-slate-500' : 'bg-red-500'}`}
                            >
                              {result}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-[10px] text-slate-600">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {scrapedAt && (
            <p className="border-t border-white/[0.07] px-4 py-2 text-right text-[10px] text-slate-500">
              Updated {new Date(scrapedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </p>
          )}
        </>
      )}
    </div>
  );
}

// ── Main Component ──
export default function HomepageSportsHub() {
  const { weather, loading: weatherLoading } = useWeather();
  const handoffMatch = useMatchHandoff();
  const [matches, setMatches] = useState<FeedMatch[]>(() => readSportsCache());
  const [loading, setLoading] = useState(() => readSportsCache().length === 0);
  const [refreshing, setRefreshing] = useState(false);
  const [feedError, setFeedError] = useState(false);

  const loadMatches = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const res = await fetch(apiUrl('/api/sports/matches'), {
        headers: { Accept: 'application/json' }, cache: 'no-store',
      });
      if (!res.ok) throw new Error(`Sports API ${res.status}`);
      const payload = await res.json();
      const nextMatches = normalizeFeedMatches(payload);
      if (!nextMatches.length) throw new Error('Sports API returned no matches');
      setMatches(nextMatches);
      writeSportsCache(nextMatches);
      setFeedError(false);
    } catch {
      setFeedError(true);
      setMatches(current => current.length ? current : FALLBACK_MATCHES);
    }
    finally { setLoading(false); setRefreshing(false); }
  }, []);

  useEffect(() => {
    loadMatches();
    const timer = window.setInterval(loadMatches, 90_000);
    return () => window.clearInterval(timer);
  }, [loadMatches]);

  const liveMatches = matches
    .filter(m => m.isLive)
    .sort((a, b) => {
      // Prefer matches that actually carry team crests (logos) — the crest-less
      // strmfree flood used to push the logo-bearing fixtures out of the top.
      const aCrest = (a.homeCrest || a.awayCrest) ? 1 : 0;
      const bCrest = (b.homeCrest || b.awayCrest) ? 1 : 0;
      if (bCrest !== aCrest) return bCrest - aCrest;
      // Prefer matches with actual scores over channels
      const aScore = a.score && a.score !== 'vs' ? 1 : 0;
      const bScore = b.score && b.score !== 'vs' ? 1 : 0;
      if (bScore !== aScore) return bScore - aScore;
      return Number(b.directSources.length > 0 || !!b.exactEmbedUrl) - Number(a.directSources.length > 0 || !!a.exactEmbedUrl);
    })
    .slice(0, 12);

  const upcomingMatches = matches
    .filter(m => !m.isLive && m.status !== 'finished' && m.status !== 'cancelled')
    .sort((a, b) => new Date(a.kickoff).getTime() - new Date(b.kickoff).getTime())
    .slice(0, 9);

  // Always render the Sports & Weather section so weather and empty states
  // are visible even when the match feed is down or weather is pending.

  return (
    <section aria-label="Sports & Weather" className="mx-auto my-5 max-w-screen-xl px-3 sm:px-4">
      {/* Header */}
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400"><Trophy className="h-4 w-4" /></span>
          <div>
            <h2 className="text-base font-extrabold tracking-tight text-white">Sports & Weather</h2>
            <p className="text-[11px] text-slate-400">Live scores, fixtures and local weather — refreshed automatically</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => loadMatches(true)} disabled={refreshing}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.05] px-3 text-[11px] font-bold text-white/70 transition hover:bg-white/10 disabled:opacity-50">
            <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} /> Refresh
          </button>
          <Link to="/sports" className="inline-flex h-8 items-center gap-1 rounded-lg bg-amber-400 px-3 text-[11px] font-extrabold text-slate-950 transition hover:bg-amber-300">
            Full Sports <ChevronRight className="h-3 w-3" />
          </Link>
        </div>
      </div>

      {/* ── LIVE SCORE TICKER ── */}
      {liveMatches.length > 0 && (
        <div className="mb-3 overflow-hidden rounded-2xl border border-red-500/20 bg-gradient-to-r from-red-950/40 via-red-900/20 to-red-950/40">
          <div className="flex items-center gap-4 overflow-x-auto px-4 py-2.5 scrollbar-hide">
            <span className="sticky left-0 z-10 mr-2 flex shrink-0 items-center gap-2 rounded-full bg-red-600 px-3 py-1 text-[10px] font-black uppercase tracking-wider text-white">
              <span className="h-2 w-2 animate-pulse rounded-full bg-white" /> LIVE
            </span>
            {liveMatches.slice(0, 8).map(m => {
              const score = m.score && m.score !== 'vs' ? m.score : '⚽';
              return (
                <button key={m.id} type="button" onClick={() => handoffMatch(m)}
                  className="flex shrink-0 items-center gap-2.5 rounded-xl bg-white/[0.06] px-3 py-1.5 text-left transition hover:bg-white/10 hover:scale-[1.02]">
                  <span className="max-w-[80px] truncate text-xs font-bold text-white">{m.home || ''}</span>
                  <span className="min-w-[28px] text-center font-black tabular-nums text-amber-300">{score}</span>
                  <span className="max-w-[80px] truncate text-xs font-bold text-white">{m.away || ''}</span>
                </button>
              );
            })}
            <span className="shrink-0 text-[10px] text-red-300/70">{liveMatches.length} matches live</span>
          </div>
        </div>
      )}

      {/* Main grid: Weather (1 col) + Live matches (3 cols) */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-4">
        <div className="lg:col-span-1"><WeatherCard weather={weather} loading={weatherLoading} /></div>
        <div className="lg:col-span-3">
          {loading ? (
            <div className="flex min-h-[140px] items-center gap-3 overflow-hidden">
              {[1, 2, 3].map(i => <div key={i} className="h-[120px] w-[250px] shrink-0 animate-pulse rounded-2xl border border-white/5 bg-white/[0.04]" />)}
            </div>
          ) : liveMatches.length > 0 ? (
            <div>
              <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-red-400">
                <span className="mr-1.5 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-red-500 align-middle" />
                Live Now ({liveMatches.length}) — Click to watch on RealSSA TV
              </h3>
              <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-2 scrollbar-hide">
                {liveMatches.map(match => (
                  <div key={match.id} className="w-[320px] shrink-0 snap-start">
                    <MatchRow match={match} onWatch={handoffMatch} variant="default" />
                  </div>
                ))}
              </div>
            </div>
          ) : upcomingMatches.length > 0 ? (
            <div>
              <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-400">
                <Clock className="mr-1.5 inline h-3 w-3 align-middle" /> Upcoming Fixtures
              </h3>
              <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-2 scrollbar-hide">
                {upcomingMatches.slice(0, 4).map(match => (
                  <div key={match.id} className="w-[320px] shrink-0 snap-start">
                    <MatchRow match={match} onWatch={handoffMatch} variant="default" />
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex min-h-[120px] flex-col items-center justify-center rounded-2xl border border-dashed border-white/10 bg-white/[0.02] p-3 text-center">
              <Trophy className="h-5 w-5 text-slate-600" />
              <p className="mt-1 text-xs font-semibold text-slate-400">Sports fixtures loading</p>
            </div>
          )}
        </div>
      </div>

      {/* Upcoming fixtures */}
      {upcomingMatches.length > 0 && (
        <div className="mt-4">
          <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-400">
            <Clock className="mr-1.5 inline h-3 w-3 align-middle" /> Upcoming Fixtures
          </h3>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {upcomingMatches.map(match => (
              <MatchRow key={match.id} match={match} onWatch={handoffMatch} variant="compact" />
            ))}
          </div>
        </div>
      )}

      {/* League tables */}
      {loading || upcomingMatches.length > 0 ? <div className="mt-4">
        <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-400">
          <Trophy className="mr-1.5 inline h-3 w-3 align-middle" /> League Tables
        </h3>
        <LeagueTableCard />
      </div> : null}
    </section>
  );
}