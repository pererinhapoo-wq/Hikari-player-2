export const MIN_PLAYBACK_RATE = 0.25;
export const DEFAULT_PLAYBACK_RATE = 1;
export const MAX_PLAYBACK_RATE = 2.25;
export const PLAYBACK_RATE_STEP = 0.05;

export function clampPlaybackRate(rate: number): number {
  if (!Number.isFinite(rate)) {
    return DEFAULT_PLAYBACK_RATE;
  }
  const clamped = Math.min(MAX_PLAYBACK_RATE, Math.max(MIN_PLAYBACK_RATE, rate));
  const steps = Math.round((clamped - MIN_PLAYBACK_RATE) / PLAYBACK_RATE_STEP);
  const stepped = MIN_PLAYBACK_RATE + steps * PLAYBACK_RATE_STEP;
  return Math.round(stepped * 100) / 100;
}

export function formatPlaybackRate(rate: number): string {
  const normalized = clampPlaybackRate(rate);
  return `${Number(normalized.toFixed(2))}x`;
}

export function getPlaybackRatePercent(rate: number): number {
  const normalized = clampPlaybackRate(rate);
  const span = MAX_PLAYBACK_RATE - MIN_PLAYBACK_RATE;
  if (span <= 0) return 0;
  return ((normalized - MIN_PLAYBACK_RATE) / span) * 100;
}
