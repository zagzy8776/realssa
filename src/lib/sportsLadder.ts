import type { FeedMatch } from './sportsMatchNormalize';

/**
 * The Sports page fixture ladder — the fix for the empty-page-at-3am bug.
 *
 * The old page required a LIVE match to render its hero (`featuredMatch`
 * returned null otherwise), so outside live hours the whole page was a dashed
 * "check back later" box. This computes a five-rung ladder:
 *
 *   1. live                — a live match renders as the hero card
 *   2. today               — today's remaining fixtures, next kickoff first
 *   3. tomorrow            — tomorrow's fixtures
 *   4. yesterday           — yesterday's results
 *   5. (always, under all) — league tables + latest sports articles
 *
 * The empty state only shows when 1–4 are all dry AND 5 is empty too.
 */
export type LadderRung = 'live' | 'today' | 'tomorrow' | 'yesterday';

export interface LadderResult {
  rung: LadderRung | null;
  fixture: FeedMatch | null;        // the hero card for this rung
  rest: FeedMatch[];                // the remaining matches for the rung
  counts: Record<LadderRung, number>;
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function dayOffset(ms: number, base: Date): number {
  return Math.round((startOfDay(new Date(ms)) - startOfDay(base)) / 86400000);
}

function kickoffMs(m: FeedMatch): number | null {
  if (!m.kickoff) return null;
  const t = Date.parse(m.kickoff);
  return Number.isNaN(t) ? null : t;
}

/**
 * Pure ladder computation. `now` is injectable for tests.
 */
export function buildFixtureLadder(matches: FeedMatch[], now: Date = new Date()): LadderResult {
  const live = matches.filter(m => m.isLive && m.status !== 'finished' && m.status !== 'cancelled');

  const today: FeedMatch[] = [];
  const tomorrow: FeedMatch[] = [];
  const yesterday: FeedMatch[] = [];

  for (const m of matches) {
    if (m.isLive) continue;
    const t = kickoffMs(m);
    if (t == null) continue;
    const off = dayOffset(t, now);
    if (off === 0 && m.status !== 'finished' && m.status !== 'cancelled') today.push(m);
    else if (off === 1) tomorrow.push(m);
    else if (off === -1 && m.status === 'finished') yesterday.push(m);
  }

  // Next kickoff first for fixtures; newest-first for results.
  today.sort((a, b) => (kickoffMs(a) ?? 0) - (kickoffMs(b) ?? 0));
  tomorrow.sort((a, b) => (kickoffMs(a) ?? 0) - (kickoffMs(b) ?? 0));
  yesterday.sort((a, b) => (kickoffMs(b) ?? 0) - (kickoffMs(a) ?? 0));

  const counts: Record<LadderRung, number> = {
    live: live.length,
    today: today.length,
    tomorrow: tomorrow.length,
    yesterday: yesterday.length,
  };

  const pick = (list: FeedMatch[]): { fixture: FeedMatch | null; rest: FeedMatch[] } => {
    if (!list.length) return { fixture: null, rest: [] };
    // Prefer a fixture that has a playable source for the hero.
    const playable = list.find(m => m.directSources.length > 0 || m.exactEmbedUrl);
    const fixture = playable || list[0];
    return { fixture, rest: list.filter(m => m.id !== fixture.id) };
  };

  if (live.length) {
    const { fixture, rest } = pick(live);
    return { rung: 'live', fixture, rest, counts };
  }
  if (today.length) {
    const { fixture, rest } = pick(today);
    return { rung: 'today', fixture, rest, counts };
  }
  if (tomorrow.length) {
    const { fixture, rest } = pick(tomorrow);
    return { rung: 'tomorrow', fixture, rest, counts };
  }
  if (yesterday.length) {
    const { fixture, rest } = pick(yesterday);
    return { rung: 'yesterday', fixture, rest, counts };
  }
  return { rung: null, fixture: null, rest: [], counts };
}

/** Human countdown to a kickoff, e.g. "in 1h 20m" / "in 45m" / "soon". */
export function countdownLabel(kickoff: string | undefined, now: Date = new Date()): string {
  if (!kickoff) return '';
  const t = Date.parse(kickoff);
  if (Number.isNaN(t)) return '';
  let diff = t - now.getTime();
  if (diff <= 0) return 'kicking off';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'in <1m';
  if (mins < 60) return `in ${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hrs < 24) return rem ? `in ${hrs}h ${rem}m` : `in ${hrs}h`;
  const days = Math.floor(hrs / 24);
  const remH = hrs % 24;
  return remH ? `in ${days}d ${remH}h` : `in ${days}d`;
}

export const RUNG_HEADING: Record<LadderRung, string> = {
  live: 'Live now',
  today: "Today's fixtures",
  tomorrow: "Tomorrow's fixtures",
  yesterday: "Yesterday's results",
};
