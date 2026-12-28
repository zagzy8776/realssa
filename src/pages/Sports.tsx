import { apiUrl } from '@/lib/api-base';
import { normalizeFeedMatches, type FeedMatch } from '@/lib/sportsMatchNormalize';
import { buildFixtureLadder, countdownLabel, RUNG_HEADING } from '@/lib/sportsLadder';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Trophy, PlayCircle, RefreshCw, CalendarDays, Flame, Clock,
  Search, Radio, ChevronRight, ShieldCheck, Activity
} from 'lucide-react';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import SEO from '@/components/SEO';
import MatchRow from '@/components/MatchRow';
import MatchCard from '@/components/MatchCard';
import { useNavigate } from 'react-router-dom';

type MatchFilter = 'all' | 'live' | 'upcoming' | 'results';

interface StandingRow {
  position?: number; team?: string; teamCrest?: string | null;
  played?: number; won?: number; drawn?: number; lost?: number;
  gf?: number; ga?: number; gd?: number; points?: number;
}
interface LeagueTable { league_slug: string; standings: StandingRow[]; }
interface SportsArticle {
  id?: string | number; title?: string; excerpt?: string; image?: string;
  externalLink?: string; external_link?: string; author?: string; source_name?: string;
  date?: string; published_at?: string; category?: string;
}


