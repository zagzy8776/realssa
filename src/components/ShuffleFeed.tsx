import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Shuffle, RefreshCw } from 'lucide-react';
import { apiUrl } from '@/lib/api-base';
import { categoryKey } from '@/lib/feedRanking';
import NewsCard from '@/components/NewsCard';

/**
 * ShuffleFeed — the homepage "Shuffle" mix.
 *
 * Pulls a mixed multi-category pool (Nigeria, World, Business, Tech,
 * Entertainment, Sports) from the per-category endpoints, dedupes by
 * title/link, then interleave-shuffles it so politics/business/tech/
 * entertainment stories actually surface on the homepage — the main
 * /api/articles pool is sports-dominated (measured 50 sports : 1 other),
 * so sections built only from it starve. The pool is re-shuffled on every
 * mount (each page load / refresh) and again when the Shuffle button is
 * tapped; the button also re-fetches so users get newly published stories
 * in a fresh order instead of scrolling the same tired order.
 */

const ENDPOINTS = [
  '/api/news/nigerian',
  '/api/news/world',
  '/api/news/business',
  '/api/news/tech',
  '/api/news/entertainment',
  '/api/news/sports',
];

// Categories that must never lead the shuffle: the DB seeds rows tagged
// "NFL American Football" for English soccer (Hull City, Bradford…).
const NON_NEWS_SPORT = /nfl|american ?football|nba|basketball|nhl|ice ?hockey/i;

type Article = {
  id?: string;
  title: string;
  excerpt?: string;
  category?: string;
  image?: string;
  date?: string;
  published_at?: string;
  readTime?: string;
  read_time?: string;
  externalLink?: string;
  external_link?: string;
  story_hash?: string;
  storyHash?: string;
};

const articleLink = (a: Article) => a.externalLink || a.external_link || '';
const articleKeyOf = (a: Article) =>
  String(a.id || articleLink(a) || a.title || '').toLowerCase();
const articleImage = (a: Article) => a.image || '';

// Fisher-Yates with a seeded RNG so the order is stable within a mount
// (identical re-renders don't reshuffle) but different every mount.
function mulberry32(seed: number) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace<T>(arr: T[], rand: () => number): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Round-robin by category (one story per category per pass), with the
// within-category order shuffled first -- every category appears in the
// first rows instead of whichever feed published most recently.
function interleaveShuffle(articles: Article[], seed: number): Article[] {
  const rand = mulberry32(seed);
  const byCat = new Map<string, Article[]>();
  for (const a of articles) {
    const k = categoryKey(a.category || 'news');
    if (!byCat.has(k)) byCat.set(k, []);
    byCat.get(k)!.push(a);
  }
  const groups = [...byCat.values()];
  groups.forEach(g => shuffleInPlace(g, rand));
  shuffleInPlace(groups, rand);
  const out: Article[] = [];
  for (let i = 0; out.length < articles.length; i++) {
    let progressed = false;
    for (const g of groups) {
      if (g[i]) { out.push(g[i]); progressed = true; }
    }
    if (!progressed) break;
  }
  return out;
}

