import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import TV from './TV';

vi.mock('@/components/HlsPlayer', () => ({
  HlsPlayer: ({ src, fallbackSrcs }: { src: string; fallbackSrcs?: string[] }) => (
    <video data-testid="hls-player" data-src={src} data-fallbacks={(fallbackSrcs || []).join('|')} />
  ),
}));

afterEach(cleanup);

const feed = {
  generatedAt: '2026-12-27T12:00:00Z',
  count: 1,
  liveCount: 1,
  healthy: true,
  matches: [{
    id: 'strmfree:skyf1',
    event: 'Sky Sports F1',
    sport: 'Motorsport',
    league: '',
    home: null,
    away: null,
    homeCrest: null,
    awayCrest: null,
    score: null,
    isLive: true,
    status: 'live',
    source: 'strmfree',
    directSources: [
      { url: 'http://94.130.48.67:8042/stream/51/index.m3u8', label: 'Sky Sport F1', quality: 'Auto', sourceTier: 'broadcaster' },
      { url: 'http://23.237.104.27:8080/USA_ESPN2/index.m3u8', label: 'ESPN 2', quality: 'Auto', sourceTier: 'broadcaster' },
      { url: 'http://85.237.89.160:9590/usa-s/ESPN-2-HD/index.m3u8', label: 'ESPN 2 HD', quality: 'Auto', sourceTier: 'broadcaster' },
    ],
    liveConfidence: { level: 'channel', exact: false, label: 'Sky Sport F1' },
  }],
};

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('realssa_device_uuid', 'device-123');
  // proxy pool endpoints 500 like production; everything else resolves.
  global.fetch = vi.fn().mockImplementation((url: string) => {
    if (String(url).includes('/api/tv/live-sports-feed')) {
      return Promise.resolve({ ok: true, json: async () => feed });
    }
    if (String(url).includes('/api/proxy/pool')) {
      return Promise.resolve({ ok: false, status: 500, json: async () => ({ success: false }) });
    }
    return Promise.resolve({ ok: true, json: async () => [] });
  }) as unknown as typeof fetch;
});

describe('TV live-match handoff (homepage click)', () => {
  const handoffEntry = {
    pathname: '/tv',
    search: '?matchId=strmfree%3Askyf1',
    state: {
      tvMatch: {
        id: 'strmfree:skyf1',
        event: 'Sky Sports F1',
        home: '', away: '', homeCrest: '', awayCrest: '',
        league: '', sport: 'Motorsport', kickoff: '',
        exactEmbedUrl: null,
        directSources: feed.matches[0].directSources,
        isLive: true,
      },
    },
  };

  const renderTV = () => render(
    <MemoryRouter initialEntries={[handoffEntry]}>
      <Routes>
        <Route path="/tv" element={<TV />} />
      </Routes>
    </MemoryRouter>,
  );

  it('renders the HLS player immediately (never an iframe) for the handed-off m3u8', () => {
    // First render: with a deviceId in localStorage this used to fall into the
    // <iframe> branch because apiUrl() appended `&deviceId=…` after `.m3u8`.
    const { unmount } = renderTV();

    expect(document.querySelector('iframe')).toBeNull();
    const player = screen.getByTestId('hls-player');
    expect(player.getAttribute('data-src')).toMatch(/\.m3u8/);
    unmount();
  });

  it('hands the rest of the m3u8 ladder to HlsPlayer as failover sources', async () => {
    const { unmount } = renderTV();

    // Let the handoff + async proxy work settle.
    await new Promise(r => setTimeout(r, 50));

    const player = screen.queryByTestId('hls-player');
    expect(player).not.toBeNull();
    expect(player!.getAttribute('data-src')).toMatch(/\.m3u8/);
    // The rest of the m3u8 ladder is handed to HlsPlayer as the failover chain.
    expect(player!.getAttribute('data-fallbacks')).toContain('USA_ESPN2');
    unmount();
  });

  it('enriches the ladder with alive broadcaster channels from /api/sports/match-sources', async () => {
    // The feed ladder's lead source is dead in production (unsigned strmfree →
    // 403, omxx → 502). match-sources returns the verified broadcaster ladder;
    // TV must append it so HlsPlayer can cascade to a channel that answers.
    global.fetch = vi.fn().mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/api/tv/live-sports-feed')) {
        return Promise.resolve({ ok: true, json: async () => feed });
      }
      if (u.includes('/api/sports/match-sources')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            directSources: [
              { url: 'http://23.237.104.27:8080/USA_ESPN2/index.m3u8', label: 'ESPN 2' },
              { url: 'https://d3b6q2ou5kp8ke.cloudfront.net/ESPNTheOcho.m3u8', label: 'ESPN8' },
            ],
          }),
        });
      }
      if (u.includes('/api/proxy/pool')) {
        return Promise.resolve({ ok: false, status: 500, json: async () => ({ success: false }) });
      }
      return Promise.resolve({ ok: true, json: async () => [] });
    }) as unknown as typeof fetch;

    const { unmount } = renderTV();
    await new Promise(r => setTimeout(r, 80));

    const player = screen.queryByTestId('hls-player');
    expect(player).not.toBeNull();
    expect(player!.getAttribute('data-fallbacks')).toContain('ESPNTheOcho');
    unmount();
  });
});
