import { DEFAULT_HLS_LOAD_POLICIES } from '@/lib/hls-playback';
import {
  buildThumbnailTimestamps,
  classifyHlsThumbnailError,
  formatThumbnailTimeLabel,
  type GeneratedThumbnailCandidate,
  isTransientThumbnailError,
  pickPreferredHlsLevelIndex,
  THUMBNAIL_DEFAULT_COUNT,
  type ThumbnailDiagnosticCategory,
  type ThumbnailDiagnosticInfo,
  type ThumbnailDiagnosticStage,
  type ThumbnailSourcePlan,
} from '@/lib/thumbnail-utils';

export interface ExtractThumbnailsOptions {
  plan: ThumbnailSourcePlan;
  count?: number;
  maxWidth?: number;
  signal?: AbortSignal;
  onProgress?: (info: {
    completed: number;
    total: number;
    candidate?: GeneratedThumbnailCandidate;
  }) => void;
}

export interface ExtractThumbnailsResult {
  ok: boolean;
  candidates: GeneratedThumbnailCandidate[];
  usedProxy: boolean;
  error?: string;
  diagnostic?: ThumbnailDiagnosticInfo;
}

export interface SingleCaptureAttemptParams {
  sourceUrl: string;
  mode: 'direct' | 'hls';
  viaProxy: boolean;
  count: number;
  maxWidth: number;
  signal?: AbortSignal;
  onProgress?: ExtractThumbnailsOptions['onProgress'];
}

export interface ExtractThumbnailsDeps {
  runAttempt?: (params: SingleCaptureAttemptParams) => Promise<GeneratedThumbnailCandidate[]>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const PROXY_TRANSIENT_RETRY_DELAY_MS = 600;
export const HLS_NETWORK_RETRY_DELAYS_MS = [400, 900] as const;

export interface ThumbnailCaptureErrorMeta {
  stage: ThumbnailDiagnosticStage;
  viaProxy?: boolean;
  category: ThumbnailDiagnosticCategory;
  httpCode?: number | null;
  retryable?: boolean;
}

export class ThumbnailCaptureError extends Error {
  readonly stage: ThumbnailDiagnosticStage;
  readonly viaProxy: boolean;
  readonly category: ThumbnailDiagnosticCategory;
  readonly httpCode: number | null;
  readonly retryable: boolean;

  constructor(message: string, meta: ThumbnailCaptureErrorMeta) {
    super(message);
    this.name = 'ThumbnailCaptureError';
    this.stage = meta.stage;
    this.viaProxy = Boolean(meta.viaProxy);
    this.category = meta.category;
    this.httpCode =
      typeof meta.httpCode === 'number' && Number.isFinite(meta.httpCode) && meta.httpCode > 0
        ? Math.floor(meta.httpCode)
        : null;
    this.retryable = Boolean(meta.retryable);
  }

  toDiagnostic(viaProxyOverride?: boolean): ThumbnailDiagnosticInfo {
    return {
      stage: this.stage,
      viaProxy: viaProxyOverride ?? this.viaProxy,
      category: this.category,
      httpCode: this.httpCode,
      reason: this.message,
    };
  }
}

export class CanvasTaintedError extends ThumbnailCaptureError {
  constructor(viaProxy = false) {
    super('O vídeo bloqueou a captura de imagem por política CORS.', {
      stage: 'canvas',
      viaProxy,
      category: 'cors',
      httpCode: null,
      retryable: false,
    });
    this.name = 'CanvasTaintedError';
  }
}

export function buildThumbnailHlsConfig(startLevel = -1) {
  return {
    enableWorker: true,
    lowLatencyMode: false,
    // Evita download extra de teste de banda no nível 0 antes do segmento real (default true no HLS.js v1.7.x).
    testBandwidth: false,
    startFragPrefetch: true,
    // Mantém autoStartLoad desativado para escolher o nível preferido em MANIFEST_PARSED antes do primeiro startLoad().
    autoStartLoad: false,
    // Elemento <video> é detached (0x0); nunca limitar qualidade ao tamanho de layout.
    capLevelToPlayerSize: false,
    startLevel,
    // Margem suficiente para decodificar segmentos maiores sem abortar durante seeks.
    maxBufferLength: 10,
    maxMaxBufferLength: 20,
    maxBufferSize: 30 * 1000 * 1000,
    maxBufferHole: 0.5,
    maxFragLookUpTolerance: 0.25,
    ...DEFAULT_HLS_LOAD_POLICIES,
  };
}

export function logThumbnailFailureDiagnostic(info: {
  stage: ThumbnailDiagnosticStage;
  viaProxy: boolean;
  category: ThumbnailDiagnosticCategory;
  httpCode?: number | null;
  retry?: number;
}): void {
  if (typeof console === 'undefined' || typeof console.warn !== 'function') return;
  console.warn('[thumbnail-extractor]', {
    stage: info.stage,
    viaProxy: info.viaProxy,
    category: info.category,
    httpCode: info.httpCode ?? null,
    retry: info.retry ?? 0,
  });
}

export function revokeThumbnailCandidates(
  candidates: ReadonlyArray<{ previewUrl: string }>
): void {
  for (const item of candidates) {
    if (item.previewUrl && item.previewUrl.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(item.previewUrl);
      } catch {
        // Ignora erro ao liberar ObjectURL
      }
    }
  }
}

