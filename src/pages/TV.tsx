import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Maximize, Pause, Play, Radio, Volume2 } from 'lucide-react';
import { apiUrl, API_BASE_URL } from '@/lib/api-base';
import { fetchWithRetry } from '@/lib/fetchWithRetry';
import { HlsPlayer } from '@/components/HlsPlayer';
import MatchRow from '@/components/MatchRow';
import type { FeedMatch, FeedConfidence, FeedDirectSource } from '@/lib/sportsMatchNormalize';
import { useLocation } from 'react-router-dom';
import { proxyStreamUrl as poolProxyStreamUrl } from '@/lib/proxyPool';

type TvLiveMatch = {
  id: string;
  event: string;
  sport: string;
  league: string;
  home: string | null;
  away: string | null;
  homeCrest: string | null;
  awayCrest: string | null;
  score: string | null;
  isLive: boolean;
  status: string;
  source: string;
  directSources: Array<{ url: string; label?: string; quality?: string; sourceTier?: string }>;
  liveConfidence?: { level: string; exact?: boolean; label?: string } | null;
};

type TvStream = {
  id: string | number;
  match_id?: string;
  match_title?: string;
  home_team?: string;
  away_team?: string;
  league?: string;
  stream_url?: string;
  stream_type?: 'hls' | 'iframe';
  quality?: string;
  language?: string;
};

type TvChannel = {
  id: string;
  title: string;
  embedUrl: string;
  thumbnail: string;
  category: string;
  country: string;
  source: string;
  type: 'youtube' | 'iframe';
};

const CHANNELS: TvChannel[] = [
  {
    id: 'france-24',
    title: 'France 24 English',
    embedUrl: 'https://www.youtube.com/embed/HvZt-nh9sGg?autoplay=1&rel=0&modestbranding=1',
    thumbnail: 'https://img.youtube.com/vi/HvZt-nh9sGg/hqdefault.jpg',
    category: 'World News',
    country: 'Global',
    source: 'France 24',
    type: 'youtube',
  },
  {
    id: 'euronews',
    title: 'Euronews Live',
    embedUrl: 'https://www.youtube.com/embed/XuZAl-ZPEcA?autoplay=1&rel=0&modestbranding=1',
    thumbnail: 'https://img.youtube.com/vi/XuZAl-ZPEcA/hqdefault.jpg',
    category: 'World News',
    country: 'Europe',
    source: 'Euronews',
    type: 'youtube',
  },
  {
    id: 'cnn',
    title: 'CNN Headlines',
    embedUrl: 'https://www.youtube.com/embed/GotlA1KKWoo?autoplay=1&rel=0&modestbranding=1',
    thumbnail: 'https://img.youtube.com/vi/GotlA1KKWoo/hqdefault.jpg',
    category: 'World News',
    country: 'United States',
    source: 'CNN',
    type: 'youtube',
  },
];

const CACHE_KEY = 'realssa_tv_streams_v1';
const LIVE_FEED_CACHE_KEY = 'realssa_tv_live_feed_v1';
const TV_GRAPHICS = [
  'RealSSA News — Breaking stories from Nigeria, Africa and the world',
  'RealSSA Sports — Live fixtures, scores and match updates',
  'Watch RealSSA on the big screen at realssanews.com.ng/tv',
];

