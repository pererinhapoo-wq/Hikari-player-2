-- Migration 0014: Add separate audio URLs (audio_url through audio_url_5) for HLS multi-stream playback
ALTER TABLE player_episodes ADD COLUMN IF NOT EXISTS audio_url text;
ALTER TABLE player_episodes ADD COLUMN IF NOT EXISTS audio_url_2 text;
ALTER TABLE player_episodes ADD COLUMN IF NOT EXISTS audio_url_3 text;
ALTER TABLE player_episodes ADD COLUMN IF NOT EXISTS audio_url_4 text;
ALTER TABLE player_episodes ADD COLUMN IF NOT EXISTS audio_url_5 text;