function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Operação cancelada.', 'AbortError');
  }
  const err = new Error('Operação cancelada.');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    throwIfAborted(signal);
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function nextAnimationFrame(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    let settled = false;
    let rafId: number | null = null;
    let timerId: ReturnType<typeof globalThis.setTimeout> | null = null;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        try {
          window.cancelAnimationFrame(rafId);
        } catch {
          // Ignora erro ao cancelar rAF
        }
      }
      if (timerId !== null) {
        globalThis.clearTimeout(timerId);
      }
    };

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };

    const onAbort = () => finish(createAbortError());
    signal?.addEventListener('abort', onAbort, { once: true });

    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(() => finish());
    } else {
      timerId = globalThis.setTimeout(() => finish(), 16);
    }
  });
}

type VideoWithRvfc = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

export function waitForDecodedFrame(
  video: HTMLVideoElement,
  timeoutMs = 1500,
  signal?: AbortSignal
): Promise<void> {
  throwIfAborted(signal);
  const rvfcVideo = video as VideoWithRvfc;
  if (typeof rvfcVideo.requestVideoFrameCallback !== 'function') {
    return nextAnimationFrame(signal);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let rvfcHandle: number | null = null;
    let fallbackTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      if (fallbackTimer !== null) {
        globalThis.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (rvfcHandle !== null && typeof rvfcVideo.cancelVideoFrameCallback === 'function') {
        try {
          rvfcVideo.cancelVideoFrameCallback(rvfcHandle);
        } catch {
          // Ignora erro ao cancelar requestVideoFrameCallback
        }
        rvfcHandle = null;
      }
    };

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };

    const onAbort = () => finish(createAbortError());
    signal?.addEventListener('abort', onAbort, { once: true });

    // Em elementos <video> fora do DOM, requestVideoFrameCallback pode não disparar em todos os navegadores;
    // mantém fallback limitado para rAF/timeout curto evitando travamento indefinido.
    const boundedFallbackMs = Math.max(16, Math.min(timeoutMs, 250));
    fallbackTimer = globalThis.setTimeout(() => {
      if (settled) return;
      void nextAnimationFrame(signal).then(
        () => finish(),
        (err) => finish(err instanceof Error ? err : createAbortError())
      );
    }, boundedFallbackMs);

    try {
      rvfcHandle = rvfcVideo.requestVideoFrameCallback(() => {
        finish();
      });
    } catch {
      void nextAnimationFrame(signal).then(
        () => finish(),
        (err) => finish(err instanceof Error ? err : createAbortError())
      );
    }
  });
}

function describeNativeMediaError(video: HTMLVideoElement, mode: 'direct' | 'hls'): string {
  const code = video.error?.code;
  if (mode === 'hls') {
    if (code === 2) {
      return 'Falha de rede ao carregar a playlist ou os segmentos M3U8.';
    }
    if (code === 3) {
      return 'Erro de decodificação no stream M3U8 (codec ou segmento inválido).';
    }
    if (code === 4) {
      return 'Stream M3U8 ou formato de vídeo não suportado pelo navegador.';
    }
    return 'Não foi possível carregar os metadados deste stream M3U8.';
  }
  return 'Não foi possível carregar os metadados deste vídeo para gerar thumbnails.';
}

function mapHlsErrorStage(details?: string): ThumbnailDiagnosticStage {
  const d = (details ?? '').toLowerCase();
  if (
    d.includes('manifest') ||
    d.includes('levelload') ||
    d.includes('levelparsing') ||
    d.includes('audiotrackload')
  ) {
    return 'manifest';
  }
  if (d.includes('fragload') || d.includes('keyload')) {
    return 'segments';
  }
  if (d.includes('buffer') || d.includes('fragparsing') || d.includes('codec')) {
    return 'decode';
  }
  return 'manifest';
}

function mapHlsErrorCategory(input: {
  type?: string;
  details?: string;
  httpCode?: number | null;
}): ThumbnailDiagnosticCategory {
  const d = (input.details ?? '').toLowerCase();
  const t = (input.type ?? '').toLowerCase();
  const code =
    typeof input.httpCode === 'number' && Number.isFinite(input.httpCode) && input.httpCode > 0
      ? Math.floor(input.httpCode)
      : null;

  if (d.includes('timeout')) return 'timeout';
  if (d.includes('manifestparsing') || d.includes('levelparsing')) return 'incompatible';
  if (code !== null) return 'http';
  if (
    t === 'mediaerror' ||
    d.includes('buffer') ||
    d.includes('fragparsing') ||
    d.includes('incompatiblecodecs')
  ) {
    return 'decode';
  }
  if (t === 'networkerror') return 'network';
  return 'unknown';
}

