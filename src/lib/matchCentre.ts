import type { FeedMatch } from '@/lib/sportsMatchNormalize';
import type {
  MatchCentreDetail,
  MatchScorer,
  MatchStatRow,
  MatchStatus,
  TimelineEvent,
} from '@/types/matchCentre';

function parseScore(score: string | undefined | null): { home: number; away: number } {
  if (!score || score === 'vs' || score === '—') return { home: 0, away: 0 };
  const m = String(score).match(/(\d+)\s*[-:–]\s*(\d+)/);
  return m ? { home: Number(m[1]), away: Number(m[2]) } : { home: 0, away: 0 };
}

function toStatus(match: FeedMatch): MatchStatus {
  if (match.isLive || match.status === 'live') return 'live';
  if (match.status === 'finished') return 'finished';
  if (match.status === 'cancelled') return 'cancelled';
  return 'scheduled';
}

/** Build a Match Centre payload from the live feed card shape. */
export function feedMatchToDetail(match: FeedMatch, extra?: Partial<MatchCentreDetail>): MatchCentreDetail {
  const { home: hs, away: as } = parseScore(match.score);
  const status = toStatus(match);
  const canWatch =
    !!match.isLive &&
    ((match.directSources && match.directSources.length > 0) || !!match.exactEmbedUrl);

  return {
    id: match.id,
    league: match.league || match.sport || 'Football',
    matchday: extra?.matchday ?? null,
    status,
    minute: match.liveDetail || null,
    kickoff: match.kickoff || '',
    venue: match.venue,
    home: {
      name: match.home || 'Home',
      crest: match.homeCrest,
      score: hs,
      position: extra?.home?.position ?? null,
    },
    away: {
      name: match.away || 'Away',
      crest: match.awayCrest,
      score: as,
      position: extra?.away?.position ?? null,
    },
    scorers: extra?.scorers ?? [],
    events: extra?.events ?? defaultTimeline(status, match),
    lineups: extra?.lineups ?? null,
    stats: extra?.stats ?? null,
    table: extra?.table ?? null,
    photo: extra?.photo ?? null,
    canWatch,
    exactEmbedUrl: match.exactEmbedUrl,
    eventTitle: match.event,
  };
}

function defaultTimeline(status: MatchStatus, match: FeedMatch): TimelineEvent[] {
  const events: TimelineEvent[] = [
    {
      id: 'ko',
      minute: "0'",
      kind: 'kickoff',
      title: 'Kick-off',
      detail: match.venue ? `Underway at ${match.venue}` : undefined,
    },
  ];
  if (status === 'live' || status === 'finished') {
    events.push({
      id: 'ht',
      minute: "45'",
      kind: 'ht',
      title: 'Half-time',
    });
  }
  if (status === 'finished') {
    events.push({
      id: 'ft',
      minute: "90'",
      kind: 'ft',
      title: 'Full-time',
      detail: match.score && match.score !== 'vs' ? `Final score ${match.score}` : undefined,
    });
  }
  return events;
}

/** Merge optional API enrichment over a base FeedMatch detail. */
export function mergeMatchDetail(
  base: MatchCentreDetail,
  enrich: Record<string, unknown> | null | undefined,
): MatchCentreDetail {
  if (!enrich || typeof enrich !== 'object') return base;

  const scorers = Array.isArray(enrich.scorers)
    ? (enrich.scorers as MatchScorer[])
    : base.scorers;
  const events = Array.isArray(enrich.events)
    ? (enrich.events as TimelineEvent[])
    : base.events;
  const stats = Array.isArray(enrich.stats)
    ? (enrich.stats as MatchStatRow[])
    : base.stats;

  const homePos =
    (enrich.home as { position?: number } | undefined)?.position ??
    (enrich.home_position as number | undefined) ??
    base.home.position;
  const awayPos =
    (enrich.away as { position?: number } | undefined)?.position ??
    (enrich.away_position as number | undefined) ??
    base.away.position;

  return {
    ...base,
    matchday: (enrich.matchday as string) || base.matchday,
    scorers,
    events,
    stats,
    lineups: (enrich.lineups as MatchCentreDetail['lineups']) ?? base.lineups,
    table: (enrich.table as MatchCentreDetail['table']) ?? base.table,
    photo: (enrich.photo as MatchCentreDetail['photo']) ?? base.photo,
    home: { ...base.home, position: homePos ?? null },
    away: { ...base.away, position: awayPos ?? null },
  };
}

export function formatMatchDate(iso: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString(undefined, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
    });
  } catch {
    return '';
  }
}

export function statusLabel(detail: MatchCentreDetail): string {
  if (detail.status === 'live') return detail.minute || 'LIVE';
  if (detail.status === 'finished') return 'Full-time';
  if (detail.status === 'cancelled') return 'Cancelled';
  return formatMatchDate(detail.kickoff) || 'Scheduled';
}

export function ratingTone(rating: number | null | undefined): string {
  if (rating == null || Number.isNaN(rating)) return 'bg-slate-600 text-white';
  if (rating >= 7.5) return 'bg-emerald-500 text-slate-950';
  if (rating >= 7.0) return 'bg-emerald-600/90 text-white';
  if (rating >= 6.0) return 'bg-lime-600/90 text-white';
  if (rating >= 5.5) return 'bg-amber-500 text-slate-950';
  if (rating >= 4.5) return 'bg-orange-500 text-white';
  return 'bg-red-600 text-white';
}