function formatKickoff(value: string, fallback: string) {
  if (!value) return fallback || 'Kick-off time TBC';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback || 'Kick-off time TBC';
  return date.toLocaleString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short',
    hour: '2-digit', minute: '2-digit',
  });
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
  // Rung 5 of the ladder: always shown under the fixtures.
  const [leagues, setLeagues] = useState<LeagueTable[]>([]);
  const [articles, setArticles] = useState<SportsArticle[]>([]);
  const [now, setNow] = useState<Date>(() => new Date());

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

  // League tables (cached server-side) + latest sports articles — the two
  // things the page ALWAYS shows, so it is never empty even at 3am.
  const loadSupporting = useCallback(async () => {
    try {
      const res = await fetch(apiUrl('/api/sports/standings'), { headers: { Accept: 'application/json' } });
      if (res.ok) {
        const data = await res.json();
        setLeagues(Array.isArray(data?.leagues) ? data.leagues : []);
      }
    } catch { /* best-effort */ }
    try {
      const res = await fetch(apiUrl('/api/news/sports?limit=6'), { headers: { Accept: 'application/json' } });
      if (res.ok) {
        const data = await res.json();
        const list = Array.isArray(data) ? data : (Array.isArray(data?.articles) ? data.articles : []);
        setArticles(list.slice(0, 6));
      }
    } catch { /* best-effort */ }
  }, []);

  useEffect(() => {
    loadMatches();
    loadSupporting();
    const timer = window.setInterval(() => loadMatches(), 60_000);
    // Tick the countdown every 30s so "in 45m" stays honest.
    const ticker = window.setInterval(() => setNow(new Date()), 30_000);
    return () => { window.clearInterval(timer); window.clearInterval(ticker); };
  }, [loadMatches, loadSupporting]);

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

  // ── The fixture ladder (empty-page-at-3am fix) ──
  // Live → today's next kickoff → tomorrow → yesterday's results. The first
  // rung with any match becomes the hero + lineup; the page never collapses to
  // a "check back later" box just because nothing is live.
  const ladder = useMemo(() => buildFixtureLadder(matches, now), [matches, now]);
  const featuredMatch = ladder.fixture;
  const rungHeading = ladder.rung ? RUNG_HEADING[ladder.rung] : '';

  // The lineup for the active rung (hero excluded so it is not rendered twice).
  const lineupMatches = useMemo(() => {
    if (filter === 'all') return ladder.rest;
    return visibleMatches.filter(m => !featuredMatch || m.id !== featuredMatch.id);
  }, [ladder.rest, visibleMatches, filter, featuredMatch]);

  // ── Google/FlashScore-style league grouping ──
  // Consecutive runs of the same league are grouped under a sticky header so a
  // big match day stays scannable. Only groups with 2+ matches get a header —
  // a lone match would just add noise. `showLeagueHeader` is false for the
  // first row of each group (the header already names the league).
  const groupedMatches = useMemo(() => {
    const groups: { league: string; matches: FeedMatch[] }[] = [];
    for (const match of lineupMatches) {
      const key = (match.league || match.sport || 'Football').trim();
      const last = groups[groups.length - 1];
      if (last && last.league === key) last.matches.push(match);
      else groups.push({ league: key, matches: [match] });
    }
    return groups;
  }, [lineupMatches]);

  // The page is only truly empty when every rung AND the supporting sections
  // (league tables + articles) are dry.
  const hasSupporting = leagues.length > 0 || articles.length > 0;
  const hasAnyFixture = !!ladder.fixture || lineupMatches.length > 0;

  const openMatch = (match: FeedMatch) => {
    navigate(`/sports/match/${encodeURIComponent(match.id)}`, {
      state: { feedMatch: match },
    });
  };

  const openWatch = (match: FeedMatch) => {
    navigate(`/tv?matchId=${encodeURIComponent(match.id)}`, {
      state: { tvMatch: {
        id: match.id, event: match.event, home: match.home, away: match.away,
        homeCrest: match.homeCrest, awayCrest: match.awayCrest,
        league: match.league, sport: match.sport, kickoff: match.kickoff,
        exactEmbedUrl: match.exactEmbedUrl,
        directSources: match.directSources,
        isLive: match.isLive,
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

        <div className="mb-4 flex items-center justify-between gap-3"><h2 className="text-lg font-extrabold tracking-tight">{filter === 'all' ? (rungHeading || 'Match centre') : filter === 'live' ? 'Live matches' : filter === 'upcoming' ? 'Upcoming fixtures' : 'Recent results'}</h2><span className="text-[11px] text-slate-500">{lastUpdated ? `Updated ${lastUpdated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'Connecting to live feed'}</span></div>


        {loading ? <div className="space-y-3">{[1,2,3,4,5].map(i => <div key={i} className="h-28 animate-pulse rounded-2xl border border-white/5 bg-white/[0.04]" />)}</div> :
          (hasAnyFixture || (error && matches.length === 0)) ? (
            // ── Google-style stacked lineup driven by the fixture ladder ──
            // Tier 1: the rung's hero renders as the big MatchCard (with a
            // countdown when it's a fixture, not a live match).
            // Tier 2: the rest render as compact MatchRow stacked rows,
            // grouped under league headers when 2+ matches share a competition.
            <div className="space-y-6">
              {featuredMatch && (
                <div className="space-y-2">
                  {ladder.rung && ladder.rung !== 'live' && featuredMatch.kickoff && (
                    <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.16em] text-amber-300">
                      <Clock className="h-3.5 w-3.5" />
                      {rungHeading}
                      <span className="rounded-full bg-amber-300/10 px-2 py-0.5 text-[10px] text-amber-200">
                        {countdownLabel(featuredMatch.kickoff, now)}
                      </span>
                    </div>
                  )}
                  <MatchCard
                    match={featuredMatch}
                    onOpen={openMatch}
                    onWatch={openWatch}
                  />
                </div>
              )}
              {groupedMatches.map((group, gi) => (
                <div key={`${group.league}-${gi}`} className="space-y-3">
                  {group.matches.length > 1 && (
                    <div className="sticky top-0 z-10 -mx-1 flex items-center gap-2 bg-[#080d17]/95 px-1 py-1.5 text-[11px] font-black uppercase tracking-[0.16em] text-slate-400 backdrop-blur">
                      <Trophy className="h-3.5 w-3.5 text-amber-400" />
                      <span className="truncate">{group.league}</span>
                      <span className="ml-auto shrink-0 rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] font-bold text-slate-400">{group.matches.length}</span>
                    </div>
                  )}
                  <div className="space-y-3">
                    {group.matches.map(match => (
                      <MatchRow
                        key={match.id}
                        match={match}
                        onOpen={openMatch}
                        onWatch={openWatch}
                        showLeagueHeader={false}
                      />
                    ))}
                  </div>
                </div>
              ))}
              {error && matches.length === 0 && (
                <div className="rounded-2xl border border-red-400/20 bg-red-400/[0.06] p-6 text-sm text-red-200">{error}<button type="button" onClick={() => loadMatches(true)} className="ml-3 font-bold underline">Try again</button></div>
              )}
            </div>
          ) : null}

        {/* ── Rung 5: ALWAYS shown under the fixtures ── */}
        {(leagues.length > 0 || articles.length > 0) && (
          <div className="mt-10 space-y-10">
            {leagues.length > 0 && (
              <section>
                <div className="mb-4 flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-amber-400" />
                  <h2 className="text-lg font-extrabold tracking-tight">League tables</h2>
                </div>
                <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
                  {leagues.slice(0, 6).map(league => (
                    <div key={league.league_slug} className="overflow-hidden rounded-2xl border border-white/10 bg-white/[0.03]">
                      <div className="flex items-center gap-2 border-b border-white/[0.07] px-4 py-2.5 text-[11px] font-black uppercase tracking-[0.14em] text-slate-300">
                        <Trophy className="h-3.5 w-3.5 text-amber-400" />
                        <span className="truncate">{league.league_slug.replace(/-/g, ' ')}</span>
                      </div>
                      <table className="w-full text-xs">
                        <thead className="text-[10px] uppercase tracking-wider text-slate-500">
                          <tr>
                            <th className="px-3 py-1.5 text-left">#</th>
                            <th className="px-2 py-1.5 text-left">Team</th>
                            <th className="px-2 py-1.5 text-center">P</th>
                            <th className="px-3 py-1.5 text-right">Pts</th>
                          </tr>
                        </thead>
                        <tbody>
                          {league.standings.slice(0, 8).map((row, i) => (
                            <tr key={`${league.league_slug}-${row.team ?? i}`} className="border-t border-white/[0.05]">
                              <td className="px-3 py-1.5 text-slate-500">{row.position ?? i + 1}</td>
                              <td className="px-2 py-1.5 font-semibold text-slate-200 truncate max-w-[9rem]">{row.team ?? '—'}</td>
                              <td className="px-2 py-1.5 text-center text-slate-400">{row.played ?? 0}</td>
                              <td className="px-3 py-1.5 text-right font-bold tabular-nums text-amber-300">{row.points ?? 0}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {articles.length > 0 && (
              <section>
                <div className="mb-4 flex items-center gap-2">
                  <Activity className="h-4 w-4 text-amber-400" />
                  <h2 className="text-lg font-extrabold tracking-tight">Latest sports stories</h2>
                </div>
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {articles.slice(0, 6).map((a, i) => {
                    const link = a.externalLink || a.external_link || '#';
                    return (
                      <a
                        key={a.id ?? i}
                        href={link}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="group flex flex-col overflow-hidden rounded-2xl border border-white/10 bg-white/[0.03] transition hover:border-amber-400/40"
                      >
                        {a.image && (
                          <div className="aspect-video w-full overflow-hidden bg-white/[0.04]">
                            <img src={a.image} alt="" loading="lazy" className="h-full w-full object-cover transition duration-300 group-hover:scale-105" />
                          </div>
                        )}
                        <div className="flex flex-1 flex-col gap-1 p-4">
                          <h3 className="line-clamp-2 text-sm font-bold leading-snug text-slate-100 group-hover:text-amber-200">{a.title || 'Sports update'}</h3>
                          <span className="mt-auto text-[11px] text-slate-500">RealSSA Sports</span>
                        </div>
                      </a>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        )}

        {/* The empty state only appears when every fixture rung AND the
            supporting sections are dry. */}
        {!loading && !hasAnyFixture && !hasSupporting && (
          <div className="mt-8 rounded-2xl border border-dashed border-white/10 bg-white/[0.025] px-6 py-14 text-center"><Trophy className="mx-auto h-8 w-8 text-slate-600" /><h3 className="mt-3 font-bold text-slate-200">No matches in this view</h3><p className="mt-1 text-sm text-slate-500">Try another filter or check back when fixtures are updated.</p></div>
        )}

        <div className="mt-8 flex items-start gap-3 rounded-xl border border-white/[0.07] bg-white/[0.025] p-4 text-xs leading-5 text-slate-500"><Activity className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" /><p>Match information refreshes automatically. A Watch Match button appears only when the feed supplies a match-specific or direct playback source; we do not label a generic sports channel as the exact fixture.</p><ChevronRight className="mt-0.5 h-4 w-4 shrink-0" /></div>
      </main>
      <Footer />
    </div>
  );
}
