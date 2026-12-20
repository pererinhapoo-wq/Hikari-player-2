import type { PlayableSource } from '@/lib/types';
import {
  isAniStreamHost,
  isBCdnHost,
  isDirectMediaUrl,
  isLatencywriterUplinkUrl,
  isMaximaimgHost,
  isMywallpaperHost,
  resolveLatencywriterAuthorizedUrl,
  validateHttpUrl,
} from '@/lib/video-sources';

export const ANISTREAM_ORIGIN = 'https://app.anistream.biz';

export interface ResourceHintLink {
  rel: 'preconnect' | 'dns-prefetch';
  href: string;
  crossOrigin?: 'anonymous';
}

export type AniStreamSourceCandidate = Pick<
  PlayableSource,
  'provider' | 'kind' | 'needsProxy' | 'requiresServerResolve' | 'playUrl'
> & {
  rawUrl?: string;
  resolvedUrl?: string;
};

function hasDirectMediaCandidate(source: AniStreamSourceCandidate): boolean {
  return (
    Boolean(source.resolvedUrl && isDirectMediaUrl(source.resolvedUrl)) ||
    Boolean(source.rawUrl && isDirectMediaUrl(source.rawUrl)) ||
    isDirectMediaUrl(source.playUrl)
  );
}

export function isAniStreamHlsSource(
  source: AniStreamSourceCandidate | null | undefined
): boolean {
  if (!source) return false;
  return (
    source.provider === 'anistream' &&
    source.kind === 'hls' &&
    !source.requiresServerResolve &&
    Boolean(source.playUrl?.trim()) &&
    !hasDirectMediaCandidate(source)
  );
}

export function isDirectAniStreamHlsSource(
  source: AniStreamSourceCandidate | null | undefined
): boolean {
  if (!isAniStreamHlsSource(source) || !source) return false;
  if (source.needsProxy) return false;
  try {
    const parsed = new URL(source.playUrl);
    return parsed.protocol === 'https:' && isAniStreamHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function isBCdnHlsSource(
  source: AniStreamSourceCandidate | null | undefined
): boolean {
  if (!source) return false;
  return (
    source.provider === 'bcdn' &&
    source.kind === 'hls' &&
    !source.requiresServerResolve &&
    Boolean(source.playUrl?.trim()) &&
    !hasDirectMediaCandidate(source)
  );
}

export function isDirectBCdnHlsSource(
  source: AniStreamSourceCandidate | null | undefined
): boolean {
  if (!isBCdnHlsSource(source) || !source) return false;
  if (source.needsProxy) return false;
  try {
    const parsed = new URL(source.playUrl);
    return parsed.protocol === 'https:' && isBCdnHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function isMywallpaperHlsSource(
  source: AniStreamSourceCandidate | null | undefined
): boolean {
  if (!source) return false;
  return (
    source.provider === 'mywallpaper' &&
    source.kind === 'hls' &&
    !source.requiresServerResolve &&
    Boolean(source.playUrl?.trim()) &&
    !hasDirectMediaCandidate(source)
  );
}

export function getActiveSourcePreconnectLinks(
  sources: readonly AniStreamSourceCandidate[] | null | undefined
): ResourceHintLink[] {
  const active = sources?.[0];
  if (isDirectAniStreamHlsSource(active)) {
    return [
      { rel: 'preconnect', href: ANISTREAM_ORIGIN, crossOrigin: 'anonymous' },
      { rel: 'dns-prefetch', href: ANISTREAM_ORIGIN },
    ];
  }
  if ((isDirectBCdnHlsSource(active) || (isMywallpaperHlsSource(active) && !active?.needsProxy)) && active) {
    try {
      const origin = new URL(active.playUrl).origin;
      if (isBCdnHost(new URL(active.playUrl).hostname) || isMywallpaperHost(new URL(active.playUrl).hostname)) {
        return [
          { rel: 'preconnect', href: origin, crossOrigin: 'anonymous' },
          { rel: 'dns-prefetch', href: origin },
        ];
      }
      return [];
    } catch {
      return [];
    }
  }
  return [];
}

export interface HlsModuleLoader<T = typeof import('hls.js')> {
  load: () => Promise<T>;
  preload: () => void;
}

export function createHlsModuleLoader<T = typeof import('hls.js')>(
  importer: () => Promise<T>
): HlsModuleLoader<T> {
  let cachedPromise: Promise<T> | null = null;

  const load = (): Promise<T> => {
    if (!cachedPromise) {
      const pending = importer().catch((err) => {
        if (cachedPromise === pending) {
          cachedPromise = null;
        }
        throw err;
      });
      cachedPromise = pending;
    }
    return cachedPromise;
  };

  const preload = (): void => {
    if (cachedPromise) return;
    void load().catch(() => {
      // Falha no pré-carregamento não pode quebrar o player; attachHls() tentará novamente.
    });
  };

  return { load, preload };
}

const defaultHlsModuleLoader = createHlsModuleLoader(() => import('hls.js'));
export const loadHlsModule = defaultHlsModuleLoader.load;
export const preloadHlsModule = defaultHlsModuleLoader.preload;

export interface HlsRetryPolicyConfig {
  maxNumRetry: number;
  retryDelayMs: number;
  maxRetryDelayMs: number;
}

export interface HlsLoadPolicyConfig {
  default: {
    maxTimeToFirstByteMs: number;
    maxLoadTimeMs: number;
    timeoutRetry: HlsRetryPolicyConfig;
    errorRetry: HlsRetryPolicyConfig;
  };
}

export interface AniStreamHlsLoadPolicies {
  manifestLoadPolicy: HlsLoadPolicyConfig;
  playlistLoadPolicy: HlsLoadPolicyConfig;
  fragLoadPolicy: HlsLoadPolicyConfig;
}

// Políticas explícitas do HLS.js v1.7.4 (substituem opções legadas ignoradas *LoadingTimeOut).
// Mantêm margem real para download de segmentos após TTFB (25s) sem empilhar 5×10s = 50s por segmento.
export const ANISTREAM_HLS_LOAD_POLICIES: AniStreamHlsLoadPolicies = {
  manifestLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 6000,
      maxLoadTimeMs: 10000,
      timeoutRetry: {
        maxNumRetry: 1,
        retryDelayMs: 300,
        maxRetryDelayMs: 300,
      },
      errorRetry: {
        maxNumRetry: 1,
        retryDelayMs: 500,
        maxRetryDelayMs: 1000,
      },
    },
  },
  playlistLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 6000,
      maxLoadTimeMs: 10000,
      timeoutRetry: {
        maxNumRetry: 1,
        retryDelayMs: 300,
        maxRetryDelayMs: 300,
      },
      errorRetry: {
        maxNumRetry: 1,
        retryDelayMs: 500,
        maxRetryDelayMs: 1000,
      },
    },
  },
  fragLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 6000,
      maxLoadTimeMs: 25000,
      timeoutRetry: {
        maxNumRetry: 1,
        retryDelayMs: 250,
        maxRetryDelayMs: 250,
      },
      errorRetry: {
        maxNumRetry: 2,
        retryDelayMs: 400,
        maxRetryDelayMs: 1500,
      },
    },
  },
};

export const ANISTREAM_MAX_RECOVERY_RETRIES = 1;

// Políticas explícitas do HLS.js v1.7.5 para fontes *.b-cdn.net (substituem opções legadas *LoadingTimeOut ignoradas).
// Manifesto/playlist permanecem ágeis; fragmentos recebem margem realista de TTFB (8s) e transferência (25s)
// para evitar abortar segmentos lentos logo antes da chegada dos bytes e causar paradas após ~3s.
export const BCDN_HLS_LOAD_POLICIES: AniStreamHlsLoadPolicies = {
  manifestLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 6000,
      maxLoadTimeMs: 10000,
      timeoutRetry: {
        maxNumRetry: 1,
        retryDelayMs: 200,
        maxRetryDelayMs: 200,
      },
      errorRetry: {
        maxNumRetry: 1,
        retryDelayMs: 300,
        maxRetryDelayMs: 600,
      },
    },
  },
  playlistLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 6000,
      maxLoadTimeMs: 10000,
      timeoutRetry: {
        maxNumRetry: 1,
        retryDelayMs: 200,
        maxRetryDelayMs: 200,
      },
      errorRetry: {
        maxNumRetry: 1,
        retryDelayMs: 300,
        maxRetryDelayMs: 600,
      },
    },
  },
  fragLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 8000,
      maxLoadTimeMs: 25000,
      timeoutRetry: {
        maxNumRetry: 1,
        retryDelayMs: 250,
        maxRetryDelayMs: 250,
      },
      errorRetry: {
        maxNumRetry: 2,
        retryDelayMs: 300,
        maxRetryDelayMs: 1200,
      },
    },
  },
};

