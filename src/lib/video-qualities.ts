import type { PlayableSource, PublicPlayableSource } from '@/lib/types';

export type VideoQualityKey = '480p' | '720p' | '1080p';

export const VIDEO_QUALITY_ORDER: readonly VideoQualityKey[] = [
  '480p',
  '720p',
  '1080p',
] as const;

export const VIDEO_QUALITY_FIELD_MAP: Record<
  VideoQualityKey,
  'video_url_480p' | 'video_url_720p' | 'video_url_1080p'
> = {
  '480p': 'video_url_480p',
  '720p': 'video_url_720p',
  '1080p': 'video_url_1080p',
};

export const VIDEO_QUALITY_LABELS: Record<VideoQualityKey, string> = {
  '480p': '480p',
  '720p': '720p',
  '1080p': '1080p',
};

export interface PublicQualitySource {
  quality: VideoQualityKey;
  label: string;
  source: PublicPlayableSource;
}

export interface QualityUrlsRecord {
  video_url_480p?: string | null;
  video_url_720p?: string | null;
  video_url_1080p?: string | null;
}

export function extractFilledQualityUrls(
  record: QualityUrlsRecord
): Array<{ quality: VideoQualityKey; label: string; url: string }> {
  const filled: Array<{ quality: VideoQualityKey; label: string; url: string }> = [];
  for (const quality of VIDEO_QUALITY_ORDER) {
    const field = VIDEO_QUALITY_FIELD_MAP[quality];
    const raw = record[field];
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed) {
      filled.push({
        quality,
        label: VIDEO_QUALITY_LABELS[quality],
        url: trimmed,
      });
    }
  }
  return filled;
}

export function getSelectableQualities(
  qualities: readonly PublicQualitySource[] | null | undefined
): PublicQualitySource[] {
  if (!Array.isArray(qualities) || qualities.length === 0) {
    return [];
  }
  const seen = new Set<VideoQualityKey>();
  const valid: PublicQualitySource[] = [];
  for (const quality of VIDEO_QUALITY_ORDER) {
    const entry = qualities.find(
      (item) =>
        item &&
        item.quality === quality &&
        item.source &&
        typeof item.source.playUrl === 'string' &&
        item.source.playUrl.trim().length > 0
    );
    if (entry && !seen.has(quality)) {
      seen.add(quality);
      valid.push({
        quality: entry.quality,
        label: entry.label || VIDEO_QUALITY_LABELS[quality],
        source: entry.source,
      });
    }
  }
  return valid;
}

export function shouldShowQualitySelector(
  qualities: readonly PublicQualitySource[] | null | undefined
): boolean {
  return getSelectableQualities(qualities).length >= 2;
}

function getComparableSourceUrl(
  source: PlayableSource | PublicPlayableSource | null | undefined
): string | null {
  if (!source) return null;
  if ('resolvedUrl' in source && typeof source.resolvedUrl === 'string' && source.resolvedUrl.trim()) {
    return source.resolvedUrl.trim();
  }
  if (typeof source.playUrl === 'string' && source.playUrl.trim()) {
    return source.playUrl.trim();
  }
  return null;
}

export function resolveInitialQualityKey(
  qualities: readonly PublicQualitySource[] | null | undefined,
  defaultSource: PlayableSource | PublicPlayableSource | null | undefined
): VideoQualityKey | null {
  const selectable = getSelectableQualities(qualities);
  if (selectable.length < 2) {
    return null;
  }
  const defaultUrl = getComparableSourceUrl(defaultSource);
  if (defaultUrl) {
    const matching = selectable.find(
      (entry) =>
        getComparableSourceUrl(entry.source) === defaultUrl ||
        entry.source.playUrl === defaultSource?.playUrl
    );
    if (matching) {
      return matching.quality;
    }
  }
  return null;
}

export function computeRestoredPlaybackTime(
  savedTime: number,
  newDuration: number
): number {
  if (!Number.isFinite(savedTime) || savedTime <= 0) {
    return 0;
  }
  if (Number.isFinite(newDuration) && newDuration > 0) {
    return Math.min(savedTime, Math.max(0, newDuration - 0.25));
  }
  return savedTime;
}
