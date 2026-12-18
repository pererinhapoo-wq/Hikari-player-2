/**
 * Instrumentação de diagnóstico em memória (exclusiva para fontes MP4 `remote_control.php`).
 *
 * - Não realiza requisições de rede nem persiste dados em banco ou localStorage.
 * - Não armazena URLs completas, query strings, tokens, cookies ou cabeçalhos de autenticação.
 * - Limite rígido de 10 minutos e capacidade máxima de eventos/amostras/seeks/erros.
 */

export const REMOTE_CONTROL_DIAG_MAX_DURATION_MS = 10 * 60 * 1000;
export const REMOTE_CONTROL_DIAG_SAMPLE_INTERVAL_MS = 1000;
export const REMOTE_CONTROL_DIAG_MAX_EVENTS = 600;
export const REMOTE_CONTROL_DIAG_MAX_SAMPLES = 600;
export const REMOTE_CONTROL_DIAG_MAX_SEEKS = 120;
export const REMOTE_CONTROL_DIAG_MAX_ERRORS = 100;
export const REMOTE_CONTROL_DIAG_MAX_BUFFERED_RANGES = 8;

export type RemoteControlDeliveryPath =
  | 'direct'
  | 'cloudflare_worker'
  | 'node_proxy'
  | 'unknown';

export type RemoteControlDiagEventName =
  | 'loadstart'
  | 'loadedmetadata'
  | 'loadeddata'
  | 'canplay'
  | 'play'
  | 'playing'
  | 'pause'
  | 'ended'
  | 'waiting'
  | 'stalled'
  | 'suspend'
  | 'abort'
  | 'error'
  | 'progress'
  | 'seeking'
  | 'seeked';

export type RemoteControlDiagStopReason =
  | 'running'
  | 'manual'
  | 'max_duration_10m'
  | 'source_changed'
  | 'unmount';

export interface VideoBufferedLike {
  readonly length: number;
  start(index: number): number;
  end(index: number): number;
}

export interface VideoElementSnapshotInput {
  currentTime: number;
  duration: number;
  buffered: VideoBufferedLike | null | undefined;
  readyState: number;
  networkState: number;
  paused: boolean;
  seeking: boolean;
  error?: { code?: number | null } | null;
}

export interface RemoteControlDiagEventEntry {
  seq: number;
  event: RemoteControlDiagEventName;
  atMs: number;
  isoTime: string;
  currentTimeSec: number | null;
  durationSec: number | null;
  bufferedRanges: Array<[number, number]>;
  forwardBufferSec: number;
  readyState: number | null;
  networkState: number | null;
  paused: boolean;
  seeking: boolean;
  mediaErrorCode: number | null;
  progressIntervalMs?: number | null;
  msSinceLastTimeAdvance: number | null;
  msSinceLastBufferIncrease: number | null;
  seekId?: number | null;
  seekToPlayingMs?: number | null;
}

export interface RemoteControlDiagSampleEntry {
  seq: number;
  atMs: number;
  isoTime: string;
  currentTimeSec: number | null;
  durationSec: number | null;
  bufferedRanges: Array<[number, number]>;
  forwardBufferSec: number;
  readyState: number | null;
  networkState: number | null;
  paused: boolean;
  seeking: boolean;
  mediaErrorCode: number | null;
  msSinceLastProgress: number | null;
  msSinceLastTimeAdvance: number | null;
  msSinceLastBufferIncrease: number | null;
}

export interface RemoteControlDiagSeekEntry {
  seekId: number;
  startedAtMs: number;
  startedAtIso: string;
  fromTimeSec: number | null;
  targetTimeSec: number | null;
  seekedAtMs: number | null;
  seekToSeekedMs: number | null;
  resumedAtMs: number | null;
  seekToPlayingMs: number | null;
  stallCountAfterSeek: number;
}

