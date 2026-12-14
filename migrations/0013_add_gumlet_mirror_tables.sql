-- Migration 0013: Gumlet Mirror assets tracking
CREATE TABLE IF NOT EXISTS public.gumlet_mirror_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  episode_id varchar(64) NOT NULL REFERENCES public.player_episodes(id) ON DELETE CASCADE,
  asset_id text UNIQUE NOT NULL,
  source_url text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  playback_url text,
  error_message text,
  progress_percent int DEFAULT 0,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gumlet_mirror_assets_ep ON public.gumlet_mirror_assets (episode_id);
