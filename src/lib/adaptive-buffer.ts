import { getForwardBufferSeconds } from '@/lib/hls-playback';
import type { TimeRangesLike } from '@/lib/buffer-indicator';

export type AdaptiveBufferMode = 'hlsjs' | 'native_hls' | 'video' | 'iframe';

export type ConnectionEffectiveType = 'slow-2g' | '2g' | '3g' | '4g' | 'unknown';

export interface DeviceBufferEnvironment {
  isMobile: boolean;
  saveData: boolean;
  effectiveType: ConnectionEffectiveType;
  downlinkMbps: number | null;
  deviceMemoryGb: number | null;
}

export interface AdaptiveBufferLimits {
  /** Reserva alvo em segundos à frente da posição atual durante reprodução. */
  maxBufferLength: number;
  /** Teto máximo em segundos que o buffer pode atingir em adaptação ou pausa. */
  maxMaxBufferLength: number;
  /** Limite de memória aproximado do buffer (bytes). */
  maxBufferSize: number;
  /** Segundos mantidos atrás da posição atual para seeks curtos para trás. */
  backBufferLength: number;
  /** Reserva alvo ao pausar — continua preenchendo em background até esse ponto. */
  pauseTargetBufferSec: number;
  /** Abaixo desse valor, o buffer é considerado crítico (risco iminente de stall). */
  lowBufferThresholdSec: number;
  /** Abaixo desse valor em pausa/idle, retoma carregamento se o motor parou. */
  resumeLoadThresholdSec: number;
}

export interface BaselineBufferConfig {
  maxBufferLength?: number;
  maxMaxBufferLength?: number;
  maxBufferSize?: number;
  backBufferLength?: number;
}

export interface AdaptiveBufferSnapshot {
  mode: AdaptiveBufferMode;
  forwardBufferSec: number;
  isPaused: boolean;
  stallCount: number;
  drainRateSecPerSec: number;
  limits: AdaptiveBufferLimits;
  reachedCap: boolean;
  lowBuffer: boolean;
}

export interface HlsAdaptiveTarget {
  config: {
    maxBufferLength: number;
    maxMaxBufferLength: number;
    maxBufferSize: number;
    backBufferLength: number;
    autoStartLoad?: boolean;
  };
  startLoad: (startPosition?: number, skipSeek?: boolean) => void;
  resumeBuffering?: () => void;
  autoLevelEnabled?: boolean;
  loadLevel?: number;
  currentLevel?: number;
}

export interface AdaptiveBufferManagerOptions {
  mode: AdaptiveBufferMode;
  hls?: HlsAdaptiveTarget | null;
  baseConfig?: BaselineBufferConfig;
  env?: DeviceBufferEnvironment;
  hasActiveLoad?: (targetTime: number) => boolean;
  getDuration?: () => number;
  onLimitsUpdated?: (limits: AdaptiveBufferLimits, reason: string) => void;
  onEnsureLoading?: (targetTime: number, reason: string) => void;
  nowMs?: () => number;
}

const DEFAULT_DEVICE_ENV: DeviceBufferEnvironment = {
  isMobile: false,
  saveData: false,
  effectiveType: 'unknown',
  downlinkMbps: null,
  deviceMemoryGb: null,
};

export function detectDeviceBufferEnvironment(): DeviceBufferEnvironment {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { ...DEFAULT_DEVICE_ENV };
  }
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    connection?: {
      saveData?: boolean;
      effectiveType?: string;
      downlink?: number;
    };
  };
  const coarsePointer =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: coarse)').matches
      : false;
  const smallViewport = typeof window.innerWidth === 'number' && window.innerWidth <= 900;
  const hasTouch = typeof nav.maxTouchPoints === 'number' && nav.maxTouchPoints > 1;
  const isMobile = coarsePointer || (hasTouch && smallViewport);

  const conn = nav.connection;
  const rawEff = conn?.effectiveType;
  const effectiveType: ConnectionEffectiveType =
    rawEff === 'slow-2g' || rawEff === '2g' || rawEff === '3g' || rawEff === '4g'
      ? rawEff
      : 'unknown';
  const downlinkMbps =
    typeof conn?.downlink === 'number' && Number.isFinite(conn.downlink) && conn.downlink > 0
      ? conn.downlink
      : null;
  const deviceMemoryGb =
    typeof nav.deviceMemory === 'number' && Number.isFinite(nav.deviceMemory) && nav.deviceMemory > 0
      ? nav.deviceMemory
      : null;

  return {
    isMobile,
    saveData: Boolean(conn?.saveData),
    effectiveType,
    downlinkMbps,
    deviceMemoryGb,
  };
}

