import { apiUrl } from '@/lib/api-base';
import { normalizeFeedMatches, type FeedMatch } from '@/lib/sportsMatchNormalize';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Trophy, PlayCircle, RefreshCw, CalendarDays, Flame, Clock,
  Search, Radio, ChevronRight, ShieldCheck, Activity
} from 'lucide-react';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import SEO from '@/components/SEO';
import { useNavigate } from 'react-router-dom';

type MatchFilter = 'all' | 'live' | 'upcoming' | 'results';

function formatKickoff(value: string, fallback: string) {
  if (!value) return fallback || 'Kick-off time TBC';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback || 'Kick-off time TBC';
  return date.toLocaleString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short',
    hour: '2-digit', minute: '2-digit',
  });
}

function Team({ name, crest, align = 'left' }: { name: string; crest?: string; align?: 'left' | 'right' }) {
  return (
    <div className={`flex min-w-0 flex-1 items-center gap-3 ${align === 'right' ? 'flex-row-reverse text-right' : ''}`}>
      <div className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-white/10 bg-white/[0.06]">
        {crest ? <img src={crest} alt="" loading="lazy" className="h-8 w-8 object-contain" onError={e => { e.currentTarget.style.display = 'none'; }} /> : <ShieldCheck className="h-5 w-5 text-slate-500" />}
      </div>
      <span className="truncate text-sm font-semibold text-white sm:text-base">{name || 'Team TBC'}</span>
    </div>
  );
}

function MatchCard({ match, onOpen, onWatch }: { match: FeedMatch; onOpen: (match: FeedMatch) => void; onWatch: (match: FeedMatch) => void }) {
  const live = match.isLive;
  const finished = match.status === 'finished';
  const score = match.score && match.score !== 'vs' ? match.score : '—';
  const canWatch = live && (match.directSources.length > 0 || !!match.exactEmbedUrl);
  return (
    <article role="button" tabIndex={0} onClick={() => onOpen(match)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") onOpen(match); }} className="group cursor-pointer overflow-hidden rounded-2xl border border-white/[0.09] bg-[#111827] transition duration-300 hover:-translate-y-0.5 hover:border-amber-400/40 hover:shadow-xl hover:shadow-black/20">
      <div className="flex items-center justify-between gap-3 border-b border-white/[0.07] px-4 py-3">
        <div className="min-w-0 truncate text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-400">{match.league || match.sport || 'Football'}</div>
        {live ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-red-500/10 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-red-300"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-400" /> Live {match.liveDetail || ''}</span>
        ) : finished ? (
          <span className="shrink-0 rounded-full bg-white/[0.06] px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">Full time</span>
        ) : (
          <span className="shrink-0 rounded-full bg-amber-400/10 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-amber-200">Upcoming</span>
        )}
      </div>
      <div className="px-4 py-5">
        <div className="flex items-center gap-2 sm:gap-4">
          <Team name={match.home} crest={match.homeCrest} />
          <div className="min-w-[76px] text-center">
            <div className={`font-mono text-2xl font-black tracking-tight tabular-nums sm:text-3xl ${live ? 'text-white' : 'text-slate-300'}`}>{live || finished ? score : 'VS'}</div>
            {!live && !finished && <div className="mt-1 text-[10px] font-medium uppercase tracking-wider text-slate-500">{match.time || 'Kick-off'}</div>}
          </div>
          <Team name={match.away} crest={match.awayCrest} align="right" />
        </div>
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.07] pt-3">
          <div className="flex min-w-0 items-center gap-2 text-xs text-slate-400">
            <Clock className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{live ? (match.liveDetail || 'In progress') : finished ? 'Match completed' : formatKickoff(match.kickoff, match.time)}</span>
          </div>
          {canWatch ? (
            <button type="button" onClick={(e) => { e.stopPropagation(); onWatch(match); }} className="inline-flex items-center gap-2 rounded-full bg-amber-400 px-4 py-2 text-xs font-extrabold text-slate-950 transition hover:bg-amber-300 active:scale-95"><PlayCircle className="h-4 w-4" /> Watch match</button>
          ) : live ? (
            <span className="text-[11px] text-slate-500">Live coverage · stream unavailable</span>
          ) : (
            <span className="text-[11px] font-semibold text-slate-500">{finished ? 'Match centre' : 'Fixture'}</span>
          )}
        </div>
      </div>
    </article>
  );
}

