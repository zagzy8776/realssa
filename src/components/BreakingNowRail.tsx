import { useState, useEffect, useRef } from 'react';
import { rankFeed, getReaderProfile } from '@/lib/feedRanking';
import { apiUrl } from '@/lib/api-base';
import NewsCard from './NewsCard';

interface BreakingArticle {
  id: string;
  title: string;
  excerpt: string;
  category: string;
  image: string;
  date: string;
  externalLink?: string;
  source_name?: string;
}

interface BreakingNowRailProps {
  excludeIds?: string[];
  onLoaded?: (ids: string[]) => void;
}

export default function BreakingNowRail({ excludeIds = [], onLoaded }: BreakingNowRailProps) {
  const [articles, setArticles] = useState<BreakingArticle[]>([]);
  const [loading, setLoading] = useState(true);

  const excludeKey = excludeIds.join(',');
  const onLoadedRef = useRef(onLoaded);
  useEffect(() => { onLoadedRef.current = onLoaded; }, [onLoaded]);
  useEffect(() => {
    const excluded = new Set(excludeKey.split(','));
    fetch(apiUrl(`/api/news/breaking?diverse=true&ai=false&refresh=${Date.now()}`))
      .then(r => r.ok ? r.json() : [])
      .then(data => {
        if (Array.isArray(data)) {
          const filtered = data.filter(a => !excluded.has(a.id));
          const candidates = rankFeed(filtered, getReaderProfile());
          // Rotate the five visible stories on each visit instead of repeating the same top five.
          for (let i = candidates.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
          }
          const top = candidates.slice(0, 5);
          setArticles(top);
          if (onLoadedRef.current && top.length > 0) {
            onLoadedRef.current(top.map(a => a.id));
          }
        } else {
          setArticles([]);
        }
      })
      .catch(() => setArticles([]))
      .finally(() => setLoading(false));
  }, [excludeKey]);

  if (loading || articles.length === 0) return null;

  return (
    <section 
      className="w-full py-4 border-t border-b border-border bg-card/40 dark:bg-[#211D26]"
    >
      <div className="container mx-auto px-4">
        {/* Header */}
        <div className="flex items-center gap-3 mb-4">
          <div 
            className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-[0.08em]"
            style={{ 
              fontFamily: "'IBM Plex Mono', 'JetBrains Mono', monospace", 
              color: '#4FBFA8' 
            }}
          >
            <span className="w-1.5 h-1.5 rounded-full bg-[#4FBFA8] animate-pulse"></span>
            BREAKING NOW
          </div>
          <p 
            className="text-[#8C8494] text-[11px] font-mono uppercase tracking-[0.03em] hidden sm:block"
            style={{ fontFamily: "'IBM Plex Mono', 'JetBrains Mono', monospace" }}
          >
            · ROTATING STORIES — {articles.length} FRESH STORIES
          </p>
        </div>

        {/* Horizontal scroll rail */}
        <div className="flex gap-4 overflow-x-auto pb-2 scrollbar-hide snap-x snap-mandatory">
          {articles.map((article) => (
            <div
              key={article.id}
              className="flex-none w-72 sm:w-80 lg:w-96 snap-start"
            >
              <NewsCard
                id={article.id}
                title={article.title}
                excerpt=""
                category={article.category as any || 'general'}
                image={article.image}
                readTime="3 min read"
                date={article.date}
                externalLink={article.externalLink}
                showBookmark={false}
                author={article.source_name}
              />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