/**
 * Calcula limites seguros e adaptativos de buffer conforme dispositivo, conexão e histórico de stalls.
 * Nunca ultrapassa o teto de memória seguro nem baixa o episódio inteiro antecipadamente.
 */
export function computeAdaptiveBufferLimits(
  input: {
    baseConfig?: BaselineBufferConfig;
    env?: DeviceBufferEnvironment;
    stallLevel?: number;
    estimatedBitrateBps?: number | null;
  } = {}
): AdaptiveBufferLimits {
  const env = input.env ?? DEFAULT_DEVICE_ENV;
  const stallLevel = Math.max(0, Math.min(3, Math.floor(input.stallLevel ?? 0)));
  const lowMemory = env.deviceMemoryGb !== null && env.deviceMemoryGb <= 2;

  // Tetos absolutos seguros para não acumular dados ilimitados nem travar dispositivos móveis.
  const hardMaxBufferSec = env.saveData ? 40 : env.isMobile || lowMemory ? 60 : 95;
  const hardMaxSizeBytes = env.saveData
    ? 20 * 1000 * 1000
    : env.isMobile || lowMemory
      ? 35 * 1000 * 1000
      : 65 * 1000 * 1000;

  let baseMaxBufferLength = Math.max(15, input.baseConfig?.maxBufferLength ?? 20);
  let baseMaxMaxBufferLength = Math.max(
    baseMaxBufferLength,
    input.baseConfig?.maxMaxBufferLength ?? 45
  );
  let baseMaxBufferSize = Math.max(15 * 1000 * 1000, input.baseConfig?.maxBufferSize ?? 30 * 1000 * 1000);
  let baseBackBufferLength = Math.max(10, input.baseConfig?.backBufferLength ?? 20);

  if (env.saveData) {
    baseMaxBufferLength = Math.min(baseMaxBufferLength, 18);
    baseMaxMaxBufferLength = Math.min(baseMaxMaxBufferLength, 36);
    baseMaxBufferSize = Math.min(baseMaxBufferSize, 20 * 1000 * 1000);
    baseBackBufferLength = Math.min(baseBackBufferLength, 12);
  } else if (env.isMobile || lowMemory) {
    baseMaxBufferLength = Math.min(Math.max(baseMaxBufferLength, 22), 30);
    baseMaxMaxBufferLength = Math.min(Math.max(baseMaxMaxBufferLength, 48), hardMaxBufferSec);
    baseMaxBufferSize = Math.min(Math.max(baseMaxBufferSize, 30 * 1000 * 1000), hardMaxSizeBytes);
    baseBackBufferLength = Math.min(baseBackBufferLength, 15);
  } else {
    // Desktop: amplia reserva saudável para evitar travamentos logo após ~4s.
    const isSlowNet =
      env.effectiveType === 'slow-2g' ||
      env.effectiveType === '2g' ||
      env.effectiveType === '3g' ||
      (env.downlinkMbps !== null && env.downlinkMbps < 4);
    baseMaxBufferLength = isSlowNet
      ? Math.max(baseMaxBufferLength, 28)
      : Math.max(baseMaxBufferLength, 34);
    baseMaxMaxBufferLength = Math.min(
      Math.max(baseMaxMaxBufferLength, isSlowNet ? 60 : 80),
      hardMaxBufferSec
    );
    baseMaxBufferSize = Math.min(
      Math.max(baseMaxBufferSize, isSlowNet ? 40 * 1000 * 1000 : 55 * 1000 * 1000),
      hardMaxSizeBytes
    );
    baseBackBufferLength = Math.min(Math.max(baseBackBufferLength, 20), 30);
  }

  // Expansão gradual em caso de stalls repetidos ou queda rápida do buffer (sem crescer infinitamente).
  const stallBoostSec = stallLevel * (env.isMobile || env.saveData ? 6 : 12);
  const maxBufferLength = Math.min(hardMaxBufferSec - 10, baseMaxBufferLength + stallBoostSec);
  const maxMaxBufferLength = Math.min(
    hardMaxBufferSec,
    Math.max(maxBufferLength + 12, baseMaxMaxBufferLength)
  );
  const maxBufferSize = Math.min(
    hardMaxSizeBytes,
    baseMaxBufferSize + stallLevel * (env.isMobile || env.saveData ? 3 * 1000 * 1000 : 5 * 1000 * 1000)
  );

  // Na pausa, preenche até um limite inteligente (maior que a reserva imediata, abaixo do teto de memória).
  const pauseTargetBufferSec = env.saveData
    ? Math.min(maxMaxBufferLength, 25)
    : env.isMobile || lowMemory
      ? Math.min(maxMaxBufferLength, 42)
      : Math.min(maxMaxBufferLength, 65);

  const lowBufferThresholdSec = env.saveData ? 3 : 4;
  const resumeLoadThresholdSec = Math.max(lowBufferThresholdSec + 1, Math.min(pauseTargetBufferSec - 2, maxBufferLength));

  return {
    maxBufferLength: Math.round(maxBufferLength),
    maxMaxBufferLength: Math.round(maxMaxBufferLength),
    maxBufferSize: Math.round(maxBufferSize),
    backBufferLength: Math.round(baseBackBufferLength),
    pauseTargetBufferSec: Math.round(pauseTargetBufferSec),
    lowBufferThresholdSec,
    resumeLoadThresholdSec: Math.round(resumeLoadThresholdSec),
  };
}

