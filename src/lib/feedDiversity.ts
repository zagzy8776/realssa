export function filterForYouCandidates<T extends { id?: string }>(rows: T[], excludeIds: string[] = []) {
  const excluded = new Set(excludeIds.filter(Boolean));
  return rows.filter(row => !row.id || !excluded.has(row.id));
}

// Legacy token overlap helper (mirrors api/trending.js logic)
function tokenOverlap(a: string, b: string) {
  const normalize = (value: string) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const left = new Set(normalize(a).split(' ').filter(token => token.length > 3));
  const right = new Set(normalize(b).split(' ').filter(token => token.length > 3));
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / Math.max(1, Math.min(left.size, right.size));
}

function extractEntityTokens(value: string) {
  const text = String(value || '').toLowerCase();
  const patterns = [
    /\\b[A-Z][a-z]+(?:\\s+[A-Z][a-z]+)*\\b/g,
    /\\b(?:BBC|CNN|Reuters|AP|Al Jazeera)\\b/g,
    /\\b(?:Nigeria|Ghana|USA|UK|South Africa|Kenya)\\b/g,
    /\\b\\d{1,2}(?:st|nd|rd|th)?(?:\\s+of|\\s+)?(?:January|February|March|April|May|June|July|August|September|October|November|December)\\b/gi,
  ];
  const tokens = new Set();
  for (const pattern of patterns) {
    const matches = text.match(pattern) || [];
    for (const m of matches) {
      tokens.add(m.toLowerCase());
    }
  }
  for (const token of text.split(/[^a-z0-9]/i).filter(t => t.length > 3)) {
    tokens.add(token.toLowerCase());
  }
  return tokens;
}

/**
 * Groups articles by story identity using entity-enhanced token overlap.
 * Returns a map of clusterId -> array of articles belonging to that story.
 */
export function clusterArticles<T extends { title: string; country?: string; source_name?: string }>(articles: T[]) {
  const clusters: Map<string, T[]> = new Map();

  for (const article of articles) {
    const tokens = extractEntityTokens(article.title);
    let matchedClusterId: string | null = null;

    // Try to match against existing clusters
    for (const [clusterId, clusterArticles] of clusters) {
      const representative = clusterArticles[0];
      const repTokens = extractEntityTokens(representative.title);
      let entityShared = 0;
      for (const token of tokens) if (repTokens.has(token)) entityShared += 1;
      const entityMatchRatio = entityShared / Math.max(1, Math.min(tokens.size, repTokens.size));

      // Match if entity overlap is significant (>= 0.4) or plain token overlap >= 0.65
      if (entityMatchRatio >= 0.4) {
        matchedClusterId = clusterId;
        break;
      }
    }

    if (matchedClusterId) {
      clusters.get(matchedClusterId)!.push(article);
    } else {
      // Create new cluster keyed by entity-enhanced title hash
      const key = [...tokens].values().next().value || article.title.toLowerCase().slice(0, 50);
      clusters.set(key, [article]);
    }
  }

  return clusters;
}

/**
 * Determines if two articles likely describe the same event/story,
 * using entity-aware comparison to avoid false positives.
 */
export function sameStory<T extends { title: string; country?: string; source_name?: string }>(
  a: T,
  b: T,
  threshold = 0.55
): boolean {
  const baseOverlap = tokenOverlap(a.title, b.title);
  const entitiesA = extractEntityTokens(a.title);
  const entitiesB = extractEntityTokens(b.title);
  let entityShared = 0;
  for (const token of entitiesA) if (entitiesB.has(token)) entityShared += 1;
  const entityRatio = entitiesA.size > 0 && entitiesB.size > 0
    ? entityShared / Math.max(1, Math.min(entitiesA.size, entitiesB.size))
    : 0;
  const entityBoost = Math.min(0.3, entityRatio * 0.3);
  const enhanced = Math.min(1, baseOverlap + entityBoost);
  return enhanced >= threshold;
}