export const BCDN_HLS_CONFIG = {
  // Evita download extra de fragmento de teste de banda no nível 0 antes do primeiro fragmento real (default true no HLS.js v1.7.5).
  testBandwidth: false,
  // Evita selecionar resolução acima do tamanho real do player em telas menores durante o ABR automático (não afeta seleção manual).
  capLevelToPlayerSize: true,
  startFragPrefetch: true,
  backBufferLength: 20,
  // Buffer de continuidade amplo (não atrasa o primeiro frame; evita starvation de ~3s após seek).
  maxBufferLength: 24,
  maxMaxBufferLength: 45,
  maxBufferSize: 30 * 1000 * 1000,
  maxFragLookUpTolerance: 0.25,
  maxLoadingDelay: 3,
  maxStarvationDelay: 3,
  abrEwmaDefaultEstimate: 5e5,
} as const;

export const BCDN_MAX_RECOVERY_RETRIES = 1;

// Políticas explícitas do HLS.js v1.7.x para *.mywallpaper-4k-image.net.
// Priorizam TTFB baixo em manifesto/playlist (4.5s), falha rápida em segmentos travados (5.5s TTFB / 18s carga)
// e retries curtos para 429/5xx/timeouts sem ultrapassar dezenas de segundos em seeks.
export const MYWALLPAPER_HLS_LOAD_POLICIES: AniStreamHlsLoadPolicies = {
  manifestLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 4500,
      maxLoadTimeMs: 9000,
      timeoutRetry: {
        maxNumRetry: 1,
        retryDelayMs: 200,
        maxRetryDelayMs: 200,
      },
      errorRetry: {
        maxNumRetry: 2,
        retryDelayMs: 250,
        maxRetryDelayMs: 800,
      },
    },
  },
  playlistLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 4500,
      maxLoadTimeMs: 9000,
      timeoutRetry: {
        maxNumRetry: 1,
        retryDelayMs: 200,
        maxRetryDelayMs: 200,
      },
      errorRetry: {
        maxNumRetry: 2,
        retryDelayMs: 250,
        maxRetryDelayMs: 800,
      },
    },
  },
  fragLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 5500,
      maxLoadTimeMs: 18000,
      timeoutRetry: {
        maxNumRetry: 1,
        retryDelayMs: 200,
        maxRetryDelayMs: 200,
      },
      errorRetry: {
        maxNumRetry: 2,
        retryDelayMs: 300,
        maxRetryDelayMs: 1200,
      },
    },
  },
};

export const MYWALLPAPER_HLS_CONFIG = {
  testBandwidth: false,
  capLevelToPlayerSize: true,
  startFragPrefetch: true,
  progressive: true,
  backBufferLength: 15,
  maxBufferLength: 18,
  maxMaxBufferLength: 36,
  maxBufferSize: 30 * 1000 * 1000,
  maxBufferHole: 0.5,
  maxFragLookUpTolerance: 0.25,
  maxLoadingDelay: 2,
  maxStarvationDelay: 2,
  highBufferWatchdogPeriod: 2,
  abrEwmaDefaultEstimate: 8e5,
  abrBandWidthFactor: 0.85,
  abrBandWidthUpFactor: 0.7,
  nudgeOffset: 0.1,
  nudgeMaxRetry: 5,
} as const;

export const MYWALLPAPER_MAX_RECOVERY_RETRIES = 2;

// Políticas globais explícitas do HLS.js v1.7.x para todas as fontes HLS sem perfil dedicado
// (substituem opções legadas *LoadingTimeOut ignoradas pelo HLS.js v1.7.x).
// Evita defaults excessivos (manifest TTFB Infinity, frag maxLoadTime 120s, 4 timeout + 6 error retries).
export const DEFAULT_HLS_LOAD_POLICIES: AniStreamHlsLoadPolicies = {
  manifestLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 6000,
      maxLoadTimeMs: 12000,
      timeoutRetry: {
        maxNumRetry: 1,
        retryDelayMs: 250,
        maxRetryDelayMs: 250,
      },
      errorRetry: {
        maxNumRetry: 1,
        retryDelayMs: 400,
        maxRetryDelayMs: 1000,
      },
    },
  },
  playlistLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 6000,
      maxLoadTimeMs: 12000,
      timeoutRetry: {
        maxNumRetry: 1,
        retryDelayMs: 250,
        maxRetryDelayMs: 250,
      },
      errorRetry: {
        maxNumRetry: 1,
        retryDelayMs: 400,
        maxRetryDelayMs: 1000,
      },
    },
  },
  fragLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 8000,
      maxLoadTimeMs: 25000,
      timeoutRetry: {
        maxNumRetry: 1,
        retryDelayMs: 250,
        maxRetryDelayMs: 250,
      },
      errorRetry: {
        maxNumRetry: 2,
        retryDelayMs: 350,
        maxRetryDelayMs: 1500,
      },
    },
  },
};

export const DEFAULT_HLS_CONFIG = {
  enableWorker: true,
  lowLatencyMode: false,
  startLevel: -1,
  // Elimina download extra de fragmento de teste de banda antes do primeiro fragmento real (default true no HLS.js v1.7.x).
  testBandwidth: false,
  // Evita selecionar resolução acima do viewport no ABR automático inicial (não afeta troca manual 480p/720p/1080p).
  capLevelToPlayerSize: true,
  startFragPrefetch: true,
  backBufferLength: 25,
  // Buffer de 20s mantém ~2 segmentos de 10s à frente sem atrasar o primeiro frame.
  maxBufferLength: 20,
  maxMaxBufferLength: 45,
  maxBufferSize: 30 * 1000 * 1000,
  maxBufferHole: 0.5,
  maxFragLookUpTolerance: 0.25,
  maxLoadingDelay: 3,
  maxStarvationDelay: 3,
  abrEwmaDefaultEstimate: 5e5,
  nudgeOffset: 0.1,
  nudgeMaxRetry: 3,
} as const;

export function getHlsConfigForProvider(
  provider: string | null | undefined,
  pendingStartTime = -1
) {
  const startPos = pendingStartTime > 0 ? { startPosition: pendingStartTime } : {};
  if (provider === 'anistream') {
    return {
      ...DEFAULT_HLS_CONFIG,
      backBufferLength: 30,
      maxBufferLength: 15,
      maxMaxBufferLength: 40,
      maxBufferSize: 25 * 1000 * 1000,
      maxFragLookUpTolerance: 0.4,
      ...startPos,
      ...ANISTREAM_HLS_LOAD_POLICIES,
    };
  }
  if (provider === 'bcdn') {
    return {
      ...DEFAULT_HLS_CONFIG,
      ...startPos,
      ...BCDN_HLS_CONFIG,
      ...BCDN_HLS_LOAD_POLICIES,
    };
  }
  if (provider === 'mywallpaper') {
    return {
      ...DEFAULT_HLS_CONFIG,
      ...startPos,
      ...MYWALLPAPER_HLS_CONFIG,
      ...MYWALLPAPER_HLS_LOAD_POLICIES,
    };
  }
  return {
    ...DEFAULT_HLS_CONFIG,
    ...startPos,
    ...DEFAULT_HLS_LOAD_POLICIES,
  };
}

export function isPreloadableHlsSource(
  source: { kind?: string; playUrl?: string | null } | null | undefined
): boolean {
  if (!source || source.kind !== 'hls') return false;
  return typeof source.playUrl === 'string' && source.playUrl.trim().length > 0;
}

export interface BCdnStartupMetricsSnapshot {
  playToFirstRequestMs: number | null;
  manifestLoadMs: number | null;
  playlistLoadMs: number | null;
  playToFirstFragMs: number | null;
  firstFragLoadMs: number | null;
  firstFragBufferedMs: number | null;
  firstFrameMs: number | null;
  playbackStartMs: number | null;
}