/**
 * Gerenciador global de buffer adaptativo e carregamento contínuo durante pausa/reprodução.
 * - HLS.js: ajusta dinamicamente maxBufferLength/maxMaxBufferLength/maxBufferSize/backBufferLength
 *   e mantém carregamento ativo na pausa até atingir pauseTargetBufferSec.
 * - HLS nativo / MP4 / WebM: monitora video.buffered e histórico de stalls sem tocar em loaders nativos.
 * - Iframe: no-op seguro (não promete controlar buffer interno de terceiros).
 */
export function createAdaptiveBufferManager(options: AdaptiveBufferManagerOptions) {
  const nowFn = options.nowMs ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const env = options.env ?? detectDeviceBufferEnvironment();
  let stallLevel = 0;
  let stallCount = 0;
  let lastSampleTimeMs: number | null = null;
  let lastForwardBufferSec: number | null = null;
  let lastDrainRate = 0;
  let lastEnsureLoadMs: number | null = null;
  let lastStableRecoveryMs = nowFn();
  let lastForwardSnapshot = 0;
  let lastPaused = false;
  let disposed = false;

  let limits = computeAdaptiveBufferLimits({
    baseConfig: options.baseConfig,
    env,
    stallLevel,
  });

  const applyLimitsToHls = (reason: string) => {
    if (disposed || options.mode !== 'hlsjs' || !options.hls?.config) return;
    const cfg = options.hls.config;
    const changed =
      cfg.maxBufferLength !== limits.maxBufferLength ||
      cfg.maxMaxBufferLength !== limits.maxMaxBufferLength ||
      cfg.maxBufferSize !== limits.maxBufferSize ||
      cfg.backBufferLength !== limits.backBufferLength;
    if (!changed) return;
    cfg.maxBufferLength = limits.maxBufferLength;
    cfg.maxMaxBufferLength = limits.maxMaxBufferLength;
    cfg.maxBufferSize = limits.maxBufferSize;
    cfg.backBufferLength = limits.backBufferLength;
    options.onLimitsUpdated?.(limits, reason);
  };

  // Aplica imediatamente na inicialização para garantir reserva saudável desde os primeiros segundos.
  applyLimitsToHls('init');

  const recomputeLimits = (reason: string) => {
    const next = computeAdaptiveBufferLimits({
      baseConfig: options.baseConfig,
      env,
      stallLevel,
    });
    if (
      next.maxBufferLength !== limits.maxBufferLength ||
      next.maxMaxBufferLength !== limits.maxMaxBufferLength ||
      next.maxBufferSize !== limits.maxBufferSize ||
      next.backBufferLength !== limits.backBufferLength ||
      next.pauseTargetBufferSec !== limits.pauseTargetBufferSec
    ) {
      limits = next;
      applyLimitsToHls(reason);
    }
  };

  const hasReachedEnd = (currentTime: number, forwardBufferSec: number): boolean => {
    const duration = options.getDuration?.() ?? 0;
    if (!Number.isFinite(duration) || duration <= 0) return false;
    return currentTime + forwardBufferSec >= duration - 0.75;
  };

  const ensureBackgroundLoading = (
    currentTime: number,
    forwardBufferSec: number,
    reason: string,
    isPaused: boolean
  ): boolean => {
    if (disposed || options.mode !== 'hlsjs' || !options.hls) return false;
    if (!Number.isFinite(currentTime) || currentTime < 0) return false;
    if (hasReachedEnd(currentTime, forwardBufferSec)) return false;

    const targetCap = isPaused ? limits.pauseTargetBufferSec : limits.maxBufferLength;
    if (forwardBufferSec >= targetCap - 0.5) {
      return false;
    }

    // Não interrompe segmento que já está sendo carregado saudavelmente.
    if (options.hasActiveLoad?.(currentTime + Math.max(0, forwardBufferSec - 0.5))) {
      return false;
    }
    if (options.hasActiveLoad?.(currentTime)) {
      return false;
    }

    const now = nowFn();
    // Evita chamadas repetidas de startLoad em rajada.
    if (lastEnsureLoadMs !== null && now - lastEnsureLoadMs < 2500) {
      return false;
    }
    lastEnsureLoadMs = now;

    try {
      options.hls.resumeBuffering?.();
    } catch {
      // ignora se não suportado
    }
    options.onEnsureLoading?.(currentTime, reason);
    try {
      // Retoma do ponto real à frente do que já está bufferizado sem jogar fora o buffer existente.
      const loadFrom = Math.max(0, currentTime + Math.max(0, forwardBufferSec - 0.25));
      options.hls.startLoad(loadFrom, true);
      return true;
    } catch {
      try {
        options.hls.startLoad(currentTime);
        return true;
      } catch {
        return false;
      }
    }
  };

  const onTick = (
    currentTime: number,
    buffered: TimeRangesLike | null | undefined,
    isPaused: boolean,
    readyState?: number
  ): AdaptiveBufferSnapshot => {
    const forwardBufferSec = getForwardBufferSeconds(buffered, currentTime);
    lastForwardSnapshot = forwardBufferSec;
    lastPaused = isPaused;
    const now = nowFn();

    if (lastSampleTimeMs !== null && lastForwardBufferSec !== null && !isPaused) {
      const dtSec = (now - lastSampleTimeMs) / 1000;
      if (dtSec >= 0.4) {
        // Taxa assinada: negativa quando o buffer está esvaziando, positiva quando está crescendo.
        lastDrainRate = (forwardBufferSec - lastForwardBufferSec) / dtSec;
        // Se o buffer estiver esvaziando rapidamente e abaixo de um nível confortável, expande reserva.
        if (lastDrainRate < -0.6 && forwardBufferSec < limits.maxBufferLength * 0.5 && stallLevel < 3) {
          stallLevel += 1;
          recomputeLimits('fast_drain');
        }
        // Após reprodução estável contínua (> 45s) com buffer saudável, relaxa gradualmente.
        if (
          stallLevel > 0 &&
          forwardBufferSec >= limits.lowBufferThresholdSec * 3 &&
          now - lastStableRecoveryMs >= 45_000
        ) {
          stallLevel -= 1;
          lastStableRecoveryMs = now;
          recomputeLimits('stable_recovery');
        }
      }
    }

    lastSampleTimeMs = now;
    lastForwardBufferSec = forwardBufferSec;

    const targetCap = isPaused ? limits.pauseTargetBufferSec : limits.maxBufferLength;
    const reachedCap = forwardBufferSec >= targetCap - 0.5 || hasReachedEnd(currentTime, forwardBufferSec);
    const lowBuffer = forwardBufferSec < limits.lowBufferThresholdSec && !hasReachedEnd(currentTime, forwardBufferSec);

    if (options.mode === 'hlsjs' && !reachedCap) {
      if (isPaused) {
        // Durante a pausa, mantém carregamento contínuo se o motor ficou ocioso antes do limite adaptativo.
        ensureBackgroundLoading(currentTime, forwardBufferSec, 'pause_refill', true);
      } else if (lowBuffer && (readyState === undefined || readyState < 4)) {
        ensureBackgroundLoading(currentTime, forwardBufferSec, 'low_buffer', false);
      }
    }

    return {
      mode: options.mode,
      forwardBufferSec,
      isPaused,
      stallCount,
      drainRateSecPerSec: Number(lastDrainRate.toFixed(2)),
      limits,
      reachedCap,
      lowBuffer,
    };
  };

  const onPause = (currentTime: number, buffered?: TimeRangesLike | null) => {
    if (disposed) return;
    lastPaused = true;
    const forwardBufferSec = buffered ? getForwardBufferSeconds(buffered, currentTime) : lastForwardSnapshot;
    lastForwardSnapshot = forwardBufferSec;
    if (options.mode === 'hlsjs' && options.hls) {
      try {
        options.hls.resumeBuffering?.();
      } catch {
        // ignora
      }
      // Garante que a pausa NUNCA interrompa o carregamento antes de atingir pauseTargetBufferSec.
      if (forwardBufferSec < limits.pauseTargetBufferSec - 0.5) {
        ensureBackgroundLoading(currentTime, forwardBufferSec, 'pause_continue', true);
      }
    }
  };

  const onPlay = (currentTime: number, buffered?: TimeRangesLike | null) => {
    if (disposed) return;
    lastPaused = false;
    const forwardBufferSec = buffered ? getForwardBufferSeconds(buffered, currentTime) : lastForwardSnapshot;
    lastForwardSnapshot = forwardBufferSec;
    lastSampleTimeMs = nowFn();
    lastForwardBufferSec = forwardBufferSec;
    // Se já há buffer suficiente acumulado durante a pausa, reutiliza imediatamente sem reiniciar carga.
    if (options.mode === 'hlsjs' && forwardBufferSec < limits.lowBufferThresholdSec) {
      ensureBackgroundLoading(currentTime, forwardBufferSec, 'play_resume_low_buffer', false);
    }
  };

  const onWaiting = (currentTime: number, buffered?: TimeRangesLike | null) => {
    if (disposed) return;
    stallCount += 1;
    lastStableRecoveryMs = nowFn();
    const forwardBufferSec = buffered ? getForwardBufferSeconds(buffered, currentTime) : lastForwardSnapshot;
    lastForwardSnapshot = forwardBufferSec;
    if (stallLevel < 3) {
      stallLevel += 1;
      recomputeLimits('waiting_stall');
    }
    if (options.mode === 'hlsjs' && forwardBufferSec < limits.lowBufferThresholdSec) {
      ensureBackgroundLoading(currentTime, forwardBufferSec, 'waiting_low_buffer', false);
    }
  };

  const onSeek = (targetTime: number) => {
    if (disposed) return;
    lastSampleTimeMs = null;
    lastForwardBufferSec = null;
    lastDrainRate = 0;
    // Permite retomar carregamento imediatamente após seek (mesmo pausado).
    lastEnsureLoadMs = null;
    if (options.mode === 'hlsjs' && options.hls) {
      try {
        options.hls.resumeBuffering?.();
      } catch {
        // ignora
      }
    }
    void targetTime;
  };

  const onError = () => {
    if (disposed) return;
    lastStableRecoveryMs = nowFn();
    if (stallLevel < 3) {
      stallLevel += 1;
      recomputeLimits('network_or_decode_error');
    }
  };

  const onConnectionChange = (nextEnv: DeviceBufferEnvironment) => {
    if (disposed) return;
    const next = computeAdaptiveBufferLimits({
      baseConfig: options.baseConfig,
      env: nextEnv,
      stallLevel,
    });
    limits = next;
    applyLimitsToHls('connection_change');
  };

  const dispose = () => {
    disposed = true;
  };

  return {
    onTick,
    onPause,
    onPlay,
    onWaiting,
    onSeek,
    onError,
    onConnectionChange,
    dispose,
    getLimits: () => ({ ...limits }),
    getSnapshot: (): AdaptiveBufferSnapshot => ({
      mode: options.mode,
      forwardBufferSec: lastForwardSnapshot,
      isPaused: lastPaused,
      stallCount,
      drainRateSecPerSec: Number(lastDrainRate.toFixed(2)),
      limits: { ...limits },
      reachedCap: lastForwardSnapshot >= (lastPaused ? limits.pauseTargetBufferSec : limits.maxBufferLength) - 0.5,
      lowBuffer: lastForwardSnapshot < limits.lowBufferThresholdSec,
    }),
  };
}
