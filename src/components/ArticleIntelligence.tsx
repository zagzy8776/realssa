import { useState } from 'react';
import { apiUrl } from '@/lib/api-base';
import { BrainCircuit, ChevronDown, ChevronUp, CircleAlert, Loader2, Sparkles } from 'lucide-react';

type Insights = {
  summary: string;
  keyFacts: string[];
  whyItMatters: string;
  unknowns: string[];
  timeline: { date: string; event: string }[];
  entities: { name: string; type: string }[];
};

export default function ArticleIntelligence({ title, category, sourceText, sourceUrl, sourceName }: {
  title: string;
  category?: string;
  sourceText: string;
  sourceUrl?: string;
  sourceName?: string;
}) {
  const [insights, setInsights] = useState<Insights | null>(null);
  const [expanded, setExpanded] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const plainSource = sourceText
    .replace(/<script\\b[^>]*>[\\s\\S]*?<\\/script>/gi, ' ')
    .replace(/<style\\b[^>]*>[\\s\\S]*?<\\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&amp;|&quot;|&#39;|&lt;|&gt;/g, ' ')
    .replace(/\\s+/g, ' ')
    .trim();
  const wordCount = plainSource.split(/\\s+/).filter(Boolean).length;

  const generate = async () => {
    setLoading(true);
    setError('');
    try {
      let analysisSource = plainSource;
      if (sourceUrl) {
        const sourceResponse = await fetch(apiUrl('/api/extract'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ url: sourceUrl, mode: 'source', fallbackText: sourceText, fallbackTitle: title }),
        });
        const sourceData = await sourceResponse.json();
        if (!sourceResponse.ok || !sourceData.sourceText) throw new Error('The original publisher article could not be extracted in sufficient detail. Try again later.');
        analysisSource = sourceData.sourceText;
      }
      if (analysisSource.split(/\\s+/).filter(Boolean).length < 80) throw new Error('There is not enough original article text to produce a reliable explainer yet.');
      const response = await fetch(apiUrl('/api/article-insights'),
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ title, category, sourceText: analysisSource.slice(0, 12000) }),
      });
      const data = await response.json();
      if (!response.ok) {
        if (data.error === 'insufficient_source') throw new Error('There is not enough article text to produce a reliable explainer yet.');
        throw new Error('The research assistant is temporarily unavailable. Please try again.');
      }
      setInsights(data);
      setExpanded(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to generate article insights.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="my-8 overflow-hidden rounded-2xl border border-primary/20 bg-gradient-to-br from-primary/[0.07] via-card to-card shadow-sm">
      <div className="flex items-center justify-between gap-3 border-b border-primary/10 px-4 py-4 sm:px-5">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"><BrainCircuit className="h-5 w-5" /></span>
          <div className="min-w-0">
            <h2 className="font-extrabold tracking-tight">RealSSA Intelligence</h2>
            <p className="text-xs text-muted-foreground">An evidence-grounded explainer of this report</p>
            {sourceUrl && <p className="mt-1 truncate text-[11px] text-muted-foreground">Based on reporting from <a href={sourceUrl} target="_blank" rel="noopener noreferrer" className="font-semibold text-primary hover:underline">{sourceName || 'the original publisher'}</a></p>}
          </div>
        </div>
        {insights && <button type="button" onClick={() => setExpanded(value => !value)} aria-expanded={expanded} className="rounded-lg p-2 text-muted-foreground hover:bg-muted">{expanded ? <ChevronUp className="h-5 w-5" /> : <ChevronDown className="h-5 w-5" />}</button>}
      </div>

      {!insights ? (
        <div className="p-4 sm:p-5">
          <p className="mb-4 text-sm leading-6 text-muted-foreground">Get a plain-language explanation, key facts, relevant unknowns and a timeline where the source supports one. The assistant uses the article text provided to it and will identify information the report does not establish.</p>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-[11px] text-muted-foreground">{wordCount.toLocaleString()} source words · minimum 80</span>
            <button type="button" onClick={generate} disabled={loading || (wordCount < 80 && !sourceUrl)} className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-primary px-4 py-2 text-sm font-bold text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              {loading ? 'Analysing source…' : sourceUrl ? 'Analyse original report' : 'Explain this article'}
            </button>
          </div>
          {wordCount < 80 && <p className="mt-2 text-xs text-muted-foreground">Open the original report to retrieve enough source text before generating a reliable explanation.</p>}
          {error && <p role="alert" className="mt-3 flex items-start gap-2 text-sm text-destructive"><CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />{error}</p>}
        </div>
      ) : expanded ? (
        <div className="space-y-5 p-4 sm:p-5">
          <div><h3 className="mb-2 text-xs font-extrabold uppercase tracking-wider text-primary">The story, explained</h3><p className="text-sm leading-7">{insights.summary}</p></div>
          {insights.keyFacts.length > 0 && <div><h3 className="mb-2 text-xs font-extrabold uppercase tracking-wider text-primary">Key facts from the report</h3><ul className="space-y-2">{insights.keyFacts.map((fact, index) => <li key={index} className="flex gap-2 text-sm leading-6"><span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />{fact}</li>)}</ul></div>}
          {insights.whyItMatters && <div className="rounded-xl bg-muted/60 p-3"><h3 className="mb-1 text-xs font-extrabold uppercase tracking-wider">Why it matters</h3><p className="text-sm leading-6">{insights.whyItMatters}</p></div>}
          {insights.timeline.length > 0 && <div><h3 className="mb-3 text-xs font-extrabold uppercase tracking-wider text-primary">Reported timeline</h3><ol className="space-y-3 border-l border-primary/30 pl-4">{insights.timeline.map((item, index) => <li key={index} className="relative"><span className="absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full border-2 border-primary bg-background" />{item.date && <p className="text-[11px] font-bold text-primary">{item.date}</p>}<p className="text-sm leading-6">{item.event}</p></li>)}</ol></div>}
          {insights.unknowns.length > 0 && <div><h3 className="mb-2 text-xs font-extrabold uppercase tracking-wider text-muted-foreground">What this report does not establish</h3><ul className="space-y-1.5">{insights.unknowns.map((item, index) => <li key={index} className="text-sm leading-6 text-muted-foreground">• {item}</li>)}</ul></div>}
          {insights.entities.length > 0 && <div className="flex flex-wrap gap-2 border-t border-border pt-4">{insights.entities.map((entity, index) => <span key={index} className="rounded-full border border-border bg-background px-3 py-1 text-xs"><span className="font-semibold">{entity.name}</span><span className="ml-1.5 text-muted-foreground">{entity.type}</span></span>)}</div>}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3"><p className="text-[11px] leading-5 text-muted-foreground">AI-assisted interpretation of the supplied article, not an independent verification. Check the publisher's original report for full context.</p><button type="button" onClick={generate} disabled={loading} className="shrink-0 text-xs font-bold text-primary hover:underline">{loading ? 'Refreshing…' : 'Regenerate'}</button></div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>
      ) : null}
    </section>
  );
}