function isNonRecoverableSourceError(err: ThumbnailCaptureError): boolean {
  if (err.category === 'cors' || err.category === 'incompatible') return true;
  if (
    err.httpCode === 401 ||
    err.httpCode === 403 ||
    err.httpCode === 404 ||
    err.httpCode === 410 ||
    err.httpCode === 451
  ) {
    return true;
  }
  return false;
}

function toThumbnailDiagnostic(
  err: unknown,
  viaProxy: boolean,
  fallbackStage: ThumbnailDiagnosticStage
): ThumbnailDiagnosticInfo {
  if (err instanceof ThumbnailCaptureError) {
    return err.toDiagnostic(viaProxy);
  }
  const message = err instanceof Error ? err.message : 'Falha ao extrair frames do vídeo.';
  return {
    stage: fallbackStage,
    viaProxy,
    category: 'unknown',
    httpCode: null,
    reason: message,
  };
}

function waitForVideoMetadata(
  video: HTMLVideoElement,
  timeoutMs: number,
  mode: 'direct' | 'hls',
  viaProxy: boolean,
  signal?: AbortSignal,
  registerExternalReject?: (cb: ((err: Error) => void) | null) => void
): Promise<number> {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal);

    let settled = false;
    const finish = (err?: Error, duration?: number) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(duration!);
    };

    const checkReady = () => {
      if (
        video.readyState >= 1 &&
        Number.isFinite(video.duration) &&
        video.duration > 0 &&
        video.videoWidth > 0 &&
        video.videoHeight > 0
      ) {
        finish(undefined, video.duration);
        return true;
      }
      return false;
    };

    const onLoaded = () => {
      if (checkReady()) return;
      if (video.readyState >= 1 && video.duration === Number.POSITIVE_INFINITY) {
        finish(
          new ThumbnailCaptureError(
            'Este stream não possui duração fixa (transmissão ao vivo ou metadados indisponíveis).',
            {
              stage: 'metadata',
              viaProxy,
              category: 'incompatible',
              retryable: false,
            }
          )
        );
      }
    };

    const onError = () => {
      const code = video.error?.code;
      finish(
        new ThumbnailCaptureError(describeNativeMediaError(video, mode), {
          stage: 'metadata',
          viaProxy,
          category: code === 2 ? 'network' : code === 3 ? 'decode' : 'incompatible',
          retryable: code === 2,
        })
      );
    };

    const onAbort = () => {
      finish(createAbortError());
    };

    const timer = globalThis.setTimeout(() => {
      finish(
        new ThumbnailCaptureError(
          mode === 'hls'
            ? 'Tempo limite ao carregar metadados e primeiro segmento do stream M3U8.'
            : 'Tempo limite ao carregar metadados do vídeo.',
          {
            stage: 'metadata',
            viaProxy,
            category: 'timeout',
            retryable: true,
          }
        )
      );
    }, timeoutMs);

    const cleanup = () => {
      globalThis.clearTimeout(timer);
      registerExternalReject?.(null);
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('loadeddata', onLoaded);
      video.removeEventListener('durationchange', onLoaded);
      video.removeEventListener('canplay', onLoaded);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };

    registerExternalReject?.((err) => finish(err));

    video.addEventListener('loadedmetadata', onLoaded);
    video.addEventListener('loadeddata', onLoaded);
    video.addEventListener('durationchange', onLoaded);
    video.addEventListener('canplay', onLoaded);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });

    void checkReady();
  });
}

export function waitForFrameData(
  video: HTMLVideoElement,
  timeoutMs: number,
  signal?: AbortSignal,
  registerExternalReject?: (cb: ((err: Error) => void) | null) => void,
  viaProxy = false
): Promise<void> {
  const isReady = () => video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
  if (isReady()) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    throwIfAborted(signal);
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      registerExternalReject?.(null);
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('canplay', onReady);
      video.removeEventListener('loadedmetadata', onReady);
      video.removeEventListener('resize', onReady);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };

    const onReady = () => {
      if (isReady()) {
        finish();
      }
    };

    const onError = () => {
      finish(
        new ThumbnailCaptureError('Erro ao decodificar o frame após posicionar o vídeo.', {
          stage: 'decode',
          viaProxy,
          category: 'decode',
          retryable: true,
        })
      );
    };

    const onAbort = () => {
      finish(createAbortError());
    };

    const timer = globalThis.setTimeout(() => {
      finish(
        new ThumbnailCaptureError('Tempo limite aguardando dados do frame após busca de posição.', {
          stage: 'decode',
          viaProxy,
          category: 'timeout',
          retryable: true,
        })
      );
    }, timeoutMs);

    registerExternalReject?.((err) => finish(err));

    video.addEventListener('loadeddata', onReady);
    video.addEventListener('canplay', onReady);
    video.addEventListener('loadedmetadata', onReady);
    video.addEventListener('resize', onReady);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });

    onReady();
  });
}

