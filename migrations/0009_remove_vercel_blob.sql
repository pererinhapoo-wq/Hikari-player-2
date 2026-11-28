-- Migration 0009: Remove Vercel Blob completely from database records
-- 1. Anime table: replace blob cover_url with tmdb_path / anilist_cover_url or NULL
DO $$
BEGIN
  IF to_regclass('public.anime') IS NOT NULL THEN
    -- If tmdb_path exists, use https://image.tmdb.org/t/p/w300 + tmdb_path
    IF EXISTS (
      SELECT 1 FROM information_schema.columns 
      WHERE table_schema = 'public' AND table_name = 'anime' AND column_name = 'tmdb_path'
    ) THEN
      UPDATE anime
      SET cover_url = CASE
        WHEN tmdb_path IS NOT NULL AND btrim(tmdb_path) <> '' THEN 'https://image.tmdb.org/t/p/w300' || tmdb_path
        WHEN EXISTS (
          SELECT 1 FROM information_schema.columns 
          WHERE table_schema = 'public' AND table_name = 'anime' AND column_name = 'anilist_cover_url'
        ) AND anilist_cover_url IS NOT NULL AND btrim(anilist_cover_url) <> '' AND anilist_cover_url NOT ILIKE '%public.blob.vercel-storage.com%' THEN anilist_cover_url
        ELSE NULL
      END
      WHERE cover_url ILIKE '%public.blob.vercel-storage.com%';
    ELSE
      UPDATE anime
      SET cover_url = CASE
        WHEN EXISTS (
          SELECT 1 FROM information_schema.columns 
          WHERE table_schema = 'public' AND table_name = 'anime' AND column_name = 'anilist_cover_url'
        ) AND anilist_cover_url IS NOT NULL AND btrim(anilist_cover_url) <> '' AND anilist_cover_url NOT ILIKE '%public.blob.vercel-storage.com%' THEN anilist_cover_url
        ELSE NULL
      END
      WHERE cover_url ILIKE '%public.blob.vercel-storage.com%';
    END IF;
  END IF;
END $$;

-- 2. Episode table: clean poster_url and blob video URLs
DO $$
BEGIN
  IF to_regclass('public.episode') IS NOT NULL THEN
    UPDATE episode
    SET poster_url = NULL
    WHERE poster_url ILIKE '%public.blob.vercel-storage.com%';

    UPDATE episode
    SET video_url = NULL, source_kind = NULL, is_mirror = false, force_proxy = true
    WHERE video_url ILIKE '%public.blob.vercel-storage.com%';

    UPDATE episode
    SET video_url_2 = NULL, source_kind_2 = NULL, is_mirror_2 = false, force_proxy_2 = true
    WHERE video_url_2 ILIKE '%public.blob.vercel-storage.com%';

    UPDATE episode
    SET video_url_3 = NULL, source_kind_3 = NULL, is_mirror_3 = false, force_proxy_3 = true
    WHERE video_url_3 ILIKE '%public.blob.vercel-storage.com%';

    UPDATE episode
    SET video_url_4 = NULL, source_kind_4 = NULL, is_mirror_4 = false, force_proxy_4 = true
    WHERE video_url_4 ILIKE '%public.blob.vercel-storage.com%';

    UPDATE episode
    SET video_url_5 = NULL, source_kind_5 = NULL, is_mirror_5 = false, force_proxy_5 = true
    WHERE video_url_5 ILIKE '%public.blob.vercel-storage.com%';
  END IF;
END $$;

-- 3. Player_episodes table (if exists): clean poster_url and blob video URLs
DO $$
BEGIN
  IF to_regclass('public.player_episodes') IS NOT NULL THEN
    UPDATE player_episodes
    SET poster_url = NULL
    WHERE poster_url ILIKE '%public.blob.vercel-storage.com%';

    UPDATE player_episodes
    SET video_url = NULL, source_kind = NULL, is_mirror = false, force_proxy = true
    WHERE video_url ILIKE '%public.blob.vercel-storage.com%';

    UPDATE player_episodes
    SET video_url_2 = NULL, source_kind_2 = NULL, is_mirror_2 = false, force_proxy_2 = true
    WHERE video_url_2 ILIKE '%public.blob.vercel-storage.com%';

    UPDATE player_episodes
    SET video_url_3 = NULL, source_kind_3 = NULL, is_mirror_3 = false, force_proxy_3 = true
    WHERE video_url_3 ILIKE '%public.blob.vercel-storage.com%';

    UPDATE player_episodes
    SET video_url_4 = NULL, source_kind_4 = NULL, is_mirror_4 = false, force_proxy_4 = true
    WHERE video_url_4 ILIKE '%public.blob.vercel-storage.com%';

    UPDATE player_episodes
    SET video_url_5 = NULL, source_kind_5 = NULL, is_mirror_5 = false, force_proxy_5 = true
    WHERE video_url_5 ILIKE '%public.blob.vercel-storage.com%';
  END IF;
END $$;
