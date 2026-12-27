import { useEffect, useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import {
  Trophy, Play, Cloud, Sun, CloudRain, Wind, Droplets,
  Clock, RefreshCw, Activity, ChevronRight,
} from 'lucide-react';
import { apiUrl } from '@/lib/api-base';
import { useWeather } from '@/hooks/useWeather';
import { normalizeFeedMatches, type FeedMatch } from '@/lib/sportsMatchNormalize';
import CrestImage from '@/components/CrestImage';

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

function formatKickoff(iso: string): string {
  if (!iso) return 'TBC';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return 'TBC';
    const today = new Date();
    const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);
    if (d.toDateString() === today.toDateString())
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === tomorrow.toDateString())
      return `Tomorrow ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  } catch { return 'TBC'; }
}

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

// ── Live Match Card ──
// Some live rows are broadcaster channels, not fixtures (Sky Sports F1,
// Willow, RedZone, …): home/away are null and there's no score. Show those as
// a "live channel" card — event title + Watch — instead of fake "Home/Away".
function LiveMatchCard({ match }: { match: FeedMatch }) {
  const canWatch = match.directSources.length > 0 || !!match.exactEmbedUrl;
  const channelName = match.event || match.league || match.sport || 'Live channel';
  if (!match.home && !match.away) {
    return (
      <Link
        to={`/cinema?match=${encodeURIComponent(match.id)}`}
        state={{ sportsMatch: { id: match.id, event: match.event, home: match.home, away: match.away, homeCrest: match.homeCrest, awayCrest: match.awayCrest, league: match.league, sport: match.sport, kickoff: match.kickoff, exactEmbedUrl: match.exactEmbedUrl } }}
        className="group relative flex w-[260px] shrink-0 snap-start flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#111827] p-4 transition-all duration-200 hover:-translate-y-0.5 hover:border-amber-400/40 hover:shadow-xl hover:shadow-black/20"
      >
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-br from-red-500/10 via-transparent to-amber-500/10 opacity-0 transition-opacity group-hover:opacity-100" />
        <div className="relative mb-3 flex items-center justify-between">
          <span className="truncate text-[10px] font-bold uppercase tracking-[0.12em] text-slate-400">{match.sport || 'Live'}</span>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-red-500/15 px-2 py-0.5 text-[9px] font-extrabold uppercase text-red-400">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />Live
          </span>
        </div>
        <div className="relative flex flex-1 flex-col items-center justify-center gap-2 py-2 text-center">
          <Play className="h-10 w-10 text-red-400" />
          <span className="line-clamp-2 text-sm font-extrabold text-white">{channelName}</span>
          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">{match.league || match.sport || 'Live channel'}</span>
        </div>
        <div className="relative mt-3 flex items-center justify-between border-t border-white/[0.07] pt-3">
          <span className="inline-flex items-center gap-1.5 text-[10px] text-slate-400"><Activity className="h-3 w-3" /> Match centre</span>
          {canWatch ? <span className="inline-flex items-center gap-1.5 text-[11px] font-extrabold text-amber-400"><Play className="h-3.5 w-3.5" /> Watch</span>
            : <span className="text-[11px] font-semibold text-slate-500">Follow</span>}
        </div>
      </Link>
    );
  }
  return (
    <Link
      to={`/cinema?match=${encodeURIComponent(match.id)}`}
      state={{ sportsMatch: { id: match.id, event: match.event, home: match.home, away: match.away, homeCrest: match.homeCrest, awayCrest: match.awayCrest, league: match.league, sport: match.sport, kickoff: match.kickoff, exactEmbedUrl: match.exactEmbedUrl } }}
      className="group relative flex w-[260px] shrink-0 snap-start flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#111827] p-4 transition-all duration-200 hover:-translate-y-0.5 hover:border-amber-400/40 hover:shadow-xl hover:shadow-black/20"
    >
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-br from-red-500/10 via-transparent to-amber-500/10 opacity-0 transition-opacity group-hover:opacity-100" />
      <div className="relative mb-3 flex items-center justify-between">
        <span className="truncate text-[10px] font-bold uppercase tracking-[0.12em] text-slate-400">{match.league || match.sport || 'Football'}</span>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-red-500/15 px-2 py-0.5 text-[9px] font-extrabold uppercase text-red-400">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />{match.liveDetail || 'Live'}
        </span>
      </div>
      <div className="relative flex items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col items-center gap-1.5 text-center">
          <CrestImage src={match.homeCrest} imgClassName="h-8 w-8 object-contain" iconClassName="h-7 w-7 text-slate-600" />
          <span className="line-clamp-2 text-xs font-bold text-white">{match.home || match.event || 'Home'}</span>
        </div>
        <div className="min-w-[56px] text-center">
          <span className="block font-mono text-2xl font-black tabular-nums text-white">{match.score || '—'}</span>
          <span className="mt-0.5 block text-[9px] font-semibold uppercase tracking-wider text-slate-500">Score</span>
        </div>
        <div className="flex min-w-0 flex-1 flex-col items-center gap-1.5 text-center">
          <CrestImage src={match.awayCrest} imgClassName="h-8 w-8 object-contain" iconClassName="h-7 w-7 text-slate-600" />
          <span className="line-clamp-2 text-xs font-bold text-white">{match.away || 'Away'}</span>
        </div>
      </div>
      <div className="relative mt-3 flex items-center justify-between border-t border-white/[0.07] pt-3">
        <span className="inline-flex items-center gap-1.5 text-[10px] text-slate-400"><Activity className="h-3 w-3" /> Match centre</span>
        {canWatch ? <span className="inline-flex items-center gap-1.5 text-[11px] font-extrabold text-amber-400"><Play className="h-3.5 w-3.5" /> Watch</span>
          : <span className="text-[11px] font-semibold text-slate-500">Follow</span>}
      </div>
    </Link>
  );
}

// ── Upcoming Fixture Card ──
function UpcomingCard({ match }: { match: FeedMatch }) {
  return (
    <Link
      to={`/cinema?match=${encodeURIComponent(match.id)}`}
      state={{ sportsMatch: { id: match.id, event: match.event, home: match.home, away: match.away, homeCrest: match.homeCrest, awayCrest: match.awayCrest, league: match.league, sport: match.sport, kickoff: match.kickoff } }}
      className="group flex flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#111827] p-4 transition-all duration-200 hover:-translate-y-0.5 hover:border-amber-400/30 hover:shadow-lg"
    >
      <div className="mb-2 flex items-center justify-between">
        <span className="truncate text-[10px] font-bold uppercase tracking-[0.12em] text-slate-500">{match.league || match.sport || 'Football'}</span>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-400/10 px-2 py-0.5 text-[9px] font-extrabold uppercase text-amber-300">{match.time || formatKickoff(match.kickoff)}</span>
      </div>
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-col items-center gap-1 text-center">
          <CrestImage src={match.homeCrest} imgClassName="h-7 w-7 object-contain" iconClassName="h-6 w-6 text-slate-600" />
          <span className="line-clamp-2 text-[11px] font-bold text-white">{match.home || match.event || 'Home'}</span>
        </div>
        <span className="min-w-[28px] text-center text-lg font-black text-slate-500">VS</span>
        <div className="flex min-w-0 flex-1 flex-col items-center gap-1 text-center">
          <CrestImage src={match.awayCrest} imgClassName="h-7 w-7 object-contain" iconClassName="h-6 w-6 text-slate-600" />
          <span className="line-clamp-2 text-[11px] font-bold text-white">{match.away || 'Away'}</span>
        </div>
      </div>
    </Link>
  );
}
// ── League Table Card ──
interface StandingRow {
  position: number; team: string; played: number; won: number;
  drawn: number; lost: number; gf: number; ga: number; gd: number; points: number;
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
                  <th className="px-4 py-2 text-center font-bold text-slate-300">Pts</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(row => (
                  <tr key={`${row.position}-${row.team}`} className="border-t border-white/[0.05] transition-colors hover:bg-white/[0.03]">
                    <td className="px-4 py-2">
                      <span className={`inline-flex h-5 min-w-5 items-center justify-center rounded px-1 text-[10px] font-extrabold ${row.position <= 4 ? 'bg-emerald-500/20 text-emerald-400' : row.position <= 6 ? 'bg-blue-500/20 text-blue-400' : 'text-slate-500'}`}>{row.position}</span>
                    </td>
                    <td className="max-w-[180px] truncate px-2 py-2 font-semibold text-white">{row.team}</td>
                    <td className="px-2 py-2 text-center tabular-nums text-slate-400">{row.played}</td>
                    <td className="px-2 py-2 text-center tabular-nums text-emerald-400">{row.won}</td>
                    <td className="px-2 py-2 text-center tabular-nums text-slate-400">{row.drawn}</td>
                    <td className="px-2 py-2 text-center tabular-nums text-red-400">{row.lost}</td>
                    <td className="px-2 py-2 text-center tabular-nums text-slate-400">{row.gd > 0 ? `+${row.gd}` : row.gd}</td>
                    <td className="px-4 py-2 text-center font-extrabold tabular-nums text-white">{row.points}</td>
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
    .sort((a, b) => Number(b.directSources.length > 0 || !!b.exactEmbedUrl) - Number(a.directSources.length > 0 || !!a.exactEmbedUrl))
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

      {/* Main grid: Weather (1 col) + Live matches (3 cols) */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-4">
        <div className="lg:col-span-1"><WeatherCard weather={weather} loading={weatherLoading} /></div>
        <div className="lg:col-span-3">
          {loading ? (
            <div className="flex min-h-[92px] items-center gap-3 overflow-hidden">
              {[1, 2, 3].map(i => <div key={i} className="h-[92px] w-[220px] shrink-0 animate-pulse rounded-2xl border border-white/5 bg-white/[0.04]" />)}
            </div>
          ) : liveMatches.length > 0 ? (
            <div>
              <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-red-400">
                <span className="mr-1.5 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-red-500 align-middle" />
                Live Now ({liveMatches.length})
              </h3>
              <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-2 scrollbar-hide">
                {liveMatches.map(match => <LiveMatchCard key={match.id} match={match} />)}
              </div>
            </div>
          ) : upcomingMatches.length > 0 ? (
            <div>
              <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-400">
                <Clock className="mr-1.5 inline h-3 w-3 align-middle" /> Upcoming Fixtures
              </h3>
              <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-2 scrollbar-hide">
                {upcomingMatches.slice(0, 4).map(match => <UpcomingCard key={match.id} match={match} />)}
              </div>
            </div>
          ) : (
            <div className="flex min-h-[92px] flex-col items-center justify-center rounded-2xl border border-dashed border-white/10 bg-white/[0.02] p-3 text-center">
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
            {upcomingMatches.map(match => <UpcomingCard key={match.id} match={match} />)}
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