export interface RemoteControlDiagErrorEntry {
  seq: number;
  atMs: number;
  isoTime: string;
  event: 'error' | 'abort';
  mediaErrorCode: number | null;
  readyState: number | null;
  networkState: number | null;
  currentTimeSec: number | null;
  forwardBufferSec: number;
  deliveryMode: RemoteControlDeliveryPath;
}

export interface RemoteControlDiagSnapshot {
  source: 'remote_control.php';
  deliveryMode: RemoteControlDeliveryPath;
  isCollecting: boolean;
  startedAtIso: string | null;
  stoppedAtIso: string | null;
  stopReason: RemoteControlDiagStopReason | null;
  elapsedMs: number;
  maxDurationMs: number;
  events: RemoteControlDiagEventEntry[];
  samples: RemoteControlDiagSampleEntry[];
  seeks: RemoteControlDiagSeekEntry[];
  errors: RemoteControlDiagErrorEntry[];
  droppedEvents: number;
  droppedSamples: number;
  droppedSeeks: number;
  droppedErrors: number;
  serverCorrelationLogTag: string | null;
  uncollectedData: string[];
}

export interface RemoteControlDiagCollectorOptions {
  deliveryMode: RemoteControlDeliveryPath;
  maxDurationMs?: number;
  maxEvents?: number;
  maxSamples?: number;
  maxSeeks?: number;
  maxErrors?: number;
  nowMs?: () => number;
  nowIso?: () => string;
}

export interface RemoteControlDiagCollector {
  start(deliveryMode?: RemoteControlDeliveryPath): boolean;
  stop(reason?: Exclude<RemoteControlDiagStopReason, 'running'>): void;
  clear(): void;
  setDeliveryMode(deliveryMode: RemoteControlDeliveryPath): void;
  isCollecting(): boolean;
  recordSeekStart(fromTimeSec: number | null, targetTimeSec: number | null, video?: VideoElementSnapshotInput | null): number | null;
  recordEvent(event: RemoteControlDiagEventName, video: VideoElementSnapshotInput | null | undefined): RemoteControlDiagEventEntry | null;
  recordSample(video: VideoElementSnapshotInput | null | undefined, options?: { onlyWhenPlaying?: boolean }): RemoteControlDiagSampleEntry | null;
  checkTimeLimit(): boolean;
  getSnapshot(): RemoteControlDiagSnapshot;
}

/**
 * Determina o caminho efetivo de entrega para uma fonte `remote_control.php`
 * a partir da estratégia e da rota efetiva do elemento `<video>`, sem expor a URL.
 * Retorna `'unknown'` quando não há evidência suficiente (sem inventar resultado).
 */
export function detectRemoteControlDeliveryPath(input: {
  runtimeStrategy?: 'direct' | 'proxy' | string | null;
  runtimeUrl?: string | null;
  pageOrigin?: string | null;
}): RemoteControlDeliveryPath {
  const rawUrl = typeof input.runtimeUrl === 'string' ? input.runtimeUrl.trim() : '';
  if (!rawUrl) return 'unknown';

  const cleanPageOrigin =
    typeof input.pageOrigin === 'string' && input.pageOrigin.trim()
      ? input.pageOrigin.trim().replace(/\/+$/, '')
      : null;

  if (rawUrl === '/api/proxy/stream' || rawUrl.startsWith('/api/proxy/stream?')) {
    return 'node_proxy';
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl, cleanPageOrigin ?? 'https://invalid.local');
  } catch {
    return 'unknown';
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'unknown';
  }

  const pathname = parsed.pathname.toLowerCase();
  if (pathname === '/api/proxy/stream') {
    if (!cleanPageOrigin) {
      return 'unknown';
    }
    return parsed.origin === cleanPageOrigin ? 'node_proxy' : 'cloudflare_worker';
  }

  if (input.runtimeStrategy === 'proxy') {
    return 'unknown';
  }

  if (pathname.endsWith('/remote_control.php')) {
    return 'direct';
  }

  return 'unknown';
}