export function createBCdnStartupTracker(playStartedAtMs: number | null) {
  let firstRequestAtMs: number | null = null;
  let manifestLoadedAtMs: number | null = null;
  let playlistLoadedAtMs: number | null = null;
  let firstFragLoadingAtMs: number | null = null;
  let firstFragLoadedAtMs: number | null = null;
  let firstFragBufferedAtMs: number | null = null;
  let firstFrameAtMs: number | null = null;
  let playbackStartedAtMs: number | null = null;

  const elapsed = (timestampMs: number | null): number | null => {
    if (playStartedAtMs === null || timestampMs === null) return null;
    if (!Number.isFinite(playStartedAtMs) || !Number.isFinite(timestampMs)) return null;
    return Math.max(0, Math.round(timestampMs - playStartedAtMs));
  };

  return {
    markFirstRequest(nowMs: number) {
      if (firstRequestAtMs === null) firstRequestAtMs = nowMs;
    },
    markManifestLoaded(nowMs: number) {
      if (firstRequestAtMs === null) firstRequestAtMs = nowMs;
      if (manifestLoadedAtMs === null) manifestLoadedAtMs = nowMs;
    },
    markPlaylistLoaded(nowMs: number) {
      if (firstRequestAtMs === null) firstRequestAtMs = nowMs;
      if (playlistLoadedAtMs === null) playlistLoadedAtMs = nowMs;
    },
    markFirstFragLoading(nowMs: number) {
      if (firstRequestAtMs === null) firstRequestAtMs = nowMs;
      if (firstFragLoadingAtMs === null) firstFragLoadingAtMs = nowMs;
    },
    markFirstFragLoaded(nowMs: number) {
      if (firstFragLoadedAtMs === null) firstFragLoadedAtMs = nowMs;
    },
    markFirstFragBuffered(nowMs: number) {
      if (firstFragBufferedAtMs === null) firstFragBufferedAtMs = nowMs;
    },
    markFirstFrame(nowMs: number) {
      if (firstFrameAtMs === null) firstFrameAtMs = nowMs;
    },
    markPlaybackStarted(nowMs: number) {
      if (playbackStartedAtMs === null) playbackStartedAtMs = nowMs;
    },
    getSnapshot(): BCdnStartupMetricsSnapshot {
      return {
        playToFirstRequestMs: elapsed(firstRequestAtMs),
        manifestLoadMs: elapsed(manifestLoadedAtMs),
        playlistLoadMs: elapsed(playlistLoadedAtMs),
        playToFirstFragMs: elapsed(firstFragLoadingAtMs),
        firstFragLoadMs:
          firstFragLoadingAtMs !== null && firstFragLoadedAtMs !== null
            ? Math.max(0, Math.round(firstFragLoadedAtMs - firstFragLoadingAtMs))
            : null,
        firstFragBufferedMs: elapsed(firstFragBufferedAtMs),
        firstFrameMs: elapsed(firstFrameAtMs),
        playbackStartMs: elapsed(playbackStartedAtMs),
      };
    },
  };
}

export const createHlsStartupTracker = createBCdnStartupTracker;

export function getSafeRequestOrigin(rawUrl: string | undefined | null): string {
  if (!rawUrl) return 'unknown';
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    if (parsed.protocol === 'blob:') return 'blob:';
    if (parsed.protocol === 'data:') return 'data:';
    if (parsed.pathname === '/api/proxy/stream') {
      const target = parsed.searchParams.get('url');
      if (target) {
        try {
          const targetParsed = new URL(target);
          return `proxy:${targetParsed.origin}`;
        } catch {
          return 'proxy';
        }
      }
      return 'proxy';
    }
    return parsed.origin;
  } catch {
    return 'unknown';
  }
}

export interface FragmentTimeRange {
  start?: number;
  end?: number;
  duration?: number;
}

export function isFragmentStaleForSeek(
  frag: FragmentTimeRange | null | undefined,
  seekTargetTime: number | null,
  options: { backwardToleranceSeconds?: number; forwardToleranceSeconds?: number } = {}
): boolean {
  if (seekTargetTime === null || !Number.isFinite(seekTargetTime) || seekTargetTime < 0) {
    return false;
  }
  if (!frag || typeof frag.start !== 'number' || !Number.isFinite(frag.start)) {
    return false;
  }
  const backwardTol = options.backwardToleranceSeconds ?? 2;
  const forwardTol = options.forwardToleranceSeconds ?? 30;
  const fragEnd =
    typeof frag.end === 'number' && Number.isFinite(frag.end)
      ? frag.end
      : frag.start + (typeof frag.duration === 'number' && Number.isFinite(frag.duration) ? frag.duration : 0);
  return fragEnd < seekTargetTime - backwardTol || frag.start > seekTargetTime + forwardTol;
}

export function doesFragmentCoverTime(
  frag: FragmentTimeRange | null | undefined,
  targetTime: number,
  toleranceSeconds = 1.5
): boolean {
  if (!Number.isFinite(targetTime) || targetTime < 0) return false;
  if (!frag || typeof frag.start !== 'number' || !Number.isFinite(frag.start)) return false;
  const fragEnd =
    typeof frag.end === 'number' && Number.isFinite(frag.end)
      ? frag.end
      : frag.start + (typeof frag.duration === 'number' && Number.isFinite(frag.duration) ? frag.duration : 0);
  return targetTime >= frag.start - toleranceSeconds && targetTime <= fragEnd + toleranceSeconds;
}

export function getForwardBufferSeconds(
  buffered: { length: number; start: (i: number) => number; end: (i: number) => number } | null | undefined,
  currentTime: number
): number {
  if (!buffered || !Number.isFinite(currentTime) || currentTime < 0) return 0;
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (currentTime >= start - 0.1 && currentTime <= end + 0.1) {
      return Math.max(0, end - currentTime);
    }
  }
  return 0;
}

export interface SegmentTelemetryRecord {
  key: string;
  startedAtMs: number;
  durationMs: number | null;
  bytes: number | null;
  bytesPerSec: number | null;
  gapFromPrevMs: number | null;
  origin: string;
  deliveryMode: 'direct' | 'proxy';
  isDuplicate: boolean;
  isRetry: boolean;
  status: 'loading' | 'loaded' | 'error' | 'timeout';
  httpStatus: number | null;
}

export interface SegmentTelemetrySnapshot {
  playToFirstFragMs: number | null;
  duplicateCount: number;
  retryCount: number;
  timeoutCount: number;
  errorCount: number;
  canceledCount: number;
  loadedAfterSeekCount: number;
}

const MAX_TELEMETRY_KEYS = 32;