export function seekVideoTo(
  video: HTMLVideoElement,
  targetTime: number,
  timeoutMs: number,
  signal?: AbortSignal,
  registerExternalReject?: (cb: ((err: Error) => void) | null) => void,
  previousTargetTime: number | null = null,
  viaProxy = false
): Promise<void> {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal);

    // Já posicionado no timestamp desejado com frame pronto
    if (!video.seeking && Math.abs(video.currentTime - targetTime) < 0.01 && video.readyState >= 2) {
      resolve();
      return;
    }

    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      registerExternalReject?.(null);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };

    const onSeeked = () => {
      if (video.seeking) {
        return;
      }
      // Ignora evento seeked atrasado de um seek anterior que estourou timeout.
      if (previousTargetTime !== null) {
        const distToTarget = Math.abs(video.currentTime - targetTime);
        const distToPrevious = Math.abs(video.currentTime - previousTargetTime);
        if (distToTarget > 0.75 && distToPrevious < distToTarget) {
          return;
        }
      }
      finish();
    };

    const onError = () => {
      finish(
        new ThumbnailCaptureError('Erro de decodificação ao buscar posição do vídeo.', {
          stage: 'seek',
          viaProxy,
          category: 'decode',
          retryable: true,
        })
      );
    };

    const onAbort = () => {
      finish(createAbortError());
    };

    const timer = globalThis.setTimeout(() => {
      finish(
        new ThumbnailCaptureError('Tempo limite ao buscar frame do vídeo.', {
          stage: 'seek',
          viaProxy,
          category: 'timeout',
          retryable: true,
        })
      );
    }, timeoutMs);

    registerExternalReject?.((err) => finish(err));

    video.addEventListener('seeked', onSeeked);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      video.currentTime = targetTime;
    } catch (err) {
      finish(
        new ThumbnailCaptureError(
          err instanceof Error ? err.message : 'Falha ao posicionar vídeo.',
          {
            stage: 'seek',
            viaProxy,
            category: 'decode',
            retryable: true,
          }
        )
      );
    }
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: 'image/webp' | 'image/jpeg',
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob(
        (blob) => {
          resolve(blob);
        },
        mimeType,
        quality
      );
    } catch (err) {
      reject(err);
    }
  });
}

export async function captureVideoFrameBlob(
  video: HTMLVideoElement,
  maxWidth: number,
  viaProxy = false
): Promise<{ blob: Blob; width: number; height: number }> {
  const srcWidth = video.videoWidth;
  const srcHeight = video.videoHeight;
  if (video.readyState < 2 || !srcWidth || !srcHeight) {
    throw new ThumbnailCaptureError('Frame ainda não decodificado ou dimensões de vídeo inválidas.', {
      stage: 'decode',
      viaProxy,
      category: 'decode',
      retryable: true,
    });
  }

  const targetWidth = Math.min(maxWidth, srcWidth);
  const targetHeight = Math.max(1, Math.round((srcHeight / srcWidth) * targetWidth));

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new ThumbnailCaptureError('Contexto de imagem Canvas 2D indisponível no navegador.', {
      stage: 'canvas',
      viaProxy,
      category: 'canvas',
      retryable: false,
    });
  }

  try {
    ctx.drawImage(video, 0, 0, targetWidth, targetHeight);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'SecurityError') {
      throw new CanvasTaintedError(viaProxy);
    }
    if (err instanceof DOMException && err.name === 'InvalidStateError') {
      throw new ThumbnailCaptureError('O frame ainda não está pronto para desenhar no canvas.', {
        stage: 'decode',
        viaProxy,
        category: 'decode',
        retryable: true,
      });
    }
    throw new ThumbnailCaptureError(
      err instanceof Error ? err.message : 'Falha ao desenhar frame do vídeo no canvas.',
      {
        stage: 'canvas',
        viaProxy,
        category: 'canvas',
        retryable: false,
      }
    );
  }

  try {
    const webpBlob = await canvasToBlob(canvas, 'image/webp', 0.75);
    if (webpBlob && webpBlob.size > 0 && (!webpBlob.type || webpBlob.type === 'image/webp')) {
      return { blob: webpBlob, width: targetWidth, height: targetHeight };
    }

    const jpegBlob = await canvasToBlob(canvas, 'image/jpeg', 0.8);
    if (jpegBlob && jpegBlob.size > 0) {
      return { blob: jpegBlob, width: targetWidth, height: targetHeight };
    }

    throw new ThumbnailCaptureError('Falha ao codificar frame capturado em WebP ou JPEG.', {
      stage: 'canvas',
      viaProxy,
      category: 'canvas',
      retryable: false,
    });
  } catch (err) {
    if (err instanceof CanvasTaintedError || err instanceof ThumbnailCaptureError) {
      throw err;
    }
    if (err instanceof DOMException && err.name === 'SecurityError') {
      throw new CanvasTaintedError(viaProxy);
    }
    throw new ThumbnailCaptureError(
      err instanceof Error ? err.message : 'Erro ao exportar imagem do canvas.',
      {
        stage: 'canvas',
        viaProxy,
        category: 'canvas',
        retryable: false,
      }
    );
  }
}

