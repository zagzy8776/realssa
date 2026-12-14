import { useCallback, useEffect, useState } from 'react';
import { useParams, useLocation, Link } from 'react-router-dom';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import SEO from '@/components/SEO';
import MatchCentreView from '@/components/match/MatchCentreView';
import { apiUrl } from '@/lib/api-base';
import { normalizeFeedMatches, type FeedMatch } from '@/lib/sportsMatchNormalize';
import { feedMatchToDetail, mergeMatchDetail } from '@/lib/matchCentre';
import type { MatchCentreDetail } from '@/types/matchCentre';
import { Trophy } from 'lucide-react';

export default function MatchCentrePage() {
  const { matchId } = useParams<{ matchId: string }>();
  const location = useLocation();
  const stateMatch = (location.state as { feedMatch?: FeedMatch } | null)?.feedMatch;

  const [detail, setDetail] = useState<MatchCentreDetail | null>(() =>
    stateMatch ? feedMatchToDetail(stateMatch) : null,
  );
  const [loading, setLoading] = useState(!stateMatch);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!matchId) return;
    setLoading(true);
    try {
      // Prefer dedicated detail endpoint when available; fall back to full feed + optional enrich.
      let base: MatchCentreDetail | null = stateMatch ? feedMatchToDetail(stateMatch) : null;

      const feedRes = await fetch(apiUrl('/api/sports/matches'), {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      if (feedRes.ok) {
        const payload = await feedRes.json();
        const list = normalizeFeedMatches(payload);
        const found = list.find(m => m.id === matchId || m.id === decodeURIComponent(matchId));
        if (found) base = feedMatchToDetail(found);
      }

      // Optional enrichment (scorers, lineups, stats) — safe if route 404s.
      try {
        const enrichRes = await fetch(apiUrl(`/api/sports/match/${encodeURIComponent(matchId)}`), {
          headers: { Accept: 'application/json' },
          cache: 'no-store',
        });
        if (enrichRes.ok) {
          const enrich = await enrichRes.json();
          if (base) base = mergeMatchDetail(base, enrich);
          else if (enrich && enrich.home && enrich.away) {
            // Bare detail object from API
            base = enrich as MatchCentreDetail;
          }
        }
      } catch {
        /* optional */
      }

      if (!base) {
        setError('Match not found in the current feed.');
        setDetail(null);
      } else {
        setDetail(base);
        setError('');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load match');
    } finally {
      setLoading(false);
    }
  }, [matchId, stateMatch]);

  useEffect(() => {
    load();
    const t = window.setInterval(() => load(), 45_000);
    return () => window.clearInterval(t);
  }, [load]);

  const title = detail
    ? `${detail.home.name} vs ${detail.away.name} · ${detail.league}`
    : 'Match centre · RealSSA Sports';

  return (
    <div className="min-h-screen bg-[#0b0f17] text-slate-100">
      <SEO title={title} description="Live scores, lineups, timeline and stats." />
      <Header />
      <main className="min-h-[70vh]">
        {loading && !detail ? (
          <div className="mx-auto max-w-lg space-y-4 px-4 py-10">
            <div className="h-8 w-40 animate-pulse rounded bg-white/5" />
            <div className="h-32 animate-pulse rounded-2xl bg-white/5" />
            <div className="h-64 animate-pulse rounded-2xl bg-white/5" />
          </div>
        ) : error && !detail ? (
          <div className="mx-auto max-w-lg px-4 py-16 text-center">
            <Trophy className="mx-auto h-10 w-10 text-slate-600" />
            <h1 className="mt-4 text-lg font-bold text-white">Match unavailable</h1>
            <p className="mt-2 text-sm text-slate-500">{error}</p>
            <Link to="/sports" className="mt-6 inline-block text-sm font-bold text-amber-400">
              ← Back to sports
            </Link>
          </div>
        ) : detail ? (
          <MatchCentreView detail={detail} loading={loading} onRefresh={load} />
        ) : null}
      </main>
      <Footer />
    </div>
  );
}
