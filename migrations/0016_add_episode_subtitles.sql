-- Migration 0016: Adiciona tabela separada de legendas WebVTT convertidas de SRT por episódio
-- Episódios existentes permanecem 100% compatíveis sem alteração.
-- Conteúdo VTT não é armazenado em player_episodes para não inflar listEpisodes().

CREATE TABLE IF NOT EXISTS public.player_episode_subtitles (
  id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL REFERENCES public.player_episodes(id) ON DELETE CASCADE,
  lang TEXT NOT NULL,
  label TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('upload', 'external_url')),
  external_url TEXT,
  vtt_content TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT false,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_player_episode_subtitles_episode_sort
  ON public.player_episode_subtitles (episode_id, sort_order);

-- Garante no banco que no máximo uma legenda por episódio seja padrão.
CREATE UNIQUE INDEX IF NOT EXISTS idx_player_episode_subtitles_single_default
  ON public.player_episode_subtitles (episode_id)
  WHERE is_default = true;
