import { Clock, MapPin, PlayCircle, Radio, Trophy } from 'lucide-react';
import CrestImage from '@/components/CrestImage';
import type { FeedMatch } from '@/lib/sportsMatchNormalize';

/**
 * MatchCard — Google-style "hero" match card (Tier 1 of the Google lineup).
 * Big crests, prominent score, league header, kickoff/live status.
 * Pure presentation — same FeedMatch, same handlers as MatchRow.
 */

export interface MatchCardProps {
  match: FeedMatch;
  onOpen?: (match: FeedMatch) => void;
  onWatch?: (match: FeedMatch) => void;
  onHighlights?: (match: FeedMatch) => void;
}

function fmtKickoff(value: string): string {
  if (!value) return 'Kick-off TBC';
  const d = new Date(value);
  if (isNaN(d.getTime())) return 'Kick-off TBC';
  return d.toLocaleString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short',
    hour: '2-digit', minute: '2-digit',
  });
}

export default function MatchCard({ match, onOpen, onWatch, onHighlights }: MatchCardProps) {
  const live = match.isLive;
  const finished = match.status === 'finished';
  const score = match.score || '—';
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
      className="group relative cursor-pointer overflow-hidden rounded-3xl border border-white/[0.09] bg-gradient-to-br from-[#131c2e] via-[#0f1626] to-[#111827] transition duration-300 hover:-translate-y-1 hover:border-amber-400/40 hover:shadow-2xl hover:shadow-black/30"
    >
      {/* League + status header */}
      <div className="flex items-center justify-between gap-3 border-b border-white/[0.07] px-5 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <Trophy className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span className="truncate text-[11px] font-bold uppercase tracking-[0.14em] text-slate-400">
            {match.league || match.sport || 'Football'}
          </span>
        </div>
        {live ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-red-500/10 px-3 py-1 text-[10px] font-extrabold uppercase tracking-wider text-red-300">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-400" />
            Live {match.liveDetail || ''}
          </span>
        ) : finished ? (
          <span className="shrink-0 rounded-full bg-white/[0.06] px-3 py-1 text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Full time</span>
        ) : (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-400/10 px-3 py-1 text-[10px] font-extrabold uppercase tracking-wider text-amber-200">
            <Clock className="h-3 w-3" />{fmtKickoff(match.kickoff)}
          </span>
        )}
      </div>

      {/* Big scoreboard body */}
      <div className="px-5 py-7">
        <div className="flex items-center gap-3 sm:gap-5">
          <div className="flex min-w-0 flex-1 flex-col items-center gap-3 text-center">
            <div className="flex h-16 w-16 items-center justify-center overflow-hidden rounded-2xl border border-white/10 bg-white/[0.06] sm:h-20 sm:w-20">
              <CrestImage src={match.homeCrest} imgClassName="h-full w-full object-contain p-2" iconClassName="h-8 w-8 text-slate-500" />
            </div>
            <span className="line-clamp-2 text-sm font-extrabold text-white sm:text-base">{match.home || match.event || 'Home'}</span>
          </div>
          <div className="min-w-[88px] shrink-0 text-center">
            <div className={`font-mono font-black tabular-nums tracking-tight ${live ? 'text-4xl text-white sm:text-5xl' : finished ? 'text-3xl text-slate-300 sm:text-4xl' : 'text-2xl text-slate-400 sm:text-3xl'}`}>
              {live || finished ? score : 'VS'}
            </div>
            {!live && !finished && <div className="mt-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">{match.time || 'Kick-off'}</div>}
          </div>
          <div className="flex min-w-0 flex-1 flex-col items-center gap-3 text-center">
            <div className="flex h-16 w-16 items-center justify-center overflow-hidden rounded-2xl border border-white/10 bg-white/[0.06] sm:h-20 sm:w-20">
              <CrestImage src={match.awayCrest} imgClassName="h-full w-full object-contain p-2" iconClassName="h-8 w-8 text-slate-500" />
            </div>
            <span className="line-clamp-2 text-sm font-extrabold text-white sm:text-base">{match.away || 'Away'}</span>
          </div>
        </div>
      </div>

      {/* Footer: meta + action */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.07] px-5 py-3">
        <div className="flex min-w-0 items-center gap-2 text-xs text-slate-400">
          {match.venue ? (
            <><MapPin className="h-3.5 w-3.5 shrink-0 text-slate-500" /><span className="truncate">{match.venue}</span></>
          ) : live ? (
            <><Radio className="h-3.5 w-3.5 shrink-0 text-red-400" /><span className="truncate">{match.liveDetail || 'In progress'}</span></>
          ) : finished ? (
            <span className="truncate">Match completed</span>
          ) : (
            <><Clock className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{fmtKickoff(match.kickoff)}</span></>
          )}
        </div>
        {finished ? (
          onHighlights ? (
            <button type="button" onClick={(e) => { e.stopPropagation(); onHighlights(match); }} className="inline-flex items-center gap-2 rounded-full bg-emerald-500 px-4 py-2 text-xs font-extrabold text-slate-950 transition hover:bg-emerald-400 active:scale-95">
              <PlayCircle className="h-4 w-4" /> Highlights
            </button>
          ) : (
            <span className="text-[11px] font-semibold text-slate-500">Match centre</span>
          )
        ) : canWatch ? (
          <button type="button" onClick={(e) => { e.stopPropagation(); (onWatch || onOpen)?.(match); }} className="inline-flex items-center gap-2 rounded-full bg-amber-400 px-4 py-2 text-xs font-extrabold text-slate-950 transition hover:bg-amber-300 active:scale-95">
            <PlayCircle className="h-4 w-4" /> {live ? 'Watch match' : 'Watch'}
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