function readCachedStreams(): TvStream[] {
  try {
    const value = JSON.parse(localStorage.getItem(CACHE_KEY) || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function writeCachedStreams(streams: TvStream[]) {
  if (!streams.length) return;
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(streams)); } catch { /* storage optional */ }
}

function readCachedLiveFeed(): TvLiveMatch[] {
  try {
    const value = JSON.parse(localStorage.getItem(LIVE_FEED_CACHE_KEY) || '[]');
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}

function writeCachedLiveFeed(matches: TvLiveMatch[]) {
  if (!matches.length) return;
  try { localStorage.setItem(LIVE_FEED_CACHE_KEY, JSON.stringify(matches)); } catch { /* optional */ }
}

function titleForStream(stream: TvStream) {
  return stream.match_title || [stream.home_team, stream.away_team].filter(Boolean).join(' vs ') || 'Live Sports';
}

// ── TV feed → FeedMatch adapter ──
// The TV page's crawled feed carries its own TvLiveMatch shape; MatchRow
// consumes the shared FeedMatch model. This maps the crawled fields onto
// FeedMatch WITHOUT touching the crawl pipeline — the row is pure presentation.
function toFeedMatch(m: TvLiveMatch): FeedMatch {
  return {
    id: m.id,
    event: m.event,
    sport: m.sport,
    league: m.league,
    home: m.home || '',
    away: m.away || '',
    homeCrest: m.homeCrest || '',
    awayCrest: m.awayCrest || '',
    kickoff: '',
    time: '',
    isLive: m.isLive,
    status: (m.status === 'finished' ? 'finished' : m.isLive ? 'live' : 'scheduled') as FeedMatch['status'],
    score: m.score || '',
    source: m.source,
    streamId: null,
    liveDetail: '',
    venue: null,
    directSources: (m.directSources || []).map(s => ({ url: s.url, quality: s.quality, label: s.label, sourceTier: s.sourceTier as FeedDirectSource['sourceTier'] })),
    liveConfidence: m.liveConfidence
      ? { level: (['match', 'channel', 'generic'].includes(m.liveConfidence.level) ? m.liveConfidence.level : 'none') as FeedConfidence['level'], exact: !!m.liveConfidence.exact, label: m.liveConfidence.label ?? null }
      : null,
    exactEmbedUrl: null,
  };
}

export default function TV() {
  const [streams, setStreams] = useState<TvStream[]>(readCachedStreams);
  const [liveFeed, setLiveFeed] = useState<TvLiveMatch[]>(readCachedLiveFeed);
  const [feedStale, setFeedStale] = useState(false);
  const [selectedChannel, setSelectedChannel] = useState<TvChannel | null>(null);
  const [selectedStream, setSelectedStream] = useState<TvStream | null>(null);
  // Ordered proxied HLS sources for the current match — the player's failover
  // chain (a dead leading CDN must cascade to the next instead of stalling).
  const [fallbackSrcs, setFallbackSrcs] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(true);
  const [showControls, setShowControls] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [clock, setClock] = useState(() => new Date());
  const controlTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const location = useLocation();
  const handoffDone = useRef(false);

  const items = useMemo(() => [
    ...CHANNELS.map(channel => ({ kind: 'channel' as const, id: channel.id, channel })),
    ...streams.map(stream => ({ kind: 'stream' as const, id: String(stream.id), stream })),
  ], [streams]);

  const wakeControls = useCallback(() => {
    setShowControls(true);
    if (controlTimer.current) clearTimeout(controlTimer.current);
    controlTimer.current = setTimeout(() => setShowControls(false), 5000);
  }, []);

  const proxyStreamUrl = useCallback((originalUrl: string): string => {
    if (!originalUrl) return originalUrl;
    if (originalUrl.includes('/api/sports/proxy-stream')) return originalUrl;
    if (!/^https?:\/\//i.test(originalUrl)) return originalUrl;
    // Built straight from API_BASE_URL — NOT apiUrl(), which appends
    // `&deviceId=…` and broke the HLS detection check downstream.
    return `${API_BASE_URL}/api/sports/proxy-stream?url=${encodeURIComponent(originalUrl)}`;
  }, []);

  // A `.m3u8` URL is HLS regardless of any query string (e.g. `…index.m3u8&deviceId=…`).
  const isHlsUrl = useCallback((url: string | undefined | null): boolean => !!url && /\.m3u8/i.test(url), []);

  // Check if a URL is a provider embed page (not playable natively in <video>)
  const isEmbedUrl = useCallback((url: string): boolean => {
    return /\/embed\//i.test(url)
      || /rockyvideo\.st\/fetch\//i.test(url)
      || /superabbit77hd\.skin/i.test(url)
      || /strikeout\.im/i.test(url)
      || /crackstreams\.top/i.test(url)
      || /buffstreams\.tv/i.test(url);
  }, []);

  // Build the ordered HLS source ladder (best first) and proxy each URL.
  // Dead / embed entries are dropped; the first is the primary, the rest
  // become HlsPlayer's failover chain so a dead CDN never stalls the TV.
  const buildHlsLadder = useCallback((sources: Array<{ url: string }>): string[] => {
    const urls = sources
      .map(s => s?.url)
      .filter((u): u is string => !!u && isHlsUrl(u) && !isEmbedUrl(u));
    const seen = new Set<string>();
    const ladder: string[] = [];
    for (const u of urls) {
      if (seen.has(u)) continue;
      seen.add(u);
      ladder.push(proxyStreamUrl(u));
    }
    return ladder;
  }, [isHlsUrl, isEmbedUrl, proxyStreamUrl]);

  // ── Fresh stream resolve (the smartness layer) ──
  // The feed bakes signed strmfree URLs at BUILD time; those tokens expire, so
  // by the time a user clicks a match the manifest 403s. Ask the backend to
  // re-resolve THIS fixture's playable ladder fresh (signed strmfree, rocky,
  // IPTV), and put it AHEAD of whatever the feed held. Bounded + fail-open.
  const resolveFreshStreams = useCallback(
    async (meta: { home?: string; away?: string; sport?: string; league?: string; event?: string; kickoff?: string }): Promise<Array<{ url: string; label?: string; quality?: string; sourceTier?: string }>> => {
      const home = (meta.home || '').trim();
      const away = (meta.away || '').trim();
      if (!home && !away && !meta.event) return [];
      try {
        const params = new URLSearchParams();
        if (home) params.set('home', home);
        if (away) params.set('away', away);
        if (meta.sport) params.set('sport', meta.sport);
        if (meta.league) params.set('league', meta.league);
        if (meta.event) params.set('event', meta.event);
        if (meta.kickoff) params.set('kickoff', meta.kickoff);
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 5000);
        const res = await fetch(apiUrl(`/api/sports/match-streams?${params.toString()}`), {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        window.clearTimeout(timer);
        if (!res.ok) return [];
        const data = await res.json();
        const list = Array.isArray(data?.directSources) ? data.directSources : [];
        const out = list
          .map((s: { url?: string; label?: string; quality?: string; sourceTier?: string }) => ({
            url: String(s?.url || ''), label: s?.label, quality: s?.quality, sourceTier: s?.sourceTier,
          }))
          .filter(s => s.url && isHlsUrl(s.url) && !isEmbedUrl(s.url));
        return out;
      } catch { return []; }
    },
    [isHlsUrl, isEmbedUrl],
  );

  // The internet-crawled feed's own ladder is often dead (unsigned strmfree
  // links 403, omxx hosts 502). The match-sources endpoint carries the real
  // broadcaster channel ladder (ESPN/beIN/Sky mirrors) which is verified
  // alive — merge it behind the feed ladder so HlsPlayer can cascade to a
  // channel that actually answers instead of dying on "Playback Error".
  const enrichLadderFromMatchSources = useCallback(
    async (meta: { home?: string; away?: string; sport?: string; league?: string; event?: string }, existing: string[]) => {
      const home = (meta.home || '').trim();
      const away = (meta.away || '').trim();
      if (!home && !away && !meta.event) return;
      try {
        const params = new URLSearchParams();
        if (home) params.set('home', home);
        if (away) params.set('away', away);
        if (meta.sport) params.set('sport', meta.sport);
        if (meta.league) params.set('league', meta.league);
        if (meta.event) params.set('event', meta.event);
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 4000);
        const res = await fetch(apiUrl(`/api/sports/match-sources?${params.toString()}`), {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        window.clearTimeout(timer);
        if (!res.ok) return;
        const data = await res.json();
        const list: Array<{ url?: string }> = Array.isArray(data?.directSources) ? data.directSources : [];
        const extra = buildHlsLadder(list.map(s => ({ url: String(s.url || '') })).filter(s => s.url));
        const seen = new Set(existing);
        const fresh = extra.filter(u => !seen.has(u));
        if (fresh.length) {
          setFallbackSrcs(prev => {
            const merged = [...prev];
            for (const u of fresh) if (!merged.includes(u)) merged.push(u);
            return merged;
          });
        }
      } catch { /* match-sources is optional — the feed ladder still plays */ }
    },
    [buildHlsLadder],
  );


  // ── playTvMatch — the TV "What's On Now" click handler ──
  // EXACT-MATCH GUARANTEE (F1): every row must do SOMETHING on click, even
  // with zero direct sources. Priority order:
  //   1. the match's own best direct source (exact feed)
  //   2. any embedded provider player (fixture-locked)
  //   3. the first live stream in the regular feed whose teams overlap
  //   4. last resort — select the match anyway so the player opens with the
  //      match title and the SportsPlayer ladder/probe takes over.
  const playTvMatch = useCallback((match: TvLiveMatch) => {
    // Prefer a STREAMABLE .m3u8 source over an embed HTML page. The feed's
    // directSources[0] is often an embed (strmfree.st/embed/...) — an HTML
    // page, not a manifest. Playing it natively via HlsPlayer fails; only the
    // iframe path works. So pick a real .m3u8 first (broadcaster/IPTV channel),
    // and fall back to the embed only when no manifest exists.
    const sources = match.directSources || [];
    const m3u8 = sources.find(s => s?.url && /\.m3u8(?:$|[?#])/i.test(s.url));
    const nonEmbed = sources.find(s => s?.url && !isEmbedUrl(s.url) && !/\.m3u8(?:$|[?#])/i.test(s.url));
    const embed = sources.find(s => s?.url && isEmbedUrl(s.url));
    // Priority: .m3u8 → non-embed media (mp4/ts) → embed as last resort
    const best = m3u8 || nonEmbed || embed || sources[0];
    if (best?.url) {
      const isHls = /\.m3u8/i.test(best.url);
      const isEmbed = isEmbedUrl(best.url);
      // The full HLS ladder becomes the failover chain: the feed's first .m3u8
      // is often a dead host (403 → proxy 502). HlsPlayer walks the ladder
      // instead of sitting on a dead source.
      const ladder = isHls ? buildHlsLadder(sources) : [];
      const primary = isHls ? (ladder[0] || proxyStreamUrl(best.url)) : best.url;
      const resolvedUrl = primary;
      setFallbackSrcs(ladder.slice(1));
      setSelectedStream({
        id: match.id, match_id: match.id, match_title: match.event,
        home_team: match.home || '', away_team: match.away || '', league: match.league,
        stream_url: resolvedUrl,
        stream_type: isHls ? 'hls' : (isEmbed ? 'iframe' : 'hls'),
        quality: best.quality || 'Auto', language: 'English',
      });
      setSelectedChannel(null); setIsPlaying(true); wakeControls();
      // Kick off async pool resolution — if pool finds a better proxy it
      // updates stream_url; otherwise the sync fallback already set it.
      if (isHls) {
        poolProxyStreamUrl(best.url).then(poolUrl => {
          if (poolUrl && poolUrl !== resolvedUrl) {
            setSelectedStream(prev => prev ? { ...prev, stream_url: poolUrl } : prev);
          }
        });
        // Append the alive broadcaster ladder from match-sources behind the
        // feed ladder so a dead lead source cascades to a working channel.
        void enrichLadderFromMatchSources({
          home: match.home || undefined,
          away: match.away || undefined,
          sport: match.sport,
          league: match.league,
          event: match.event,
        }, ladder);
      }
      // ALWAYS re-resolve fresh: the feed's signed strmfree URL may already be
      // expired. Put the fresh ladder AHEAD so playback starts on a live token.
      void resolveFreshStreams({
        home: match.home || undefined, away: match.away || undefined,
        sport: match.sport, league: match.league, event: match.event, kickoff: match.kickoff || undefined,
      }).then(fresh => {
        if (!fresh.length) return;
        const freshLadder = buildHlsLadder(fresh.map(f => ({ url: f.url })));
        if (!freshLadder.length) return;
        setSelectedStream(prev => prev ? { ...prev, stream_url: freshLadder[0] } : prev);
        setFallbackSrcs(prev => {
          const merged = [...freshLadder.slice(1), ...prev];
          return merged.filter((u, i) => merged.indexOf(u) === i);
        });
      });
      return;
    }
    const norm = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
    const mh = norm(match.home), ma = norm(match.away);
    const overlapping = streams.find(s => {
      const sh = norm(s.home_team), sa = norm(s.away_team);
      const overlap = (x: string, y: string) => !!x && !!y && (x === y || x.includes(y) || y.includes(x));
      return (overlap(sh, mh) || overlap(sh, ma)) && (overlap(sa, mh) || overlap(sa, ma));
    });
    if (overlapping?.stream_url) {
      setFallbackSrcs([]);
      setSelectedStream(overlapping); setSelectedChannel(null); setIsPlaying(true); wakeControls();
      return;
    }
    setFallbackSrcs([]);
    setSelectedStream({
      id: match.id, match_id: match.id, match_title: match.event,
      home_team: match.home || '', away_team: match.away || '', league: match.league,
      stream_url: '', stream_type: 'hls', quality: 'Pending', language: 'English',
    });
    setSelectedChannel(null); setIsPlaying(true); wakeControls();
    // No source at all on the row — ask the backend to resolve this fixture
    // fresh (signed strmfree / rocky / IPTV) and start playing if it finds one.
    void resolveFreshStreams({
      home: match.home || undefined, away: match.away || undefined,
      sport: match.sport, league: match.league, event: match.event, kickoff: match.kickoff || undefined,
    }).then(fresh => {
      const freshLadder = buildHlsLadder(fresh.map(f => ({ url: f.url })));
      if (!freshLadder.length) return;
      setSelectedStream(prev => prev ? { ...prev, stream_url: freshLadder[0], quality: 'HD' } : prev);
      setFallbackSrcs(freshLadder.slice(1));
    });
  }, [streams, wakeControls, buildHlsLadder, isEmbedUrl, proxyStreamUrl, enrichLadderFromMatchSources, resolveFreshStreams]);

  const loadStreams = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetchWithRetry(apiUrl('/api/streams/live'), 1);
      if (!response?.ok) throw new Error(`Live TV returned HTTP ${response?.status || 0}`);
      const payload = await response.json();
      const next = Array.isArray(payload) ? payload : [];
      setStreams(next);
      writeCachedStreams(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Live TV feed unavailable');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStreams();
    const timer = window.setInterval(loadStreams, 90_000);
    const clockTimer = window.setInterval(() => setClock(new Date()), 1000);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(clockTimer);
      if (controlTimer.current) clearTimeout(controlTimer.current);
    };
  }, [loadStreams]);

  // ── Auto-feed: load the internet-crawled live sports every 60s ──
  // F4/F5 guarantee: a failed or empty response must NOT wipe a good list we
  // already hold (the old code silently skipped, so a stale cache stayed
  // forever with no reconnect signal). We track staleness explicitly so the
  // UI can show a "reconnecting" hint instead of pretending everything is
  // fresh when every crawler is down.
  //
  // AUTO-PLAY: the moment a healthy feed lands and the user has NOT picked a
  // match yet, open the TOP live match in the main player. Without this the
  // TV defaulted to a France-24 news channel and users landed on news instead
  // of the live game — "matches are ending, I'm losing people". Now the first
  // frame is a real match, and a failing stream cascades via the player.
  const autoPlayedRef = useRef(false);
  const loadLiveFeed = useCallback(async () => {
    try {
      const response = await fetchWithRetry(apiUrl('/api/tv/live-sports-feed?limit=30'), 1);
      if (!response?.ok) { setFeedStale(true); return; }
      const payload = await response.json();
      const matches: TvLiveMatch[] = Array.isArray(payload?.matches) ? payload.matches : [];
      const healthy = payload?.healthy !== false;
      if (matches.length) {
        setLiveFeed(matches);
        writeCachedLiveFeed(matches);
        setFeedStale(!healthy);
        // Auto-play the top live match once, on first healthy load, unless the
        // user already picked something. playTvMatch prefers a streamable .m3u8.
        if (!autoPlayedRef.current && !selectedStream && !selectedChannel?.embedUrl) {
          // Prefer a live fixture that actually carries crests + sources (the
          // crest-less strmfree rows are usually dead links) so the first frame
          // is a match that plays and looks right.
          const liveList = matches.filter(m => m.isLive);
          const score = (m: TvLiveMatch) =>
            ((m.homeCrest || m.awayCrest) ? 4 : 0)
            + ((m.directSources || []).some(s => s?.url && /\.m3u8/i.test(s.url)) ? 2 : 0)
            + ((m.home && m.away) ? 1 : 0);
          const top = liveList.sort((a, b) => score(b) - score(a))[0] || matches[0];
          if (top) { autoPlayedRef.current = true; playTvMatch(top); }
        }
      } else if (!healthy) {
        // Zero matches AND unhealthy: keep whatever we have, flag it stale.
        setFeedStale(true);
      }
    } catch {
      // Network error — the previous list stays on screen, marked stale so
      // the UI can tell the user it is reconnecting rather than lying.
      setFeedStale(true);
    }
  }, [playTvMatch, selectedStream, selectedChannel]);

  useEffect(() => {
    loadLiveFeed();
    const timer = window.setInterval(loadLiveFeed, 60_000);
    return () => window.clearInterval(timer);
  }, [loadLiveFeed]);

  // ── URL param handoff: match clicked from Sports page / Homepage → TV ──
  // Reads ?matchId= and state.tvMatch, then opens that match in the player.
  // Runs once on first healthy feed load.
  useEffect(() => {
    if (handoffDone.current || selectedStream) return;
    const params = new URLSearchParams(location.search);
    const matchId = params.get('matchId');
    const handoff = (location.state as { tvMatch?: Record<string, unknown> } | null)?.tvMatch;
    if (!matchId && !handoff) return;
    const feed = liveFeed;
    if (!feed.length && !handoff) return;
    // Try to find the match in the current feed by id
    const target = matchId ? feed.find(m => m.id === matchId) : null;
    if (target) {
      handoffDone.current = true;
      playTvMatch(target);
      // Clear the params so refresh doesn't re-handoff
      window.history.replaceState({}, '', '/tv');
      return;
    }
    // If we have handoff state but no feed match yet, construct a synthetic match
    if (handoff && !target) {
      const home = (handoff.home as string) || '';
      const away = (handoff.away as string) || '';
      const directSources = (handoff.directSources as Array<{ url: string; label?: string; quality?: string }>) || [];
      const m3u8 = directSources.find(s => s?.url && /\.m3u8(?:$|[?#])/i.test(s.url));
      const nonEmbed = directSources.find(s => s?.url && !isEmbedUrl(s.url) && !/\.m3u8(?:$|[?#])/i.test(s.url));
      const embed = directSources.find(s => s?.url && isEmbedUrl(s.url));
      const best = m3u8 || nonEmbed || embed || null;
      if (best?.url || handoff.exactEmbedUrl) {
        handoffDone.current = true;
        const isHls = best?.url ? /\.m3u8/i.test(best.url) : false;
        const isEmbed = best?.url ? isEmbedUrl(best.url) : false;
        const ladder = isHls ? buildHlsLadder(directSources) : [];
        const handoffResolvedUrl = isHls ? (ladder[0] || (best?.url ? proxyStreamUrl(best.url) : '')) : (best?.url || '');
        setFallbackSrcs(ladder.slice(1));
        setSelectedStream({
          id: (handoff.id as string) || matchId || 'handoff',
          match_id: (handoff.id as string) || matchId || '',
          match_title: handoff.event as string || `${home} vs ${away}`,
          home_team: home, away_team: away,
          league: handoff.league as string || '',
          stream_url: handoffResolvedUrl || (handoff.exactEmbedUrl as string || ''),
          stream_type: isHls ? 'hls' : (isEmbed ? 'iframe' : 'hls'),
          quality: best?.quality || 'Auto',
          language: 'English',
        });
        setSelectedChannel(null);
        setIsPlaying(true);
        // Kick off async pool resolution for a better proxy
        if (isHls && best?.url) {
          poolProxyStreamUrl(best.url).then(poolUrl => {
            if (poolUrl && poolUrl !== handoffResolvedUrl) {
              setSelectedStream(prev => prev ? { ...prev, stream_url: poolUrl } : prev);
            }
          });
          // Append the alive broadcaster ladder (match-sources) behind the
          // feed ladder — a dead lead source cascades to a working channel.
          void enrichLadderFromMatchSources({
            home: home || undefined,
            away: away || undefined,
            sport: (handoff.sport as string) || undefined,
            league: (handoff.league as string) || undefined,
            event: (handoff.event as string) || undefined,
          }, ladder);
        }
        window.history.replaceState({}, '', '/tv');
        return;
      }
    }
  }, [location.search, location.state, liveFeed, selectedStream, playTvMatch, buildHlsLadder, isEmbedUrl, proxyStreamUrl, enrichLadderFromMatchSources]);

  const activate = useCallback((index: number) => {
    const item = items[index];
    if (!item) return;
    setFocusedIndex(index);
    setIsPlaying(true);
    setFallbackSrcs([]);
    if (item.kind === 'channel') {
      setSelectedChannel(item.channel);
      setSelectedStream(null);
    } else {
      setSelectedStream(item.stream);
      setSelectedChannel(null);
    }
    wakeControls();
  }, [items, wakeControls]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      wakeControls();
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        setFocusedIndex(index => Math.min(items.length - 1, index + 1));
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        setFocusedIndex(index => Math.max(0, index - 1));
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        activate(focusedIndex);
      } else if (event.key === 'Escape' || event.key === 'Backspace') {
        event.preventDefault();
        setIsPlaying(false);
      } else if (event.key.toLowerCase() === 'f') {
        document.documentElement.requestFullscreen?.().catch(() => undefined);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activate, focusedIndex, items.length, wakeControls]);

  const playerTitle = selectedChannel?.title || (selectedStream ? titleForStream(selectedStream) : 'RealSSA TV');
  const streamUrl = selectedStream?.stream_url;

  return (
    <div
      className="min-h-screen bg-[#07090d] text-white selection:bg-amber-400 selection:text-black"
      onMouseMove={wakeControls}
      tabIndex={0}
      aria-label="RealSSA TV"
    >
      <header className={`fixed inset-x-0 top-0 z-30 flex items-center justify-between bg-gradient-to-b from-black/90 to-transparent px-8 py-7 transition-opacity duration-300 ${showControls ? 'opacity-100' : 'opacity-0'}`}>
        <div className="flex items-center gap-4">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-400 text-xl font-black text-black">R</div>
          <div>
            <p className="text-2xl font-black tracking-tight">RealSSA TV</p>
            <p className="text-xs font-semibold uppercase tracking-[0.25em] text-white/50">News · Sports · Live</p>
          </div>
        </div>
        <div className="flex items-center gap-4 text-sm font-semibold text-white/70">
          <span>{clock.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
          <span className="inline-flex items-center gap-2 rounded-full border border-red-400/30 bg-red-500/10 px-3 py-1 text-red-300"><Radio className="h-4 w-4" /> LIVE</span>
        </div>
      </header>

      <main className="mx-auto flex min-h-screen max-w-[1800px] flex-col gap-8 px-8 pb-12 pt-24 xl:px-14">
        <section className="relative overflow-hidden rounded-3xl border border-white/10 bg-black shadow-2xl shadow-black/40">
          <div className="relative aspect-video min-h-[360px] w-full">
            {isPlaying && streamUrl && isHlsUrl(streamUrl) ? (
              <HlsPlayer
                src={streamUrl}
                autoPlay
                controls
                className="object-contain"
                fallbackSrcs={fallbackSrcs}
                onExhausted={() => {
                  // Every source died (e.g. a signed token expired mid-play).
                  // Re-resolve THIS fixture fresh and restart on a live one.
                  const meta = selectedStream
                    ? { home: selectedStream.home_team, away: selectedStream.away_team, league: selectedStream.league, event: selectedStream.match_title, kickoff: (selectedStream as { kickoff?: string }).kickoff }
                    : {};
                  void resolveFreshStreams(meta).then(fresh => {
                    const freshLadder = buildHlsLadder(fresh.map(f => ({ url: f.url })));
                    if (!freshLadder.length) return;
                    setSelectedStream(prev => prev ? { ...prev, stream_url: freshLadder[0] } : prev);
                    setFallbackSrcs(freshLadder.slice(1));
                  });
                }}
              />
            ) : isPlaying && (selectedChannel?.embedUrl || streamUrl) ? (
              <iframe
                title={playerTitle}
                src={selectedChannel?.embedUrl || streamUrl}
                className="h-full w-full border-0"
                allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
                allowFullScreen
              />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-4 bg-gradient-to-br from-zinc-950 via-[#111827] to-black text-center">
                <Play className="h-16 w-16 text-amber-400" />
                <p className="text-2xl font-bold">Press Enter to play</p>
                <p className="text-sm text-white/50">Use the arrow keys or TV remote to choose a channel</p>
              </div>
            )}
          </div>
          <div className="pointer-events-none absolute left-6 top-6 flex items-center gap-3 rounded-xl bg-black/55 px-3 py-2 backdrop-blur-md">
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-amber-400 text-sm font-black text-black">R</span>
            <span className="text-sm font-black tracking-wide text-white">REALSSA</span>
          </div>
          <div className="pointer-events-none absolute right-6 top-6 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-black uppercase tracking-[0.18em] text-white shadow-lg shadow-red-900/40">
            ● Live
          </div>
          <div className={`absolute inset-x-0 bottom-0 flex items-end justify-between bg-gradient-to-t from-black/95 via-black/50 to-transparent px-8 pb-7 pt-20 transition-opacity duration-300 ${showControls ? 'opacity-100' : 'opacity-0'}`}>
            <div>
              <p className="mb-2 text-xs font-bold uppercase tracking-[0.22em] text-amber-300">Now watching</p>
              <h1 className="text-3xl font-black tracking-tight xl:text-4xl">{playerTitle}</h1>
              {selectedStream?.league && <p className="mt-1 text-sm text-white/60">{selectedStream.league} · {selectedStream.quality || 'HD'}</p>}
            </div>
            <div className="flex items-center gap-3">
              <button onClick={() => setIsPlaying(value => !value)} className="tv-control" aria-label={isPlaying ? 'Pause' : 'Play'}>
                {isPlaying ? <Pause /> : <Play />}
              </button>
              <button onClick={() => document.documentElement.requestFullscreen?.().catch(() => undefined)} className="tv-control" aria-label="Fullscreen"><Maximize /></button>
              <span className="tv-control" aria-label="Volume"><Volume2 /></span>
            </div>
          </div>
          <div className="pointer-events-none absolute inset-x-0 bottom-0 translate-y-full overflow-hidden border-t border-amber-300/30 bg-amber-400 py-2 text-black">
            <div className="whitespace-nowrap text-xs font-black uppercase tracking-[0.14em] [animation:tvTicker_28s_linear_infinite]">
              {TV_GRAPHICS.join('   •   ')}   •   {TV_GRAPHICS.join('   •   ')}
            </div>
          </div>
        </section>

        <section className="-mt-8 flex items-center gap-4 overflow-hidden rounded-xl border border-white/10 bg-black/80 px-5 py-3 shadow-lg" aria-label="TV news ticker">
          <span className="shrink-0 rounded bg-red-600 px-3 py-1 text-[10px] font-black uppercase tracking-[0.2em]">Breaking</span>
          <div className="min-w-0 overflow-hidden whitespace-nowrap text-sm font-semibold text-white/80">
            <span className="inline-block [animation:tvTicker_32s_linear_infinite]">{TV_GRAPHICS.join('   •   ')}   •   {TV_GRAPHICS.join('   •   ')}</span>
          </div>
          <span className="shrink-0 text-xs font-bold text-white/50">{clock.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
        </section>

        {/* ── What's On Now — Internet-crawled live sports feed ── */}
        {liveFeed.length > 0 && (
          <section aria-label="Live sports from the internet">
            <div className="mb-4 flex items-end justify-between">
              <div>
                <p className="text-xs font-bold uppercase tracking-[0.25em] text-red-300">
                  {feedStale ? 'Reconnecting…' : 'Crawled from the internet'}
                </p>
                <h2 className="mt-1 text-3xl font-black">What's On Now</h2>
              </div>
              <span className="inline-flex items-center gap-2 rounded-full border border-red-400/30 bg-red-500/10 px-3 py-1 text-xs font-bold text-red-300">
                <Radio className="h-4 w-4" /> {liveFeed.length} live
              </span>
            </div>
            <div className="grid grid-cols-1 gap-3 pb-2 md:grid-cols-2">
              {liveFeed.map(match => (
                <MatchRow
                  key={match.id}
                  match={toFeedMatch(match)}
                  variant="broadcast"
                  onWatch={() => playTvMatch(match)}
                />
              ))}
            </div>
          </section>
        )}

        <section>
          <div className="mb-4 flex items-end justify-between">
            <div><p className="text-xs font-bold uppercase tracking-[0.25em] text-amber-300">Browse</p><h2 className="mt-1 text-3xl font-black">Live TV</h2></div>
            <div className="flex items-center gap-2 text-xs text-white/50"><ChevronLeft className="h-4 w-4" /> Remote ready <ChevronRight className="h-4 w-4" /></div>
          </div>
          <div className="grid grid-cols-2 gap-5 md:grid-cols-4 xl:grid-cols-6" role="listbox" aria-label="Live TV channels and streams">
            {items.map((item, index) => {
              const title = item.kind === 'channel' ? item.channel.title : titleForStream(item.stream);
              const image = item.kind === 'channel' ? item.channel.thumbnail : undefined;
              const active = index === focusedIndex;
              return (
                <button
                  key={`${item.kind}-${item.id}`}
                  onFocus={() => setFocusedIndex(index)}
                  onClick={() => activate(index)}
                  className={`group relative aspect-video overflow-hidden rounded-2xl border-2 bg-zinc-900 text-left transition duration-200 ${active ? 'scale-[1.04] border-amber-400 shadow-xl shadow-amber-400/20' : 'border-white/10 hover:border-white/40'}`}
                  role="option"
                  aria-selected={active}
                >
                  {image ? <img src={image} alt="" className="absolute inset-0 h-full w-full object-cover opacity-80 transition group-hover:scale-105" /> : <div className="absolute inset-0 bg-gradient-to-br from-red-950 via-zinc-900 to-amber-950" />}
                  <div className="absolute inset-0 bg-gradient-to-t from-black via-black/20 to-transparent" />
                  <div className="absolute inset-x-0 bottom-0 p-4"><p className="line-clamp-2 text-sm font-extrabold">{title}</p><p className="mt-1 text-[10px] font-bold uppercase tracking-wider text-white/50">{item.kind === 'channel' ? item.channel.source : item.stream.quality || 'Live sports'}</p></div>
                  {active && <span className="absolute left-3 top-3 rounded-full bg-amber-400 px-2 py-1 text-[10px] font-black uppercase text-black">Selected</span>}
                </button>
              );
            })}
          </div>
          {loading && <p className="mt-4 text-sm text-white/50">Refreshing live sports…</p>}
          {error && <p className="mt-4 text-sm text-amber-200">Live TV is showing available channels while sports refreshes.</p>}
        </section>
      </main>

      <style>{`.tv-control{display:inline-flex;height:48px;width:48px;align-items:center;justify-content:center;border-radius:9999px;background:rgba(255,255,255,.12);color:white;transition:transform .2s,background .2s}.tv-control:hover,.tv-control:focus{background:#fbbf24;color:#050505;transform:scale(1.08);outline:none}.tv-control svg{height:20px;width:20px}@keyframes tvTicker_28s{from{transform:translateX(0)}to{transform:translateX(-50%)}}@keyframes tvTicker_32s{from{transform:translateX(0)}to{transform:translateX(-50%)}}`}</style>
    </div>
  );
}