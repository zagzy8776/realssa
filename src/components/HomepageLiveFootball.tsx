import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Activity, PlayCircle, Radio, Trophy } from 'lucide-react';
import { apiUrl } from '@/lib/api-base';
import { normalizeFeedMatches, type FeedMatch } from '@/lib/sportsMatchNormalize';

export default function HomepageLiveFootball() {
  const [matches, setMatches] = useState<FeedMatch[]>([]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch(apiUrl('/api/sports/matches'), {
          headers: { Accept: 'application/json' },
          cache: 'no-store',
        });
        if (!response.ok) return;
        const payload = await response.json();
        if (!cancelled) {
          const live = normalizeFeedMatches(payload)
            .filter(match => match.isLive)
            .sort((a, b) => Number(b.directSources.length > 0 || !!b.exactEmbedUrl) - Number(a.directSources.length > 0 || !!a.exactEmbedUrl))
            .slice(0, 5);
          setMatches(live);
        }
      } catch {
        // Homepage news remains available if the independent sports feed is down.
      }
    };
    load();
    const timer = window.setInterval(load, 90_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, []);

  if (!matches.length) return null;

  return (
    <section aria-label="Live football" className="mx-auto my-5 max-w-screen-xl px-3 sm:px-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-red-500/10 text-red-400"><Radio className="h-4 w-4" /></span>
          <div className="min-w-0">
            <h2 className="text-base font-extrabold tracking-tight">Live football</h2>
            <p className="text-[11px] text-muted-foreground">Matches happening right now</p>
          </div>
          <span className="ml-1 inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2 py-1 text-[9px] font-extrabold uppercase tracking-wider text-red-400"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" /> Live</span>
        </div>
        <Link to="/sports" className="shrink-0 text-xs font-bold text-primary hover:underline">All football <span aria-hidden>→</span></Link>
      </div>
      <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-2 scrollbar-hide">
        {matches.map(match => {
          const playable = match.directSources.length > 0 || !!match.exactEmbedUrl;
          const handoff = {
            id: match.id, event: match.event, home: match.home, away: match.away,
            homeCrest: match.homeCrest, awayCrest: match.awayCrest,
            league: match.league, sport: match.sport, kickoff: match.kickoff,
          };
          // Broadcaster channel rows (Sky Sports F1, Willow, RedZone…) have no
          // home/away teams. Show them as a live channel card instead of fake
          // "Home — Away" placeholders.
          if (!match.home && !match.away) {
            return (
              <Link
                key={match.id}
                to={`/cinema?match=${encodeURIComponent(match.id)}`}
                state={{ sportsMatch: handoff }}
                className="group relative w-[min(78vw,300px)] shrink-0 snap-start overflow-hidden rounded-2xl border border-border bg-card p-4 transition duration-200 hover:-translate-y-0.5 hover:border-primary/50 hover:shadow-lg"
              >
                <div className="relative mb-4 flex items-center justify-between gap-2">
                  <span className="truncate text-[10px] font-bold uppercase tracking-[0.13em] text-muted-foreground">{match.sport || 'Live'}</span>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-red-500/10 px-2 py-1 text-[9px] font-extrabold uppercase text-red-500"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />Live</span>
                </div>
                <div className="relative flex flex-col items-center justify-center gap-2 px-2 py-4 text-center">
                  <PlayCircle className="h-10 w-10 text-red-500" />
                  <span className="line-clamp-2 text-sm font-extrabold">{match.event || match.league || match.sport || 'Live channel'}</span>
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{match.league || match.sport || 'Live channel'}</span>
                </div>
                <div className="relative mt-4 flex items-center justify-between border-t border-border pt-3">
                  <span className="inline-flex items-center gap-1.5 text-[10px] text-muted-foreground"><Activity className="h-3 w-3" /> Match centre</span>
                  <span className={`inline-flex items-center gap-1.5 text-[11px] font-extrabold ${playable ? 'text-primary' : 'text-muted-foreground'}`}>{playable ? <><PlayCircle className="h-4 w-4" /> Watch</> : 'Follow match'}</span>
                </div>
              </Link>
            );
          }
          return (
            <Link
              key={match.id}
              to={`/cinema?match=${encodeURIComponent(match.id)}`}
              state={{ sportsMatch: handoff }}
              className="group relative w-[min(78vw,300px)] shrink-0 snap-start overflow-hidden rounded-2xl border border-border bg-card p-4 transition duration-200 hover:-translate-y-0.5 hover:border-primary/50 hover:shadow-lg"
            >
              <div className="pointer-events-none absolute inset-0 bg-gradient-to-br from-red-500/10 via-transparent to-primary/10" />
              <div className="relative mb-4 flex items-center justify-between gap-2">
                <span className="truncate text-[10px] font-bold uppercase tracking-[0.13em] text-muted-foreground">{match.league || match.sport || 'Football'}</span>
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-red-500/10 px-2 py-1 text-[9px] font-extrabold uppercase text-red-500"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />{match.liveDetail || 'Live'}</span>
              </div>
              <div className="relative flex items-center gap-2">
                <div className="flex min-w-0 flex-1 flex-col items-center gap-2 text-center">
                  {match.homeCrest ? <img src={match.homeCrest} alt="" className="h-9 w-9 object-contain" loading="lazy" /> : <Trophy className="h-8 w-8 text-muted-foreground" />}
                  <span className="line-clamp-2 text-xs font-bold">{match.home || match.event || 'Home'}</span>
                </div>
                <div className="min-w-[74px] text-center">
                  <span className="block font-mono text-2xl font-black tabular-nums">{match.score || '—'}</span>
                  <span className="mt-1 block text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">Score</span>
                </div>
                <div className="flex min-w-0 flex-1 flex-col items-center gap-2 text-center">
                  {match.awayCrest ? <img src={match.awayCrest} alt="" className="h-9 w-9 object-contain" loading="lazy" /> : <Trophy className="h-8 w-8 text-muted-foreground" />}
                  <span className="line-clamp-2 text-xs font-bold">{match.away || 'Away'}</span>
                </div>
              </div>
              <div className="relative mt-4 flex items-center justify-between border-t border-border pt-3">
                <span className="inline-flex items-center gap-1.5 text-[10px] text-muted-foreground"><Activity className="h-3 w-3" /> Match centre</span>
                <span className={`inline-flex items-center gap-1.5 text-[11px] font-extrabold ${playable ? 'text-primary' : 'text-muted-foreground'}`}>{playable ? <><PlayCircle className="h-4 w-4" /> Watch</> : 'Follow match'}</span>
              </div>
            </Link>
          );
        })}
      </div>
    </section>
  );
}
