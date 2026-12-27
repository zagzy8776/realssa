import { useMemo } from 'react';
import { Clock, MapPin, PlayCircle, Clapperboard, Trophy, Radio } from 'lucide-react';
import CrestImage from '@/components/CrestImage';
import type { FeedMatch } from '@/lib/sportsMatchNormalize';

/**
 * MatchRow — the Google-style "stacked row" fixture lineup.
 *
 * ONE compact horizontal row per match, rendered identically across the Sports
 * page, homepage rails, TV "What's On Now" strip and CinemaHub sports tab.
 * Pure presentation layer: consumes the same FeedMatch objects that
 * sportsMatchNormalize.ts produces and fires the same onOpen/onWatch/
 * onHighlights handlers the old cards used. The crawl/resolve pipeline is
 * untouched, so the design can never be destructed by the data.
 */

export type MatchRowVariant = 'default' | 'compact' | 'broadcast';

export interface MatchRowProps {
  match: FeedMatch;
  onOpen?: (match: FeedMatch) => void;
  onWatch?: (match: FeedMatch) => void;
  onHighlights?: (match: FeedMatch) => void;
  variant?: MatchRowVariant;
  showLeagueHeader?: boolean;
}

function formatKickoff(value: string, fallback: string): string {
  if (!value) return fallback || 'Kick-off time TBC';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback || 'Kick-off time TBC';
  return date.toLocaleString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short',
    hour: '2-digit', minute: '2-digit',
  });
}