export function createSegmentTelemetryTracker(options: {
  playStartedAtMs: number | null;
  deliveryMode: 'direct' | 'proxy';
}) {
  let firstFragStarted = false;
  let playToFirstFragMs: number | null = null;
  let duplicateCount = 0;
  let retryCount = 0;
  let timeoutCount = 0;
  let errorCount = 0;
  let canceledCount = 0;
  let loadedAfterSeekCount = 0;
  let hasSeeked = false;
  let lastFragLoadedAtMs: number | null = null;
  const inFlight = new Map<string, { startedAtMs: number; origin: string; isRetry: boolean }>();
  const recentCompleted = new Set<string>();
  const failedKeys = new Set<string>();

  const pruneSet = (target: Set<string>) => {
    while (target.size > MAX_TELEMETRY_KEYS) {
      const oldest = target.values().next().value;
      if (oldest === undefined) break;
      target.delete(oldest);
    }
  };

  const pruneMap = () => {
    while (inFlight.size > MAX_TELEMETRY_KEYS) {
      const oldest = inFlight.keys().next().value;
      if (oldest === undefined) break;
      inFlight.delete(oldest);
    }
  };

  const makeKey = (frag: { type?: string; level?: number; sn?: number | string } | undefined) => {
    const type = frag?.type ?? 'main';
    const level = typeof frag?.level === 'number' ? frag.level : -1;
    const sn = frag?.sn ?? 'unknown';
    return `${type}:${level}:${sn}`;
  };

  const onSeek = () => {
    canceledCount += inFlight.size;
    hasSeeked = true;
    loadedAfterSeekCount = 0;
    inFlight.clear();
    failedKeys.clear();
  };

  const onFragLoading = (params: {
    nowMs: number;
    frag?: { type?: string; level?: number; sn?: number | string; stats?: { retry?: number } };
    url?: string | null;
  }): SegmentTelemetryRecord => {
    const key = makeKey(params.frag);
    const retryNum = typeof params.frag?.stats?.retry === 'number' ? params.frag.stats.retry : 0;
    const isRetry = retryNum > 0 || failedKeys.has(key);
    const isDuplicate = !isRetry && (inFlight.has(key) || recentCompleted.has(key));
    if (isRetry) {
      retryCount += 1;
      failedKeys.delete(key);
    }
    if (isDuplicate) {
      duplicateCount += 1;
    }
    if (!firstFragStarted) {
      firstFragStarted = true;
      if (options.playStartedAtMs !== null && Number.isFinite(options.playStartedAtMs)) {
        playToFirstFragMs = Math.max(0, params.nowMs - options.playStartedAtMs);
      }
    }
    const origin = getSafeRequestOrigin(params.url);
    const gapFromPrevMs =
      lastFragLoadedAtMs !== null ? Math.max(0, Math.round(params.nowMs - lastFragLoadedAtMs)) : null;
    inFlight.set(key, { startedAtMs: params.nowMs, origin, isRetry });
    pruneMap();
    return {
      key,
      startedAtMs: params.nowMs,
      durationMs: null,
      bytes: null,
      bytesPerSec: null,
      gapFromPrevMs,
      origin,
      deliveryMode: options.deliveryMode,
      isDuplicate,
      isRetry,
      status: 'loading',
      httpStatus: null,
    };
  };

  const onFragLoaded = (params: {
    nowMs: number;
    frag?: { type?: string; level?: number; sn?: number | string };
    url?: string | null;
    bytes?: number | null;
  }): SegmentTelemetryRecord => {
    const key = makeKey(params.frag);
    const active = inFlight.get(key);
    inFlight.delete(key);
    failedKeys.delete(key);
    recentCompleted.add(key);
    pruneSet(recentCompleted);
    const durationMs = active ? Math.max(0, params.nowMs - active.startedAtMs) : null;
    const validBytes =
      typeof params.bytes === 'number' && Number.isFinite(params.bytes) && params.bytes >= 0
        ? params.bytes
        : null;
    const bytesPerSec =
      validBytes !== null && durationMs !== null && durationMs > 0
        ? Math.round((validBytes * 1000) / durationMs)
        : null;
    const gapFromPrevMs =
      lastFragLoadedAtMs !== null ? Math.max(0, Math.round(params.nowMs - lastFragLoadedAtMs)) : null;
    lastFragLoadedAtMs = params.nowMs;
    if (hasSeeked) {
      loadedAfterSeekCount += 1;
    }
    return {
      key,
      startedAtMs: active?.startedAtMs ?? params.nowMs,
      durationMs,
      bytes: validBytes,
      bytesPerSec,
      gapFromPrevMs,
      origin: active?.origin ?? getSafeRequestOrigin(params.url),
      deliveryMode: options.deliveryMode,
      isDuplicate: false,
      isRetry: active?.isRetry ?? false,
      status: 'loaded',
      httpStatus: 200,
    };
  };

  const onFragError = (params: {
    nowMs: number;
    frag?: { type?: string; level?: number; sn?: number | string };
    url?: string | null;
    isTimeout: boolean;
    httpStatus: number | null;
  }): SegmentTelemetryRecord => {
    const key = makeKey(params.frag);
    const active = inFlight.get(key);
    inFlight.delete(key);
    failedKeys.add(key);
    pruneSet(failedKeys);
    errorCount += 1;
    if (params.isTimeout) {
      timeoutCount += 1;
    }
    return {
      key,
      startedAtMs: active?.startedAtMs ?? params.nowMs,
      durationMs: active ? Math.max(0, params.nowMs - active.startedAtMs) : null,
      bytes: null,
      bytesPerSec: null,
      gapFromPrevMs: null,
      origin: active?.origin ?? getSafeRequestOrigin(params.url),
      deliveryMode: options.deliveryMode,
      isDuplicate: false,
      isRetry: active?.isRetry ?? false,
      status: params.isTimeout ? 'timeout' : 'error',
      httpStatus: params.httpStatus,
    };
  };

  const getSnapshot = (): SegmentTelemetrySnapshot => ({
    playToFirstFragMs,
    duplicateCount,
    retryCount,
    timeoutCount,
    errorCount,
    canceledCount,
    loadedAfterSeekCount,
  });

  return {
    onSeek,
    onFragLoading,
    onFragLoaded,
    onFragError,
    getSnapshot,
  };
}

export type PlaybackStrategy = 'proxy' | 'direct' | 'iframe';

export type HlsErrorCategory =
  | 'auth_forbidden'
  | 'waf_blocked'
  | 'not_found'
  | 'rate_limited'
  | 'server_error'
  | 'timeout'
  | 'manifest_load_error'
  | 'manifest_parse_error'
  | 'level_load_error'
  | 'level_parse_error'
  | 'key_load_error'
  | 'segment_load_error'
  | 'network'
  | 'decode'
  | 'unknown';

export type HlsErrorResource = 'manifest' | 'level' | 'segment' | 'key';

export interface HlsErrorInput {
  type?: string;
  details?: string;
  httpCode?: number;
  url?: string;
  responseText?: string | null;
  responseHeaders?: Record<string, string | null | undefined> | Headers | null;
  cfRay?: string | null;
  cfMitigated?: string | null;
  upstreamStatus?: number | null;
  provider?: string | null;
}

export interface HlsDiagnosticInfo {
  category: HlsErrorCategory;
  type: string;
  details: string;
  httpCode: number | null;
  url: string | null;
  userMessage: string;
  errorCode?: string;
  resource?: HlsErrorResource | null;
  upstreamStatus?: number | null;
  proxyStatus?: number | null;
  wafBlocked?: boolean;
  cfRay?: string | null;
  cfMitigated?: string | null;
  provider?: string | null;
}

export type HlsErrorAction =
  | { action: 'recover_media' }
  | { action: 'retry_load'; attempt: number; delayMs: number }
  | { action: 'fallback_direct'; reason: string }
  | { action: 'fallback_proxy'; reason: string }
  | { action: 'failover'; reason: string };

export const MAX_HLS_NETWORK_RETRIES = 2;
export const MAX_HLS_MEDIA_RECOVERIES = 2;
export const HLS_NETWORK_RETRY_BASE_DELAY_MS = 500;
export const HLS_NETWORK_RETRY_MAX_DELAY_MS = 2000;

export function getHlsNetworkRetryDelayMs(retryAttemptIndex: number): number {
  const safeAttempt = Number.isFinite(retryAttemptIndex)
    ? Math.max(0, Math.floor(retryAttemptIndex))
    : 0;
  return Math.min(
    HLS_NETWORK_RETRY_MAX_DELAY_MS,
    HLS_NETWORK_RETRY_BASE_DELAY_MS * 2 ** safeAttempt
  );
}