export function extractSanitizedBufferedRanges(
  buffered: VideoBufferedLike | null | undefined,
  maxRanges = REMOTE_CONTROL_DIAG_MAX_BUFFERED_RANGES
): Array<[number, number]> {
  if (!buffered || !Number.isFinite(buffered.length) || buffered.length <= 0) {
    return [];
  }
  const limit = Math.min(Math.floor(buffered.length), Math.max(1, maxRanges));
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < limit; i++) {
    try {
      const start = buffered.start(i);
      const end = buffered.end(i);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        ranges.push([Number(start.toFixed(2)), Number(end.toFixed(2))]);
      }
    } catch {
      // Ignora índice inválido durante atualização assíncrona do navegador
    }
  }
  return ranges;
}

export function computeForwardBufferSeconds(
  buffered: VideoBufferedLike | null | undefined,
  currentTime: number
): number {
  if (!buffered || !Number.isFinite(currentTime) || buffered.length <= 0) {
    return 0;
  }
  const t = Math.max(0, currentTime);
  for (let i = 0; i < buffered.length; i++) {
    try {
      const start = buffered.start(i);
      const end = buffered.end(i);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
      if (t >= start - 0.1 && t <= end + 0.05) {
        return Number(Math.max(0, end - t).toFixed(2));
      }
    } catch {
      // ignore
    }
  }
  return 0;
}

function getMaxBufferedEnd(ranges: Array<[number, number]>): number | null {
  if (ranges.length === 0) return null;
  let maxEnd = ranges[0][1];
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i][1] > maxEnd) maxEnd = ranges[i][1];
  }
  return maxEnd;
}

function roundSec(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Number(value.toFixed(2));
}

function boundInt(value: number | null | undefined, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < min || value > max) return null;
  return value;
}

export function buildRemoteControlUncollectedData(
  deliveryMode: RemoteControlDeliveryPath
): string[] {
  const items: string[] = [
    'Cabeçalhos HTTP de resposta da mídia (Range, Content-Range, Content-Length, TTFB, Cache-Control, CF-Cache-Status) não são legíveis diretamente no elemento <video> do navegador; colete na aba Network se necessário.',
  ];

  if (deliveryMode === 'node_proxy') {
    items.push(
      'Métricas do servidor (streamId, range, status, contentRange, contentLength, headersTtfbMs, firstByteMs, bytesSent, durationMs, outcome, activeAfter) ficam nos logs do proxy Node com tag [Hikari Player Proxy MP4][remote_control] e devem ser correlacionadas pelo horário UTC (isoTime).'
    );
  } else if (deliveryMode === 'cloudflare_worker') {
    items.push(
      'Métricas do Worker (streamId, range, status, contentRange, contentLength, headersTtfbMs, firstByteMs, bytesSent, durationMs, outcome, activeAfter) ficam nos logs do Cloudflare Worker com tag [Hikari Worker Proxy MP4][remote_control] e devem ser correlacionadas pelo horário UTC (isoTime).'
    );
  } else if (deliveryMode === 'direct') {
    items.push(
      'Em caminho direct não há streamId nem logs de proxy/Worker: a mídia sai diretamente da origem para o navegador.'
    );
  } else {
    items.push(
      'O caminho de entrega não pôde ser determinado com segurança a partir da rota efetiva (deliveryMode=unknown); verifique na aba Network se a requisição vai à origem direta, ao Worker ou a /api/proxy/stream.'
    );
  }

  return items;
}

function getServerLogTag(deliveryMode: RemoteControlDeliveryPath): string | null {
  if (deliveryMode === 'node_proxy') return '[Hikari Player Proxy MP4][remote_control]';
  if (deliveryMode === 'cloudflare_worker') return '[Hikari Worker Proxy MP4][remote_control]';
  return null;
}

