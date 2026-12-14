import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { apiUrl } from '@/lib/api-base';
import NewsCard from '@/components/NewsCard';

/**
 * CategoryRail — one homepage rail per desk (Politics, Entertainment,
 * Business, Tech…). The Discover feed pool is sports-dominated, so the
 * rails fetch their own category endpoint and only render when that
 * endpoint returns stories; a dead/slow endpoint hides its rail instead
 * of leaving an empty hole. Failures are silent — homepage news remains.
 */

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

export interface CategoryRailDef {
  title: string;
  href: string;
  endpoint: string;
  icon: string;
  /** Extra category slugs that count as this desk (for filtering mixed pools). */
  cats?: string[];
}

const articleLink = (a: Article) => a.externalLink || a.external_link || '';
const articleImage = (a: Article) =>
  a.image && a.image.startsWith('//') ? `https:${a.image}` : a.image || null;

export default function CategoryRail({
  title,
  href,
  endpoint,
  icon,
  excludeIds = [],
}: CategoryRailDef & { excludeIds?: string[] }) {
  const [articles, setArticles] = useState<Article[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(apiUrl(`${endpoint}?limit=12`), {
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) return;
        const data = await res.json();
        const rows: Article[] = (Array.isArray(data) ? data : data?.articles || [])
          .filter((a: Article) => a?.title);
        const excluded = new Set(excludeIds.filter(Boolean).map(String));
        const seen = new Set<string>();
        const picked = rows
          .filter(a => {
            const link = articleLink(a);
            if (a.id && excluded.has(String(a.id))) return false;
            if (link && excluded.has(link)) return false;
            const key = String(a.id || link || a.title).toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          })
          .slice(0, 4);
        if (!cancelled) setArticles(picked);
      } catch { /* rail hidden on failure */ }
      finally { if (!cancelled) setLoading(false); }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint]);

  if (!loading && articles.length === 0) return null;

  return (
    <section className="min-w-0" aria-label={`${title} stories`}>
      <div className="mb-3 flex items-center justify-between gap-3">
        <h3 className="flex min-w-0 items-center gap-2 text-sm font-extrabold uppercase tracking-wider text-white/85">
          <span aria-hidden="true">{icon}</span>
          <span className="truncate">{title}</span>
        </h3>
        <Link to={href} className="inline-flex shrink-0 items-center gap-0.5 text-xs font-bold text-amber-400 hover:text-amber-300">
          See all <ChevronRight className="h-3.5 w-3.5" />
        </Link>
      </div>
      {loading ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {[1, 2].map(i => (
            <div key={i} className="h-44 animate-pulse rounded-2xl bg-white/[0.04]" />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {articles.map((a) => (
            <NewsCard
              key={String(a.id || articleLink(a) || a.title)}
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
      )}
    </section>
  );
}
