-- Persistent cross-publisher story clusters.
-- Apply with the project's migration runner before enabling cluster writes.

CREATE TABLE IF NOT EXISTS story_clusters (
  id BIGSERIAL PRIMARY KEY,
  cluster_key TEXT NOT NULL UNIQUE,
  canonical_title TEXT NOT NULL,
  normalized_title TEXT NOT NULL,
  category TEXT,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  article_count INTEGER NOT NULL DEFAULT 0 CHECK (article_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_story_clusters_recent
  ON story_clusters (last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_story_clusters_category_recent
  ON story_clusters (category, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS story_cluster_articles (
  cluster_id BIGINT NOT NULL REFERENCES story_clusters(id) ON DELETE CASCADE,
  article_id INTEGER NOT NULL REFERENCES rss_articles(id) ON DELETE CASCADE,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (cluster_id, article_id),
  UNIQUE (article_id)
);

CREATE INDEX IF NOT EXISTS idx_story_cluster_articles_article
  ON story_cluster_articles (article_id);

-- Backfill is intentionally deferred: legacy story_hash values are publisher-specific
-- and should not be treated as reliable cross-publisher cluster identities.

-- Supports the bounded 30-day article-retention sweep.
CREATE INDEX IF NOT EXISTS idx_rss_articles_published_at
  ON rss_articles (published_at);
