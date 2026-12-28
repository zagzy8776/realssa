import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MatchRow from './MatchRow';
import type { FeedMatch } from '@/lib/sportsMatchNormalize';

afterEach(cleanup);

// ── Fixture builders ──
function baseMatch(overrides: Partial<FeedMatch> = {}): FeedMatch {
  return {
    id: 'm1', event: 'Arsenal vs Chelsea', sport: 'Football', league: 'Premier League',
    home: 'Arsenal', away: 'Chelsea', homeCrest: 'https://c.test/57.png', awayCrest: 'https://c.test/61.png',
    kickoff: '2026-12-27T15:00:00.000Z', time: '', isLive: false, status: 'scheduled',
    score: '', source: 'db', streamId: null, liveDetail: '', venue: null,
    directSources: [], liveConfidence: null, exactEmbedUrl: null, ...overrides,
  };
}

describe('MatchRow — live state', () => {
  it('renders team names, live score and the LIVE badge', () => {
    render(<MatchRow match={baseMatch({ isLive: true, status: 'live', score: '2-1', liveDetail: "67'" })} />);
    expect(screen.getByText('Arsenal')).toBeDefined();
    expect(screen.getByText('Chelsea')).toBeDefined();
    expect(screen.getByText('2-1')).toBeDefined();
    expect(screen.getAllByText(/LIVE/i).length).toBeGreaterThan(0);
  });

  it('shows a Watch button when direct sources exist', () => {
    const onWatch = vi.fn();
    render(<MatchRow match={baseMatch({ isLive: true, status: 'live', score: '1-0', directSources: [{ url: 'https://cdn.test/x.m3u8' }] })} onWatch={onWatch} />);
    const watch = screen.getByText('Watch');
    expect(watch).toBeDefined();
    fireEvent.click(watch);
    expect(onWatch).toHaveBeenCalledTimes(1);
  });

  it('shows "stream unavailable" when live but no sources', () => {
    render(<MatchRow match={baseMatch({ isLive: true, status: 'live', score: '0-0' })} />);
    expect(screen.getByText(/stream unavailable/i)).toBeDefined();
  });
});

describe('MatchRow — upcoming state', () => {
  it('renders VS and a kickoff clock instead of a score', () => {
    render(<MatchRow match={baseMatch()} />);
    expect(screen.getByText('VS')).toBeDefined();
    // The kickoff clock appears in BOTH the status pill and the footer meta.
    expect(screen.getAllByText(/Today|Tomorrow|Dec/i).length).toBeGreaterThan(0);
  });

  it('shows Follow (not Watch) for a scheduled match with no sources', () => {
    render(<MatchRow match={baseMatch()} />);
    expect(screen.getByText('Follow')).toBeDefined();
    expect(screen.queryByText('Watch')).toBeNull();
  });
});

describe('MatchRow — finished state', () => {
  it('renders Full time and the final score', () => {
    render(<MatchRow match={baseMatch({ status: 'finished', score: '3-2' })} />);
    expect(screen.getByText(/Full time/i)).toBeDefined();
    expect(screen.getByText('3-2')).toBeDefined();
  });

  it('fires onHighlights when the Highlights button is clicked', () => {
    const onHighlights = vi.fn();
    render(<MatchRow match={baseMatch({ status: 'finished', score: '3-2' })} onHighlights={onHighlights} />);
    fireEvent.click(screen.getByText('Highlights'));
    expect(onHighlights).toHaveBeenCalledTimes(1);
  });

  it('shows "Match centre" when finished with no highlights handler', () => {
    render(<MatchRow match={baseMatch({ status: 'finished', score: '1-1' })} />);
    expect(screen.getByText('Match centre')).toBeDefined();
  });
});

describe('MatchRow — no-crest fallback', () => {
  it('renders the initial-letter circle when a team has no crest', () => {
    render(<MatchRow match={baseMatch({ homeCrest: '', awayCrest: '' })} />);
    // TeamCrest falls back to the first letter of the club name.
    expect(screen.getByText('A')).toBeDefined();
    expect(screen.getByText('C')).toBeDefined();
  });
});

describe('MatchRow — broadcaster channel (no home/away)', () => {
  it('renders the event title and Watch affordance instead of a scoreboard', () => {
    render(<MatchRow match={baseMatch({ home: '', away: '', event: 'Sky Sports F1 Live', isLive: true, status: 'live', directSources: [{ url: 'https://cdn.test/f1.m3u8' }] })} />);
    expect(screen.getByText('Sky Sports F1 Live')).toBeDefined();
    expect(screen.queryByText('VS')).toBeNull();
  });
});

describe('MatchRow — keyboard + activation', () => {
  it('Enter key activates the onWatch handler', () => {
    const onWatch = vi.fn();
    render(<MatchRow match={baseMatch({ isLive: true, status: 'live', score: '1-1', directSources: [{ url: 'https://cdn.test/x.m3u8' }] })} onWatch={onWatch} />);
    const row = screen.getByText('Arsenal').closest('article')!;
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(onWatch).toHaveBeenCalledTimes(1);
  });

  it('falls back to onOpen when no onWatch is supplied', () => {
    const onOpen = vi.fn();
    render(<MatchRow match={baseMatch({ isLive: true, status: 'live', score: '1-1', directSources: [{ url: 'https://cdn.test/x.m3u8' }] })} onOpen={onOpen} />);
    fireEvent.click(screen.getByText('Watch'));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe('MatchRow — league group header', () => {
  it('renders the league header when showLeagueHeader is set', () => {
    render(<MatchRow match={baseMatch()} showLeagueHeader />);
    expect(screen.getAllByText('Premier League').length).toBeGreaterThan(0);
  });
});

describe('MatchRow — crest pairing', () => {
  it('renders the home crest next to the home team and the away crest next to the away team', () => {
    const { container } = render(
      <MatchRow match={baseMatch({ isLive: true, status: 'live', score: '2-1' })} />
    );
    // Home crest comes first in the DOM, then the home name; the away block
    // holds the away name and its own crest — a crest must never sit against
    // the opponent's name ("Chelsea showing the opponent's logo").
    const imgs = Array.from(container.querySelectorAll('img')).map(i => i.getAttribute('src'));
    expect(imgs).toEqual(['https://c.test/57.png', 'https://c.test/61.png']);
    const arsenal = screen.getByText('Arsenal').parentElement!;
    const chelsea = screen.getByText('Chelsea').parentElement!;
    expect(arsenal.querySelector('img')?.getAttribute('src')).toBe('https://c.test/57.png');
    expect(chelsea.querySelector('img')?.getAttribute('src')).toBe('https://c.test/61.png');
  });
});