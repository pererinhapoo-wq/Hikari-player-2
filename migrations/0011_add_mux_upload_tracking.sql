-- Migration 0011: Add Mux Upload tracking columns to mux_mirror_jobs for idempotent recovery

ALTER TABLE IF EXISTS public.mux_mirror_jobs
  ADD COLUMN IF NOT EXISTS mux_upload_id text,
  ADD COLUMN IF NOT EXISTS mux_upload_status text,
  ADD COLUMN IF NOT EXISTS mux_upload_created_at timestamptz,
  ADD COLUMN IF NOT EXISTS mux_upload_completed_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_mux_mirror_jobs_mux_upload_id ON public.mux_mirror_jobs (mux_upload_id);
