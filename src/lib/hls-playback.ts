import type { PlayableSource } from '@/lib/types';
import {
  isAniStreamHost,
  isBCdnHost,
  isDirectMediaUrl,
  isLatencywriterUplinkUrl,
  isMaximaimgHost,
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
  if (isDirectBCdnHlsSource(active) && active) {
    try {
      const origin = new URL(active.playUrl).origin;
      return [
        { rel: 'preconnect', href: origin, crossOrigin: 'anonymous' },
        { rel: 'dns-prefetch', href: origin },
      ];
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
  | 'not_found'
  | 'server_error'
  | 'timeout'
  | 'network'
  | 'decode'
  | 'unknown';

export interface HlsErrorInput {
  type?: string;
  details?: string;
  httpCode?: number;
  url?: string;
}

export interface HlsDiagnosticInfo {
  category: HlsErrorCategory;
  type: string;
  details: string;
  httpCode: number | null;
  url: string | null;
  userMessage: string;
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

export function classifyHlsError(input: HlsErrorInput): HlsDiagnosticInfo {
  const type = input.type ?? 'unknown';
  const details = input.details ?? 'unknown';
  const httpCode =
    typeof input.httpCode === 'number' && Number.isFinite(input.httpCode) && input.httpCode > 0
      ? input.httpCode
      : null;
  const url = sanitizeUrlForConsole(input.url);

  if (type === 'mediaError' || details.toLowerCase().includes('parsing') || details.toLowerCase().includes('buffer')) {
    return {
      category: 'decode',
      type,
      details,
      httpCode,
      url,
      userMessage: 'Erro ao decodificar o vídeo nesta fonte.',
    };
  }

  if (httpCode === 401 || httpCode === 403 || httpCode === 451) {
    return {
      category: 'auth_forbidden',
      type,
      details,
      httpCode,
      url,
      userMessage: 'Fonte indisponível por restrição de acesso.',
    };
  }

  if (httpCode === 404 || httpCode === 410) {
    return {
      category: 'not_found',
      type,
      details,
      httpCode,
      url,
      userMessage: 'Arquivo de vídeo não encontrado nesta fonte.',
    };
  }

  if (httpCode !== null && httpCode >= 500) {
    return {
      category: 'server_error',
      type,
      details,
      httpCode,
      url,
      userMessage: 'O servidor da fonte está temporariamente indisponível.',
    };
  }

  if (details.toLowerCase().includes('timeout')) {
    return {
      category: 'timeout',
      type,
      details,
      httpCode,
      url,
      userMessage: 'Tempo esgotado ao carregar o stream.',
    };
  }

  if (type === 'networkError' || details.toLowerCase().includes('loaderror')) {
    return {
      category: 'network',
      type,
      details,
      httpCode,
      url,
      userMessage: 'Falha de rede ao carregar a transmissão HLS.',
    };
  }

  return {
    category: 'unknown',
    type,
    details,
    httpCode,
    url,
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
    category === 'server_error' ||
    category === 'timeout' ||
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
    diagnostic.category === 'timeout' ||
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