async function runSingleCaptureAttempt(
  params: SingleCaptureAttemptParams
): Promise<GeneratedThumbnailCandidate[]> {
  const { sourceUrl, mode, viaProxy, count, maxWidth, signal, onProgress } = params;

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = mode === 'hls' ? 'auto' : 'metadata';

  let hlsInstance: { destroy: () => void } | null = null;
  let activeFatalReject: ((err: Error) => void) | null = null;
  let metadataFatalError: ThumbnailCaptureError | null = null;
  let abortLoopError: ThumbnailCaptureError | null = null;
  let phase: 'manifest' | 'metadata' | 'capture' = 'manifest';
  const retryTimers = new Set<ReturnType<typeof globalThis.setTimeout>>();
  const candidates: GeneratedThumbnailCandidate[] = [];

  const clearPendingRetryTimers = () => {
    for (const id of retryTimers) {
      globalThis.clearTimeout(id);
    }
    retryTimers.clear();
  };

  const scheduleRetry = (delayMs: number, fn: () => void) => {
    if (signal?.aborted) return;
    const id = globalThis.setTimeout(() => {
      retryTimers.delete(id);
      if (signal?.aborted) return;
      fn();
    }, delayMs);
    retryTimers.add(id);
  };

  const registerExternalReject = (cb: ((err: Error) => void) | null) => {
    activeFatalReject = cb;
    if (!cb) return;
    if (abortLoopError) {
      cb(abortLoopError);
    } else if (phase !== 'capture' && metadataFatalError) {
      cb(metadataFatalError);
    }
  };

  const notifyFatalError = (err: ThumbnailCaptureError, forceAbortLoop = false) => {
    if (forceAbortLoop || isNonRecoverableSourceError(err)) {
      abortLoopError = err;
    }
    if (phase !== 'capture') {
      metadataFatalError = err;
    }
    activeFatalReject?.(err);
  };

  try {
    throwIfAborted(signal);

    if (mode === 'hls') {
      let HlsModule: typeof import('hls.js');
      try {
        HlsModule = await import('hls.js');
      } catch {
        throw new ThumbnailCaptureError('Falha ao inicializar o motor HLS.js no navegador.', {
          stage: 'manifest',
          viaProxy,
          category: 'unknown',
          retryable: false,
        });
      }
      const Hls = HlsModule.default;
      throwIfAborted(signal);

      if (Hls.isSupported()) {
        // MSE com blob: local não precisa de crossOrigin no elemento <video>;
        // manter sem crossOrigin evita rejeições em Safari ManagedMediaSource.
        const hls = new Hls(buildThumbnailHlsConfig(-1));
        hlsInstance = hls;

        let mediaRecoveries = 0;
        let networkRetries = 0;
        let offsetFallbackUsed = false;
        let knownLevelDuration = 0;
        let hasStartedLoad = false;

        hls.on(Hls.Events.LEVEL_LOADED, (_evt, data) => {
          const details = data?.details;
          if (!details) return;
          if (details.live) {
            notifyFatalError(
              new ThumbnailCaptureError(
                'Este stream M3U8 é uma transmissão ao vivo (sem duração fixa) e não permite buscar frames.',
                {
                  stage: 'manifest',
                  viaProxy,
                  category: 'incompatible',
                  retryable: false,
                }
              ),
              true
            );
            return;
          }
          if (
            typeof details.totalduration === 'number' &&
            Number.isFinite(details.totalduration) &&
            details.totalduration > 0
          ) {
            knownLevelDuration = details.totalduration;
          }
        });

        hls.on(Hls.Events.ERROR, (_evt, data) => {
          if (!data?.fatal) return;

          const httpCode =
            typeof data.response?.code === 'number' && data.response.code > 0
              ? data.response.code
              : null;
          const stage = mapHlsErrorStage(data.details);
          const category = mapHlsErrorCategory({
            type: data.type,
            details: data.details,
            httpCode,
          });
          const transient = isTransientThumbnailError({
            httpCode,
            category,
            details: data.details,
            type: data.type,
          });

          if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 2) {
            mediaRecoveries += 1;
            logThumbnailFailureDiagnostic({
              stage: 'decode',
              viaProxy,
              category: 'decode',
              httpCode,
              retry: mediaRecoveries,
            });
            hls.recoverMediaError();
            return;
          }

          if (
            phase !== 'capture' &&
            video.readyState === 0 &&
            !offsetFallbackUsed &&
            knownLevelDuration >= 30 &&
            transient &&
            (data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR ||
              data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT)
          ) {
            offsetFallbackUsed = true;
            logThumbnailFailureDiagnostic({
              stage,
              viaProxy,
              category,
              httpCode,
              retry: 1,
            });
            hls.startLoad(Math.max(1, knownLevelDuration * 0.1));
            return;
          }

          if (transient && networkRetries < HLS_NETWORK_RETRY_DELAYS_MS.length) {
            const delayMs = HLS_NETWORK_RETRY_DELAYS_MS[networkRetries] ?? 400;
            networkRetries += 1;
            logThumbnailFailureDiagnostic({
              stage,
              viaProxy,
              category,
              httpCode,
              retry: networkRetries,
            });
            scheduleRetry(delayMs, () => {
              try {
                hls.startLoad();
              } catch {
                // Ignora erro caso instância tenha sido destruída
              }
            });
            return;
          }

          const message = classifyHlsThumbnailError({
            type: data.type,
            details: data.details,
            httpCode: httpCode ?? undefined,
          });
          const captureErr = new ThumbnailCaptureError(message, {
            stage,
            viaProxy,
            category,
            httpCode,
            retryable: transient,
          });
          logThumbnailFailureDiagnostic({
            stage,
            viaProxy,
            category,
            httpCode,
            retry: networkRetries,
          });
          notifyFatalError(captureErr);
        });

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (err?: Error) => {
            if (settled) return;
            settled = true;
            globalThis.clearTimeout(timer);
            activeFatalReject = null;
            hls.off(Hls.Events.MEDIA_ATTACHED, onAttached);
            hls.off(Hls.Events.MANIFEST_PARSED, onManifest);
            signal?.removeEventListener('abort', onAbort);
            if (err) reject(err);
            else resolve();
          };

          activeFatalReject = (err) => finish(err);

          const onAbort = () => {
            finish(createAbortError());
          };

          const timer = globalThis.setTimeout(() => {
            finish(
              new ThumbnailCaptureError('Tempo limite ao carregar a playlist M3U8.', {
                stage: 'manifest',
                viaProxy,
                category: 'timeout',
                retryable: true,
              })
            );
          }, 20000);

          const onAttached = () => {
            hls.loadSource(sourceUrl);
          };

          const onManifest = (
            _evt: unknown,
            data: { levels?: Array<{ height?: number; width?: number; bitrate?: number; videoCodec?: string }> }
          ) => {
            const levels = data?.levels ?? [];
            if (levels.length === 0) {
              finish(
                new ThumbnailCaptureError(
                  'Playlist M3U8 não contém nenhum fluxo de vídeo compatível.',
                  {
                    stage: 'manifest',
                    viaProxy,
                    category: 'incompatible',
                    retryable: false,
                  }
                )
              );
              return;
            }
            if (levels.length > 1) {
              const preferredIdx = pickPreferredHlsLevelIndex(levels);
              if (preferredIdx >= 0) {
                hls.startLevel = preferredIdx;
                hls.loadLevel = preferredIdx;
                hls.currentLevel = preferredIdx;
              }
            }
            if (!hasStartedLoad) {
              hasStartedLoad = true;
              hls.startLoad();
            }
            finish();
          };

          hls.on(Hls.Events.MEDIA_ATTACHED, onAttached);
          hls.on(Hls.Events.MANIFEST_PARSED, onManifest);
          signal?.addEventListener('abort', onAbort, { once: true });

          hls.attachMedia(video);
        });
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.crossOrigin = 'anonymous';
        video.src = sourceUrl;
        video.load();
      } else {
        throw new ThumbnailCaptureError(
          'Este navegador não oferece suporte a HLS para extração de thumbnails.',
          {
            stage: 'manifest',
            viaProxy,
            category: 'incompatible',
            retryable: false,
          }
        );
      }
    } else {
      video.crossOrigin = 'anonymous';
      video.src = sourceUrl;
      video.load();
    }

    phase = 'metadata';
    const duration = await waitForVideoMetadata(
      video,
      mode === 'hls' ? 35000 : 30000,
      mode,
      viaProxy,
      signal,
      registerExternalReject
    );
    const timestamps = buildThumbnailTimestamps(duration, count);
    if (timestamps.length === 0) {
      throw new ThumbnailCaptureError(
        'Este vídeo não possui duração válida para calcular posições de captura.',
        {
          stage: 'metadata',
          viaProxy,
          category: 'incompatible',
          retryable: false,
        }
      );
    }

    phase = 'capture';
    let previousTargetTime: number | null = null;
    let lastLoopError: ThumbnailCaptureError | null = null;

    for (let i = 0; i < timestamps.length; i++) {
      throwIfAborted(signal);
      if (abortLoopError) {
        if (candidates.length > 0) break;
        throw abortLoopError;
      }

      const baseTarget = timestamps[i];
      const alternateTarget =
        duration >= 4
          ? Math.min(duration - 0.5, Math.round((baseTarget + 1.0) * 100) / 100)
          : baseTarget;
      const attemptTargets =
        Math.abs(alternateTarget - baseTarget) >= 0.25 ? [baseTarget, alternateTarget] : [baseTarget];

      let capturedCandidate: GeneratedThumbnailCandidate | null = null;

      for (let attemptIdx = 0; attemptIdx < attemptTargets.length; attemptIdx++) {
        const target = attemptTargets[attemptIdx];
        try {
          throwIfAborted(signal);
          await seekVideoTo(
            video,
            target,
            mode === 'hls' ? 25000 : 12000,
            signal,
            registerExternalReject,
            previousTargetTime,
            viaProxy
          );
          previousTargetTime = target;

          await waitForFrameData(
            video,
            mode === 'hls' ? 10000 : 5000,
            signal,
            registerExternalReject,
            viaProxy
          );
          await waitForDecodedFrame(video, 1500, signal);
          throwIfAborted(signal);

          const captured = await captureVideoFrameBlob(video, maxWidth, viaProxy);
          const previewUrl = URL.createObjectURL(captured.blob);
          capturedCandidate = {
            id: `thumb-${i + 1}-${Math.round(target * 100)}`,
            timestampSeconds: target,
            timestampLabel: formatThumbnailTimeLabel(target),
            blob: captured.blob,
            previewUrl,
            width: captured.width,
            height: captured.height,
          };
          break;
        } catch (err) {
          previousTargetTime = target;
          if (isAbortError(err)) {
            throw err;
          }
          if (err instanceof CanvasTaintedError) {
            throw err;
          }
          if (err instanceof ThumbnailCaptureError) {
            lastLoopError = err;
            logThumbnailFailureDiagnostic({
              stage: err.stage,
              viaProxy,
              category: err.category,
              httpCode: err.httpCode,
              retry: attemptIdx,
            });
            if (isNonRecoverableSourceError(err) || abortLoopError) {
              if (candidates.length > 0) {
                break;
              }
              throw err;
            }
            if (!err.retryable) {
              break;
            }
          }
        }
      }

      if (capturedCandidate) {
        candidates.push(capturedCandidate);
        onProgress?.({
          completed: candidates.length,
          total: timestamps.length,
          candidate: capturedCandidate,
        });
      }
    }

    if (candidates.length === 0) {
      if (abortLoopError) {
        throw abortLoopError;
      }
      if (lastLoopError) {
        throw lastLoopError;
      }
      throw new ThumbnailCaptureError(
        mode === 'hls'
          ? 'Nenhum frame pôde ser capturado do stream M3U8 (falha nos segmentos ou formato incompatível).'
          : 'Nenhum frame pôde ser capturado deste vídeo (restrição CORS, codec incompatível ou link expirado).',
        {
          stage: 'decode',
          viaProxy,
          category: 'decode',
          retryable: false,
        }
      );
    }

    return candidates;
  } catch (err) {
    revokeThumbnailCandidates(candidates);
    throw err;
  } finally {
    clearPendingRetryTimers();
    if (hlsInstance) {
      try {
        hlsInstance.destroy();
      } catch {
        // Ignora erro ao destruir instância HLS
      }
    }
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // Ignora erro ao limpar elemento de vídeo
    }
  }
}

