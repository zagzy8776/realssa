import MovieRail from '@/components/MovieRail';
import MoreArticleStories from '@/components/MoreArticleStories';
import { useEffect, useState } from "react";
import { useSearchParams, useNavigate } from "react-router-dom";
import { ArrowLeft, ExternalLink, Share2, AlertCircle } from "lucide-react";
import { apiUrl } from "@/lib/api-base";
import Header from "@/components/Header";
import { useToast } from "@/hooks/use-toast";
import { shareContent } from "@/lib/share";
import NewsCard from "@/components/NewsCard";
import ExternalArticleComments from "@/components/ExternalArticleComments";
import DOMPurify from "dompurify";
import { decodeHTMLEntities } from "@/lib/utils";
import { useDwellTime } from "@/hooks/useDwellTime";
import { trackModuleEvent } from "@/lib/preferences";

interface ExtractedArticle {
  title: string;
  articleId?: string;
  content: string;
  textContent: string;
  length: number;
  excerpt: string;
  byline: string;
  dir: string;
  siteName: string;
  lang: string;
  publishedTime: string;
  image?: string | null;
  partial?: boolean;
  contentKind?: string;
}

const ReaderMode = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const url = searchParams.get("url");
  const fallbackImage = searchParams.get("image");
  const fallbackCategory = searchParams.get("category") || "News";
  const fallbackExcerpt = searchParams.get("excerpt") || searchParams.get("summary") || "";
  const fallbackTitle = searchParams.get("title") || "";
  
  const [article, setArticle] = useState<ExtractedArticle | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [imgError, setImgError] = useState(false);
  const [relatedNews, setRelatedNews] = useState<any[]>([]);
  const [viewCount, setViewCount] = useState<number | null>(null);

  const articleId = searchParams.get('id') || undefined;
  useDwellTime(fallbackCategory || 'news', articleId);

  useEffect(() => {
    const id = searchParams.get('id');
    if (!id) return;
    fetch(apiUrl(`/api/articles/${id}/view`), { method: 'POST' })
      .then(r => r.json())
      .then(d => setViewCount(d.views))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!url) {
      navigate("/");
      return;
    }

    const controller = new AbortController();
    setRelatedNews([]);
    const runExtract = async () => {
      try {
        setLoading(true);

        setImgError(false);
        const response = await fetch(apiUrl("/api/extract"), {
          signal: controller.signal,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url, mode: "summary",
            fallbackText: fallbackExcerpt || undefined,
            fallbackImage: fallbackImage || undefined,
            fallbackTitle: fallbackTitle || undefined,
            excerpt: fallbackExcerpt || undefined,
          }),
        });

        if (!response.ok) {
          throw new Error("Extract failed");
        }

        const data = await response.json();
        
        const ready = (data.contentKind === "summary" || data.contentKind === "quick-summary") && Boolean(data.content);
        const resolved: ExtractedArticle = {
          articleId: data.articleId || articleId,
          title: data.title || fallbackTitle || "Article",
          content: ready ? data.content : "",
          textContent: ready ? data.textContent : "",
          length: ready ? data.length : 0,
          excerpt: ready ? data.excerpt : "",
          byline: data.byline || "",
          dir: data.dir || "ltr",
          siteName: data.siteName || "",
          lang: data.lang || "en",
          publishedTime: data.publishedTime || "",
          image: data.image || fallbackImage || null,
          contentKind: ready ? (data.contentKind || "summary") : "unavailable",
          partial: data.partial || !data.content,
        };

        if (!controller.signal.aborted) setArticle(resolved);
        if (!controller.signal.aborted && data.telemetry) {
          trackModuleEvent('reader_summary', 'complete', {
            section: data.telemetry.kind || 'unknown',
            summaryLatencyMs: data.telemetry.latencyMs,
            summaryCache: Boolean(data.telemetry.cache),
          });
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        console.error("ReaderMode extract error:", err);
        // Soft-fail: still show something useful from RSS fallbacks
        setArticle({
          title: fallbackTitle || "Article",
          content: "", textContent: "", length: 0, excerpt: "",
          byline: "",
          dir: "ltr",
          siteName: "",
          lang: "en",
          publishedTime: "",
          image: fallbackImage || null,
          partial: true,
        });

      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };

    runExtract();

    // Related news
    const loadRelated = async () => {
      try {
        const res = await fetch(apiUrl(`/api/news?limit=6&category=${encodeURIComponent(fallbackCategory)}`), { signal: controller.signal });
        if (res.ok) {
          const data = await res.json();
          const items = Array.isArray(data) ? data : (data.articles || data.items || []);
          if (!controller.signal.aborted) setRelatedNews(items.slice(0, 4));
        }
      } catch {}
    };
    loadRelated();
    return () => controller.abort();
  }, [url, navigate, fallbackExcerpt, fallbackImage, fallbackTitle, fallbackCategory, articleId, attempt]);

  const handleShare = async () => {
    const title = article?.title || fallbackTitle || "Article";
    const shareUrl = window.location.href;
    await shareContent({
      title,
      text: article?.excerpt || title,
      url: shareUrl,
    });
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-background">
        <Header />
        <div className="story-reader max-w-3xl mx-auto px-4 py-8 space-y-5" aria-busy="true">
          {fallbackTitle && <h1>{decodeHTMLEntities(fallbackTitle)}</h1>}

          <span role="status">Preparing your RealSSA summary…</span>
          <div className="h-8 bg-muted rounded w-3/4" />
          <div className="h-4 bg-muted rounded w-1/2" />
          <div className="h-64 bg-muted rounded-xl" />
          <div className="space-y-3">
            <div className="h-4 bg-muted rounded" />
            <div className="h-4 bg-muted rounded" />
            <div className="h-4 bg-muted rounded w-5/6" />
          </div>
        </div>
      </div>
    );
  }

  if (!article) {
    return (
      <div className="min-h-screen bg-background">
        <Header />
        <div className="max-w-3xl mx-auto px-4 py-20 text-center">
          <AlertCircle className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
          <h1 className="text-xl font-bold mb-2">Unable to load article</h1>
          <button onClick={() => navigate(-1)} className="text-primary hover:underline">Go back</button>
        </div>
      </div>
    );
  }

  const heroImage = article.image || fallbackImage;

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <article className="story-reader max-w-3xl mx-auto px-4 py-8">
        <button
          onClick={() => navigate(-1)}
          className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground mb-6"
        >
          <ArrowLeft className="w-4 h-4" /> Back
        </button>

        <h1 className="text-3xl md:text-4xl font-bold font-display leading-tight mb-4">
          {decodeHTMLEntities(article.title)}
        </h1>

        <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground mb-6">
          {article.siteName && <span>{article.siteName}</span>}
          {article.byline && <span>· {article.byline}</span>}
          {viewCount != null && <span>· {viewCount} views</span>}
          <button onClick={handleShare} className="inline-flex items-center gap-1 hover:text-foreground ml-auto">
            <Share2 className="w-4 h-4" /> Share
          </button>
          {url && (
            <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:text-foreground">
              <ExternalLink className="w-4 h-4" /> Source
            </a>
          )}
        </div>

        {heroImage && !imgError && (
          <div className="mb-8 rounded-xl overflow-hidden">
            <img
              src={heroImage}
              alt={article.title || ''}
              className="w-full max-h-[420px] object-cover"
              onError={() => setImgError(true)}
            />
          </div>
        )}

        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">RealSSA summary</h2>
          {article.contentKind === 'quick-summary' && (
            <span className="text-[11px] font-semibold text-muted-foreground">Quick read · improving in background</span>
          )}
        </div>
        <div
          className="prose prose-lg dark:prose-invert max-w-none prose-headings:font-display prose-a:text-primary mb-12"
          dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(article.content || '') }}
        />

        {article.contentKind === 'unavailable' && <div className="mb-8 rounded-xl border border-amber-500/20 bg-amber-500/5 p-4" role="status">
          <p>The RealSSA summary is unavailable right now.</p>
          <button className="py-3 font-semibold text-primary" onClick={() => setAttempt(n => n + 1)}>Try again</button>
        </div>}

        {(article.articleId || articleId) && <ExternalArticleComments
          articleId={article.articleId || articleId!}
          articleTitle={article.title}
          articleUrl={url || undefined}
          articleContext={article.textContent || article.excerpt}
        />}

        <MovieRail headline={article.title || fallbackTitle} category={fallbackCategory} />
        <MoreArticleStories key={article.articleId || articleId} initialStories={relatedNews} excludeIds={[article.articleId || articleId]} excludeUrls={[url]} />

        </article>
    </div>
  );
};

export default ReaderMode;
