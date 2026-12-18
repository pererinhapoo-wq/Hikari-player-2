export interface TimeRangesLike {
  length: number;
  start(index: number): number;
  end(index: number): number;
}

export interface BufferedSegmentPercent {
  startSeconds: number;
  endSeconds: number;
  leftPct: number;
  widthPct: number;
}

const SEGMENT_MERGE_GAP_SECONDS = 0.35;
const EQUALITY_EPSILON_SECONDS = 0.05;
const PCT_EQUALITY_EPSILON = 0.05;

export function extractBufferedSegments(
  buffered: TimeRangesLike | null | undefined,
  duration: number
): BufferedSegmentPercent[] {
  if (!buffered || buffered.length <= 0 || !Number.isFinite(duration) || duration <= 0) {
    return [];
  }

  const rawRanges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < buffered.length; i++) {
    let rawStart: number;
    let rawEnd: number;
    try {
      rawStart = buffered.start(i);
      rawEnd = buffered.end(i);
    } catch {
      continue;
    }
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;

    const start = Math.max(0, Math.min(duration, rawStart));
    const end = Math.max(0, Math.min(duration, rawEnd));
    if (end <= start) continue;

    rawRanges.push({ start, end });
  }

  if (rawRanges.length === 0) return [];

  rawRanges.sort((a, b) => a.start - b.start);

  const merged: Array<{ start: number; end: number }> = [rawRanges[0]];
  for (let i = 1; i < rawRanges.length; i++) {
    const current = rawRanges[i];
    const prev = merged[merged.length - 1];
    if (current.start <= prev.end + SEGMENT_MERGE_GAP_SECONDS) {
      prev.end = Math.max(prev.end, current.end);
    } else {
      merged.push({ ...current });
    }
  }

  return merged.map(({ start, end }) => {
    const leftPct = Math.min(100, Math.max(0, (start / duration) * 100));
    const widthPct = Math.min(100 - leftPct, Math.max(0, ((end - start) / duration) * 100));
    return {
      startSeconds: start,
      endSeconds: end,
      leftPct,
      widthPct,
    };
  });
}

export function areBufferedSegmentsEqual(
  a: BufferedSegmentPercent[],
  b: BufferedSegmentPercent[]
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      Math.abs(a[i].startSeconds - b[i].startSeconds) > EQUALITY_EPSILON_SECONDS ||
      Math.abs(a[i].endSeconds - b[i].endSeconds) > EQUALITY_EPSILON_SECONDS ||
      Math.abs(a[i].leftPct - b[i].leftPct) > PCT_EQUALITY_EPSILON ||
      Math.abs(a[i].widthPct - b[i].widthPct) > PCT_EQUALITY_EPSILON
    ) {
      return false;
    }
  }
  return true;
}

export function isTimeInBufferedRanges(
  buffered: TimeRangesLike | null | undefined,
  targetTime: number,
  duration?: number,
  minAheadSeconds = 0.5
): boolean {
  if (!buffered || buffered.length <= 0 || !Number.isFinite(targetTime) || targetTime < 0) {
    return false;
  }

  const validDuration =
    typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : null;

  for (let i = 0; i < buffered.length; i++) {
    let start: number;
    let end: number;
    try {
      start = buffered.start(i);
      end = buffered.end(i);
    } catch {
      continue;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;

    if (targetTime >= start - 0.1) {
      if (targetTime <= end - minAheadSeconds) {
        return true;
      }
      if (validDuration !== null && end >= validDuration - 0.5 && targetTime <= end) {
        return true;
      }
    }
  }

  return false;
}
