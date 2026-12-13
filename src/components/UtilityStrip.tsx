import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useWeather } from "@/hooks/useWeather";
import { apiUrl } from "@/lib/api-base";
import { normalizeFeedMatches } from "@/lib/sportsMatchNormalize";

/**
 * UtilityStrip — weather (via /api/utility/weather proxy), FX (via
 * /api/utility/fx proxy), petrol price and next kickoff. Every cell is
 * localStorage-cached for 10 minutes and renders instantly from cache,
 * refreshing in the background; failures keep the last cached value.
 * Cells degrade silently (render nothing) on failure so the strip never
 * blocks the page. Link targets are existing routes only.
 */

const CACHE_KEY = "realssa_utility_cache_v1";
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

type UtilityCache = {
  fx?: { usd?: number; gbp?: number; eur?: number };
  petrol?: string;
  kickoff?: string;
  fetchedAt: number;
};

function readUtilityCache(): UtilityCache | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UtilityCache;
    return parsed && typeof parsed.fetchedAt === "number" ? parsed : null;
  } catch {
    return null;
  }
}

function writeUtilityCache(patch: Partial<UtilityCache>) {
  try {
    const current = readUtilityCache() || { fetchedAt: 0 };
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ ...current, ...patch, fetchedAt: Date.now() })
    );
  } catch {
    // quota / private mode — strip still works uncached
  }
}
export default function UtilityStrip() {
  const { weather } = useWeather();
  // Render instantly from localStorage cache; refresh in the background
  // only when the cache is older than the TTL.
  const [cached] = useState<UtilityCache | null>(() => readUtilityCache());
  const [fx, setFx] = useState<{ usd?: number; gbp?: number; eur?: number } | null>(cached?.fx ?? null);
  const [petrol, setPetrol] = useState<string | null>(cached?.petrol ?? null);
  const [kickoff, setKickoff] = useState<string | null>(cached?.kickoff ?? null);

  useEffect(() => {
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(apiUrl("/api/utility/fx"), { signal: AbortSignal.timeout(5000) });
        if (res.ok) {
          const data = await res.json();
          if (!cancelled && data?.usd) {
            const next = { usd: Number(data.usd), gbp: data.gbp ? Number(data.gbp) : undefined, eur: data.eur ? Number(data.eur) : undefined };
            setFx(next);
            writeUtilityCache({ fx: next });
          }
        }
      } catch { /* keep cached FX (or hide cell) */ }

      try {
        const res = await fetch(apiUrl("/api/prices"), { signal: AbortSignal.timeout(5000) });
        if (res.ok) {
          const rows = await res.json();
          const hit = (Array.isArray(rows) ? rows : []).find((r: any) => /petrol/i.test(r?.name || r?.item_name || ""));
          const price = hit ? Number(hit.current_price ?? hit.price) : NaN;
          if (!cancelled && hit && Number.isFinite(price)) {
            const next = `₦${price.toLocaleString()}/L`;
            setPetrol(next);
            writeUtilityCache({ petrol: next });
          }
        }
      } catch { /* keep cached petrol (or hide cell) */ }

      try {
        const res = await fetch(apiUrl("/api/sports/matches"), {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(6000),
        });
        if (res.ok) {
          const payload = await res.json();
          const upcoming = normalizeFeedMatches(payload)
            .filter((m) => !m.isLive && m.kickoff && new Date(m.kickoff).getTime() > Date.now())
            .sort((a, b) => new Date(a.kickoff!).getTime() - new Date(b.kickoff!).getTime())[0];
          if (!cancelled && upcoming) {
            const when = new Date(upcoming.kickoff!).toLocaleTimeString("en-NG", { hour: "numeric", minute: "2-digit" });
            const next = `${upcoming.home} v ${upcoming.away} · ${when}`;
            setKickoff(next);
            writeUtilityCache({ kickoff: next });
          }
        }
      } catch { /* keep cached kickoff (or hide cell) */ }
    })();
    return () => { cancelled = true; };
  }, [cached]);

  const cells: { label: string; value: string; to?: string }[] = [];
  if (weather?.temp) cells.push({ label: "Weather", value: `${weather.location} · ${weather.temp}` });
  if (fx?.usd) cells.push({ label: "FX", value: `USD ₦${Math.round(fx.usd).toLocaleString()}${fx.gbp ? ` · GBP ₦${Math.round(fx.gbp).toLocaleString()}` : ""}`, to: "/market" });
  if (petrol) cells.push({ label: "Petrol", value: petrol });
  if (kickoff) cells.push({ label: "Next kickoff", value: kickoff, to: "/sports" });
  if (!cells.length) return null;

  return (
    <div className="border-b border-white/5 bg-black/30" aria-label="Quick facts">
      <div className="mx-auto flex max-w-screen-xl gap-8 overflow-x-auto px-4 py-2 scrollbar-hide">
        {cells.map((c) => {
          const inner = (
            <>
              <span className="text-[10px] font-bold uppercase tracking-wider text-white/40">{c.label}</span>
              <span className="text-xs font-semibold text-white/85">{c.value}</span>
            </>
          );
          const cls = "flex shrink-0 items-center gap-2";
          return c.to ? (
            <Link key={c.label} to={c.to} className={cls}>{inner}</Link>
          ) : (
            <span key={c.label} className={cls}>{inner}</span>
          );
        })}
      </div>
    </div>
  );
}