export default function Sports() {
  const navigate = useNavigate();
  const [matches, setMatches] = useState<FeedMatch[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<MatchFilter>('all');
  const [search, setSearch] = useState('');
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const loadMatches = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const response = await fetch(apiUrl('/api/sports/matches'), { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!response.ok) throw new Error(`Match feed returned HTTP ${response.status}`);
      const payload = await response.json();
      setMatches(normalizeFeedMatches(payload));
      setLastUpdated(new Date());
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load the football feed');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadMatches();
    const timer = window.setInterval(() => loadMatches(), 60_000);
    return () => window.clearInterval(timer);
  }, [loadMatches]);

  const liveCount = matches.filter(match => match.isLive).length;
  const upcomingCount = matches.filter(match => !match.isLive && match.status !== 'finished' && match.status !== 'cancelled').length;
  const finishedCount = matches.filter(match => match.status === 'finished').length;
  const visibleMatches = useMemo(() => {
    const query = search.trim().toLowerCase();
    return matches.filter(match => {
      const matchesFilter = filter === 'all' ||
        (filter === 'live' && match.isLive) ||
        (filter === 'upcoming' && !match.isLive && match.status !== 'finished' && match.status !== 'cancelled') ||
        (filter === 'results' && match.status === 'finished');
      const matchesSearch = !query || [match.home, match.away, match.league, match.sport].some(value => value?.toLowerCase().includes(query));
      return matchesFilter && matchesSearch;
    }).sort((a, b) => Number(b.isLive) - Number(a.isLive));
  }, [matches, filter, search]);

  const openMatch = (match: FeedMatch) => {
    navigate(`/sports/match/${encodeURIComponent(match.id)}`, {
      state: { feedMatch: match },
    });
  };

  const openWatch = (match: FeedMatch) => {
    navigate(`/cinema?match=${encodeURIComponent(match.id)}`, {
      state: { sportsMatch: {
        id: match.id, event: match.event, home: match.home, away: match.away,
        homeCrest: match.homeCrest, awayCrest: match.awayCrest,
        league: match.league, sport: match.sport, kickoff: match.kickoff,
        exactEmbedUrl: match.exactEmbedUrl,
      } },
    });
  };

  const tabs: { id: MatchFilter; label: string; count: number; icon: typeof Activity }[] = [
    { id: 'all', label: 'All matches', count: matches.length, icon: Activity },
    { id: 'live', label: 'Live now', count: liveCount, icon: Radio },
    { id: 'upcoming', label: 'Upcoming', count: upcomingCount, icon: CalendarDays },
    { id: 'results', label: 'Results', count: finishedCount, icon: Trophy },
  ];

  return (
    <div className="min-h-screen bg-[#080d17] text-white">
      <SEO title="Football | RealSSA" description="Follow live football, fixtures, scores and match coverage on RealSSA." />
      <Header />
      <main className="mx-auto max-w-7xl px-4 pb-16 pt-6 sm:px-6 lg:px-8">
        <section className="relative mb-7 overflow-hidden rounded-[28px] border border-white/10 bg-gradient-to-br from-[#17243a] via-[#101a2b] to-[#111827] p-6 sm:p-9">
          <div className="pointer-events-none absolute -right-16 -top-24 h-72 w-72 rounded-full bg-amber-400/10 blur-3xl" />
          <div className="relative flex flex-col justify-between gap-6 md:flex-row md:items-end">
            <div className="max-w-2xl">
              <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-amber-300/20 bg-amber-300/10 px-3 py-1.5 text-[10px] font-bold uppercase tracking-[0.2em] text-amber-200"><Trophy className="h-3.5 w-3.5" /> RealSSA Sports Desk</div>
              <h1 className="text-3xl font-black tracking-tight sm:text-5xl">Football, <span className="text-amber-300">in motion.</span></h1>
              <p className="mt-3 max-w-xl text-sm leading-6 text-slate-300 sm:text-base">Live scores, upcoming fixtures and match coverage — brought together in one place and refreshed throughout the day.</p>
            </div>
            <div className="flex items-center gap-3">
              <div className="rounded-2xl border border-white/10 bg-black/20 px-4 py-3"><div className="text-2xl font-black tabular-nums">{liveCount}</div><div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Live matches</div></div>
              <button type="button" onClick={() => loadMatches(true)} disabled={refreshing} className="inline-flex h-12 items-center gap-2 rounded-xl border border-white/15 bg-white/[0.06] px-4 text-sm font-bold transition hover:bg-white/10 disabled:opacity-50"><RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} /> Refresh</button>
            </div>
          </div>
        </section>

        <section className="mb-7 grid grid-cols-3 gap-3">
          <div className="rounded-2xl border border-red-400/15 bg-red-400/[0.06] p-4"><div className="flex items-center gap-2 text-xs font-semibold text-red-200"><Flame className="h-4 w-4" /> Live now</div><div className="mt-2 text-2xl font-black tabular-nums">{liveCount}</div></div>
          <div className="rounded-2xl border border-white/10 bg-white/[0.035] p-4"><div className="flex items-center gap-2 text-xs font-semibold text-slate-300"><CalendarDays className="h-4 w-4" /> Upcoming</div><div className="mt-2 text-2xl font-black tabular-nums">{upcomingCount}</div></div>
          <div className="rounded-2xl border border-white/10 bg-white/[0.035] p-4"><div className="flex items-center gap-2 text-xs font-semibold text-slate-300"><Trophy className="h-4 w-4" /> Results</div><div className="mt-2 text-2xl font-black tabular-nums">{finishedCount}</div></div>
        </section>

        <div className="mb-5 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex gap-1 overflow-x-auto rounded-xl border border-white/10 bg-white/[0.035] p-1">
            {tabs.map(tab => {
              const Icon = tab.icon;
              return <button key={tab.id} type="button" onClick={() => setFilter(tab.id)} className={`inline-flex shrink-0 items-center gap-2 rounded-lg px-3 py-2.5 text-xs font-bold transition sm:px-4 ${filter === tab.id ? 'bg-amber-400 text-slate-950 shadow-lg shadow-amber-400/10' : 'text-slate-400 hover:text-white'}`}><Icon className="h-3.5 w-3.5" />{tab.label}<span className={`rounded-md px-1.5 py-0.5 text-[10px] ${filter === tab.id ? 'bg-black/10' : 'bg-white/[0.07]'}`}>{tab.count}</span></button>;
            })}
          </div>
          <label className="relative block w-full lg:max-w-xs"><Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" /><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search teams or competitions" className="h-11 w-full rounded-xl border border-white/10 bg-white/[0.04] pl-10 pr-4 text-sm text-white outline-none transition placeholder:text-slate-500 focus:border-amber-300/50" /></label>
        </div>

        <div className="mb-4 flex items-center justify-between gap-3"><h2 className="text-lg font-extrabold tracking-tight">{filter === 'live' ? 'Live matches' : filter === 'upcoming' ? 'Upcoming fixtures' : filter === 'results' ? 'Recent results' : 'Match centre'}</h2><span className="text-[11px] text-slate-500">{lastUpdated ? `Updated ${lastUpdated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'Connecting to live feed'}</span></div>

        {loading ? <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{[1,2,3,4,5,6].map(i => <div key={i} className="h-48 animate-pulse rounded-2xl border border-white/5 bg-white/[0.04]" />)}</div> :
          error && matches.length === 0 ? <div className="rounded-2xl border border-red-400/20 bg-red-400/[0.06] p-6 text-sm text-red-200">{error}<button type="button" onClick={() => loadMatches(true)} className="ml-3 font-bold underline">Try again</button></div> :
          visibleMatches.length ? <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{visibleMatches.map(match => <MatchCard key={match.id} match={match} onOpen={openMatch} onWatch={openWatch} />)}</div> :
          <div className="rounded-2xl border border-dashed border-white/10 bg-white/[0.025] px-6 py-14 text-center"><Trophy className="mx-auto h-8 w-8 text-slate-600" /><h3 className="mt-3 font-bold text-slate-200">No matches in this view</h3><p className="mt-1 text-sm text-slate-500">Try another filter or check back when fixtures are updated.</p></div>}

        <div className="mt-8 flex items-start gap-3 rounded-xl border border-white/[0.07] bg-white/[0.025] p-4 text-xs leading-5 text-slate-500"><Activity className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" /><p>Match information refreshes automatically. A Watch Match button appears only when the feed supplies a match-specific or direct playback source; we do not label a generic sports channel as the exact fixture.</p><ChevronRight className="mt-0.5 h-4 w-4 shrink-0" /></div>
      </main>
      <Footer />
    </div>
  );
}