export function sanitizeUrlForConsole(rawUrl: string | undefined | null): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    if (parsed.protocol === 'blob:') {
      return `blob:${parsed.pathname}`;
    }
    if (parsed.protocol === 'data:') {
      return 'data:[omitted]';
    }
    if (parsed.pathname === '/api/proxy/stream') {
      const target = parsed.searchParams.get('url');
      if (target) {
        const targetParsed = new URL(target);
        if (targetParsed.protocol === 'blob:') {
          return `/api/proxy/stream -> blob:${targetParsed.pathname}`;
        }
        return `/api/proxy/stream -> ${targetParsed.origin}${targetParsed.pathname}`;
      }
      return '/api/proxy/stream';
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

function readSafeInputHeader(
  headers: HlsErrorInput['responseHeaders'],
  name: string
): string | null {
  if (!headers) return null;
  let value: string | null | undefined = null;
  if (typeof (headers as Headers).get === 'function') {
    value = (headers as Headers).get(name);
  } else {
    const record = headers as Record<string, string | null | undefined>;
    const lowerTarget = name.toLowerCase();
    for (const [key, val] of Object.entries(record)) {
      if (key.toLowerCase() === lowerTarget) {
        value = val;
        break;
      }
    }
  }
  if (!value) return null;
  const cleaned = value.replace(/[\r\n\0]+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > 128 ? cleaned.slice(0, 128) : cleaned;
}

function parseProxyWafJsonBody(responseText: string | null | undefined): {
  wafBlocked: boolean;
  upstreamStatus: number | null;
} {
  if (!responseText || responseText.length > 2048) {
    return { wafBlocked: false, upstreamStatus: null };
  }
  const trimmed = responseText.trim();
  if (!trimmed.startsWith('{')) {
    return { wafBlocked: false, upstreamStatus: null };
  }
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown; upstreamStatus?: unknown };
    const isWaf = parsed?.error === 'waf_blocked';
    const upstreamStatus =
      typeof parsed?.upstreamStatus === 'number' &&
      Number.isInteger(parsed.upstreamStatus) &&
      parsed.upstreamStatus >= 100 &&
      parsed.upstreamStatus <= 599
        ? parsed.upstreamStatus
        : null;
    return { wafBlocked: isWaf, upstreamStatus };
  } catch {
    return { wafBlocked: false, upstreamStatus: null };
  }
}

function inferHlsResourceFromDetails(details: string, url?: string | null): HlsErrorResource | null {
  switch (details) {
    case 'manifestLoadError':
    case 'manifestLoadTimeOut':
    case 'manifestLoadingTimeOut':
    case 'manifestParsingError':
    case 'manifestIncompatibleCodecsError':
      return 'manifest';
    case 'levelLoadError':
    case 'levelLoadTimeOut':
    case 'levelLoadingTimeOut':
    case 'levelParsingError':
    case 'levelEmptyError':
    case 'levelSwitchError':
    case 'audioTrackLoadError':
    case 'audioTrackLoadTimeOut':
    case 'subtitleTrackLoadError':
    case 'subtitleTrackLoadTimeOut':
      return 'level';
    case 'keyLoadError':
    case 'keyLoadTimeOut':
    case 'keySystemError':
    case 'keySystemStatusInternalError':
      return 'key';
    case 'fragLoadError':
    case 'fragLoadTimeOut':
    case 'fragLoadingTimeOut':
    case 'fragParsingError':
    case 'fragDecryptError':
    case 'fragmentError':
      return 'segment';
    default:
      break;
  }
  if (url) {
    const lowerUrl = url.toLowerCase();
    if (lowerUrl.includes('.key')) return 'key';
    if (lowerUrl.includes('.m3u8') || lowerUrl.includes('.m3u')) return 'manifest';
    if (lowerUrl.includes('.ts') || lowerUrl.includes('.m4s')) return 'segment';
  }
  return null;
}

function inferProviderFromUrl(rawUrl?: string | null): string | null {
  if (!rawUrl) return null;
  const lower = rawUrl.toLowerCase();
  if (lower.includes('anidrive.click')) return 'anidrive';
  return null;
}

const HLS_MEDIA_DECODE_DETAILS = new Set<string>([
  'fragParsingError',
  'fragDecryptError',
  'bufferAddCodecError',
  'bufferAppendError',
  'bufferAppendingError',
  'bufferFullError',
  'bufferIncompatibleCodecsError',
  'bufferStalledError',
  'bufferNudgeOnStall',
  'bufferSeekOverHole',
]);

const HLS_TIMEOUT_DETAILS = new Set<string>([
  'manifestLoadTimeOut',
  'manifestLoadingTimeOut',
  'levelLoadTimeOut',
  'levelLoadingTimeOut',
  'fragLoadTimeOut',
  'fragLoadingTimeOut',
  'keyLoadTimeOut',
  'audioTrackLoadTimeOut',
  'subtitleTrackLoadTimeOut',
]);

export function classifyHlsError(input: HlsErrorInput): HlsDiagnosticInfo {
  const type = input.type ?? 'unknown';
  const details = input.details ?? 'unknown';
  const httpCode =
    typeof input.httpCode === 'number' && Number.isFinite(input.httpCode) && input.httpCode > 0
      ? Math.floor(input.httpCode)
      : null;
  const url = sanitizeUrlForConsole(input.url);
  const proxyErrorHeader = readSafeInputHeader(input.responseHeaders, 'x-hikari-proxy-error');
  const upstreamStatusHeader = readSafeInputHeader(input.responseHeaders, 'x-hikari-upstream-status');
  const resourceHeader = readSafeInputHeader(input.responseHeaders, 'x-hikari-resource');
  const providerHeader = readSafeInputHeader(input.responseHeaders, 'x-hikari-provider');
  const cfRay =
    (typeof input.cfRay === 'string' && input.cfRay.trim() ? input.cfRay.trim() : null) ??
    readSafeInputHeader(input.responseHeaders, 'cf-ray');
  const cfMitigated =
    (typeof input.cfMitigated === 'string' && input.cfMitigated.trim()
      ? input.cfMitigated.trim()
      : null) ?? readSafeInputHeader(input.responseHeaders, 'cf-mitigated');
  const bodyWaf = parseProxyWafJsonBody(input.responseText);

  const parsedHeaderUpstreamStatus =
    upstreamStatusHeader && /^\d{3}$/.test(upstreamStatusHeader)
      ? Number(upstreamStatusHeader)
      : null;
  const upstreamStatus =
    (typeof input.upstreamStatus === 'number' &&
    Number.isFinite(input.upstreamStatus) &&
    input.upstreamStatus >= 100 &&
    input.upstreamStatus <= 599
      ? Math.floor(input.upstreamStatus)
      : null) ??
    bodyWaf.upstreamStatus ??
    parsedHeaderUpstreamStatus ??
    null;

  const isProxiedUrl = Boolean(input.url && input.url.includes('/api/proxy/stream'));
  const proxyStatus = isProxiedUrl ? httpCode : null;

  const headerResource: HlsErrorResource | null =
    resourceHeader === 'manifest' ||
    resourceHeader === 'level' ||
    resourceHeader === 'segment' ||
    resourceHeader === 'key'
      ? resourceHeader
      : null;
  const resource = headerResource ?? inferHlsResourceFromDetails(details, input.url);
  const provider = input.provider ?? providerHeader ?? inferProviderFromUrl(input.url);

  const mitigatedLower = cfMitigated?.toLowerCase() ?? '';
  const wafBlocked =
    bodyWaf.wafBlocked ||
    proxyErrorHeader === 'waf_blocked' ||
    ((httpCode === 403 || upstreamStatus === 403) &&
      (mitigatedLower === 'challenge' || mitigatedLower === 'block'));

  const baseMeta = {
    type,
    details,
    httpCode,
    url,
    resource,
    upstreamStatus,
    proxyStatus,
    wafBlocked,
    cfRay,
    cfMitigated,
    provider,
  };

  if (wafBlocked) {
    return {
      ...baseMeta,
      category: 'waf_blocked',
      errorCode: 'waf_blocked',
      wafBlocked: true,
      userMessage: 'Fonte indisponível por restrição de acesso (bloqueio WAF).',
    };
  }

  if (httpCode === 401 || httpCode === 403 || httpCode === 451) {
    const errorCode =
      httpCode === 403 ? 'http_403' : httpCode === 401 ? 'http_401' : 'http_451';
    return {
      ...baseMeta,
      category: 'auth_forbidden',
      errorCode,
      userMessage: 'Fonte indisponível por restrição de acesso.',
    };
  }

  if (httpCode === 404 || httpCode === 410) {
    return {
      ...baseMeta,
      category: 'not_found',
      errorCode: httpCode === 410 ? 'http_410' : 'http_404',
      userMessage: 'Arquivo de vídeo não encontrado nesta fonte.',
    };
  }

  if (httpCode === 429) {
    return {
      ...baseMeta,
      category: 'rate_limited',
      errorCode: 'http_429',
      userMessage: 'O servidor da fonte limitou temporariamente as requisições (HTTP 429).',
    };
  }

  if (httpCode !== null && httpCode >= 500) {
    return {
      ...baseMeta,
      category: 'server_error',
      errorCode: httpCode === 502 ? 'http_502' : 'http_5xx',
      userMessage: 'O servidor da fonte está temporariamente indisponível.',
    };
  }

  // Official HLS.js ErrorDetails: manifest/level parsing errors are NOT media decode errors.
  if (details === 'manifestParsingError' || details === 'manifestIncompatibleCodecsError') {
    return {
      ...baseMeta,
      category: 'manifest_parse_error',
      errorCode: 'manifest_parse_error',
      resource: 'manifest',
      userMessage: 'Erro ao interpretar o manifesto HLS nesta fonte.',
    };
  }

  if (details === 'levelParsingError' || details === 'levelEmptyError') {
    return {
      ...baseMeta,
      category: 'level_parse_error',
      errorCode: 'level_parse_error',
      resource: 'level',
      userMessage: 'Erro ao interpretar a playlist HLS nesta fonte.',
    };
  }

  if (HLS_TIMEOUT_DETAILS.has(details) || details.toLowerCase().includes('timeout')) {
    return {
      ...baseMeta,
      category: 'timeout',
      errorCode: resource ? `${resource}_timeout` : 'hls_timeout',
      userMessage: 'Tempo esgotado ao carregar o stream.',
    };
  }

  if (details === 'manifestLoadError') {
    return {
      ...baseMeta,
      category: 'manifest_load_error',
      errorCode: 'manifest_load_error',
      resource: 'manifest',
      userMessage: 'Falha ao carregar o manifesto HLS desta fonte.',
    };
  }

  if (
    details === 'levelLoadError' ||
    details === 'audioTrackLoadError' ||
    details === 'subtitleTrackLoadError'
  ) {
    return {
      ...baseMeta,
      category: 'level_load_error',
      errorCode: 'level_load_error',
      resource: 'level',
      userMessage: 'Falha ao carregar a playlist de qualidade HLS desta fonte.',
    };
  }

  if (details === 'keyLoadError') {
    return {
      ...baseMeta,
      category: 'key_load_error',
      errorCode: 'key_load_error',
      resource: 'key',
      userMessage: 'Falha ao carregar a chave de criptografia HLS desta fonte.',
    };
  }

  if (details === 'fragLoadError' || details === 'fragmentError') {
    return {
      ...baseMeta,
      category: 'segment_load_error',
      errorCode: 'segment_load_error',
      resource: 'segment',
      userMessage: 'Falha ao carregar segmento de vídeo desta fonte.',
    };
  }

  if (type === 'mediaError' || HLS_MEDIA_DECODE_DETAILS.has(details)) {
    return {
      ...baseMeta,
      category: 'decode',
      errorCode: 'decode_error',
      userMessage: 'Erro ao decodificar o vídeo nesta fonte.',
    };
  }

  if (type === 'networkError') {
    return {
      ...baseMeta,
      category: 'network',
      errorCode: 'network_error',
      userMessage: 'Falha de rede ao carregar a transmissão HLS.',
    };
  }

  return {
    ...baseMeta,
    category: 'unknown',
    errorCode: 'unknown_error',
    userMessage: 'Falha ao carregar transmissão HLS.',
  };
}

