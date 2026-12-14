import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  Clock,
  MapPin,
  PlayCircle,
  RefreshCw,
  Shield,
  Trophy,
} from 'lucide-react';
import CrestImage from '@/components/CrestImage';
import {
  formatMatchDate,
  ratingTone,
  statusLabel,
} from '@/lib/matchCentre';
import type {
  BenchPlayer,
  MatchCentreDetail,
  MatchTab,
  PitchPlayer,
  TimelineEvent,
  TimelineKind,
} from '@/types/matchCentre';

const TABS: { id: MatchTab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'lineups', label: 'Lineups' },
  { id: 'stats', label: 'Stats' },
  { id: 'table', label: 'Table' },
];

function eventIcon(kind: TimelineKind): string {
  switch (kind) {
    case 'goal':
    case 'penalty':
    case 'own_goal':
      return '⚽';
    case 'yellow':
      return '🟨';
    case 'red':
      return '🟥';
    case 'sub':
      return '🔄';
    case 'ht':
    case 'ft':
      return '⏱';
    case 'var':
      return '📺';
    default:
      return '•';
  }
}

function PlayerChip({
  player,
  compact,
}: {
  player: PitchPlayer;
  compact?: boolean;
}) {
  const rating = player.rating;
  return (
    <div
      className="absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center"
      style={{ left: `${player.x}%`, top: `${player.y}%` }}
    >
      <div className="relative">
        <div
          className={`overflow-hidden rounded-full border-2 border-white/20 bg-slate-800 shadow-lg ${
            compact ? 'h-9 w-9' : 'h-11 w-11'
          }`}
        >
          {player.photo ? (
            <img src={player.photo} alt="" className="h-full w-full object-cover" loading="lazy" />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-[10px] font-bold text-slate-400">
              {player.number ?? '?'}
            </div>
          )}
        </div>
        {rating != null && (
          <span
            className={`absolute -bottom-1 left-1/2 -translate-x-1/2 rounded px-1 text-[9px] font-extrabold tabular-nums shadow ${
              ratingTone(rating)
            }`}
          >
            {rating.toFixed(1)}
          </span>
        )}
        {player.events?.includes('goal') && (
          <span className="absolute -right-1 -top-1 text-[11px]">⚽</span>
        )}
        {player.events?.includes('yc') && (
          <span className="absolute -left-1 top-0 h-2.5 w-2 rounded-sm bg-amber-400" />
        )}
        {player.events?.includes('rc') && (
          <span className="absolute -left-1 top-0 h-2.5 w-2 rounded-sm bg-red-500" />
        )}
        {player.events?.includes('sub_out') && (
          <span className="absolute -right-2 top-0 text-[10px] text-red-400">↓</span>
        )}
      </div>
      <span
        className={`mt-1.5 max-w-[72px] truncate text-center font-semibold text-white/90 ${
          compact ? 'text-[9px]' : 'text-[10px]'
        }`}
      >
        {player.number != null ? `${player.number} ` : ''}
        {player.name}
      </span>
    </div>
  );
}

function PitchHalf({
  players,
  formation,
  teamName,
  crest,
  side,
}: {
  players: PitchPlayer[];
  formation: string;
  teamName: string;
  crest?: string;
  side: 'home' | 'away';
}) {
  return (
    <div className="relative">
      <div className="mb-2 flex items-center justify-between px-1">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center overflow-hidden rounded-md bg-white/10">
            <CrestImage src={crest} imgClassName="h-5 w-5 object-contain" iconClassName="h-3.5 w-3.5 text-slate-400" />
          </div>
          <span className="truncate text-xs font-bold text-white">{teamName}</span>
        </div>
        <span className="rounded-full bg-emerald-900/60 px-2 py-0.5 text-[10px] font-bold text-emerald-300">
          {formation}
        </span>
      </div>
      <div
        className={`relative overflow-hidden rounded-xl border border-emerald-500/20 ${
          side === 'home' ? 'rounded-b-none' : 'rounded-t-none'
        }`}
        style={{
          height: 280,
          background:
            side === 'home'
              ? 'linear-gradient(180deg, #14532d 0%, #166534 50%, #15803d 100%)'
              : 'linear-gradient(180deg, #15803d 0%, #166534 50%, #14532d 100%)',
        }}
      >
        {/* pitch markings */}
        <div className="pointer-events-none absolute inset-0 opacity-30">
          <div className="absolute left-1/2 top-0 h-full w-px -translate-x-1/2 bg-white/40" />
          <div className="absolute left-1/2 top-1/2 h-16 w-16 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/40" />
          {side === 'home' ? (
            <div className="absolute left-1/2 top-0 h-14 w-28 -translate-x-1/2 border border-t-0 border-white/40" />
          ) : (
            <div className="absolute bottom-0 left-1/2 h-14 w-28 -translate-x-1/2 border border-b-0 border-white/40" />
          )}
        </div>
        {players.map(p => (
          <PlayerChip key={p.id} player={p} />
        ))}
      </div>
    </div>
  );
}

