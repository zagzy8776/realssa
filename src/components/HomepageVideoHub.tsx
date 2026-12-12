import { useState } from 'react';
import { Play, Radio, X, ExternalLink } from 'lucide-react';

type Channel = {
  id: string;
  name: string;
  label: string;
  videoId: string;
  accent: string;
};

const CHANNELS: Channel[] = [
  { id: 'channels', name: 'Channels TV', label: 'Nigeria · News', videoId: 'W8nThq62Vb4', accent: '#e11d48' },
  { id: 'arise', name: 'Arise News', label: 'Nigeria · News', videoId: 'x4wL-fWyhI0', accent: '#0ea5e9' },
  { id: 'tvc', name: 'TVC News', label: 'Nigeria · News', videoId: 'Mv14aabg4mA', accent: '#f59e0b' },
  { id: 'nta', name: 'NTA News', label: 'Nigeria · News', videoId: 'v78S_4N2KCs', accent: '#16a34a' },
  { id: 'news-central', name: 'News Central TV', label: 'Africa · News', videoId: 'R2YPW8eY1O0', accent: '#8b5cf6' },
];

export default function HomepageVideoHub() {
  const [active, setActive] = useState<Channel | null>(null);

  return (
    <section className="mx-auto max-w-screen-xl px-3 py-7 sm:px-4" aria-labelledby="home-video-title">
      <div className="mb-4 flex items-end justify-between gap-3">
        <div>
          <div className="mb-1 flex items-center gap-2 text-[10px] font-extrabold uppercase tracking-[.2em] text-amber-400">
            <Radio size={13} className="animate-pulse" /> RealSSA Watch
          </div>
          <h2 id="home-video-title" className="text-xl font-black tracking-tight text-white sm:text-2xl">Watch live news</h2>
          <p className="mt-1 text-xs text-white/55 sm:text-sm">Live channels from Nigeria and across Africa</p>
        </div>
        <a href="/videos" className="shrink-0 text-xs font-bold text-amber-400 hover:text-amber-300">All videos <span aria-hidden>→</span></a>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {CHANNELS.map((channel, index) => (
          <button
            key={channel.id}
            type="button"
            onClick={() => setActive(channel)}
            className={`group relative isolate overflow-hidden rounded-xl border border-white/10 bg-[#15151d] text-left shadow-lg transition duration-300 hover:-translate-y-1 hover:border-amber-400/50 hover:shadow-2xl ${index === 0 ? 'col-span-2 sm:col-span-1' : ''}`}
          >
            <div className="relative aspect-video overflow-hidden bg-black">
              <img
                src={`https://img.youtube.com/vi/${channel.videoId}/hqdefault.jpg`}
                alt=""
                loading="lazy"
                className="h-full w-full object-cover opacity-80 transition duration-500 group-hover:scale-105 group-hover:opacity-100"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/5 to-black/10" />
              <span className="absolute left-2 top-2 inline-flex items-center gap-1 rounded bg-red-600 px-2 py-1 text-[9px] font-black tracking-wider text-white">
                <span className="h-1.5 w-1.5 rounded-full bg-white animate-pulse" /> LIVE
              </span>
              <span className="absolute inset-0 flex items-center justify-center">
                <span className="flex h-10 w-10 items-center justify-center rounded-full border border-white/30 bg-black/55 text-white shadow-xl transition group-hover:scale-110 group-hover:bg-amber-400 group-hover:text-black">
                  <Play size={17} fill="currentColor" />
                </span>
              </span>
            </div>
            <div className="p-3">
              <div className="mb-1 flex items-center gap-2">
                <span className="h-1.5 w-1.5 rounded-full" style={{ background: channel.accent }} />
                <span className="text-[9px] font-bold uppercase tracking-wider text-white/45">{channel.label}</span>
              </div>
              <h3 className="truncate text-sm font-extrabold text-white">{channel.name}</h3>
              <p className="mt-1 text-[10px] font-semibold text-amber-400">Tap to watch <span aria-hidden>↗</span></p>
            </div>
          </button>
        ))}
      </div>

      {active && (
        <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/90 p-3 backdrop-blur-md sm:p-6" role="dialog" aria-modal="true" aria-label={active.name}>
          <div className="w-full max-w-4xl overflow-hidden rounded-2xl border border-white/15 bg-[#101016] shadow-2xl">
            <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
              <div className="flex min-w-0 items-center gap-2">
                <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-red-500" />
                <div className="min-w-0">
                  <h3 className="truncate text-sm font-extrabold text-white">{active.name}</h3>
                  <p className="text-[10px] text-white/50">Live channel · YouTube</p>
                </div>
              </div>
              <button type="button" onClick={() => setActive(null)} aria-label="Close video" className="rounded-full bg-white/10 p-2 text-white transition hover:bg-white/20">
                <X size={18} />
              </button>
            </div>
            <div className="aspect-video bg-black">
              <iframe
                key={active.id}
                src={`https://www.youtube-nocookie.com/embed/${active.videoId}?autoplay=1&rel=0`}
                title={active.name}
                className="h-full w-full"
                allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
                allowFullScreen
              />
            </div>
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <p className="text-xs text-white/60">Stream provided by {active.name}</p>
              <a href={`https://www.youtube.com/watch?v=${active.videoId}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-bold text-amber-400">
                Open source <ExternalLink size={12} />
              </a>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