function formatKickoffShort(value: string, fallback: string): string {
  if (!value) return fallback || 'TBC';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback || 'TBC';
  const clock = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const matchDay = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const diffDays = Math.round((matchDay.getTime() - today.getTime()) / 86400000);
  if (diffDays === 0) return `Today ${clock}`;
  if (diffDays === 1) return `Tomorrow ${clock}`;
  return date.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

function TeamCrest({ crest, name, size }: { crest?: string | null; name: string; size: 'sm' | 'md' }) {
  const box = size === 'md' ? 'h-10 w-10' : 'h-8 w-8';
  const letter = (name || '?').trim().charAt(0).toUpperCase();
  if (crest) {
    return (
      <div className={`${box} shrink-0 overflow-hidden rounded-xl border border-white/10 bg-white/[0.06]`}>
        <CrestImage src={crest} imgClassName="h-full w-full object-contain" iconClassName="h-full w-full p-1.5 text-slate-500" />
      </div>
    );
  }
  return (
    <div className={`${box} flex shrink-0 items-center justify-center rounded-xl border border-amber-500/25 bg-amber-500/10 text-[11px] font-black text-amber-500 select-none`}>
      {letter}
    </div>
  );
}

export default function MatchRow({ match, onOpen, onWatch, onHighlights, variant = 'default', showLeagueHeader = false }: MatchRowProps) {
  const live = match.isLive;
  const finished = match.status === 'finished';
  const cancelled = match.status === 'cancelled';
  const isChannel = !match.home && !match.away;
  const compact = variant === 'compact';

  const score = useMemo(() => {
    if (!match.score || match.score === 'vs') return live || finished ? '—' : 'VS';
    return match.score;
  }, [match.score, live, finished]);

  // A Watch button only appears when the feed supplies a match-specific or
  // direct playback source (same rule the old cards used).
  const canWatch = (live || finished || !!match.directSources.length || !!match.exactEmbedUrl)
    && (match.directSources.length > 0 || !!match.exactEmbedUrl);

  const handleActivate = () => {
    if (finished && onHighlights) { onHighlights(match); return; }
    if (onWatch) { onWatch(match); return; }
    if (onOpen) onOpen(match);
  };

  return (
    <article
      role="button"
      tabIndex={0}
      data-match-id={match.id}
      onClick={handleActivate}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleActivate(); } }}
      className={`group relative cursor-pointer overflow-hidden rounded-2xl border border-white/[0.09] bg-[#111827] transition duration-200 hover:-translate-y-0.5 hover:border-amber-400/40 hover:shadow-xl hover:shadow-black/20 ${compact ? 'p-3' : 'p-4'}`}
    >
      {showLeagueHeader && (
        <div className="mb-2 flex items-center gap-1.5 text-[10px] font-black uppercase tracking-[0.14em] text-slate-500">
          <Trophy className="h-3 w-3 text-amber-500" />
          <span className="truncate">{match.league || match.sport || 'Football'}</span>
        </div>
      )}

      {/* Top banner: league/sport + status pill */}
      <div className="mb-3 flex items-center justify-between gap-2">
        {!showLeagueHeader ? (
          <div className="min-w-0 truncate text-[10px] font-bold uppercase tracking-[0.13em] text-slate-400">
            {match.league || match.sport || 'Football'}
          </div>
        ) : (
          <span className="text-[10px] font-bold uppercase tracking-[0.13em] text-slate-400">{match.sport || ''}</span>
        )}

        {live ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-red-500/10 px-2.5 py-1 text-[9px] font-extrabold uppercase tracking-wider text-red-300">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-400" />
            Live {match.liveDetail || ''}
          </span>
        ) : finished ? (
          <span className="shrink-0 rounded-full bg-white/[0.06] px-2.5 py-1 text-[9px] font-extrabold uppercase tracking-wider text-slate-400">
            Full time{match.score ? ` · ${match.score}` : ''}
          </span>
        ) : cancelled ? (
          <span className="shrink-0 rounded-full bg-white/[0.06] px-2.5 py-1 text-[9px] font-extrabold uppercase tracking-wider text-slate-500">Cancelled</span>
        ) : (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-400/10 px-2.5 py-1 text-[9px] font-extrabold uppercase tracking-wider text-amber-200">
            <Clock className="h-2.5 w-2.5" />
            {formatKickoffShort(match.kickoff, match.time)}
          </span>
        )}
      </div>

      {/* Scoreboard body */}
      {isChannel ? (
        <div className="flex items-center gap-3 py-1">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-red-500/10 text-red-400">
            <Radio className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <span className="line-clamp-2 text-sm font-extrabold text-white">{match.event || match.league || match.sport || 'Live channel'}</span>
            <span className="mt-0.5 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">{match.league || match.sport || 'Live channel'}</span>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2 sm:gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <TeamCrest crest={match.homeCrest} name={match.home} size={compact ? 'sm' : 'md'} />
            <span className="truncate text-sm font-bold text-white sm:text-[15px]">{match.home || match.event || 'Home'}</span>
          </div>
          <div className="min-w-[64px] shrink-0 text-center sm:min-w-[76px]">
            <div className={`font-mono font-black tabular-nums tracking-tight ${live ? 'text-2xl text-white sm:text-3xl' : finished ? 'text-xl text-slate-300 sm:text-2xl' : 'text-lg text-slate-400 sm:text-xl'}`}>
              {live || finished ? score : 'VS'}
            </div>
            {!live && !finished && (
              <div className="mt-0.5 text-[9px] font-medium uppercase tracking-wider text-slate-500">{match.time || 'Kick-off'}</div>
            )}
          </div>
          <div className="flex min-w-0 flex-1 flex-row-reverse items-center gap-2.5 text-right">
            <TeamCrest crest={match.awayCrest} name={match.away} size={compact ? 'sm' : 'md'} />
            <span className="truncate text-sm font-bold text-white sm:text-[15px]">{match.away || 'Away'}</span>
          </div>
        </div>
      )}

      {/* Footer: meta + action */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.07] pt-3">
        <div className="flex min-w-0 items-center gap-2 text-[11px] text-slate-400">
          {match.liveConfidence?.exact && match.directSources?.length ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-emerald-400">● ✓ Exact match feed</span>
          ) : match.directSources?.length ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-emerald-500">● Direct stream available</span>
          ) : match.venue ? (
            <><MapPin className="h-3 w-3 shrink-0 text-slate-500" /><span className="truncate">{match.venue}</span></>
          ) : live ? (
            <><Radio className="h-3 w-3 shrink-0 text-red-400" /><span className="truncate">{match.liveDetail || 'In progress'}</span></>
          ) : finished ? (
            <span className="truncate">Match completed</span>
          ) : (
            <><Clock className="h-3 w-3 shrink-0" /><span className="truncate">{formatKickoff(match.kickoff, match.time)}</span></>
          )}
        </div>

        {finished ? (
          onHighlights ? (
            <button type="button" onClick={(e) => { e.stopPropagation(); onHighlights(match); }} className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500 px-3.5 py-1.5 text-[11px] font-extrabold text-slate-950 transition hover:bg-emerald-400 active:scale-95">
              <Clapperboard className="h-3.5 w-3.5" /> Highlights
            </button>
          ) : (
            <span className="text-[11px] font-semibold text-slate-500">Match centre</span>
          )
        ) : canWatch ? (
          <button type="button" onClick={(e) => { e.stopPropagation(); (onWatch || onOpen)?.(match); }} className="inline-flex items-center gap-1.5 rounded-full bg-amber-400 px-3.5 py-1.5 text-[11px] font-extrabold text-slate-950 transition hover:bg-amber-300 active:scale-95">
            <PlayCircle className="h-3.5 w-3.5" /> {live ? 'Watch' : 'Watch match'}
          </button>
        ) : live ? (
          <span className="text-[11px] text-slate-500">Live coverage · stream unavailable</span>
        ) : (
          <span className="text-[11px] font-semibold text-slate-500">Follow</span>
        )}
      </div>
    </article>
  );
}