export function createRemoteControlDiagCollector(
  options: RemoteControlDiagCollectorOptions
): RemoteControlDiagCollector {
  const maxDurationMs = options.maxDurationMs ?? REMOTE_CONTROL_DIAG_MAX_DURATION_MS;
  const maxEvents = options.maxEvents ?? REMOTE_CONTROL_DIAG_MAX_EVENTS;
  const maxSamples = options.maxSamples ?? REMOTE_CONTROL_DIAG_MAX_SAMPLES;
  const maxSeeks = options.maxSeeks ?? REMOTE_CONTROL_DIAG_MAX_SEEKS;
  const maxErrors = options.maxErrors ?? REMOTE_CONTROL_DIAG_MAX_ERRORS;
  const nowMs = options.nowMs ?? (() => performance.now());
  const nowIso = options.nowIso ?? (() => new Date().toISOString());

  let deliveryMode: RemoteControlDeliveryPath = options.deliveryMode;
  let collecting = false;
  let startedAtPerfMs: number | null = null;
  let stoppedAtPerfMs: number | null = null;
  let startedAtIso: string | null = null;
  let stoppedAtIso: string | null = null;
  let stopReason: RemoteControlDiagStopReason | null = null;

  let eventSeq = 0;
  let sampleSeq = 0;
  let errorSeq = 0;
  let seekSeq = 0;

  let events: RemoteControlDiagEventEntry[] = [];
  let samples: RemoteControlDiagSampleEntry[] = [];
  let seeks: RemoteControlDiagSeekEntry[] = [];
  let errors: RemoteControlDiagErrorEntry[] = [];

  let droppedEvents = 0;
  let droppedSamples = 0;
  let droppedSeeks = 0;
  let droppedErrors = 0;

  let lastProgressPerfMs: number | null = null;
  let lastTimeAdvancePerfMs: number | null = null;
  let lastObservedCurrentTimeSec: number | null = null;
  let lastBufferIncreasePerfMs: number | null = null;
  let lastObservedMaxBufferEndSec: number | null = null;
  let activeSeek: RemoteControlDiagSeekEntry | null = null;

  const pushBounded = <T>(arr: T[], item: T, max: number, onDrop: () => void) => {
    if (arr.length >= max) {
      arr.shift();
      onDrop();
    }
    arr.push(item);
  };

  const resetData = () => {
    startedAtPerfMs = null;
    stoppedAtPerfMs = null;
    startedAtIso = null;
    stoppedAtIso = null;
    stopReason = null;
    eventSeq = 0;
    sampleSeq = 0;
    errorSeq = 0;
    seekSeq = 0;
    events = [];
    samples = [];
    seeks = [];
    errors = [];
    droppedEvents = 0;
    droppedSamples = 0;
    droppedSeeks = 0;
    droppedErrors = 0;
    lastProgressPerfMs = null;
    lastTimeAdvancePerfMs = null;
    lastObservedCurrentTimeSec = null;
    lastBufferIncreasePerfMs = null;
    lastObservedMaxBufferEndSec = null;
    activeSeek = null;
  };

  const stopInternal = (reason: Exclude<RemoteControlDiagStopReason, 'running'>) => {
    if (!collecting) return;
    collecting = false;
    stoppedAtPerfMs = nowMs();
    stoppedAtIso = nowIso();
    stopReason = reason;
  };

  const checkTimeLimit = (): boolean => {
    if (!collecting || startedAtPerfMs === null) return false;
    const elapsed = Math.max(0, nowMs() - startedAtPerfMs);
    if (elapsed >= maxDurationMs) {
      stopInternal('max_duration_10m');
      return true;
    }
    return false;
  };

  const updateProgressTrackers = (
    currentPerf: number,
    currentTimeSec: number | null,
    ranges: Array<[number, number]>
  ) => {
    if (currentTimeSec !== null) {
      if (lastObservedCurrentTimeSec === null || currentTimeSec > lastObservedCurrentTimeSec + 0.01) {
        lastTimeAdvancePerfMs = currentPerf;
      }
      lastObservedCurrentTimeSec = currentTimeSec;
    }
    const maxEnd = getMaxBufferedEnd(ranges);
    if (maxEnd !== null) {
      if (lastObservedMaxBufferEndSec === null || maxEnd > lastObservedMaxBufferEndSec + 0.01) {
        lastBufferIncreasePerfMs = currentPerf;
      }
      lastObservedMaxBufferEndSec = maxEnd;
    }
  };

  const computeElapsedMs = (currentPerf: number): number => {
    if (startedAtPerfMs === null) return 0;
    const end = collecting ? currentPerf : (stoppedAtPerfMs ?? currentPerf);
    return Math.max(0, Math.round(end - startedAtPerfMs));
  };

  const start = (nextDeliveryMode?: RemoteControlDeliveryPath): boolean => {
    if (nextDeliveryMode) {
      deliveryMode = nextDeliveryMode;
    }
    resetData();
    collecting = true;
    startedAtPerfMs = nowMs();
    startedAtIso = nowIso();
    stopReason = 'running';
    return true;
  };

  const stop = (reason: Exclude<RemoteControlDiagStopReason, 'running'> = 'manual') => {
    stopInternal(reason);
  };

  const clear = () => {
    collecting = false;
    resetData();
  };

  const setDeliveryMode = (nextDeliveryMode: RemoteControlDeliveryPath) => {
    deliveryMode = nextDeliveryMode;
  };

  const recordSeekStart = (
    fromTimeSec: number | null,
    targetTimeSec: number | null,
    _video?: VideoElementSnapshotInput | null
  ): number | null => {
    if (!collecting || checkTimeLimit() || startedAtPerfMs === null) return null;
    const currentPerf = nowMs();
    const seekEntry: RemoteControlDiagSeekEntry = {
      seekId: ++seekSeq,
      startedAtMs: Math.max(0, Math.round(currentPerf - startedAtPerfMs)),
      startedAtIso: nowIso(),
      fromTimeSec: roundSec(fromTimeSec),
      targetTimeSec: roundSec(targetTimeSec),
      seekedAtMs: null,
      seekToSeekedMs: null,
      resumedAtMs: null,
      seekToPlayingMs: null,
      stallCountAfterSeek: 0,
    };
    activeSeek = seekEntry;
    pushBounded(seeks, seekEntry, maxSeeks, () => {
      droppedSeeks += 1;
    });
    return seekEntry.seekId;
  };

  const recordEvent = (
    event: RemoteControlDiagEventName,
    video: VideoElementSnapshotInput | null | undefined
  ): RemoteControlDiagEventEntry | null => {
    if (!collecting || checkTimeLimit() || startedAtPerfMs === null) return null;
    const currentPerf = nowMs();
    const atMs = Math.max(0, Math.round(currentPerf - startedAtPerfMs));
    const isoTime = nowIso();
    const currentTimeSec = roundSec(video?.currentTime);
    const durationSec = roundSec(video?.duration);
    const bufferedRanges = extractSanitizedBufferedRanges(video?.buffered);
    const forwardBufferSec =
      video && currentTimeSec !== null
        ? computeForwardBufferSeconds(video.buffered, video.currentTime)
        : 0;
    const readyState = boundInt(video?.readyState, 0, 4);
    const networkState = boundInt(video?.networkState, 0, 3);
    const mediaErrorCode = boundInt(video?.error?.code, 1, 4);
    const paused = Boolean(video?.paused);
    const seeking = Boolean(video?.seeking);

    updateProgressTrackers(currentPerf, currentTimeSec, bufferedRanges);

    let progressIntervalMs: number | null | undefined;
    if (event === 'progress') {
      progressIntervalMs =
        lastProgressPerfMs !== null ? Math.max(0, Math.round(currentPerf - lastProgressPerfMs)) : null;
      lastProgressPerfMs = currentPerf;
    }

    let seekToPlayingMs: number | null | undefined;
    if (event === 'seeking') {
      if (!activeSeek || activeSeek.seekedAtMs !== null) {
        recordSeekStart(currentTimeSec, currentTimeSec, video);
      }
    } else if (event === 'seeked' && activeSeek && activeSeek.seekedAtMs === null) {
      activeSeek.seekedAtMs = atMs;
      activeSeek.seekToSeekedMs = Math.max(0, atMs - activeSeek.startedAtMs);
    } else if ((event === 'waiting' || event === 'stalled') && activeSeek) {
      activeSeek.stallCountAfterSeek += 1;
    } else if (event === 'playing' && activeSeek && activeSeek.resumedAtMs === null) {
      activeSeek.resumedAtMs = atMs;
      activeSeek.seekToPlayingMs = Math.max(0, atMs - activeSeek.startedAtMs);
      seekToPlayingMs = activeSeek.seekToPlayingMs;
    }

    const entry: RemoteControlDiagEventEntry = {
      seq: ++eventSeq,
      event,
      atMs,
      isoTime,
      currentTimeSec,
      durationSec,
      bufferedRanges,
      forwardBufferSec,
      readyState,
      networkState,
      paused,
      seeking,
      mediaErrorCode,
      ...(progressIntervalMs !== undefined ? { progressIntervalMs } : {}),
      msSinceLastTimeAdvance:
        lastTimeAdvancePerfMs !== null
          ? Math.max(0, Math.round(currentPerf - lastTimeAdvancePerfMs))
          : null,
      msSinceLastBufferIncrease:
        lastBufferIncreasePerfMs !== null
          ? Math.max(0, Math.round(currentPerf - lastBufferIncreasePerfMs))
          : null,
      ...(activeSeek ? { seekId: activeSeek.seekId } : {}),
      ...(seekToPlayingMs !== undefined ? { seekToPlayingMs } : {}),
    };

    pushBounded(events, entry, maxEvents, () => {
      droppedEvents += 1;
    });

    if (event === 'error' || event === 'abort') {
      const errEntry: RemoteControlDiagErrorEntry = {
        seq: ++errorSeq,
        atMs,
        isoTime,
        event,
        mediaErrorCode,
        readyState,
        networkState,
        currentTimeSec,
        forwardBufferSec,
        deliveryMode,
      };
      pushBounded(errors, errEntry, maxErrors, () => {
        droppedErrors += 1;
      });
    }

    return entry;
  };

  const recordSample = (
    video: VideoElementSnapshotInput | null | undefined,
    sampleOptions?: { onlyWhenPlaying?: boolean }
  ): RemoteControlDiagSampleEntry | null => {
    if (!collecting || checkTimeLimit() || startedAtPerfMs === null || !video) return null;
    if (sampleOptions?.onlyWhenPlaying && video.paused) return null;

    const currentPerf = nowMs();
    const atMs = Math.max(0, Math.round(currentPerf - startedAtPerfMs));
    const isoTime = nowIso();
    const currentTimeSec = roundSec(video.currentTime);
    const durationSec = roundSec(video.duration);
    const bufferedRanges = extractSanitizedBufferedRanges(video.buffered);
    const forwardBufferSec =
      currentTimeSec !== null ? computeForwardBufferSeconds(video.buffered, video.currentTime) : 0;
    const readyState = boundInt(video.readyState, 0, 4);
    const networkState = boundInt(video.networkState, 0, 3);
    const mediaErrorCode = boundInt(video.error?.code, 1, 4);

    updateProgressTrackers(currentPerf, currentTimeSec, bufferedRanges);

    const entry: RemoteControlDiagSampleEntry = {
      seq: ++sampleSeq,
      atMs,
      isoTime,
      currentTimeSec,
      durationSec,
      bufferedRanges,
      forwardBufferSec,
      readyState,
      networkState,
      paused: Boolean(video.paused),
      seeking: Boolean(video.seeking),
      mediaErrorCode,
      msSinceLastProgress:
        lastProgressPerfMs !== null ? Math.max(0, Math.round(currentPerf - lastProgressPerfMs)) : null,
      msSinceLastTimeAdvance:
        lastTimeAdvancePerfMs !== null
          ? Math.max(0, Math.round(currentPerf - lastTimeAdvancePerfMs))
          : null,
      msSinceLastBufferIncrease:
        lastBufferIncreasePerfMs !== null
          ? Math.max(0, Math.round(currentPerf - lastBufferIncreasePerfMs))
          : null,
    };

    pushBounded(samples, entry, maxSamples, () => {
      droppedSamples += 1;
    });
    return entry;
  };

  const getSnapshot = (): RemoteControlDiagSnapshot => {
    const currentPerf = nowMs();
    return {
      source: 'remote_control.php',
      deliveryMode,
      isCollecting: collecting,
      startedAtIso,
      stoppedAtIso,
      stopReason,
      elapsedMs: computeElapsedMs(currentPerf),
      maxDurationMs,
      events: events.slice(),
      samples: samples.slice(),
      seeks: seeks.slice(),
      errors: errors.slice(),
      droppedEvents,
      droppedSamples,
      droppedSeeks,
      droppedErrors,
      serverCorrelationLogTag: getServerLogTag(deliveryMode),
      uncollectedData: buildRemoteControlUncollectedData(deliveryMode),
    };
  };

  return {
    start,
    stop,
    clear,
    setDeliveryMode,
    isCollecting: () => collecting,
    recordSeekStart,
    recordEvent,
    recordSample,
    checkTimeLimit,
    getSnapshot,
  };
}