export default function ShuffleFeed({ excludeIds = [], seed = 0 }: { excludeIds?: string[]; seed?: number }) {
  const [pool, setPool] = useState<Article[]>([]);
  const [loading, setLoading] = useState(true);
  const [shuffling, setShuffling] = useState(false);
  const [shuffleSeed, setShuffleSeed] = useState(seed);
  const [visibleCount, setVisibleCount] = useState(9);
  const excludeRef = useRef(excludeIds);
  excludeRef.current = excludeIds;

  const fetchPool = useCallback(async () => {
    const results = await Promise.allSettled(
      ENDPOINTS.map(async (path) => {
        const res = await fetch(apiUrl(`${path}?limit=12`), {
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) return [] as Article[];
        const data = await res.json();
        return (Array.isArray(data) ? data : data?.articles || []) as Article[];
      }),
    );
    const seen = new Set<string>();
    const seenTitles = new Set<string>();
    const merged: Article[] = [];
    for (const r of results) {
      if (r.status !== 'fulfilled' || !Array.isArray(r.value)) continue;
      for (const a of r.value) {
        if (!a?.title) continue;
        const key = articleKeyOf(a);
        const titleKey = String(a.title).toLowerCase().replace(/\s+/g, ' ').trim();
        if (!key || seen.has(key) || seenTitles.has(titleKey)) continue;
        const cat = String(a.category || '').toLowerCase();
        if (NON_NEWS_SPORT.test(cat) && !/sports|football|socc[er]*|premier/i.test(cat)) continue;
        seen.add(key);
        seenTitles.add(titleKey);
        merged.push(a);
      }
    }
    return merged;
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const merged = await fetchPool().catch(() => [] as Article[]);
      if (cancelled) return;
      setPool(merged);
      // Fresh seed per mount → re-shuffles on every page load / refresh.
      setShuffleSeed(s => s + 1 + Math.floor(Math.random() * 1e9));
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [fetchPool]);

  const handleShuffle = useCallback(async () => {
    if (shuffling) return;
    setShuffling(true);
    setShuffleSeed(s => s + 1 + Math.floor(Math.random() * 1e9));
    setVisibleCount(9);
    // Re-fetch so the press surfaces newly published stories too, not only
    // a new order over the same stale pool.
    const merged = await fetchPool().catch(() => [] as Article[]);
    if (merged.length) setPool(merged);
    setShuffling(false);
  }, [fetchPool, shuffling]);

  const shuffled = useMemo(() => {
    const excluded = new Set(excludeRef.current.filter(Boolean).map(String));
    const items = excluded.size
      ? pool.filter(a => !excluded.has(String(a.id || '')) && !excluded.has(articleLink(a)))
      : pool;
    return interleaveShuffle(items, shuffleSeed);
  }, [pool, shuffleSeed]);

  if (!loading && shuffled.length === 0) return null;

  return (
    <section className="mx-auto max-w-screen-xl px-3 py-6 sm:px-4" aria-labelledby="home-shuffle-title">
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-amber-500/10 text-amber-400">
            <Shuffle className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <h2 id="home-shuffle-title" className="nr-section-title mb-0">Shuffle</h2>
            <p className="mt-0.5 truncate text-[11px] text-slate-400">
              Politics, business, tech, entertainment &amp; more — mixed up fresh every visit
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={handleShuffle}
          disabled={shuffling}
          aria-label="Shuffle the mix again"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-amber-400 px-3 py-1.5 text-[11px] font-extrabold text-slate-950 transition hover:bg-amber-300 disabled:opacity-60"
        >
          {shuffling ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Shuffle className="h-3.5 w-3.5" />}
          {shuffling ? 'Shuffling…' : 'Shuffle again'}
        </button>
      </div>

      {loading ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[1, 2, 3, 4, 5, 6].map(i => (
            <div key={i} className="h-52 animate-pulse rounded-2xl bg-white/[0.04]" />
          ))}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {shuffled.slice(0, visibleCount).map((a) => (
              <NewsCard
                key={articleKeyOf(a)}
                id={a.id}
                title={a.title}
                excerpt={a.excerpt || ''}
                category={(a.category || 'news') as never}
                image={articleImage(a) || ''}
                readTime={a.readTime || a.read_time || '3 min read'}
                date={a.date || a.published_at || ''}
                externalLink={articleLink(a) || undefined}
                storyHash={a.story_hash || a.storyHash}
              />
            ))}
          </div>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
            {visibleCount < shuffled.length && (
              <button
                type="button"
                onClick={() => setVisibleCount(c => c + 6)}
                className="rounded-full border px-4 py-2 text-sm font-medium"
                style={{ borderColor: 'var(--nr-amber)', color: 'var(--nr-amber)' }}
              >
                Load more from the mix
              </button>
            )}
            <Link to="/for-you" className="text-xs font-bold text-amber-400 hover:text-amber-300">
              Open your For You mix <span aria-hidden>→</span>
            </Link>
          </div>
        </>
      )}
    </section>
  );
}
