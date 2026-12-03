-- Migration 0010: Mux Mirror Assets, Episodes and Jobs queue

CREATE TABLE IF NOT EXISTS public.mux_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mux_asset_id text UNIQUE NOT NULL,
  mux_playback_id text NOT NULL,
  status text NOT NULL DEFAULT 'processing',
  file_size_bytes bigint,
  duration_seconds numeric,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.mux_asset_episodes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mux_asset_id text NOT NULL REFERENCES public.mux_assets(mux_asset_id) ON DELETE RESTRICT,
  player_episode_id varchar(64) NOT NULL REFERENCES public.player_episodes(id) ON DELETE CASCADE,
  clip_start_seconds numeric NOT NULL,
  clip_end_seconds numeric NOT NULL,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT unique_episode_mux_link UNIQUE (mux_asset_id, player_episode_id)
);

CREATE TABLE IF NOT EXISTS public.mux_mirror_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status text NOT NULL DEFAULT 'pending',
  episode_id_1 varchar(64) NOT NULL,
  episode_id_2 varchar(64) NOT NULL,
  source_url_1 text NOT NULL,
  source_url_2 text NOT NULL,
  attempt_count int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 3,
  next_retry_at timestamptz DEFAULT now(),
  worker_id varchar(64),
  worker_lease_token varchar(64),
  locked_at timestamptz,
  heartbeat_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  idempotency_key varchar(128) UNIQUE NOT NULL,
  video_1_duration numeric,
  video_2_duration numeric,
  mux_asset_id text,
  mux_playback_id text,
  error_message text,
  progress_percent int DEFAULT 0,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mux_mirror_jobs_status_retry ON public.mux_mirror_jobs (status, next_retry_at);
