import { useState, useEffect } from 'react';
import { MapPin, ChevronRight, TrendingUp, Navigation } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { apiUrl } from '@/lib/api-base';
import { Capacitor } from '@capacitor/core';

interface NewsItem {
  id: string | number;
  title: string;
  category?: string;
  source_name?: string;
  image?: string;
  read_time?: string;
}

export default function TrendingNearYouRail() {
  const [city, setCity] = useState('Lagos');
  const [articles, setArticles] = useState<NewsItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [locating, setLocating] = useState(false);
  const navigate = useNavigate();

  const resolveCity = async (lat: number, lon: number): Promise<string | null> => {
    try {
      const res = await fetch(apiUrl(`/api/geocode?lat=${lat}&lon=${lon}`));
      if (!res.ok) return null;
      const data = await res.json();
      return data?.city || data?.town || data?.village || data?.state || null;
    } catch { return null; }
  };

  const detectLocation = async (): Promise<string | null> => {
    try {
      if (Capacitor.isNativePlatform()) {
        const { Geolocation } = await import('@capacitor/geolocation');
        const pos = await Geolocation.getCurrentPosition({ enableHighAccuracy: false, timeout: 8000, maximumAge: 600000 });
        return resolveCity(pos.coords.latitude, pos.coords.longitude);
      } else if (navigator.geolocation) {
        return new Promise(resolve => {
          navigator.geolocation.getCurrentPosition(
            async pos => resolve(await resolveCity(pos.coords.latitude, pos.coords.longitude)),
            () => resolve(null),
            { enableHighAccuracy: false, timeout: 8000, maximumAge: 600000 }
          );
        });
      }
    } catch { /* silent */ }
    return null;
  };

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLocating(true);
      const cached = localStorage.getItem('realssa_user_city');
      const cachedAt = Number(localStorage.getItem('realssa_user_city_ts') || 0);
      const cacheFresh = cached && Date.now() - cachedAt < 12 * 60 * 60 * 1000;
      if (!cacheFresh) {
        const name = await detectLocation();
        if (!cancelled && name) {
          localStorage.setItem('realssa_user_city', name);
          localStorage.setItem('realssa_user_city_ts', String(Date.now()));
          setCity(name);
        } else if (cached) setCity(cached);
      } else setCity(cached);
      try {
        const res = await fetch(apiUrl(`/api/rss/articles?city=${encodeURIComponent(city)}&limit=6`));
        if (res.ok) {
          const data = await res.json();
          const list = Array.isArray(data) ? data : data?.articles || [];
          if (!cancelled && list.length) setArticles(list);
        }
      } catch {
        try {
          const r2 = await fetch(apiUrl('/api/rss/articles?limit=6'));
          if (r2.ok) { const d = await r2.json(); if (!cancelled) setArticles(Array.isArray(d) ? d : d?.articles || []); }
        } catch { /* silent */ }
      }
      if (!cancelled) { setLocating(false); setLoading(false); }
    };
    load();
    return () => { cancelled = true; };
  }, []);

  if (loading || articles.length === 0) return null;

  return (
    <section className="w-full my-4 space-y-3">
      {/* Header */}
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-2">
          <div className="p-1.5 rounded-lg bg-primary/10 text-primary">
            <MapPin className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-bold tracking-tight text-foreground flex items-center gap-1.5">
              {locating
                ? <><Navigation className="w-3.5 h-3.5 animate-pulse text-primary" /> Detecting your location…</>
                : <>Trending in {city} <TrendingUp className="w-3.5 h-3.5 text-primary" /></>
              }
            </h3>
            <p className="text-[11px] text-muted-foreground">Most read local updates near you</p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => navigate('/trending')}
          className="text-xs font-semibold text-primary flex items-center gap-0.5 hover:underline"
        >
          View All <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Horizontal Scroll Rail */}
      <div className="flex gap-3 overflow-x-auto pb-2 scrollbar-none snap-x snap-mandatory">
        {articles.map((item, idx) => (
          <div
            key={item.id || idx}
            onClick={() => navigate(`/article/${item.id}`)}
            className="w-[260px] shrink-0 snap-start bg-card border border-border rounded-xl p-3 shadow-sm hover:border-primary/50 transition-all cursor-pointer space-y-2 group"
          >
            {item.image && (
              <div className="w-full h-32 rounded-lg overflow-hidden bg-muted relative">
                <img
                  src={item.image}
                  alt={item.title}
                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                  onError={e => {
                    (e.target as HTMLElement).style.display = 'none';
                  }}
                />
                <span className="absolute top-2 left-2 px-2 py-0.5 rounded-md bg-black/60 text-white text-[10px] font-semibold backdrop-blur-sm">
                  {item.category || 'Local'}
                </span>
              </div>
            )}

            <h4 className="text-xs font-bold line-clamp-2 text-card-foreground group-hover:text-primary transition-colors leading-snug">
              {item.title}
            </h4>

            <div className="flex items-center justify-between text-[10px] text-muted-foreground pt-1 border-t border-border/40">
              <span>{item.source_name || 'RealSSA Wire'}</span>
              <span>{item.read_time || '2-Min Read'}</span>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