export function canUseDirectMaximaimgFallback(
  source: Pick<PlayableSource, 'provider' | 'kind' | 'resolvedUrl' | 'playUrl'> | null | undefined,
  currentStrategy: PlaybackStrategy,
  alreadyAttemptedDirect: boolean
): boolean {
  if (!source) return false;
  if (source.provider !== 'maximaimg' || source.kind !== 'hls') {
    return false;
  }
  if (currentStrategy !== 'proxy' || alreadyAttemptedDirect) {
    return false;
  }
  if (!source.resolvedUrl) {
    return false;
  }

  const check = validateHttpUrl(source.resolvedUrl);
  if (!check.valid || !check.normalizedUrl) {
    return false;
  }

  try {
    const parsed = new URL(check.normalizedUrl);
    if (!isMaximaimgHost(parsed.hostname)) {
      return false;
    }
    if (check.normalizedUrl === source.playUrl) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function canUseProxyFallback(
  source:
    | Pick<PlayableSource, 'provider' | 'kind' | 'playUrl' | 'proxyPlayUrl'>
    | null
    | undefined,
  currentStrategy: PlaybackStrategy,
  alreadyAttemptedProxy: boolean
): boolean {
  if (!source) return false;
  if (
    (source.provider !== 'latencywriter' && source.provider !== 'bcdn') ||
    source.kind !== 'hls'
  ) {
    return false;
  }
  if (currentStrategy !== 'direct' || alreadyAttemptedProxy) {
    return false;
  }
  const candidate = source.proxyPlayUrl?.trim();
  if (!candidate || candidate === source.playUrl) {
    return false;
  }
  return (
    candidate.startsWith('/api/proxy/stream?') ||
    candidate.startsWith('https://') ||
    candidate.startsWith('http://')
  );
}

export function resolveLatencywriterDirectRequestUrl(
  requestUrl: string,
  masterBaseUrl: string,
  fragBaseUrl?: string | null
): string {
  let nextUrl = requestUrl;
  const isAudio =
    (fragBaseUrl &&
      (fragBaseUrl.toLowerCase().includes('/hls2-c/') ||
        fragBaseUrl.toLowerCase().includes('index-a1.m3u8'))) ||
    (masterBaseUrl &&
      (masterBaseUrl.toLowerCase().includes('/hls2-c/') ||
        masterBaseUrl.toLowerCase().includes('index-a1.m3u8'))) ||
    requestUrl.toLowerCase().includes('/hls2-c/') ||
    requestUrl.toLowerCase().includes('index-a1.m3u8') ||
    requestUrl.toLowerCase().includes('_audio');

  if (fragBaseUrl && isLatencywriterUplinkUrl(fragBaseUrl)) {
    nextUrl = resolveLatencywriterAuthorizedUrl(nextUrl, fragBaseUrl);
    return nextUrl;
  }

  if (
    isAudio &&
    masterBaseUrl &&
    (masterBaseUrl.toLowerCase().includes('/hls2-c/') ||
      masterBaseUrl.toLowerCase().includes('index-a1.m3u8')) &&
    isLatencywriterUplinkUrl(masterBaseUrl)
  ) {
    nextUrl = resolveLatencywriterAuthorizedUrl(nextUrl, masterBaseUrl);
    return nextUrl;
  }

  if (!isAudio && masterBaseUrl && isLatencywriterUplinkUrl(masterBaseUrl)) {
    const isMasterAudio =
      masterBaseUrl.toLowerCase().includes('/hls2-c/') ||
      masterBaseUrl.toLowerCase().includes('index-a1.m3u8');
    if (!isMasterAudio) {
      nextUrl = resolveLatencywriterAuthorizedUrl(nextUrl, masterBaseUrl);
    }
  }
  return nextUrl;
}

export function resolvePlaylistUriForBlobMaster(
  playlistUrl: string,
  baseOrigin?: string
): string {
  const trimmed = playlistUrl.trim();
  if (!trimmed || !baseOrigin) return trimmed;
  if (/^(?:https?:|blob:|data:)/i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith('/')) {
    try {
      const origin = new URL(baseOrigin).origin;
      return new URL(trimmed, origin).toString();
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function buildHlsMasterPlaylistContent(
  videoPlaylistUrl: string,
  audioPlaylistUrl: string,
  baseOrigin?: string
): string {
  const resolvedVideoUrl = resolvePlaylistUriForBlobMaster(videoPlaylistUrl, baseOrigin);
  const resolvedAudioUrl = resolvePlaylistUriForBlobMaster(audioPlaylistUrl, baseOrigin);
  const safeAudioUri = resolvedAudioUrl.replace(/"/g, '%22');
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="${safeAudioUri}"`,
    '#EXT-X-STREAM-INF:BANDWIDTH=1400000,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="audio"',
    resolvedVideoUrl,
  ].join('\n');
}

export function createHlsMasterPlaylistBlobUrl(
  videoPlaylistUrl: string,
  audioPlaylistUrl: string,
  baseOrigin?: string
): string {
  const masterContent = buildHlsMasterPlaylistContent(videoPlaylistUrl, audioPlaylistUrl, baseOrigin);
  const blob = new Blob([masterContent], { type: 'application/vnd.apple.mpegurl' });
  return URL.createObjectURL(blob);
}

function shouldFallbackToDirectOnCategory(category: HlsErrorCategory): boolean {
  return (
    category === 'auth_forbidden' ||
    category === 'rate_limited' ||
    category === 'server_error' ||
    category === 'timeout' ||
    category === 'manifest_load_error' ||
    category === 'level_load_error' ||
    category === 'key_load_error' ||
    category === 'segment_load_error' ||
    category === 'network'
  );
}

export function decideHlsErrorAction(params: {
  source:
    | Pick<PlayableSource, 'provider' | 'kind' | 'resolvedUrl' | 'playUrl' | 'proxyPlayUrl'>
    | null
    | undefined;
  strategy: PlaybackStrategy;
  alreadyAttemptedDirect: boolean;
  alreadyAttemptedProxy?: boolean;
  networkRetriesUsed: number;
  mediaRecoveriesUsed: number;
  maxNetworkRetries?: number;
  diagnostic: HlsDiagnosticInfo;
}): HlsErrorAction {
  const {
    source,
    strategy,
    alreadyAttemptedDirect,
    alreadyAttemptedProxy = false,
    networkRetriesUsed,
    mediaRecoveriesUsed,
    maxNetworkRetries = MAX_HLS_NETWORK_RETRIES,
    diagnostic,
  } = params;

  if (diagnostic.category === 'decode' && mediaRecoveriesUsed < MAX_HLS_MEDIA_RECOVERIES) {
    return { action: 'recover_media' };
  }

  const eligibleForDirectFallback = canUseDirectMaximaimgFallback(
    source,
    strategy,
    alreadyAttemptedDirect
  );
  const eligibleForProxyFallback = canUseProxyFallback(
    source,
    strategy,
    alreadyAttemptedProxy
  );

  if (
    diagnostic.category === 'waf_blocked' ||
    diagnostic.category === 'manifest_parse_error' ||
    diagnostic.category === 'level_parse_error'
  ) {
    return {
      action: 'failover',
      reason: diagnostic.userMessage,
    };
  }

  // Erros de autorização (403/401/451) não devem repetir startLoad():
  // se houver alternativa válida (direct Maximaimg ou proxy assinado único para Latencywriter/B-CDN), tenta uma única vez; caso contrário, faz failover imediato.
  if (diagnostic.category === 'auth_forbidden') {
    if (eligibleForDirectFallback) {
      return {
        action: 'fallback_direct',
        reason: diagnostic.userMessage,
      };
    }
    if (eligibleForProxyFallback) {
      return {
        action: 'fallback_proxy',
        reason: diagnostic.userMessage,
      };
    }
    return {
      action: 'failover',
      reason: diagnostic.userMessage,
    };
  }

  if (
    eligibleForDirectFallback &&
    shouldFallbackToDirectOnCategory(diagnostic.category) &&
    (diagnostic.details.toLowerCase().includes('manifest') ||
      diagnostic.details.toLowerCase().includes('level'))
  ) {
    return {
      action: 'fallback_direct',
      reason: diagnostic.userMessage,
    };
  }

  if (
    eligibleForProxyFallback &&
    shouldFallbackToDirectOnCategory(diagnostic.category) &&
    (diagnostic.details.toLowerCase().includes('manifest') ||
      diagnostic.details.toLowerCase().includes('level'))
  ) {
    return {
      action: 'fallback_proxy',
      reason: diagnostic.userMessage,
    };
  }

  const isRetryableTransient =
    diagnostic.category === 'network' ||
    diagnostic.category === 'manifest_load_error' ||
    diagnostic.category === 'level_load_error' ||
    diagnostic.category === 'key_load_error' ||
    diagnostic.category === 'segment_load_error' ||
    diagnostic.category === 'timeout' ||
    diagnostic.category === 'rate_limited' ||
    diagnostic.category === 'server_error';

  if (isRetryableTransient && networkRetriesUsed < maxNetworkRetries) {
    return {
      action: 'retry_load',
      attempt: networkRetriesUsed + 1,
      delayMs: getHlsNetworkRetryDelayMs(networkRetriesUsed),
    };
  }

  if (eligibleForDirectFallback && shouldFallbackToDirectOnCategory(diagnostic.category)) {
    return {
      action: 'fallback_direct',
      reason: diagnostic.userMessage,
    };
  }

  if (eligibleForProxyFallback && shouldFallbackToDirectOnCategory(diagnostic.category)) {
    return {
      action: 'fallback_proxy',
      reason: diagnostic.userMessage,
    };
  }

  return {
    action: 'failover',
    reason: diagnostic.userMessage,
  };
}

export interface HlsRecoveryTarget {
  startLoad: (startPosition?: number) => void;
  recoverMediaError: () => void;
}

export interface HlsTimerApi {
  setTimeout: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
}

export interface CreateHlsRecoveryControllerOptions {
  source:
    | Pick<PlayableSource, 'provider' | 'kind' | 'resolvedUrl' | 'playUrl' | 'proxyPlayUrl'>
    | null
    | undefined;
  strategy: PlaybackStrategy;
  alreadyAttemptedDirect: boolean;
  alreadyAttemptedProxy?: boolean;
  hls: HlsRecoveryTarget;
  onRetryScheduled?: (info: {
    attempt: number;
    maxRetries: number;
    delayMs: number;
    diagnostic: HlsDiagnosticInfo;
  }) => void;
  onRetryExecuted?: (info: {
    attempt: number;
    maxRetries: number;
    delayMs: number;
    diagnostic: HlsDiagnosticInfo;
  }) => void;
  onRecoverMedia?: (info: {
    attempt: number;
    maxRecoveries: number;
    diagnostic: HlsDiagnosticInfo;
  }) => void;
  onFallbackDirect: (reason: string, diagnostic: HlsDiagnosticInfo) => void;
  onFallbackProxy?: (reason: string, diagnostic: HlsDiagnosticInfo) => void;
  onFailover: (reason: string, diagnostic: HlsDiagnosticInfo) => void;
  maxNetworkRetries?: number;
  getRetryStartPosition?: () => number | null;
  isErrorStale?: (input: HlsErrorInput) => boolean;
  timers?: HlsTimerApi;
}

export function createHlsRecoveryController(options: CreateHlsRecoveryControllerOptions) {
  const timers: HlsTimerApi = options.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
  const maxNetworkRetries = options.maxNetworkRetries ?? MAX_HLS_NETWORK_RETRIES;

  let disposed = false;
  let networkRetriesUsed = 0;
  let mediaRecoveriesUsed = 0;
  let pendingRetryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPendingTimer = () => {
    if (pendingRetryTimer !== null) {
      timers.clearTimeout(pendingRetryTimer);
      pendingRetryTimer = null;
      return true;
    }
    return false;
  };

  const cancelPendingRetry = () => clearPendingTimer();

  const dispose = () => {
    disposed = true;
    clearPendingTimer();
  };

  const handleFatalError = (input: HlsErrorInput): HlsErrorAction | null => {
    if (disposed) {
      return null;
    }

    if (options.isErrorStale?.(input)) {
      return null;
    }

    if (pendingRetryTimer !== null) {
      return null;
    }

    const diagnostic = classifyHlsError(input);
    const decision = decideHlsErrorAction({
      source: options.source,
      strategy: options.strategy,
      alreadyAttemptedDirect: options.alreadyAttemptedDirect,
      alreadyAttemptedProxy: options.alreadyAttemptedProxy,
      networkRetriesUsed,
      mediaRecoveriesUsed,
      maxNetworkRetries,
      diagnostic,
    });

    if (decision.action === 'recover_media') {
      mediaRecoveriesUsed += 1;
      options.onRecoverMedia?.({
        attempt: mediaRecoveriesUsed,
        maxRecoveries: MAX_HLS_MEDIA_RECOVERIES,
        diagnostic,
      });
      options.hls.recoverMediaError();
      return decision;
    }

    if (decision.action === 'retry_load') {
      networkRetriesUsed += 1;
      const currentAttempt = decision.attempt;
      const delayMs = decision.delayMs;

      options.onRetryScheduled?.({
        attempt: currentAttempt,
        maxRetries: maxNetworkRetries,
        delayMs,
        diagnostic,
      });

      pendingRetryTimer = timers.setTimeout(() => {
        pendingRetryTimer = null;
        if (disposed) {
          return;
        }
        options.onRetryExecuted?.({
          attempt: currentAttempt,
          maxRetries: maxNetworkRetries,
          delayMs,
          diagnostic,
        });
        const retryPos = options.getRetryStartPosition?.();
        if (typeof retryPos === 'number' && Number.isFinite(retryPos) && retryPos >= 0) {
          (options.hls as { startLoad: (pos?: number, skipSeek?: boolean) => void }).startLoad(
            retryPos,
            true
          );
        } else {
          options.hls.startLoad();
        }
      }, delayMs);

      return decision;
    }

    if (decision.action === 'fallback_direct') {
      clearPendingTimer();
      options.onFallbackDirect(decision.reason, diagnostic);
      return decision;
    }

    if (decision.action === 'fallback_proxy') {
      clearPendingTimer();
      if (options.onFallbackProxy) {
        options.onFallbackProxy(decision.reason, diagnostic);
      } else {
        options.onFailover(decision.reason, diagnostic);
      }
      return decision;
    }

    clearPendingTimer();
    options.onFailover(decision.reason, diagnostic);
    return decision;
  };

  return {
    handleFatalError,
    cancelPendingRetry,
    dispose,
    hasPendingRetry: () => pendingRetryTimer !== null,
    getState: () => ({
      disposed,
      networkRetriesUsed,
      mediaRecoveriesUsed,
      hasPendingRetry: pendingRetryTimer !== null,
    }),
  };
}

export interface SeekRestartDecisionInput {
  alreadyBuffered: boolean;
  isRedundantRapidSeek: boolean;
  currentLoadingFrag: FragmentTimeRange | null | undefined;
  targetTime: number;
  toleranceSeconds?: number;
}

/**
 * Decide se performSeek precisa invocar hls.startLoad(targetTime, true).
 * - Se o destino já está no buffer, não reinicia carga.
 * - Se é um seek rápido redundante no mesmo ponto, não aborta a carga recém-iniciada.
 * - Se já existe um fragmento em carregamento cobrindo targetTime, evita abortá-lo e reiniciar do byte 0.
 * - Caso contrário (carga obsoleta de outra posição, busca para trás ou estado parado), reinicia direto no destino.
 */
export function shouldRestartHlsLoadOnSeek(input: SeekRestartDecisionInput): boolean {
  if (input.alreadyBuffered || input.isRedundantRapidSeek) {
    return false;
  }
  if (
    input.currentLoadingFrag &&
    doesFragmentCoverTime(input.currentLoadingFrag, input.targetTime, input.toleranceSeconds ?? 1.5)
  ) {
    return false;
  }
  return true;
}

export interface SeekStallRecoveryOptions {
  hls: {
    startLoad: (startPosition?: number, skipSeek?: boolean) => void;
    stopLoad?: () => void;
  };
  getCurrentTime: () => number;
  isPaused?: () => boolean;
  hasActiveTargetLoad?: (targetTime: number) => boolean;
  maxAttempts?: number;
  delaysMs?: readonly number[];
  maxDeferredByActiveLoad?: number;
  onRecovery?: (info: {
    attempt: number;
    maxAttempts: number;
    targetTime: number;
    reason: string;
    seekId: number;
  }) => void;
  timers?: HlsTimerApi;
}

// Janelas realistas para evitar abortar um segmento válido antes mesmo do TTFB (5.5s) do provedor MyWallpaper.
export const DEFAULT_SEEK_STALL_DELAYS_MS = [4500, 7500] as const;

export function createSeekStallRecoveryController(options: SeekStallRecoveryOptions) {
  const timers: HlsTimerApi = options.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
  const delays = options.delaysMs ?? DEFAULT_SEEK_STALL_DELAYS_MS;
  const maxAttempts = options.maxAttempts ?? delays.length;
  const maxDeferred = options.maxDeferredByActiveLoad ?? 2;

  let disposed = false;
  let attempts = 0;
  let deferredCount = 0;
  let seekId = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastReason = 'stall';
  let armedTargetTime: number | null = null;
  let lastProgressAtMs = 0;
  let timerArmedForSeekId: number | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
    timerArmedForSeekId = null;
  };

  const scheduleNext = (reason: string, targetTime?: number, expectedSeekId = seekId) => {
    if (disposed || expectedSeekId !== seekId || options.isPaused?.() || attempts >= maxAttempts) {
      return;
    }
    if (typeof targetTime === 'number' && Number.isFinite(targetTime) && targetTime >= 0) {
      armedTargetTime = targetTime;
    }
    lastReason = reason;
    clearTimer();
    const delayMs = delays[Math.min(attempts, delays.length - 1)] ?? DEFAULT_SEEK_STALL_DELAYS_MS[0];
    timerArmedForSeekId = expectedSeekId;
    timer = timers.setTimeout(() => {
      timer = null;
      timerArmedForSeekId = null;
      if (disposed || expectedSeekId !== seekId || options.isPaused?.() || attempts >= maxAttempts) {
        return;
      }
      const resumePos =
        armedTargetTime !== null && Number.isFinite(armedTargetTime) && armedTargetTime >= 0
          ? armedTargetTime
          : options.getCurrentTime();

      // Se o segmento do destino ainda está carregando ativamente e não excedemos o adiamento,
      // não abortamos a requisição saudável para evitar loop de download do byte 0.
      if (options.hasActiveTargetLoad?.(resumePos) && deferredCount < maxDeferred) {
        deferredCount += 1;
        scheduleNext(lastReason, resumePos, expectedSeekId);
        return;
      }

      deferredCount = 0;
      attempts += 1;
      options.onRecovery?.({
        attempt: attempts,
        maxAttempts,
        targetTime: resumePos,
        reason: lastReason,
        seekId: expectedSeekId,
      });
      // Não chamamos hls.stopLoad() separadamente porque StreamController.startLoad()
      // já interrompe a carga anterior de forma atômica antes de buscar resumePos.
      try {
        options.hls.startLoad(resumePos, true);
      } catch {
        try {
          options.hls.startLoad(resumePos);
        } catch {
          // Ignora erro caso instância HLS tenha sido encerrada
        }
      }
      if (attempts < maxAttempts && expectedSeekId === seekId) {
        scheduleNext(lastReason, resumePos, expectedSeekId);
      }
    }, delayMs);
  };

  const reset = () => {
    clearTimer();
    attempts = 0;
    deferredCount = 0;
    armedTargetTime = null;
  };

  const arm = (reason: string, targetTime?: number) => {
    if (disposed) return;
    if (reason === 'seek') {
      // Novo seek invalida imediatamente qualquer tentativa/timer anterior.
      seekId += 1;
      reset();
      lastProgressAtMs = Date.now();
      scheduleNext(reason, targetTime, seekId);
      return;
    }
    // Eventos 'waiting' repetidos durante o mesmo seek não devem reiniciar o timer nem abortar progresso.
    if (timer !== null && timerArmedForSeekId === seekId) {
      if (typeof targetTime === 'number' && Number.isFinite(targetTime) && targetTime >= 0) {
        if (armedTargetTime === null || Math.abs(armedTargetTime - targetTime) > 1.5) {
          armedTargetTime = targetTime;
        }
      }
      return;
    }
    scheduleNext(reason, targetTime, seekId);
  };

  const markProgress = (targetTime?: number) => {
    if (disposed) return;
    lastProgressAtMs = Date.now();
    deferredCount = 0;
    if (timer !== null && timerArmedForSeekId === seekId) {
      const nextTarget =
        typeof targetTime === 'number' && Number.isFinite(targetTime) && targetTime >= 0
          ? targetTime
          : (armedTargetTime ?? undefined);
      scheduleNext(lastReason, nextTarget, seekId);
    }
  };

  const dispose = () => {
    disposed = true;
    seekId += 1;
    reset();
  };

  return {
    arm,
    markProgress,
    reset,
    dispose,
    isArmed: () => timer !== null,
    getAttempts: () => attempts,
    getSeekId: () => seekId,
    getLastProgressAtMs: () => lastProgressAtMs,
  };
}
