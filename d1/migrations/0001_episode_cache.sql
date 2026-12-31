-- Read-through cache for public episode payloads.
-- Neon remains the source of truth; this table is disposable and can be rebuilt.
CREATE TABLE IF NOT EXISTS episode_cache (
  episode_id TEXT PRIMARY KEY NOT NULL,
  payload_json TEXT NOT NULL,
  cached_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_episode_cache_expires_at
  ON episode_cache (expires_at);