function BenchColumn({
  title,
  crest,
  players,
}: {
  title: string;
  crest?: string;
  players: BenchPlayer[];
}) {
  if (!players.length) {
    return (
      <div className="rounded-xl border border-white/8 bg-white/[0.03] p-4 text-center text-xs text-slate-500">
        No bench data
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <div className="mb-2 flex items-center gap-2 px-1">
        <CrestImage src={crest} imgClassName="h-4 w-4 object-contain" iconClassName="h-3.5 w-3.5 text-slate-500" />
        <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">{title}</span>
      </div>
      {players.map(p => (
        <div
          key={p.id}
          className="flex items-center gap-3 rounded-xl border border-white/[0.06] bg-white/[0.03] px-3 py-2"
        >
          <div className="relative h-9 w-9 shrink-0 overflow-hidden rounded-full bg-slate-800">
            {p.photo ? (
              <img src={p.photo} alt="" className="h-full w-full object-cover" loading="lazy" />
            ) : (
              <div className="flex h-full w-full items-center justify-center text-[10px] font-bold text-slate-500">
                {p.number ?? '—'}
              </div>
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-white">{p.name}</div>
            {p.note && <div className="text-[10px] text-slate-500">{p.note}</div>}
          </div>
          {p.rating != null && (
            <span className={`rounded px-1.5 py-0.5 text-[10px] font-extrabold tabular-nums ${ratingTone(p.rating)}`}>
              {p.rating.toFixed(1)}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

function TimelineList({ events }: { events: TimelineEvent[] }) {
  if (!events.length) {
    return (
      <div className="rounded-2xl border border-dashed border-white/10 px-4 py-10 text-center text-sm text-slate-500">
        Timeline will appear as events are recorded.
      </div>
    );
  }
  return (
    <div className="relative space-y-0 pl-2">
      <div className="absolute bottom-2 left-[27px] top-2 w-px bg-white/10" />
      {events.map(ev => (
        <div key={ev.id} className="relative flex gap-3 py-3">
          <div className="z-[1] flex w-10 shrink-0 flex-col items-center">
            <span className="rounded-md bg-[#1a2332] px-1.5 py-0.5 text-[10px] font-bold tabular-nums text-slate-300">
              {ev.minute}
            </span>
            <span className="mt-1 text-sm">{eventIcon(ev.kind)}</span>
          </div>
          <div className="min-w-0 flex-1 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3 py-2.5">
            <div className="text-sm font-semibold text-white">{ev.title}</div>
            {ev.detail && <div className="mt-0.5 text-xs text-slate-400">{ev.detail}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}

export default function MatchCentreView({
  detail,
  loading,
  onRefresh,
}: {
  detail: MatchCentreDetail;
  loading?: boolean;
  onRefresh?: () => void;
}) {
  const navigate = useNavigate();
  const [tab, setTab] = useState<MatchTab>('overview');
  const isLive = detail.status === 'live';
  const isFinished = detail.status === 'finished';
  const label = statusLabel(detail);

  const scoreText = useMemo(() => {
    if (isLive || isFinished) return `${detail.home.score} – ${detail.away.score}`;
    return 'vs';
  }, [detail.home.score, detail.away.score, isLive, isFinished]);

  const openWatch = () => {
    navigate(`/cinema?match=${encodeURIComponent(detail.id)}`, {
      state: {
        sportsMatch: {
          id: detail.id,
          event: detail.eventTitle || `${detail.home.name} vs ${detail.away.name}`,
          home: detail.home.name,
          away: detail.away.name,
          homeCrest: detail.home.crest,
          awayCrest: detail.away.crest,
          league: detail.league,
          kickoff: detail.kickoff,
          exactEmbedUrl: detail.exactEmbedUrl,
        },
      },
    });
  };

  return (
    <div className="mx-auto w-full max-w-lg pb-24">
      {/* Sticky mini header */}
      <div className="sticky top-0 z-30 border-b border-white/10 bg-[#0b0f17]/95 px-3 py-2 backdrop-blur-md">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => navigate(-1)}
            className="flex h-9 w-9 items-center justify-center rounded-full bg-white/5 text-slate-300 transition hover:bg-white/10"
            aria-label="Back"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div className="flex min-w-0 flex-1 items-center justify-center gap-2">
            <CrestImage
              src={detail.home.crest}
              imgClassName="h-5 w-5 object-contain"
              iconClassName="h-4 w-4 text-slate-500"
            />
            <span className="font-mono text-sm font-black tabular-nums text-white">{scoreText}</span>
            <CrestImage
              src={detail.away.crest}
              imgClassName="h-5 w-5 object-contain"
              iconClassName="h-4 w-4 text-slate-500"
            />
          </div>
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              className="flex h-9 w-9 items-center justify-center rounded-full bg-white/5 text-slate-300 hover:bg-white/10"
              aria-label="Refresh"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          )}
        </div>
      </div>

      {/* League strip */}
      <div className="px-4 pt-4">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-400">
          <Trophy className="h-3.5 w-3.5 text-amber-400" />
          <span className="truncate">{detail.league}</span>
          <span className="text-slate-600">›</span>
        </div>
        {detail.matchday && (
          <p className="mt-1 text-[11px] text-slate-500">
            Regular Season · {detail.matchday}
          </p>
        )}
      </div>

      {/* Scoreboard */}
      <div className="px-4 pt-5">
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3">
          <div className="flex flex-col items-center text-center">
            <div className="mb-2 flex h-16 w-16 items-center justify-center overflow-hidden rounded-2xl border border-white/10 bg-white/[0.06] shadow-inner">
              <CrestImage
                src={detail.home.crest}
                imgClassName="h-12 w-12 object-contain"
                iconClassName="h-7 w-7 text-slate-500"
              />
            </div>
            <div className="text-sm font-bold leading-tight text-white">{detail.home.name}</div>
            {detail.home.position != null && (
              <span className="mt-1 rounded-full bg-white/5 px-2 py-0.5 text-[10px] font-semibold text-slate-400">
                {detail.home.position}
                {detail.home.position === 1 ? 'st' : detail.home.position === 2 ? 'nd' : detail.home.position === 3 ? 'rd' : 'th'}
              </span>
            )}
          </div>

          <div className="min-w-[100px] text-center">
            <div
              className={`font-mono text-4xl font-black tracking-tight tabular-nums ${
                isLive ? 'text-white' : 'text-slate-100'
              }`}
            >
              {isLive || isFinished ? (
                <>
                  <span>{detail.home.score}</span>
                  <span className="mx-1 text-slate-600">–</span>
                  <span>{detail.away.score}</span>
                </>
              ) : (
                <span className="text-2xl text-slate-400">VS</span>
              )}
            </div>
            <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-white/[0.06] px-2.5 py-1">
              {isLive && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />}
              <span
                className={`text-[11px] font-bold uppercase tracking-wider ${
                  isLive ? 'text-red-400' : 'text-slate-400'
                }`}
              >
                {label}
              </span>
            </div>
            {detail.kickoff && !isLive && (
              <div className="mt-1.5 text-[11px] text-slate-500">{formatMatchDate(detail.kickoff)}</div>
            )}
          </div>

          <div className="flex flex-col items-center text-center">
            <div className="mb-2 flex h-16 w-16 items-center justify-center overflow-hidden rounded-2xl border border-white/10 bg-white/[0.06] shadow-inner">
              <CrestImage
                src={detail.away.crest}
                imgClassName="h-12 w-12 object-contain"
                iconClassName="h-7 w-7 text-slate-500"
              />
            </div>
            <div className="text-sm font-bold leading-tight text-white">{detail.away.name}</div>
            {detail.away.position != null && (
              <span className="mt-1 rounded-full bg-white/5 px-2 py-0.5 text-[10px] font-semibold text-slate-400">
                {detail.away.position}
                {detail.away.position === 1 ? 'st' : detail.away.position === 2 ? 'nd' : detail.away.position === 3 ? 'rd' : 'th'}
              </span>
            )}
          </div>
        </div>

        {/* Scorers */}
        {detail.scorers.length > 0 && (
          <div className="mt-5 grid grid-cols-2 gap-3 rounded-2xl border border-white/[0.07] bg-white/[0.03] px-3 py-3">
            <div className="space-y-1">
              {detail.scorers
                .filter(s => s.team === 'home')
                .map((s, i) => (
                  <div key={`h-${i}`} className="text-[12px] leading-snug text-slate-300">
                    <span className="font-medium text-white/90">{s.name}</span>{' '}
                    <span className="text-slate-500">
                      {s.minute}
                      {s.ownGoal ? ' (OG)' : ''}
                      {s.penalty ? ' (P)' : ''}
                    </span>
                  </div>
                ))}
            </div>
            <div className="space-y-1 text-right">
              {detail.scorers
                .filter(s => s.team === 'away')
                .map((s, i) => (
                  <div key={`a-${i}`} className="text-[12px] leading-snug text-slate-300">
                    <span className="text-slate-500">
                      {s.minute}
                      {s.ownGoal ? ' (OG)' : ''}
                      {s.penalty ? ' (P)' : ''}
                    </span>{' '}
                    <span className="font-medium text-white/90">{s.name}</span>
                  </div>
                ))}
            </div>
          </div>
        )}

        {(detail.venue || detail.canWatch) && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
            {detail.venue ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-500">
                <MapPin className="h-3.5 w-3.5" />
                {detail.venue}
              </span>
            ) : (
              <span />
            )}
            {detail.canWatch && (
              <button
                type="button"
                onClick={openWatch}
                className="inline-flex items-center gap-1.5 rounded-full bg-amber-400 px-3.5 py-1.5 text-[11px] font-extrabold text-slate-950 transition hover:bg-amber-300"
              >
                <PlayCircle className="h-3.5 w-3.5" />
                Watch live
              </button>
            )}
          </div>
        )}
      </div>

      {/* Tabs */}
      <div className="mt-5 border-b border-white/10 px-2">
        <div className="flex gap-1 overflow-x-auto pb-px scrollbar-none">
          {TABS.map(t => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`shrink-0 rounded-t-lg px-3.5 py-2.5 text-[12px] font-bold transition ${
                tab === t.id
                  ? 'border border-b-0 border-white/15 bg-[#121826] text-white'
                  : 'text-slate-500 hover:text-slate-300'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <div className="px-4 pt-4">
        {tab === 'overview' && (
          <div className="space-y-4">
            {detail.photo?.url ? (
              <figure className="overflow-hidden rounded-2xl border border-white/10 bg-black/40">
                <img src={detail.photo.url} alt="" className="max-h-64 w-full object-cover" loading="lazy" />
                {detail.photo.caption && (
                  <figcaption className="px-3 py-2.5 text-[12px] leading-snug text-slate-300">
                    {detail.photo.caption}
                  </figcaption>
                )}
              </figure>
            ) : (
              <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-white/10 bg-white/[0.02] px-4 py-12 text-center">
                <Shield className="h-8 w-8 text-slate-600" />
                <p className="mt-3 text-sm font-semibold text-slate-300">Match overview</p>
                <p className="mt-1 max-w-xs text-xs text-slate-500">
                  {isFinished
                    ? 'Full-time report. Timeline and lineups update as feed data arrives.'
                    : isLive
                      ? 'Live coverage is active. Open Timeline for the event stream.'
                      : 'Fixture details will fill in closer to kick-off.'}
                </p>
              </div>
            )}

            {isFinished && (
              <div className="flex flex-col items-center gap-2 py-4">
                <Clock className="h-5 w-5 text-slate-500" />
                <span className="text-[11px] font-bold uppercase tracking-[0.2em] text-slate-500">
                  End of match
                </span>
              </div>
            )}

            <TimelineList events={detail.events.slice(0, 6)} />
          </div>
        )}

        {tab === 'timeline' && <TimelineList events={detail.events} />}

        {tab === 'lineups' && (
          <div className="space-y-4">
            {detail.lineups ? (
              <>
                <PitchHalf
                  side="home"
                  teamName={detail.home.name}
                  crest={detail.home.crest}
                  formation={detail.lineups.home.formation}
                  players={detail.lineups.home.starters}
                />
                <PitchHalf
                  side="away"
                  teamName={detail.away.name}
                  crest={detail.away.crest}
                  formation={detail.lineups.away.formation}
                  players={detail.lineups.away.starters}
                />
                <div className="pt-2">
                  <h3 className="mb-3 text-center text-xs font-bold uppercase tracking-[0.16em] text-slate-500">
                    Bench
                  </h3>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <BenchColumn
                      title={detail.home.name}
                      crest={detail.home.crest}
                      players={detail.lineups.home.bench}
                    />
                    <BenchColumn
                      title={detail.away.name}
                      crest={detail.away.crest}
                      players={detail.lineups.away.bench}
                    />
                  </div>
                </div>
              </>
            ) : (
              <div className="rounded-2xl border border-dashed border-white/10 px-4 py-12 text-center">
                <p className="text-sm font-semibold text-slate-300">Lineups not available yet</p>
                <p className="mt-1 text-xs text-slate-500">
                  When LiveScore / Flashscore lineups are linked to this fixture, the pitch and
                  ratings will render here.
                </p>
              </div>
            )}
          </div>
        )}

        {tab === 'stats' && (
          <div className="space-y-3">
            {detail.stats && detail.stats.length > 0 ? (
              detail.stats.map(row => {
                const total = Math.max(row.home + row.away, 1);
                const homePct = (row.home / total) * 100;
                const awayPct = (row.away / total) * 100;
                return (
                  <div key={row.label} className="rounded-xl border border-white/[0.06] bg-white/[0.03] px-3 py-3">
                    <div className="mb-2 flex items-center justify-between text-xs font-bold tabular-nums">
                      <span className="text-white">{row.home}</span>
                      <span className="font-semibold text-slate-400">{row.label}</span>
                      <span className="text-white">{row.away}</span>
                    </div>
                    <div className="flex h-1.5 overflow-hidden rounded-full bg-white/5">
                      <div className="rounded-l-full bg-sky-500" style={{ width: `${homePct}%` }} />
                      <div className="rounded-r-full bg-amber-400" style={{ width: `${awayPct}%` }} />
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="rounded-2xl border border-dashed border-white/10 px-4 py-12 text-center text-sm text-slate-500">
                Match stats will appear when the feed supplies them.
              </div>
            )}
          </div>
        )}

        {tab === 'table' && (
          <div>
            {detail.table && detail.table.length > 0 ? (
              <div className="overflow-hidden rounded-2xl border border-white/10">
                <div className="grid grid-cols-[2rem_1fr_2rem_2.5rem_2.5rem] gap-1 border-b border-white/10 bg-white/[0.04] px-3 py-2 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                  <span>#</span>
                  <span>Team</span>
                  <span className="text-right">P</span>
                  <span className="text-right">GD</span>
                  <span className="text-right">Pts</span>
                </div>
                {detail.table.map(row => (
                  <div
                    key={`${row.rank}-${row.team}`}
                    className={`grid grid-cols-[2rem_1fr_2rem_2.5rem_2.5rem] items-center gap-1 border-b border-white/[0.05] px-3 py-2.5 text-sm ${
                      row.highlight
                        ? 'bg-amber-400/10'
                        : 'bg-transparent'
                    }`}
                  >
                    <span className="text-xs font-bold text-slate-500">{row.rank}</span>
                    <div className="flex min-w-0 items-center gap-2">
                      <CrestImage
                        src={row.crest}
                        imgClassName="h-4 w-4 object-contain"
                        iconClassName="h-3.5 w-3.5 text-slate-600"
                      />
                      <span className="truncate font-semibold text-white">{row.team}</span>
                    </div>
                    <span className="text-right text-xs tabular-nums text-slate-400">{row.played}</span>
                    <span className="text-right text-xs tabular-nums text-slate-400">{row.gd > 0 ? `+${row.gd}` : row.gd}</span>
                    <span className="text-right text-xs font-bold tabular-nums text-white">{row.pts}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="rounded-2xl border border-dashed border-white/10 px-4 py-12 text-center">
                <p className="text-sm font-semibold text-slate-300">League table unavailable</p>
                <p className="mt-1 text-xs text-slate-500">
                  Open the competition hub when table data is linked.
                </p>
                <Link
                  to="/sports"
                  className="mt-4 inline-block text-xs font-bold text-amber-400 hover:text-amber-300"
                >
                  Back to sports →
                </Link>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
