import { useEffect, useRef, useState } from "react";
import Hls from "hls.js";

interface HlsPlayerProps {
  src: string;
  autoPlay?: boolean;
  controls?: boolean;
  className?: string;
  /**
   * Optional failover: when THIS src dies (fatal HLS error, 403, dead host),
   * call it to get the NEXT candidate src. The player then loads that instead
   * of showing a dead "Playback Error". Used by the TV page so one dead CDN
   * never blanks the screen — the feed's other sources cascade in.
   */
  fallbackSrcs?: string[];
  onFallbackUsed?: (usedSrc: string) => void;
  /**
   * Called ONCE when the whole fallback chain is exhausted (every source died).
   * The parent can hand back a brand-new src (e.g. a freshly re-resolved signed
   * stream) and the player will try it — self-healing a token that expired.
   */
  onExhausted?: () => void;
}

export function HlsPlayer({ src, autoPlay = true, controls = true, className = "", fallbackSrcs = [], onFallbackUsed, onExhausted }: HlsPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  // The src we are CURRENTLY trying — starts as the prop, advances through
  // fallbackSrcs on each fatal error so a dead stream cascades to a live one.
  const [activeSrc, setActiveSrc] = useState(src);
  const fallbackIdx = useRef(0);
  const hlsRef = useRef<Hls | null>(null);
  // Only ask the parent for a fresh resolve ONCE per src, so we don't loop.
  const exhaustedForSrc = useRef<string | null>(null);
  // The failover ladder can be ENRICHED after playback started (e.g. the TV
  // page appends the match-sources channel ladder once it arrives). Read it
  // through a ref so an updated ladder never restarts the running HLS session.
  const fallbackSrcsRef = useRef<string[]>(fallbackSrcs);
  fallbackSrcsRef.current = fallbackSrcs;

  // Reset the failover chain whenever the parent hands us a fresh src.
  useEffect(() => {
    setActiveSrc(src);
    fallbackIdx.current = 0;
    setStreamError(null);
  }, [src]);

  // Advance to the next fallback candidate; returns false when exhausted.
  const advanceFallback = (): boolean => {
    const chain = fallbackSrcsRef.current || [];
    if (fallbackIdx.current < chain.length) {
      const next = chain[fallbackIdx.current++];
      onFallbackUsed?.(next);
      setActiveSrc(next);
      setStreamError(null);
      return true;
    }
    // Exhausted — ask the parent ONCE for a freshly re-resolved src.
    if (exhaustedForSrc.current !== src && typeof onExhausted === 'function') {
      exhaustedForSrc.current = src;
      try { onExhausted(); } catch (_) {}
    }
    return false;
  };

  useEffect(() => {
    // While the error UI is showing there is no <video> element to attach to.
    // This effect MUST still run every render (hooks must be called in the
    // same order); skipping it via an early return caused React #300
    // ("Rendered fewer hooks than expected") the moment a stream error set in.
    if (streamError) return;

    const video = videoRef.current;
    if (!video || !activeSrc) return;

    let hls: Hls | null = null;

    if (Hls.isSupported()) {
      hls = new Hls({
        capLevelToPlayerSize: true,
        maxBufferSize: 30 * 1000 * 1000,
        maxBufferLength: 30,
        // Fail fast on a dead host so the fallback chain kicks in quickly
        // instead of hanging on "Connecting…" for a minute.
        manifestLoadingTimeOut: 8000,
        manifestLoadingMaxRetry: 1,
        levelLoadingTimeOut: 12000,
        fragLoadingTimeOut: 20000,
      });
      hlsRef.current = hls;

      hls.loadSource(activeSrc);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (autoPlay) {
          video.play().catch(e => console.error("Auto-play prevented", e));
        }
      });

      // Catch async runtime errors in HLS. On a fatal error, try the NEXT
      // fallback source before giving up — a dead CDN must not blank the TV.
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        console.error("Fatal HLS error encountered:", data.type);
        hls?.destroy();
        hlsRef.current = null;
        if (!advanceFallback()) {
          setStreamError(`Fatal HLS stream error: ${data.type}`);
        }
      });
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      // Native HLS support (Safari)
      video.src = activeSrc;
      video.addEventListener("loadedmetadata", () => {
        if (autoPlay) {
          video.play().catch(e => console.error("Auto-play prevented", e));
        }
      });
      video.onerror = () => {
        if (!advanceFallback()) {
          setStreamError("Native HLS stream loading failed");
        }
      };
    }

    return () => {
      if (hls) {
        hls.destroy();
      }
      if (hlsRef.current === hls) hlsRef.current = null;
    };
  }, [activeSrc, autoPlay, streamError]);

  if (streamError) {
    return (
      <div className="flex flex-col items-center justify-center p-6 text-center bg-black w-full h-full min-h-[200px] text-zinc-400 gap-2">
        <span className="w-2.5 h-2.5 rounded-full bg-red-500 animate-ping mb-1" />
        <p className="text-sm font-bold text-zinc-200">Playback Error</p>
        <p className="text-xs max-w-xs">{streamError}</p>
        <p className="text-[10px] opacity-60">Try selecting another link/server from the list.</p>
      </div>
    );
  }

  return (
    <video
      ref={videoRef}
      className={`w-full h-full bg-black ${className}`}
      controls={controls}
      playsInline
      crossOrigin="anonymous"
    />
  );
}