function shouldRetryProxyAttempt(err: unknown): boolean {
  if (isAbortError(err) || err instanceof CanvasTaintedError) return false;
  if (err instanceof ThumbnailCaptureError) {
    if (!err.retryable) return false;
    return isTransientThumbnailError({
      httpCode: err.httpCode,
      category: err.category,
    });
  }
  return false;
}

function shouldPreserveProxyErrorOverDirect(directErr: unknown, directDiag: ThumbnailDiagnosticInfo): boolean {
  if (directErr instanceof CanvasTaintedError) return true;
  if (directDiag.category === 'cors') return true;
  if (directDiag.httpCode === 401 || directDiag.httpCode === 403 || directDiag.httpCode === 451) {
    return true;
  }
  if (directDiag.category === 'network') return true;
  return false;
}

export async function extractVideoThumbnails(
  options: ExtractThumbnailsOptions,
  deps: ExtractThumbnailsDeps = {}
): Promise<ExtractThumbnailsResult> {
  const {
    plan,
    count = THUMBNAIL_DEFAULT_COUNT,
    maxWidth = 640,
    signal,
    onProgress,
  } = options;
  const runAttempt = deps.runAttempt ?? runSingleCaptureAttempt;
  const sleep = deps.sleep ?? abortableSleep;

  if (!plan.ok || plan.mode === 'incompatible') {
    return {
      ok: false,
      candidates: [],
      usedProxy: false,
      error:
        plan.reason ||
        'Esta fonte não permite extração de thumbnails no navegador. Preencha a capa manualmente.',
      diagnostic: {
        stage: 'source_resolution',
        viaProxy: false,
        category: 'incompatible',
        httpCode: null,
        reason: plan.reason,
      },
    };
  }

  const attempts: Array<{ url: string; viaProxy: boolean }> = [];
  if (plan.mode === 'hls') {
    // Para HLS externo, prioriza o proxy assinado (exceto Mux ou provedores preferDirect que exigem acesso direto).
    const isMux = plan.sourceUrl.includes('mux.com');
    if (plan.preferDirect || isMux) {
      if (plan.directUrl) {
        attempts.push({ url: plan.directUrl, viaProxy: false });
      }
      if (!isMux && plan.proxyUrl && plan.proxyUrl !== plan.directUrl) {
        attempts.push({ url: plan.proxyUrl, viaProxy: true });
      }
    } else {
      if (plan.proxyUrl) {
        attempts.push({ url: plan.proxyUrl, viaProxy: true });
      }
      if (plan.directUrl && plan.directUrl !== plan.proxyUrl) {
        attempts.push({ url: plan.directUrl, viaProxy: false });
      }
    }
  } else if (plan.blobPreferred || plan.preferDirect) {
    // Vercel Blob e fontes diretas: tenta URL direta primeiro; fallback para proxy interno se faltar CORS.
    if (plan.directUrl) attempts.push({ url: plan.directUrl, viaProxy: false });
    if (plan.proxyUrl && plan.proxyUrl !== plan.directUrl) {
      attempts.push({ url: plan.proxyUrl, viaProxy: true });
    }
  } else {
    // MP4/WebM externos normalmente exigem proxy para headers CORS/Referer.
    if (plan.proxyUrl) attempts.push({ url: plan.proxyUrl, viaProxy: true });
    if (plan.directUrl && plan.directUrl !== plan.proxyUrl) {
      attempts.push({ url: plan.directUrl, viaProxy: false });
    }
  }

  let lastError = 'Não foi possível capturar frames deste vídeo.';
  let lastDiagnostic: ThumbnailDiagnosticInfo | undefined;
  let preservedProxyFailure: { error: string; diagnostic: ThumbnailDiagnosticInfo } | null = null;

  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    const maxTries = attempt.viaProxy && i === 0 ? 2 : 1;

    for (let tryIdx = 0; tryIdx < maxTries; tryIdx++) {
      try {
        throwIfAborted(signal);
        const candidates = await runAttempt({
          sourceUrl: attempt.url,
          mode: plan.mode,
          viaProxy: attempt.viaProxy,
          count,
          maxWidth,
          signal,
          onProgress,
        });
        return {
          ok: true,
          candidates,
          usedProxy: attempt.viaProxy,
        };
      } catch (err) {
        if (isAbortError(err)) {
          return {
            ok: false,
            candidates: [],
            usedProxy: attempt.viaProxy,
            error: 'Geração de thumbnails cancelada.',
          };
        }

        const errMessage = err instanceof Error ? err.message : 'Falha ao extrair frames do vídeo.';
        const diagnostic = toThumbnailDiagnostic(err, attempt.viaProxy, 'manifest');

        if (tryIdx + 1 < maxTries && shouldRetryProxyAttempt(err)) {
          logThumbnailFailureDiagnostic({
            stage: diagnostic.stage,
            viaProxy: true,
            category: diagnostic.category,
            httpCode: diagnostic.httpCode,
            retry: tryIdx + 1,
          });
          try {
            await sleep(PROXY_TRANSIENT_RETRY_DELAY_MS, signal);
            continue;
          } catch (sleepErr) {
            if (isAbortError(sleepErr)) {
              return {
                ok: false,
                candidates: [],
                usedProxy: attempt.viaProxy,
                error: 'Geração de thumbnails cancelada.',
              };
            }
          }
        }

        if (attempt.viaProxy) {
          preservedProxyFailure = { error: errMessage, diagnostic };
          lastError = errMessage;
          lastDiagnostic = diagnostic;
        } else if (preservedProxyFailure && shouldPreserveProxyErrorOverDirect(err, diagnostic)) {
          // Mantém o erro original do proxy para não mascarar falha transitória como CORS/403 do fallback direto.
          lastError = preservedProxyFailure.error;
          lastDiagnostic = preservedProxyFailure.diagnostic;
        } else {
          lastError = errMessage;
          lastDiagnostic = diagnostic;
        }
        break;
      }
    }
  }

  return {
    ok: false,
    candidates: [],
    usedProxy: false,
    error: lastError,
    diagnostic: lastDiagnostic,
  };
}
