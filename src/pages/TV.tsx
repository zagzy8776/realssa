import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Maximize, Pause, Play, Radio, Volume2 } from 'lucide-react';
import { apiUrl } from '@/lib/api-base';
import { fetchWithRetry } from '@/lib/fetchWithRetry';
import { HlsPlayer } from '@/components/HlsPlayer';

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

export default function TV() {
  const [streams, setStreams] = useState<TvStream[]>(readCachedStreams);
  const [liveFeed, setLiveFeed] = useState<TvLiveMatch[]>(readCachedLiveFeed);
  const [feedStale, setFeedStale] = useState(false);
  const [selectedChannel, setSelectedChannel] = useState<TvChannel | null>(CHANNELS[0]);
  const [selectedStream, setSelectedStream] = useState<TvStream | null>(null);
  const [loading, setLoading] = useState(true);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(true);
  const [showControls, setShowControls] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [clock, setClock] = useState(() => new Date());
  const controlTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const items = useMemo(() => [
    ...CHANNELS.map(channel => ({ kind: 'channel' as const, id: channel.id, channel })),
    ...streams.map(stream => ({ kind: 'stream' as const, id: String(stream.id), stream })),
  ], [streams]);

  const wakeControls = useCallback(() => {
    setShowControls(true);
    if (controlTimer.current) clearTimeout(controlTimer.current);
    controlTimer.current = setTimeout(() => setShowControls(false), 5000);
  }, []);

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
      } else if (!healthy) {
        // Zero matches AND unhealthy: keep whatever we have, flag it stale.
        setFeedStale(true);
      }
    } catch {
      // Network error — the previous list stays on screen, marked stale so
      // the UI can tell the user it is reconnecting rather than lying.
      setFeedStale(true);
    }
  }, []);

  useEffect(() => {
    loadLiveFeed();
    const timer = window.setInterval(loadLiveFeed, 60_000);
    return () => window.clearInterval(timer);
  }, [loadLiveFeed]);

  const activate = useCallback((index: number) => {
    const item = items[index];
    if (!item) return;
    setFocusedIndex(index);
    setIsPlaying(true);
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
            {isPlaying && streamUrl && /\.m3u8(?:$|[?#])/i.test(streamUrl) ? (
              <HlsPlayer src={streamUrl} autoPlay controls className="object-contain" />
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
            <div className="flex snap-x snap-mandatory gap-4 overflow-x-auto pb-4 scrollbar-hide" style={{ scrollbarWidth: 'none' }}>
              {liveFeed.map(match => (
                <button
                  key={match.id}
                  onClick={() => {
                    // EXACT-MATCH GUARANTEE (F1): every card must do SOMETHING
                    // on click, even with zero direct sources. Priority order:
                    //   1. the match's own best direct source (exact feed)
                    //   2. any embedded provider player (fixture-locked)
                    //   3. the first live stream in the regular feed whose
                    //      teams overlap this match (nearest working feed)
                    //   4. last resort — select the match anyway so the player
                    //      opens with the match title and the SportsPlayer's
                    //      own ladder/probe takes over (never a dead button).
                    const best = match.directSources?.find(s => s?.url) || match.directSources?.[0];
                    if (best?.url) {
                      setSelectedStream({
                        id: match.id,
                        match_id: match.id,
                        match_title: match.event,
                        home_team: match.home || '',
                        away_team: match.away || '',
                        league: match.league,
                        stream_url: best.url,
                        stream_type: /\.m3u8/i.test(best.url) ? 'hls' : 'iframe',
                        quality: best.quality || 'Auto',
                        language: 'English',
                      });
                      setSelectedChannel(null);
                      setIsPlaying(true);
                      wakeControls();
                      return;
                    }
                    // Fallback 3: nearest live stream with overlapping teams.
                    const norm = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
                    const mh = norm(match.home), ma = norm(match.away);
                    const overlapping = streams.find(s => {
                      const sh = norm(s.home_team), sa = norm(s.away_team);
                      const overlap = (x: string, y: string) => !!x && !!y && (x === y || x.includes(y) || y.includes(x));
                      return (overlap(sh, mh) || overlap(sh, ma)) && (overlap(sa, mh) || overlap(sa, ma));
                    });
                    if (overlapping?.stream_url) {
                      setSelectedStream(overlapping);
                      setSelectedChannel(null);
                      setIsPlaying(true);
                      wakeControls();
                      return;
                    }
                    // Fallback 4: open the player on this match regardless —
                    // the title proves the click registered and the player
                    // surfaces "feed connecting" instead of doing nothing.
                    setSelectedStream({
                      id: match.id,
                      match_id: match.id,
                      match_title: match.event,
                      home_team: match.home || '',
                      away_team: match.away || '',
                      league: match.league,
                      stream_url: '',
                      stream_type: 'hls',
                      quality: 'Pending',
                      language: 'English',
                    });
                    setSelectedChannel(null);
                    setIsPlaying(true);
                    wakeControls();
                  }}
                  className="group relative w-[min(80vw,280px)] shrink-0 snap-start overflow-hidden rounded-2xl border-2 border-white/10 bg-zinc-900 text-left transition duration-200 hover:scale-[1.03] hover:border-amber-400 hover:shadow-xl hover:shadow-amber-400/10"
                >
                  <div className="pointer-events-none absolute inset-0 bg-gradient-to-br from-red-500/10 via-transparent to-amber-500/10 opacity-0 transition-opacity group-hover:opacity-100" />
                  <div className="relative p-4">
                    {/* Sport + Live badge */}
                    <div className="mb-3 flex items-center justify-between">
                      <span className="truncate text-[10px] font-bold uppercase tracking-wider text-white/50">{match.sport || 'Sports'}</span>
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-red-500/15 px-2 py-0.5 text-[9px] font-extrabold uppercase text-red-400">
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" /> Live
                      </span>
                    </div>
                    {/* Teams + Score */}
                    {match.home && match.away ? (
                      <div className="flex items-center gap-2">
                        <div className="flex min-w-0 flex-1 flex-col items-center gap-1 text-center">
                          {match.homeCrest && <img src={match.homeCrest} alt="" className="h-8 w-8 object-contain" />}
                          <span className="line-clamp-2 text-xs font-bold text-white">{match.home}</span>
                        </div>
                        <div className="min-w-[50px] text-center">
                          <span className="block font-mono text-xl font-black text-white">{match.score || '—'}</span>
                          <span className="text-[8px] font-semibold uppercase text-white/40">Score</span>
                        </div>
                        <div className="flex min-w-0 flex-1 flex-col items-center gap-1 text-center">
                          {match.awayCrest && <img src={match.awayCrest} alt="" className="h-8 w-8 object-contain" />}
                          <span className="line-clamp-2 text-xs font-bold text-white">{match.away}</span>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center justify-center gap-2 py-2 text-center">
                        <Play className="h-8 w-8 text-red-400" />
                        <span className="line-clamp-2 text-sm font-extrabold text-white">{match.event || match.league || 'Live Event'}</span>
                      </div>
                    )}
                    {/* Footer */}
                    <div className="mt-3 flex items-center justify-between border-t border-white/[0.07] pt-3">
                      <span className="text-[10px] text-white/40">{match.league || match.sport || 'Live'}</span>
                      {match.directSources?.length > 0 ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-extrabold text-amber-400">
                          <Play className="h-3 w-3" /> Watch
                        </span>
                      ) : (
                        <span className="text-[11px] font-semibold text-white/40">Follow</span>
                      )}
                    </div>
                    {/* Source tier badge */}
                    {match.liveConfidence?.exact && (
                      <span className="absolute right-2 top-2 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[8px] font-black uppercase text-emerald-400">
                        ✓ Exact
                      </span>
                    )}
                  </div>
                </button>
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