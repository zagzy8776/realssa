import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MatchCard from './MatchCard';
import type { FeedMatch } from '@/lib/sportsMatchNormalize';

afterEach(cleanup);

function baseMatch(overrides: Partial<FeedMatch> = {}): FeedMatch {
  return {
    id: 'm1', event: 'Arsenal vs Chelsea', sport: 'Football', league: 'Premier League',
    home: 'Arsenal', away: 'Chelsea', homeCrest: 'https://c.test/57.png', awayCrest: 'https://c.test/61.png',
    kickoff: '2026-12-27T15:00:00.000Z', time: '', isLive: false, status: 'scheduled',
    score: '', source: 'db', streamId: null, liveDetail: '', venue: null,
    directSources: [], liveConfidence: null, exactEmbedUrl: null, ...overrides,
  };
}

describe('MatchCard — Google hero card', () => {
  it('renders both team names and the league header', () => {
    render(<MatchCard match={baseMatch()} />);
    expect(screen.getByText('Arsenal')).toBeDefined();
    expect(screen.getByText('Chelsea')).toBeDefined();
    expect(screen.getAllByText('Premier League').length).toBeGreaterThan(0);
  });

  it('renders VS for an upcoming match (no score yet)', () => {
    render(<MatchCard match={baseMatch()} />);
    expect(screen.getByText('VS')).toBeDefined();
  });

  it('renders the live score and a LIVE badge', () => {
    render(<MatchCard match={baseMatch({ isLive: true, status: 'live', score: '2-1', liveDetail: "67'" })} />);
    expect(screen.getByText('2-1')).toBeDefined();
    expect(screen.getAllByText(/LIVE/i).length).toBeGreaterThan(0);
  });

  it('renders Full time for a finished match', () => {
    render(<MatchCard match={baseMatch({ status: 'finished', score: '3-2' })} />);
    expect(screen.getByText(/Full time/i)).toBeDefined();
    expect(screen.getByText('3-2')).toBeDefined();
  });

  it('shows a Watch button when direct sources exist', () => {
    const onWatch = vi.fn();
    render(<MatchCard match={baseMatch({ isLive: true, status: 'live', score: '1-0', directSources: [{ url: 'https://cdn.test/x.m3u8' }] })} onWatch={onWatch} />);
    fireEvent.click(screen.getByText(/Watch/));
    expect(onWatch).toHaveBeenCalledTimes(1);
  });

  it('fires onHighlights for a finished match with a highlights handler', () => {
    const onHighlights = vi.fn();
    render(<MatchCard match={baseMatch({ status: 'finished', score: '3-2' })} onHighlights={onHighlights} />);
    fireEvent.click(screen.getByText('Highlights'));
    expect(onHighlights).toHaveBeenCalledTimes(1);
  });

  it('stamps data-match-id for the exact-match contract', () => {
    const { container } = render(<MatchCard match={baseMatch()} />);
    const card = container.querySelector('[data-match-id]');
    expect(card).not.toBeNull();
    expect(card?.getAttribute('data-match-id')).toBe('m1');
  });

  it('falls back to onOpen when no onWatch is supplied', () => {
    const onOpen = vi.fn();
    render(<MatchCard match={baseMatch({ isLive: true, status: 'live', score: '1-1', directSources: [{ url: 'https://cdn.test/x.m3u8' }] })} onOpen={onOpen} />);
    fireEvent.click(screen.getByText(/Watch/));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('Enter key activates the card', () => {
    const onWatch = vi.fn();
    render(<MatchCard match={baseMatch({ isLive: true, status: 'live', score: '1-1', directSources: [{ url: 'https://cdn.test/x.m3u8' }] })} onWatch={onWatch} />);
    const card = screen.getByText('Arsenal').closest('article')!;
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(onWatch).toHaveBeenCalledTimes(1);
  });
});