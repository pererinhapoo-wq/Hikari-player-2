-- Adiciona colunas opcionais de URL por qualidade de vídeo (480p, 720p, 1080p)
-- Episódios antigos permanecem compatíveis com video_url sem alteração manual.
ALTER TABLE public.player_episodes
  ADD COLUMN IF NOT EXISTS video_url_480p text,
  ADD COLUMN IF NOT EXISTS video_url_720p text,
  ADD COLUMN IF NOT EXISTS video_url_1080p text;
