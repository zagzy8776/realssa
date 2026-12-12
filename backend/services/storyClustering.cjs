const crypto = require('crypto');
const {
  normalizeHeadline,
  headlineSimilarity
} = require('./storyIdentity.cjs');

const LOOKBACK_DAYS = 7;
const MAX_CANDIDATES = 250;
const MATCH_THRESHOLD = 0.72;

function makeClusterKey(normalizedTitle) {
  return crypto.createHash('sha256').update(normalizedTitle).digest('hex');
}

/**
 * Attach an inserted article to a recent cross-publisher story cluster.
 * Requires the story_clusters and story_cluster_articles migration first.
 */
async function attachArticleToStoryCluster(pool, {
  articleId,
  title,
  category = null,
  publishedAt = null
}) {
  if (!pool) throw new Error('A database pool is required for story clustering');
  if (!articleId) throw new Error('articleId is required');

  const normalizedTitle = normalizeHeadline(title);
  if (!normalizedTitle) return { clustered: false, reason: 'empty-title' };

  const candidates = await pool.query(
    `SELECT id, canonical_title, normalized_title
       FROM story_clusters
      WHERE last_seen_at >= NOW() - ($1::int * INTERVAL '1 day')
        AND ($2::text IS NULL OR category IS NULL OR category = $2)
      ORDER BY last_seen_at DESC
      LIMIT $3`,
    [LOOKBACK_DAYS, category, MAX_CANDIDATES]
  );

  let best = null;
  let bestScore = 0;
  for (const candidate of candidates.rows) {
    const score = headlineSimilarity(normalizedTitle, candidate.normalized_title);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }

  let clusterId;
  if (best && bestScore >= MATCH_THRESHOLD) {
    clusterId = best.id;
    await pool.query(
      `UPDATE story_clusters
          SET last_seen_at = GREATEST(last_seen_at, COALESCE($2::timestamptz, NOW())),
              article_count = article_count + 1,
              updated_at = NOW()
        WHERE id = $1`,
      [clusterId, publishedAt]
    );
  } else {
    const key = makeClusterKey(normalizedTitle);
    const created = await pool.query(
      `INSERT INTO story_clusters
         (cluster_key, canonical_title, normalized_title, category, first_seen_at, last_seen_at, article_count)
       VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, NOW()), COALESCE($5::timestamptz, NOW()), 1)
       ON CONFLICT (cluster_key) DO UPDATE
         SET last_seen_at = GREATEST(story_clusters.last_seen_at, EXCLUDED.last_seen_at),
             article_count = story_clusters.article_count + 1,
             updated_at = NOW()
       RETURNING id`,
      [key, String(title).trim(), normalizedTitle, category, publishedAt]
    );
    clusterId = created.rows[0].id;
  }

  const linked = await pool.query(
    `INSERT INTO story_cluster_articles (cluster_id, article_id)
     VALUES ($1, $2)
     ON CONFLICT (article_id) DO NOTHING
     RETURNING article_id`,
    [clusterId, articleId]
  );

  if (!linked.rows.length) {
    return { clustered: true, clusterId, linked: false, similarity: bestScore };
  }

  return {
    clustered: true,
    clusterId,
    linked: true,
    similarity: bestScore,
    matchedExisting: Boolean(best && bestScore >= MATCH_THRESHOLD)
  };
}

module.exports = { attachArticleToStoryCluster, MATCH_THRESHOLD, MAX_CANDIDATES, LOOKBACK_DAYS };
