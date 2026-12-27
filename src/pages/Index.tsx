import { API_BASE_URL, apiUrl } from '@/lib/api-base';
import { rankFeed, getReaderProfile, rememberStory } from '@/lib/feedRanking';
import Header from "@/components/Header";
import SocialButtons from "@/components/SocialButtons";
import HeroSection from "@/components/HeroSection";
import Footer from "@/components/Footer";

import LazyAd from "@/components/LazyAd";
import NewsCard from "@/components/NewsCard";
import NewsTicker from "@/components/NewsTicker";
import SEO from "@/components/SEO";
import { useEffect, useState, useRef, useCallback } from "react";
import { trackModuleEvent } from "@/lib/preferences";
import ReadProgressBar from "@/components/ReadProgressBar";
import { usePullToRefresh } from "@/hooks/usePullToRefresh";
import { SkeletonGrid } from "@/components/SkeletonCard";
import MostRead from "@/components/MostRead";
import { Capacitor } from "@capacitor/core";
import LoadingOverlay from "@/components/LoadingOverlay";
import StoryGroupCard from "@/components/StoryGroupCard";
import { Search, RefreshCw } from "lucide-react";
import HomepageSportsHub from '@/components/HomepageSportsHub';
import ShuffleFeed from '@/components/ShuffleFeed';
import CategoryRail from '@/components/CategoryRail';
import UtilityStrip from '@/components/UtilityStrip';
import ForYouRail from '@/components/ForYouRail';
import HomepageVideoHub from '@/components/HomepageVideoHub';
import RealSSASearchModal from "@/components/RealSSASearchModal";
import { useNavigate } from "react-router-dom";

// HTML skeleton in index.html handles all first-load visuals.
// Never show the cinematic BrandLoader splash — skip it every session.
const SPLASH_SESSION_KEY = 'realssa_splash_shown';
let initialLoadDone = true; // Always true — HTML skeleton replaces this


