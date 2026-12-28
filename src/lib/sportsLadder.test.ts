import { describe, it, expect } from 'vitest';
import { buildFixtureLadder, countdownLabel } from './sportsLadder';
import type { FeedMatch } from './sportsMatchNormalize';

function match(over: Partial<FeedMatch> & { id: string }): FeedMatch {
  return {
    event: 'A vs B', sport: 'Football', league: 'League', home: 'A', away: 'B',
    homeCrest: '', awayCrest: '', kickoff: '', time: '', isLive: false, status: 'scheduled',
    score: '', source: 'db' as any, streamId: null, liveDetail: null, venue: null,
    directSources: [], liveConfidence: null, exactEmbedUrl: null,
    ...over,
  } as FeedMatch;
}

const NOW = new Date('2026-03-10T03:00:00Z'); // 3am — the bug scenario

describe('buildFixtureLadder — the empty-page-at-3am fix', () => {
  it('rung 1: a live match is the hero', () => {
    const live = match({ id: 'l1', isLive: true, status: 'live', kickoff: '2026-03-10T02:30:00Z' });
    const today = match({ id: 't1', kickoff: '2026-03-10T18:00:00Z' });
    const r = buildFixtureLadder([live, today], NOW);
    expect(r.rung).toBe('live');
    expect(r.fixture?.id).toBe('l1');
    expect(r.rest.map(m => m.id)).toEqual(['t1']);
  });

  it('rung 2: with no live match, today\'s next fixture is the hero and rest follow', () => {
    const late = match({ id: 'late', kickoff: '2026-03-10T20:00:00Z' });
    const early = match({ id: 'early', kickoff: '2026-03-10T13:00:00Z' });
    const r = buildFixtureLadder([late, early], NOW);
    expect(r.rung).toBe('today');
    expect(r.fixture?.id).toBe('early'); // next kickoff first
    expect(r.rest.map(m => m.id)).toEqual(['late']);
  });

  it('rung 3: with nothing today left, tomorrow becomes the hero', () => {
    const tomorrow = match({ id: 'tm', kickoff: '2026-03-11T15:00:00Z' });
    const r = buildFixtureLadder([tomorrow], NOW);
    expect(r.rung).toBe('tomorrow');
    expect(r.fixture?.id).toBe('tm');
  });

  it('rung 4: with today and tomorrow dry, yesterday\'s results become the hero', () => {
    const y = match({ id: 'y1', kickoff: '2026-03-09T18:00:00Z', status: 'finished', score: '2-1' });
    const r = buildFixtureLadder([y], NOW);
    expect(r.rung).toBe('yesterday');
    expect(r.fixture?.id).toBe('y1');
  });

  it('rung null only when all fixture rungs are dry', () => {
    expect(buildFixtureLadder([], NOW).rung).toBeNull();
    // A scheduled match three days out does not fill any rung.
    const far = match({ id: 'far', kickoff: '2026-03-14T18:00:00Z' });
    expect(buildFixtureLadder([far], NOW).rung).toBeNull();
  });
});

describe('countdownLabel', () => {
  it('formats minutes, hours and days', () => {
    expect(countdownLabel('2026-03-10T03:45:00Z', NOW)).toBe('in 45m');
    expect(countdownLabel('2026-03-10T04:20:00Z', NOW)).toBe('in 1h 20m');
    expect(countdownLabel('2026-03-11T03:00:00Z', NOW)).toBe('in 1d');
    expect(countdownLabel('2026-03-10T02:59:00Z', NOW)).toBe('kicking off');
  });
});
