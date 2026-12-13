/**
 * ForYouRail — client-side personalised band. Personalisation happens only
 * here (reader profile ranking); the homepage shell stays edge-cacheable.
 * Rendered after the first two sections in Index.tsx.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Sparkles } from "lucide-react";
import { apiUrl } from "@/lib/api-base";
import { rankFeed, getReaderProfile } from "@/lib/feedRanking";
import { filterForYouCandidates } from "@/lib/feedDiversity";

type Article = {
  id: string;
  title: string;
  category?: string;
  image?: string;
  excerpt?: string;
  date?: string;
  published_at?: string;
  externalLink?: string;
  external_link?: string;
};

type ForYouRailProps = { excludeIds?: string[] };

export default function ForYouRail({ excludeIds = [] }: ForYouRailProps) {
  const [articles, setArticles] = useState<Article[]>([]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const exclude = excludeIds.filter(Boolean).slice(0, 80).join(',');
        const query = new URLSearchParams({ limit: '30', candidates: '1' });
        if (exclude) query.set('exclude', exclude);
        const res = await fetch(apiUrl(`/api/feed/foryou?${query.toString()}`), {
          signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) return;
        const data = await res.json();
        const rows: Article[] = Array.isArray(data) ? data : data.articles || [];
        // Personalise client-side — server response is shared/edge-cached.
        const picked = rankFeed(filterForYouCandidates(rows, excludeIds), getReaderProfile()).slice(0, 6);
        if (!cancelled) setArticles(picked);
      } catch { /* band hidden on failure */ }
    })();
    return () => { cancelled = true; };
  }, [excludeIds]); // Updated: dependency on excludeIds so the request auto-updates when exclusions change

  if (!articles.length) return null;

  return (
    <section className="mx-auto max-w-screen-xl px-3 py-6 sm:px-4" aria-labelledby="home-foryou-title">
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-amber-500/10 text-amber-400">
            <Sparkles className="h-4 w-4" />
          </span>
          <h2 id="home-foryou-title" className="nr-section-title mb-0">For You</h2>
        </div>
        <Link to="/for-you" className="shrink-0 text-xs font-bold text-amber-400 hover:text-amber-300">
          See all <span aria-hidden>→</span>
        </Link>
      </div>
      <div className="flex gap-4 overflow-x-auto pb-2 scrollbar-hide snap-x snap-mandatory">
        {articles.map((a) => {
          const link = a.external_link || a.externalLink;
          const href = link ? `/read?url=${encodeURIComponent(link)}` : `/article/${a.id}`;
          const when = a.date || a.published_at;
          return (
            <Link
              key={a.id}
              to={href}
              className="group relative w-[min(78vw,300px)] shrink-0 snap-start overflow-hidden rounded-2xl border border-white/10 bg-[#15151d] shadow-lg shadow-black/20"
            >
              {a.image ? (
                <img src={a.image} alt="" loading="lazy" className="aspect-[2/1] w-full object-cover opacity-90 transition duration-500 group-hover:scale-105 group-hover:opacity-100" />
              ) : <div className="aspect-[2/1] w-full bg-gradient-to-br from-amber-500/20 to-slate-900" />}
              <div className="absolute inset-0 bg-gradient-to-t from-black via-black/30 to-transparent" />
              <div className="absolute inset-x-0 bottom-0 p-3">
                <p className="mb-1 text-[10px] font-extrabold uppercase tracking-wider text-amber-300">{a.category || 'News'}</p>
                <h3 className="line-clamp-3 text-sm font-bold leading-snug text-white group-hover:text-amber-300">{a.title}</h3>
                <p className="mt-2 line-clamp-1 text-[10px] font-semibold text-white/60">
                  RealSSA{when ? ` · ${new Date(when).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}` : ''}
                </p>
              </div>
            </Link>
          );
        })}
      </div>
    </section>
  );
}
