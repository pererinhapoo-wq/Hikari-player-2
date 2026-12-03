-- Migration 0012: Add resumable upload offset tracking to mux_mirror_jobs

ALTER TABLE IF EXISTS public.mux_mirror_jobs
  ADD COLUMN IF NOT EXISTS mux_upload_offset bigint DEFAULT 0,
  ADD COLUMN IF NOT EXISTS mux_upload_total_bytes bigint;