const Index = () => {
  const navigate = useNavigate();
  const lastSyncTimeRef = useRef(0);
  const [initialProfile] = useState(getReaderProfile);
  const profileRef = useRef(initialProfile);
  const seenFeedIds = useRef<Set<string>>(new Set());
  const [activeFilter, setActiveFilter] = useState('all');
  const [isAiSearchOpen, setIsAiSearchOpen] = useState(false);
  const [fabOpen, setFabOpen] = useState(false);

  const [stories, setStories] = useState([]);
  const [allArticles, setAllArticles] = useState([]);
  const [trendingArticles, setTrendingArticles] = useState([]);
  const [storyGroups, setStoryGroups] = useState([]);
  const homeRequest = useRef<AbortController | null>(null);
  const [visibleCount, setVisibleCount] = useState(12);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [initialLoading, setInitialLoading] = useState(false);
  const [error, setError] = useState(null);
  // cursor-based infinite scroll for homepage feed
  const [feedCursor, setFeedCursor] = useState<string | null>(null);
  const [feedHasMore, setFeedHasMore] = useState(true);
  const [feedLoadingMore, setFeedLoadingMore] = useState(false);
  const [feedLoadError, setFeedLoadError] = useState(false);

  useEffect(() => {
    fetchStories();

    // Clean up stale localStorage entries (e.g. offline digest older than 48 hours)
    try {
      const offlineDigestStr = localStorage.getItem('realssa_offline_digest');
      if (offlineDigestStr) {
        const digest = JSON.parse(offlineDigestStr);
        if (digest.timestamp && Date.now() - digest.timestamp > 2 * 24 * 60 * 60 * 1000) { // 2 days
          localStorage.removeItem('realssa_offline_digest');
        }
      }
    } catch (e) { }

    // Register app-close telemetry sync hooks to ensure light user profiles get saved
    const handleCloseSync = () => {
      try {
        const now = Date.now();
        // Throttle telemetry sync to once every 5 minutes (300,000 ms) to save battery/data
        if (now - lastSyncTimeRef.current < 300000) return;

        const deviceId = localStorage.getItem('realssa_device_uuid');
        const prefs = JSON.parse(localStorage.getItem('realssa_preferences') || '{}');
        if (deviceId && prefs.counts) {
          navigator.sendBeacon(
            apiUrl('/api/profile/sync'),
            JSON.stringify({ deviceId, counts: prefs.counts })
          );
          lastSyncTimeRef.current = now;
        }
      } catch (err) { }
    };

    window.addEventListener('beforeunload', handleCloseSync);

    // Register Capacitor Native App state change listener for resilient mobile backgrounding
    let nativeAppListener: any = null;
    if (Capacitor.isNativePlatform()) {
      import('@capacitor/app').then(({ App }) => {
        App.addListener('appStateChange', ({ isActive }) => {
          if (!isActive) {
            try {
              const now = Date.now();
              if (now - lastSyncTimeRef.current < 300000) return;

              const deviceId = localStorage.getItem('realssa_device_uuid');
              const prefs = JSON.parse(localStorage.getItem('realssa_preferences') || '{}');
              if (deviceId && prefs.counts) {
                fetch(apiUrl('/api/profile/sync'), {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ deviceId, counts: prefs.counts }),
                  keepalive: true
                }).then(() => {
                  lastSyncTimeRef.current = now;
                }).catch(() => { });
              }
            } catch (err) { }
          }
        });
      }).catch(() => { });
    }

    return () => {
      homeRequest.current?.abort();
      window.removeEventListener('beforeunload', handleCloseSync);
      if (nativeAppListener) {
        nativeAppListener.remove();
      }
    };
  }, []);

  const fetchStories = async (isRefresh = false) => {
    homeRequest.current?.abort();
    const request = new AbortController();
    homeRequest.current = request;
    let servedFromCache = false;
    try {
      setError(null);
      profileRef.current = getReaderProfile();
      if (isRefresh) {
        // A deliberate refresh starts a new discovery shuffle while preserving topic affinity.
        profileRef.current = { ...profileRef.current, seed: `${profileRef.current.seed}:refresh:${Date.now()}:${Math.random().toString(36).slice(2)}` };
        setRefreshing(true);
        seenFeedIds.current.clear();
        setFeedCursor(null);
        setFeedHasMore(true);
        setVisibleCount(12);
      }

      // Generate or retrieve persistent device UUID
      try {
        let savedId = localStorage.getItem('realssa_device_uuid');
        if (!savedId) {
          savedId = crypto.randomUUID ? crypto.randomUUID() : 'dev-' + Math.random().toString(36).substring(2, 15);
          localStorage.setItem('realssa_device_uuid', savedId);
        }
      } catch (uuidErr) { }

      const ts = Date.now();

      const isNotPunch = (item: any) => {
        const sourceName = (item.source_name || item.source || '').toLowerCase().trim();
        const url = (item.url || item.external_link || item.externalLink || '').toLowerCase();
        return sourceName !== 'punch' && sourceName !== 'the punch' && !url.includes('punchng.com');
      };

      // ── Stale-While-Revalidate: show cached articles INSTANTLY ──────────
      // If we have a recent cache (< 5 min), render it immediately so the
      // page feels instant, then fetch fresh data silently in the background.
      const CACHE_KEY = 'realssa_home_cache_v2';
      const CACHE_TTL = 30 * 1000; // 30 seconds
      let cachedStories = [];
      try {
        const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
        if (cached && ts - cached.ts < CACHE_TTL && Array.isArray(cached.articles) && cached.articles.length > 0) {
          setAllArticles(rankFeed(cached.articles, profileRef.current));
          cachedStories = Array.isArray(cached.stories) ? cached.stories : [];
          setStories(cachedStories);
          setLoading(false);
          servedFromCache = true;
        }
      } catch (cacheReadErr) { }

      const readList = async (path: string) => {
        // The Vercel candidate pool and featured headlines are public and ranked on-device.
        const shared = !Capacitor.isNativePlatform() && path.startsWith('/api/articles');
        const timeout = new AbortController();
        const abortOnCleanup = () => timeout.abort();
        const timer = window.setTimeout(() => timeout.abort(), path.includes('/articles?') ? 12000 : 8000);
        request.signal.addEventListener('abort', abortOnCleanup, { once: true });
        const response = await fetch(shared ? API_BASE_URL + path : apiUrl(path), { signal: timeout.signal });
        window.clearTimeout(timer);
        request.signal.removeEventListener('abort', abortOnCleanup);
        if (!response.ok) throw new Error(`Home feed returned ${response.status}`);
        const rows = await response.json();
        if (!Array.isArray(rows)) throw new Error('Invalid home feed');
        return rows;
      };

      // Each section paints as its own response arrives.
      const featured = readList('/api/articles/featured').then(rows => {
        const items = rows.filter(isNotPunch);
        if (!request.signal.aborted && items.length) setStories(items);
        return items.length ? items : cachedStories;
      }).catch((error) => {
        if (!request.signal.aborted) console.warn('[Homepage] featured request failed:', error);
        return cachedStories;
      });
      void readList('/api/stories/grouped').then(groups => {
        if (request.signal.aborted) return;
        setStoryGroups(groups
          .map(g => ({ ...g, sources: (g.sources || []).filter(isNotPunch) }))
          .filter(g => g.sources.length));
      }).catch((error) => {
        // Optional grouped stories must never block or reserve homepage space.
        if (!request.signal.aborted) console.warn('[Homepage] grouped stories request failed:', error);
        if (!request.signal.aborted) setStoryGroups([]);
      });

      const initialLimit = 48;
      const initialNews = await readList(`/api/articles?limit=${initialLimit}&candidates=1${isRefresh ? '&fresh=1' : ''}`);
      if (request.signal.aborted) return;
      if (!initialNews.length && servedFromCache) return;
      const initialFiltered = (initialNews || []).filter(isNotPunch);

      // Reset error state on successful fetch
      setError(null);

      const initialUnique = rankFeed(initialFiltered, profileRef.current);
      // /api/feed/foryou expects an ISO published_at cursor, not an item count.
      // Anchor pagination to the oldest RSS article already displayed.
      const oldestRssArticle = initialNews
        .filter((article: any) => String(article.id || '').startsWith('rss-') && article.date)
        .sort((a: any, b: any) => new Date(a.date).getTime() - new Date(b.date).getTime())[0];
      setFeedCursor(oldestRssArticle ? new Date(oldestRssArticle.date).toISOString() : null);
      setFeedHasMore(initialNews.length >= initialLimit);
      setFeedLoadError(false);

      // Keep the reader-specific order stable while scrolling
      // register seen IDs so cursor-based loadMore won't repeat them
      initialUnique.forEach((a: any) => { if (a.id) seenFeedIds.current.add(a.id); });
      setAllArticles(initialUnique);
      setLoading(false);
      if (isRefresh) setRefreshing(false);

      // Keep the current articles available even if the featured service is slow.
      const saveCache = (loadedStories: any[]) => {
        if (request.signal.aborted) return;
        try {
          localStorage.setItem(CACHE_KEY, JSON.stringify({
            ts: Date.now(),
            articles: initialFiltered,
            stories: loadedStories.slice(0, 5),
          }));
        } catch { /* Storage may be full or unavailable. */ }
      };
      saveCache(cachedStories);
      void featured.then(saveCache);

      // Offline digest caching (WiFi only)
      try {
        const { Network } = await import('@capacitor/network');
        const netStatus = await Network.getStatus();
        if (netStatus.connected && netStatus.connectionType === 'wifi') {
          if (initialFiltered.length) localStorage.setItem('realssa_offline_digest', JSON.stringify({
            timestamp: Date.now(), articles: initialFiltered.slice(0, 20)
          }));
        }
      } catch (e) { }

      // Hide initial loading state after first successful fetch
      if (initialLoading) {
        setInitialLoading(false);
        initialLoadDone = true;
        try { sessionStorage.setItem(SPLASH_SESSION_KEY, '1'); } catch { }
      }
    } catch (err) {
      if (request.signal.aborted || servedFromCache) return;
      // Do not silently replace a failed live request with stale content. A
      // several-hour-old digest can make a deployment/API outage look like a
      // healthy but unchanged homepage. Keep the digest only as an explicit
      // user-retry option in storage; the visible state must explain the live
      // feed failure and offer refresh.
      let loadedFromCache = false;
      try {
        const offlineData = localStorage.getItem('realssa_offline_digest');
        if (offlineData) {
          const { articles: cachedArticles, timestamp } = JSON.parse(offlineData);
          if (Array.isArray(cachedArticles) && cachedArticles.length > 0 && timestamp) {
            const ageHours = Math.floor((Date.now() - timestamp) / 3600000);
            console.warn(`[Homepage] Live feed failed; stale digest available (${ageHours}h old) but not rendered automatically.`);
          }
        }
      } catch (cacheLoadErr) {
        console.error('Failed to load daily digest cache:', cacheLoadErr);
      }

      setError('Live stories are temporarily unavailable. Please pull down to retry.');

      if (initialLoading) {
        setInitialLoading(false);
        initialLoadDone = true;
      }
    } finally {
      if (!request.signal.aborted) {
        setRefreshing(false);
        setLoading(false);
      }
    }
  };

  // load more articles from the cursor-based /api/feed/foryou endpoint
  const loadMoreFeed = useCallback(async () => {
    // Manual "Load more" button may fire even when the last cursor expired:
    // drop the stale cursor and re-fetch from the top instead of dead-ending.
    if (feedLoadingMore) return;
    if (!feedHasMore && !feedCursor) return;
    setFeedLoadingMore(true);
    setFeedLoadError(false);
    try {
      const deviceId = localStorage.getItem('realssa_device_uuid') || '';
      const excludeList = Array.from(seenFeedIds.current).slice(-100).join(',');
      const params = new URLSearchParams({ limit: '250', candidates: '1' });
      if (deviceId) params.set('deviceId', deviceId);
      if (feedCursor && feedHasMore) params.set('cursor', feedCursor);
      if (excludeList) params.set('exclude', excludeList);
      const res = await fetch(apiUrl(`/api/feed/foryou?${params.toString()}`));
      if (!res.ok) throw new Error('feed failed');
      const data = await res.json();
      const incoming = (data.articles || []).filter((a: any) => {
        if (!a.id || seenFeedIds.current.has(a.id)) return false;
        seenFeedIds.current.add(a.id);
        return true;
      });
      // Preserve the existing order while ranking the next unseen batch.
      const ranked = rankFeed(incoming, getReaderProfile());
      setAllArticles(prev => [...prev, ...ranked]);
      const lastIncoming = ranked[ranked.length - 1];
      if (data.hasMore === true) {
        // Trust the server's explicit flag and cursor. Homepage candidates
        // mode returns a numeric offset; echoing that offset back is what
        // advances pagination instead of re-serving the first page.
        setFeedCursor(data.nextCursor || (lastIncoming?.date ? new Date(lastIncoming.date).toISOString() : feedCursor));
        setFeedHasMore(true);
      } else if (data.hasMore === false) {
        // Server says the live pool is exhausted right now. Keep the feed
        // scrollable: a fresh pull (cursor dropped) can still yield unseen
        // live items because the seen-set filters repeats.
        setFeedCursor(null);
        setFeedHasMore(false);
      } else {
        // Older response shape (cursor only). A full page implies more.
        const pageSize = (data.articles || []).length;
        const nextCursor = data.nextCursor || (pageSize >= 50 && lastIncoming?.date ? new Date(lastIncoming.date).toISOString() : null);
        setFeedCursor(nextCursor);
        setFeedHasMore(Boolean(nextCursor));
      }
      if (!incoming.length && data.nextCursor) setFeedLoadError(true);
    } catch (error) {
      console.error('[Homepage infinite scroll] Failed to load next page:', error);
      setFeedLoadError(true);
    } finally {
      setFeedLoadingMore(false);
    }
  }, [feedLoadingMore, feedHasMore, feedCursor]);

  usePullToRefresh({ onRefresh: () => fetchStories(true), threshold: 100, disabled: loading || refreshing });

  const getImage = (item) => {
    if (!item.image) return null;
    return item.image.startsWith('//') ? 'https:' + item.image : item.image;
  };

  // Brand rule: hero side-stories are RealSSA — never show external source.
  const sourceLabel = (_a: any) => 'REALSSA';
  const ageLabel = (a: any) => {
    const raw = a.date || a.published_at;
    if (!raw) return '';
    const diff = Math.floor((Date.now() - new Date(raw).getTime()) / 60000);
    if (Number.isNaN(diff) || diff < 0) return '';
    if (diff < 1) return 'just now';
    if (diff < 60) return `${diff}m ago`;
    if (diff < 1440) return `${Math.floor(diff / 60)}h ago`;
    return new Date(raw).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  };

  const getFilteredArticles = () => {
    if (activeFilter === 'sports') return allArticles.filter((a: any) => a.category === 'sports');
    if (activeFilter === 'nigeria') return allArticles.filter((a: any) => ['nigerian-news','nigeria','nigerian-politics','nigerian-business'].includes(a.category || ''));
    if (activeFilter === 'world') return allArticles.filter((a: any) => ['world','uk','usa','africa'].includes(a.category || ''));
    if (activeFilter === 'tech') return allArticles.filter((a: any) => ['tech','crypto','business'].includes(a.category || ''));
    if (activeFilter === 'politics') return politicsArticles;
    if (activeFilter === 'entertainment') return entertainmentArticles;
    return allArticles;
  };

  const filteredArticles = getFilteredArticles();
  const heroArticle = allArticles.find((art: any) => art.image && !/(placeholder|logo|icon|favicon)/i.test(art.image)) || allArticles[0] || stories[0];
  const discoverArticles = filteredArticles.filter((article: any) => article.id !== heroArticle?.id);
  const visibleArticles = discoverArticles.slice(0, visibleCount);
  const leadSideStories = allArticles.filter((article: any) =>
    article.id !== heroArticle?.id && article.image && !/(placeholder|logo|icon|favicon)/i.test(article.image)
  ).slice(0, 2);
  const topStories = allArticles.filter((article: any) => article.id !== heroArticle?.id).slice(0, 3);
  const homepagePriorityIds = [
    heroArticle?.id,
    ...leadSideStories.map((article: any) => article.id),
    ...topStories.map((article: any) => article.id),
  ].filter(Boolean) as string[];

  // Per-desk homepage rails. The Discover pool is sports-dominated, so each
  // rail fetches its own endpoint (Politics = Nigerian politics via the
  // Nigerian feed, filtered client-side) and hides itself if it's empty.
  const politicsArticles = allArticles.filter((a: any) => a.category === 'nigerian-politics' || a.category === 'politics');
  const entertainmentArticles = allArticles.filter((a: any) => ['entertainment', 'culture', 'nollywood'].includes(a.category || ''));

  // Sectioned homepage (not a river): one lead + three text rows per section.
  const byCategory = (cats: string[]) =>
    discoverArticles.filter((a: any) => cats.includes(a.category || ''));
  const homeSections = [
    { title: 'Nigeria', href: '/nigeria', cats: ['nigerian-news', 'nigeria', 'nigerian-politics', 'nigerian-business'] },
    { title: 'World', href: '/world-news', cats: ['world', 'uk', 'usa', 'africa'] },
    { title: 'Sports', href: '/sports', cats: ['sports', 'nigerian-sports'] },
    { title: 'Business & Tech', href: '/business', cats: ['business', 'tech', 'crypto'] },
    { title: 'Entertainment', href: '/entertainment', cats: ['entertainment', 'culture', 'nollywood'] },
  ].map(s => ({ ...s, items: byCategory(s.cats) })).filter(s => s.items.length > 0);
  const [density, setDensity] = useState<'list' | 'cards'>(() => {
    try { return localStorage.getItem('realssa_density') === 'cards' ? 'cards' : 'list'; }
    catch { return 'list'; }
  });
  const toggleDensity = () => {
    setDensity(prev => {
      const next = prev === 'list' ? 'cards' : 'list';
      try { localStorage.setItem('realssa_density', next); } catch { /* private mode */ }
      return next;
    });
  };

  useEffect(() => {
    if (!heroArticle || loading) return;
    const timer = window.setTimeout(() => rememberStory(heroArticle, 'impression'), 2000);
    return () => window.clearTimeout(timer);
  }, [heroArticle?.id, loading]);

  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (loading) return;
    const sentinel = loadMoreRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting || feedLoadError) return;
        if (visibleCount < discoverArticles.length) {
          setVisibleCount(prev => prev + 6);
        } else if (feedHasMore && !feedLoadingMore) {
          // exhausted local slice — fetch next page from server
          loadMoreFeed();
        }
      },
      { rootMargin: '600px 0px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [loading, visibleCount, discoverArticles.length, feedHasMore, feedLoadingMore, feedLoadError, loadMoreFeed]);


  return (
    <div className="nr-page min-h-screen">
      {initialLoading && <LoadingOverlay />}
      <SEO
        title="RealSSA | Breaking News, Politics, Tech & Culture in Africa"
        description="RealSSA is your premier news hub for Nigeria and Africa. Get live updates on politics, entertainment, tech startups, sports, and business."
        keywords="RealSSA, Latest political news in Nigeria today, Afrobeats latest releases, Nigerian startup funding news, breaking news Africa, best news site in Nigeria, Lagos business updates, Nigerian economy breaking news, Nollywood gossip and news, African entertainment updates, Crypto regulations in Africa, Tech news Africa, Nigeria 2027 elections, African football news, Premier league updates Africa, local sports highlights, Nigeria tech ecosystem, Bitcoin Africa, Web3 Nigeria, trending news in Lagos, Abuja political news, African business trends, Nigerian music industry, Afrobeats global, Nigerian fashion trends, West African news, breaking news South Africa, breaking news Kenya, breaking news Ghana, top African news aggregator, daily news Nigeria, reliable news Africa"
      />
      {error && !loading && (
        <div className="bg-red-600/90 text-white text-center text-sm py-2 px-4">
          ⚠️ {error} — Pull down to refresh.
        </div>
      )}
      <ReadProgressBar />
      <Header />

      {/* News ticker sits right below header */}
      <NewsTicker />
      <UtilityStrip />

      <SocialButtons />

      <main style={{ paddingTop: "0.5rem" }}>

        {/* ══ HERO — Full-bleed editorial breaking story ══ */}
        {heroArticle ? (
          <section className="mx-auto grid max-w-screen-xl grid-cols-1 gap-3 px-3 pt-2 sm:px-4 lg:grid-cols-12">
            <div className="min-w-0 lg:col-span-8">
              <HeroSection article={heroArticle} />
            </div>
            <div className="grid grid-cols-2 gap-3 lg:col-span-4 lg:grid-cols-1">
              {leadSideStories.map((article: any, index: number) => {
                const target = article.external_link
                  ? `/read?url=${encodeURIComponent(article.external_link)}&id=${encodeURIComponent(article.id || '')}&title=${encodeURIComponent(article.title || '')}&category=${encodeURIComponent(article.category || 'news')}`
                  : `/article/${article.id}`;
                return (
                  <a key={article.id} href={target} className="group relative min-h-[150px] overflow-hidden rounded-xl border border-white/10 bg-[#15151d] sm:min-h-[190px] lg:min-h-0 lg:h-full">
                    <img src={getImage(article) || ''} alt="" loading="lazy" className="absolute inset-0 h-full w-full object-cover opacity-70 transition duration-500 group-hover:scale-105 group-hover:opacity-90" />
                    <div className="absolute inset-0 bg-gradient-to-t from-black via-black/35 to-transparent" />
                    <div className="absolute inset-x-0 bottom-0 p-3 sm:p-4">
                      <span className="mb-2 inline-flex rounded bg-amber-400 px-2 py-1 text-[9px] font-black uppercase tracking-wider text-black">{article.category || 'Top story'}</span>
                      <h2 className="line-clamp-3 text-xs font-extrabold leading-snug text-white sm:text-sm">{article.title}</h2>
                      <p className="mt-2 text-[10px] font-semibold text-white/55">{sourceLabel(article)}{ageLabel(article) ? ` · ${ageLabel(article)}` : ''}</p>
                    </div>
                  </a>
                );
              })}
            </div>
          </section>
        ) : loading && (
          <div aria-label="Loading top story" role="status" className="mx-3 mt-2 min-h-[clamp(280px,55vw,520px)] rounded-2xl bg-muted animate-pulse" />
        )}

        <HomepageSportsHub />

        {/* ══ CATEGORY PILL BAR ══ */}
        <div
          className="sticky z-40 px-3 sm:px-4 py-2.5"
          style={{
            top: "var(--home-filter-top, 56px)",
            background: "rgba(10,10,15,0.92)",
            backdropFilter: "blur(16px)",
            WebkitBackdropFilter: "blur(16px)",
            borderBottom: "1px solid rgba(255,255,255,0.06)",
          }}
        >
          <div className="flex gap-2 overflow-x-auto scroll-smooth overscroll-contain touch-pan-x scrollbar-hide max-w-screen-xl mx-auto">
            {[
              { key: "all", label: "All" },
              { key: "nigeria", label: "🇳🇬 Nigeria" },
              { key: "politics", label: "🗳️ Politics" },
              { key: "entertainment", label: "🎬 Entertainment" },
              { key: "sports", label: "⚽ Sports" },
              { key: "world", label: "🌍 World" },
              { key: "tech", label: "💻 Tech" },
            ].map(({ key, label }) => (
              <button
                key={key}
                onClick={() => setActiveFilter(key)}
                className={`nr-pill flex-shrink-0 ${activeFilter === key ? "nr-pill-active" : "nr-pill-inactive"}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* RealSSA Search Modal for AI quick searching */}
        <RealSSASearchModal
          isOpen={isAiSearchOpen}
          onClose={() => setIsAiSearchOpen(false)}
        />

        {/* ══ EDITORIAL 2-COLUMN GRID (Full Coverage + Trending) ══ */}
        {!loading && (storyGroups.length > 0 || topStories.length > 0) && (
          <section className="px-3 sm:px-4 py-5 max-w-screen-xl mx-auto">
            <h2 className="nr-section-title mb-4">Top Stories</h2>

            {/* Desktop: left=big card, right=2 stacked | Mobile: stack all */}
            <div className="grid grid-cols-1 lg:grid-cols-5 gap-3">

              {/* Big featured card — first trending article */}
              {topStories[0] && (
                <div className="lg:col-span-3">
                  <NewsCard
                    id={topStories[0].id}
                    title={topStories[0].title}
                    excerpt={topStories[0].excerpt || topStories[0].ai_summary || ""}
                    category={topStories[0].category || "news"}
                    image={getImage(topStories[0])}
                    readTime={topStories[0].read_time || "3 min read"}
                    date={topStories[0].published_at ? new Date(topStories[0].published_at).toLocaleDateString() : ""}
                    externalLink={topStories[0].external_link}
                    storyHash={topStories[0].story_hash}
                  />
                </div>
              )}

              {/* Right column — 2 stacked smaller cards */}
              <div className="lg:col-span-2 flex flex-col gap-3">
                {topStories.slice(1, 3).map((article: any) => (
                  <NewsCard
                    key={article.id}
                    id={article.id}
                    title={article.title}
                    excerpt=""
                    category={article.category || "news"}
                    image={getImage(article)}
                    readTime={article.read_time || "3 min read"}
                    date={article.published_at ? new Date(article.published_at).toLocaleDateString() : ""}
                    externalLink={article.external_link}
                    storyHash={article.story_hash}
                  />
                ))}
              </div>
            </div>
          </section>
        )}

        {/* ══ STORY GROUPS (Full Coverage) ══ */}
        {!loading && storyGroups.length > 0 && (
          <section className="px-3 sm:px-4 pb-5 max-w-screen-xl mx-auto">
            <h2 className="nr-section-title mb-4">Full Coverage</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {storyGroups.slice(0, 3).map((group: any, idx) => (
                <StoryGroupCard key={idx} group={group} />
              ))}
            </div>
          </section>
        )}

        {/* Responsive live video hub — available on mobile and desktop */}
        {/* ══ SHUFFLE — mixed categories, re-shuffled on every refresh ══ */}
        <ShuffleFeed excludeIds={homepagePriorityIds} />

        {/* ══ CATEGORY RAILS — politics & entertainment desks on the homepage ══ */}
        <section className="mx-auto max-w-screen-xl px-3 py-2 sm:px-4" aria-label="Category desks">
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
            {politicsArticles.length > 0 ? (
              <div className="min-w-0">
                <div className="mb-3 flex items-center justify-between gap-3">
                  <h3 className="text-sm font-extrabold uppercase tracking-wider text-white/85">🗳️ Politics</h3>
                  <a href="/nigeria" className="shrink-0 text-xs font-bold text-amber-400 hover:text-amber-300">See all <span aria-hidden>→</span></a>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {politicsArticles.slice(0, 4).map((a: any) => (
                    <NewsCard key={a.id} id={a.id} title={a.title} excerpt={a.excerpt || a.ai_summary || ''} category={a.category || 'politics'} image={getImage(a) || ''} readTime={a.readTime || a.read_time || '3 min read'} date={a.date || a.published_at || ''} externalLink={a.external_link || a.externalLink} storyHash={a.story_hash || a.storyHash} />
                  ))}
                </div>
              </div>
            ) : (
              <CategoryRail title="Politics" href="/nigeria" endpoint="/api/news/nigerian" icon="🗳️" excludeIds={homepagePriorityIds} />
            )}
            {entertainmentArticles.length > 0 ? (
              <div className="min-w-0">
                <div className="mb-3 flex items-center justify-between gap-3">
                  <h3 className="text-sm font-extrabold uppercase tracking-wider text-white/85">🎬 Entertainment</h3>
                  <a href="/entertainment" className="shrink-0 text-xs font-bold text-amber-400 hover:text-amber-300">See all <span aria-hidden>→</span></a>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {entertainmentArticles.slice(0, 4).map((a: any) => (
                    <NewsCard key={a.id} id={a.id} title={a.title} excerpt={a.excerpt || a.ai_summary || ''} category={a.category || 'entertainment'} image={getImage(a) || ''} readTime={a.readTime || a.read_time || '3 min read'} date={a.date || a.published_at || ''} externalLink={a.external_link || a.externalLink} storyHash={a.story_hash || a.storyHash} />
                  ))}
                </div>
              </div>
            ) : (
              <CategoryRail title="Entertainment" href="/entertainment" endpoint="/api/news/entertainment" icon="🎬" excludeIds={homepagePriorityIds} />
            )}
          </div>
        </section>

        <HomepageVideoHub />

        {/* ══ SECTIONS (not a river) + FOR YOU after two sections ══ */}
        {!loading && homeSections.length > 0 && (
          <section className="mx-auto max-w-screen-xl px-3 sm:px-4 py-6" aria-label="Sections">
            <div className="mb-4 flex items-center justify-between gap-3">
              <h2 className="nr-section-title mb-0">Sections</h2>
              <button
                type="button"
                onClick={toggleDensity}
                className="shrink-0 rounded-lg border border-white/10 px-2.5 py-1.5 text-xs font-bold text-white/70 hover:bg-white/5"
                aria-pressed={density === 'cards'}
              >
                {density === 'list' ? 'Cards view' : 'List view'}
              </button>
            </div>
            <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
              {homeSections.map((section, si) => (
                <div key={section.title} className="min-w-0" onClick={() => trackModuleEvent("section", "click", { section: section.title })}>
                  <div className="mb-3 flex items-center justify-between gap-3">
                    <h3 className="text-sm font-extrabold uppercase tracking-wider text-white/85">{section.title}</h3>
                    <a href={section.href} className="shrink-0 text-xs font-bold text-amber-400 hover:text-amber-300">See all <span aria-hidden>→</span></a>
                  </div>
                  {density === 'list' ? (
                    <div className="divide-y divide-white/5">
                      {section.items.slice(0, 4).map((a: any, i: number) => {
                        const link = a.external_link || a.externalLink;
                        const href = link ? `/read?url=${encodeURIComponent(link)}` : `/article/${a.id}`;
                        const shown = i === 0 ? a : null;
                        return (
                          <a key={a.id} href={href} className="group block py-3">
                            {shown?.image && (
                              <img src={getImage(a) || ''} alt="" loading="lazy" className="mb-3 aspect-[2/1] w-full rounded-lg object-cover opacity-90" />
                            )}
                            <h4 className={`line-clamp-2 font-bold leading-snug text-white group-hover:text-amber-300 ${i === 0 ? 'text-base' : 'text-sm font-semibold'}`}>{a.title}</h4>
                            {i === 0 && (a.excerpt || a.ai_summary) && (
                              <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-white/55">{a.excerpt || a.ai_summary}</p>
                            )}
                          </a>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {section.items.slice(0, 4).map((a: any) => (
                        <NewsCard key={a.id} id={a.id} title={a.title} excerpt={a.excerpt || a.ai_summary || ''} category={a.category || 'general'} image={getImage(a)} readTime={a.readTime || a.read_time || '3 min read'} date={a.date || a.published_at || ''} externalLink={a.external_link || a.externalLink} storyHash={a.story_hash || a.storyHash} />
                      ))}
                    </div>
                  )}
                  {si === 1 && <ForYouRail excludeIds={homepagePriorityIds} />}
                </div>
              ))}
            </div>
          </section>
        )}

        {/* ══ DISCOVER FEED + MOST READ SIDEBAR ══ */}
        <section className="px-3 sm:px-4 py-6 max-w-screen-xl mx-auto">
          <div className="flex items-center justify-between mb-5">
            <h2 className="nr-section-title">Discover Feed</h2>
          </div>

          <div className="flex flex-col lg:flex-row gap-8">
            {/* Main feed */}
            <div className="flex-1 min-w-0">
              {loading && visibleCount <= 12 ? (
                <SkeletonGrid count={6} columns={3} />
              ) : visibleArticles.length > 0 ? (
                <div className="flex flex-col gap-5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                    {visibleArticles.map((article: any) => (
                      <NewsCard
                        key={article.id}
                        id={article.id}
                        title={article.title}
                        excerpt={article.excerpt || article.ai_summary || article.original_excerpt || ""}
                        category={article.category || "general"}
                        image={getImage(article)}
                        readTime={article.readTime || article.read_time || "3 min read"}
                        date={article.date || (article.published_at ? new Date(article.published_at).toLocaleDateString() : new Date().toLocaleDateString())}
                        externalLink={article.externalLink || article.external_link}
                        storyHash={article.story_hash || article.storyHash}
                        localVerifiedCount={article.local_verified_count || article.localVerifiedCount}
                        rumorFlagCount={article.rumor_flag_count || article.rumorFlagCount}
                      />
                    ))}
                  </div>

                  <div ref={loadMoreRef} className="py-8 text-center">
                    {(visibleCount < discoverArticles.length || feedLoadingMore) && (
                      <div
                        className="inline-block h-8 w-8 animate-spin rounded-full border-4 border-solid border-r-transparent"
                        style={{ borderColor: "var(--nr-amber) transparent var(--nr-amber) transparent" }}
                        role="status"
                      />
                    )}
                    {feedLoadError && !feedLoadingMore && (
                      <button
                        type="button"
                        onClick={loadMoreFeed}
                        className="mt-3 rounded-full border px-4 py-2 text-sm font-medium"
                        style={{ borderColor: 'var(--nr-amber)', color: 'var(--nr-amber)' }}
                      >
                        Couldn't load more stories — tap to retry
                      </button>
                    )}
                    {!feedLoadingMore && !feedLoadError && allArticles.length > 0 && visibleCount >= allArticles.length && (
                      <button
                        type="button"
                        onClick={loadMoreFeed}
                        className="mt-3 rounded-full border px-4 py-2 text-sm font-medium"
                        style={{ borderColor: 'var(--nr-amber)', color: 'var(--nr-amber)' }}
                      >
                        Load more stories
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="text-center py-12" style={{ color: "var(--nr-text-muted)" }}>
                  <p className="text-4xl mb-3">📰</p>
                  {error
                    ? <p style={{ color: "#EF4444", fontWeight: 600 }}>{error}</p>
                    : <p>No articles yet. Check back soon!</p>
                  }
                </div>
              )}
            </div>

            {/* Most Read sidebar — sticky on desktop */}
            <aside className="w-full lg:w-80 shrink-0">
              <div className="sticky top-24">
                <MostRead />
              </div>
            </aside>
          </div>
        </section>

        <section className="py-4 md:py-8">
          <div className="px-3 sm:px-4 max-w-screen-xl mx-auto"><LazyAd /></div>
        </section>
      </main>

      {/* ══ FLOATING ACTION BUTTON ══ */}
      <div
        className="fixed right-4 md:right-8 z-[999] flex flex-col items-end gap-3"
        style={{ bottom: "calc(env(safe-area-inset-bottom, 0px) + 5rem)" }}
      >
        <div
          className={`flex flex-col items-end gap-3 transition-all duration-200 origin-bottom-right ${
            fabOpen ? "opacity-100 translate-y-0 scale-100 pointer-events-auto" : "opacity-0 translate-y-2 scale-95 pointer-events-none"
          }`}
        >
          <button
            onClick={() => { setIsAiSearchOpen(true); setFabOpen(false); }}
            aria-label="Open AI search"
            className="h-11 rounded-full text-black font-bold text-sm flex items-center gap-2 px-4 transition-transform duration-150 hover:scale-105 active:scale-95"
            style={{ background: "var(--nr-amber)", boxShadow: "0 6px 24px rgba(245,158,11,0.4)" }}
          >
            <Search className="w-5 h-5 shrink-0" />
            <span className="whitespace-nowrap">AI Search</span>
          </button>
          <button
            onClick={() => { navigate("/wire"); setFabOpen(false); }}
            aria-label="Open Live Broadcast Wire"
            className="h-11 rounded-full flex items-center gap-2 px-4 transition-transform duration-150 hover:scale-105 active:scale-95"
            style={{
              background: "rgba(10,10,15,0.92)",
              border: "1px solid rgba(58,51,69,0.8)",
              backdropFilter: "blur(12px)",
              boxShadow: "0 6px 24px rgba(0,0,0,0.6)",
            }}
          >
            <span style={{ color: "var(--nr-amber)", fontWeight: 800, fontSize: "0.8rem" }}>📢</span>
            <span style={{ color: "#fff", fontSize: "0.72rem", fontWeight: 700 }} className="whitespace-nowrap">Live Wire</span>
            <span className="w-[7px] h-[7px] rounded-full animate-pulse shrink-0" style={{ background: "var(--nr-amber)" }} />
          </button>
        </div>

        <button
          onClick={() => setFabOpen(o => !o)}
          aria-label={fabOpen ? "Close quick actions" : "Open quick actions"}
          aria-expanded={fabOpen}
          className="h-14 w-14 rounded-full flex items-center justify-center transition-transform duration-200 hover:scale-105 active:scale-95"
          style={{ background: "var(--nr-amber)", boxShadow: "0 6px 24px rgba(245,158,11,0.5)" }}
        >
          <Search className={`w-6 h-6 transition-transform duration-300 text-black ${fabOpen ? "rotate-90 scale-90" : ""}`} />
        </button>
      </div>

      <Footer />
    </div>
  );
};

export default Index;
