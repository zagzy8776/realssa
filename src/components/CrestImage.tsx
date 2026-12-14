import { useState } from 'react';
import { Trophy } from 'lucide-react';

/**
 * Team crest image that degrades to the trophy placeholder on error.
 *
 * Crests arrive from several sources (DB football-data.org crests, the ESPN
 * coalesce in mergeMatches, and the synthesized ESPN CDN logos for
 * NBA/NHL/NFL — see US_LEAGUE_CRESTS in
 * backend/services/sportsStreamService.js). A bare <img> would show a
 * broken-image glyph if any URL ever dies; instead hide it and show the
 * same Trophy fallback used for crest-less rows.
 *
 * `brokenSrc` is compared against the current src, so the component resets
 * itself automatically when reused with a different crest URL.
 */
export default function CrestImage({
  src,
  imgClassName,
  iconClassName,
}: {
  src?: string | null;
  imgClassName: string;
  iconClassName: string;
}) {
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  if (!src || brokenSrc === src) {
    return <Trophy className={iconClassName} aria-hidden="true" />;
  }
  return (
    <img
      src={src}
      alt=""
      className={imgClassName}
      loading="lazy"
      onError={() => setBrokenSrc(src)}
    />
  );
}
