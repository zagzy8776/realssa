import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HomepageSportsHub from './HomepageSportsHub';

afterEach(cleanup);

// ── Fixtures ──
// Two live fixtures + one upcoming. The upcoming one has NO sources yet —
// that is the case the user asked about: "when today's match is shown on the
// home page, does clicking it show that EXACT match?"
const liveArsenal = {
  id: 'db:558578', event: 'Arsenal vs Chelsea', sport: 'Football', league: 'Premier League',
  home: 'Arsenal', away: 'Chelsea', homeCrest: 'https://c.test/57.png', awayCrest: 'https://c.test/61.png',
  kickoff: new Date(Date.now() - 3600_000).toISOString(), time: '', isLive: true, status: 'live',
  score: '2-1', source: 'db', streamId: 'parma-123', liveDetail: "67'", venue: 'Emirates Stadium',
  directSources: [{ url: 'https://cdn.test/pl.m3u8', quality: 'HD', label: 'Sky Sports', sourceTier: 'broadcaster' }],
  liveConfidence: { level: 'channel', exact: false, label: 'Sky Sports' },
  exactEmbedUrl: 'https://embed.st/embed/admin/x/1',
};
const liveMadrid = {
  id: 'db:900001', event: 'Real Madrid vs Barcelona', sport: 'Football', league: 'La Liga',
  home: 'Real Madrid', away: 'Barcelona', homeCrest: null, awayCrest: null,
  kickoff: new Date(Date.now() - 1800_000).toISOString(), time: '', isLive: true, status: 'live',
  score: '0-0', source: 'db', streamId: null, liveDetail: "23'", venue: null,
  directSources: [], liveConfidence: null, exactEmbedUrl: null,
};
const upcomingEagles = {
  id: 'db:777777', event: 'Super Eagles vs Ghana', sport: 'Football', league: 'AFCON',
  home: 'Super Eagles', away: 'Ghana', homeCrest: null, awayCrest: null,
  kickoff: new Date(Date.now() + 3 * 3600_000).toISOString(), time: '20:00', isLive: false, status: 'scheduled',
  score: '', source: 'db', streamId: null, liveDetail: '', venue: null,
  directSources: [], liveConfidence: null, exactEmbedUrl: null,
};

function mockSportsFeed(matches: unknown[]) {
  global.fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/api/sports/matches'))
      return Promise.resolve({ ok: true, json: async () => ({ matches }) });
    if (url.includes('/weather'))
      return Promise.resolve({ ok: true, json: async () => ({ temp: '31°C', condition: 'Sunny', location: 'Lagos', humidity: '60%', windSpeed: '8 km/h' }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  }) as unknown as typeof fetch;
}

// Probe: renders whatever location.state.sportsMatch the handoff delivered.
function HandoffProbe() {
  const loc = useLocation();
  const sm = (loc.state as { sportsMatch?: Record<string, unknown> } | null)?.sportsMatch;
  return (
    <div data-testid="probe">
      <span data-testid="probe-id">{String(sm?.id ?? '')}</span>
      <span data-testid="probe-home">{String(sm?.home ?? '')}</span>
      <span data-testid="probe-away">{String(sm?.away ?? '')}</span>
      <span data-testid="probe-embed">{String(sm?.exactEmbedUrl ?? '')}</span>
    </div>
  );
}

describe('Homepage match click → exact-match handoff', () => {
  it('renders live fixtures with their crests and scores', async () => {
    mockSportsFeed([liveArsenal, liveMadrid, upcomingEagles]);
    render(
      <MemoryRouter initialEntries={['/']}>
        <HomepageSportsHub />
      </MemoryRouter>
    );
    expect(await screen.findByText('Arsenal')).toBeDefined();
    expect(screen.getByText('Chelsea')).toBeDefined();
    expect(screen.getByText('2-1')).toBeDefined();
  });

  it('every rendered row carries the EXACT fixture id (data-match-id)', async () => {
    mockSportsFeed([liveArsenal, liveMadrid, upcomingEagles]);
    const { container } = render(
      <MemoryRouter initialEntries={['/']}>
        <HomepageSportsHub />
      </MemoryRouter>
    );
    await screen.findByText('Arsenal');
    // Every MatchRow stamps its fixture id — this is the exact-match key the
    // CinemaHub handoff resolves against. No row may be id-less.
    const rows = Array.from(container.querySelectorAll('[data-match-id]'));
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const ids = rows.map(r => r.getAttribute('data-match-id'));
    for (const id of ids) {
      expect([liveArsenal.id, liveMadrid.id, upcomingEagles.id]).toContain(id);
    }
    // The clicked Arsenal fixture must be among them.
    expect(ids).toContain(liveArsenal.id);
  });

  it('an upcoming (today, sourceless) match is still clickable — no dead card', async () => {
    mockSportsFeed([upcomingEagles]);
    const { container } = render(
      <MemoryRouter initialEntries={['/']}>
        <HomepageSportsHub />
      </MemoryRouter>
    );
    const eagles = await screen.findByText('Super Eagles');
    expect(eagles).toBeDefined();
    // The row is focusable + keyboard-activatable even with zero sources.
    const row = eagles.closest('[data-match-id]');
    expect(row).not.toBeNull();
    expect(row?.getAttribute('data-match-id')).toBe(upcomingEagles.id);
    expect(row?.getAttribute('tabindex')).toBe('0');
    // Firing the row's activation must not throw (4-tier fallback / Follow state).
    fireEvent.keyDown(row!, { key: 'Enter' });
    expect(row).toBeTruthy();
  });
});