const SENSITIVE_TEXT_SCRUB_RE =
  /https?:\/\/[^\s"'<>]+|\b(?:cv\d*|sig|rsig|osig|uasig|dsig|xsig|token|signature|cookie|authorization|set-cookie)\s*[:=]\s*[^\s,&"']+/gi;

export function scrubSensitiveDiagnosticText(raw: string): string {
  return raw.replace(SENSITIVE_TEXT_SCRUB_RE, '[redacted]');
}

export function formatRemoteControlDiagnosticReport(snapshot: RemoteControlDiagSnapshot): string {
  const payload = {
    source: 'remote_control.php',
    deliveryMode: snapshot.deliveryMode,
    status: snapshot.isCollecting ? 'collecting' : (snapshot.stopReason ?? 'idle'),
    startedAtIso: snapshot.startedAtIso,
    stoppedAtIso: snapshot.stoppedAtIso,
    elapsedMs: snapshot.elapsedMs,
    maxDurationMs: snapshot.maxDurationMs,
    summary: {
      totalEvents: snapshot.events.length,
      totalSamples: snapshot.samples.length,
      totalSeeks: snapshot.seeks.length,
      totalErrors: snapshot.errors.length,
      droppedEvents: snapshot.droppedEvents,
      droppedSamples: snapshot.droppedSamples,
      droppedSeeks: snapshot.droppedSeeks,
      droppedErrors: snapshot.droppedErrors,
    },
    serverCorrelation: snapshot.serverCorrelationLogTag
      ? {
          logTag: snapshot.serverCorrelationLogTag,
          expectedFields: [
            'streamId',
            'range',
            'status',
            'contentRange',
            'contentLength',
            'headersTtfbMs',
            'firstByteMs',
            'bytesSent',
            'durationMs',
            'outcome',
            'activeAfter',
          ],
          note: 'Correlacione usando startedAtIso/stoppedAtIso e o isoTime dos eventos de seek/progress/waiting/stalled.',
        }
      : null,
    seeks: snapshot.seeks,
    errors: snapshot.errors,
    events: snapshot.events,
    samples: snapshot.samples,
    uncollectedData: snapshot.uncollectedData.map((line) => scrubSensitiveDiagnosticText(line)),
  };

  return scrubSensitiveDiagnosticText(JSON.stringify(payload, null, 2));
}
